<#
.SYNOPSIS
  Automates the gated production deployment for king-ai-ops-hub-prod:
  pre-flight checks -> portableMigrationSetHash derivation -> image build (with baked source-identity.json) + digest ->
  Fly volume snapshot (unambiguous-list-diff or create-response-id) -> GitHub Actions receipt signing (20 inputs) ->
  receipt publication (9 inputs) -> stage DEPLOYMENT_NONCE secret -> Fly.io deploy (-c fly.production.toml) -> health check.

.EXAMPLE
  .\scripts\deploy-prod.ps1 -AppliedCount 92 -DryRun

.EXAMPLE
  .\scripts\deploy-prod.ps1 -AppliedCount 92 -SkipTests
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [int]$AppliedCount,

  [string]$App = 'king-ai-ops-hub-prod',
  [string]$FlyConfig = 'fly.production.toml',
  [string]$DbApp = 'king-ai-hub-db-prod',
  [string]$VolumeId = 'vol_vlye16958n6x6ed4',
  [string]$DatabaseSystemIdentifier = '7673854635852591781',
  [string]$KeyId = 'prod-dbr-2026-08',
  [ValidateSet('unambiguous-list-diff', 'create-response-id')]
  [string]$SnapshotDiscoveryMethod = 'unambiguous-list-diff',
  [int]$RetentionDays = 30,
  [int]$ReceiptExpiryHours = 2,
  [switch]$SkipTests,
  [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Write-Step([string]$Message) {
  Write-Host "`n==> $Message" -ForegroundColor Cyan
}

function Format-UtcIso([datetime]$Dt) {
  return $Dt.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
}

function Format-UtcIsoFlooredSecond([datetime]$Dt) {
  $u = $Dt.ToUniversalTime()
  $floored = New-Object datetime($u.Year, $u.Month, $u.Day, $u.Hour, $u.Minute, $u.Second, [System.DateTimeKind]::Utc)
  return $floored.ToString('yyyy-MM-ddTHH:mm:ss.000Z')
}

function TryParse-FlyUtc([object]$Raw, [ref]$OutUtc) {
  $s = [string]$Raw
  if ([string]::IsNullOrWhiteSpace($s) -or $s.StartsWith('0001-01-01')) {
    return $false
  }
  $dto = [datetimeoffset]::MinValue
  if ([datetimeoffset]::TryParse($s, [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::AssumeUniversal, [ref]$dto)) {
    if ($dto.UtcDateTime.Year -le 1970) { return $false }
    $OutUtc.Value = $dto.UtcDateTime
    return $true
  }
  return $false
}

function Parse-JsonArray([string]$JsonText) {
  if ([string]::IsNullOrWhiteSpace($JsonText)) { return ,@() }
  $parsed = ConvertFrom-Json -InputObject $JsonText
  if ($null -eq $parsed) { return ,@() }
  return ,@($parsed | ForEach-Object { $_ })
}

function New-HexNonce128 {
  $bytes = New-Object byte[] 16
  $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
  try {
    $rng.GetBytes($bytes)
  } finally {
    $rng.Dispose()
  }
  return -join ($bytes | ForEach-Object { $_.ToString('x2') })
}

function Require-Command([string]$Name) {
  if (-not (Get-Command $Name -ErrorAction SilentlyContinue)) {
    throw "Required command '$Name' was not found in PATH."
  }
}

function Invoke-NativeCaptured {
  param(
    [Parameter(Mandatory = $true)][string]$FilePath,
    [Parameter(Mandatory = $true)][string[]]$ArgumentList,
    [switch]$Stream,
    [switch]$AllowNonZero
  )
  $prevEap = $ErrorActionPreference
  $lines = New-Object System.Collections.Generic.List[string]
  $exitCode = 0
  try {
    $ErrorActionPreference = 'Continue'
    & $FilePath @ArgumentList 2>&1 | ForEach-Object {
      if ($_ -is [System.Management.Automation.ErrorRecord]) {
        $line = $_.ToString()
      } else {
        $line = "$_"
      }
      if ($line -eq 'System.Management.Automation.RemoteException') { return }
      $lines.Add($line)
      if ($Stream) { Write-Host $line }
    }
    $exitCode = $LASTEXITCODE
  } finally {
    $ErrorActionPreference = $prevEap
  }
  if (-not $AllowNonZero -and $exitCode -ne 0) {
    $tail = ($lines | Select-Object -Last 25) -join "`n"
    throw "Command '$FilePath $($ArgumentList -join ' ')' exited with code $exitCode.`n$tail"
  }
  return ,$lines.ToArray()
}

function Get-PortableMigrationSetHash([string]$CommitSha) {
  $env:GBACKUP_SOURCE_COMMIT = $CommitSha
  try {
    $outLines = Invoke-NativeCaptured -FilePath 'npx' -ArgumentList @(
      'tsx', '-e',
      "import { buildSourceManifestFromGit } from './scripts/backup/source-manifest'; const c = process.env.GBACKUP_SOURCE_COMMIT ?? 'HEAD'; process.stdout.write(buildSourceManifestFromGit(c, 'drizzle').sourceMigrationSetHash);"
    )
    $joined = ($outLines -join "`n").Trim()
    $m = [regex]::Match($joined, '([0-9a-f]{64})')
    if (-not $m.Success) {
      throw "Failed to compute portableMigrationSetHash via source-manifest.ts (got '$joined')."
    }
    return $m.Groups[1].Value
  } finally {
    Remove-Item Env:GBACKUP_SOURCE_COMMIT -ErrorAction SilentlyContinue
  }
}

function Get-SnapshotIdSetDigest([string[]]$Ids) {
  $jsonIds = ConvertTo-Json -InputObject @($Ids) -Compress
  $env:GBACKUP_IDS_JSON = $jsonIds
  try {
    $outLines = Invoke-NativeCaptured -FilePath 'npx' -ArgumentList @(
      'tsx', '-e',
      "import { computeSnapshotIdSetDigest } from './scripts/backup/provider-fly-volumes'; const ids = JSON.parse(process.env.GBACKUP_IDS_JSON ?? '[]'); process.stdout.write(computeSnapshotIdSetDigest(ids));"
    )
    $joined = ($outLines -join "`n").Trim()
    $m = [regex]::Match($joined, '([0-9a-f]{64})')
    if (-not $m.Success) {
      throw "Failed to compute canonical snapshot ID-set digest via provider-fly-volumes.ts (got '$joined')."
    }
    return $m.Groups[1].Value
  } finally {
    Remove-Item Env:GBACKUP_IDS_JSON -ErrorAction SilentlyContinue
  }
}

function Wait-ForLatestWorkflowRun([string]$WorkflowFile, [datetime]$DispatchedAfterUtc) {
  for ($i = 0; $i -lt 24; $i++) {
    Start-Sleep -Seconds 3
    $jsonOut = (Invoke-NativeCaptured -FilePath 'gh' -ArgumentList @(
      'run', 'list', '--workflow', $WorkflowFile, '--branch', 'main', '--limit', '5',
      '--json', 'databaseId,createdAt,url,status'
    )) -join "`n"
    $runs = Parse-JsonArray $jsonOut
    $match = $runs | Where-Object {
      $createdUtc = [datetime]::MinValue
      (TryParse-FlyUtc $_.createdAt ([ref]$createdUtc)) -and ($createdUtc -ge $DispatchedAfterUtc.AddSeconds(-5))
    } | Select-Object -First 1
    if ($match) { return $match }
  }
  throw "Timed out waiting for GitHub Actions run to appear for $WorkflowFile."
}

# 1. Pre-flight checks
Write-Step "Pre-flight checks"
Require-Command 'git'
Require-Command 'gh'
Require-Command 'npx'
$flyCmd = if (Get-Command 'flyctl' -ErrorAction SilentlyContinue) { 'flyctl' } else { 'fly' }
Require-Command $flyCmd

if ($App -ne 'king-ai-ops-hub-prod') {
  throw "Target application MUST be 'king-ai-ops-hub-prod' (got '$App')."
}

if (-not (Test-Path -LiteralPath $FlyConfig)) {
  throw "Production Fly config '$FlyConfig' was not found. Refusing to fall back to staging fly.toml."
}

$flyConfigRaw = Get-Content -LiteralPath $FlyConfig -Raw
if ($flyConfigRaw -match 'king-ai-ops-hub-staging') {
  throw "Fly config '$FlyConfig' references 'king-ai-ops-hub-staging'. Refusing production deploy."
}

$branch = ((Invoke-NativeCaptured -FilePath 'git' -ArgumentList @('rev-parse', '--abbrev-ref', 'HEAD')) -join '').Trim()
if ($branch -ne 'main') {
  throw "Deployments must run from 'main' (currently on '$branch')."
}

$dirty = (Invoke-NativeCaptured -FilePath 'git' -ArgumentList @('status', '--porcelain')) -join "`n"
if ($dirty.Trim() -and -not $DryRun) {
  throw "Working tree is not clean. Commit or stash changes before deploying."
}

if (-not $DryRun) {
  $flyUser = ((Invoke-NativeCaptured -FilePath $flyCmd -ArgumentList @('auth', 'whoami')) -join '').Trim()
  $null = Invoke-NativeCaptured -FilePath 'gh' -ArgumentList @('auth', 'status')
  Write-Host "Fly auth:       $flyUser"
  Write-Host "GitHub auth:    verified"
}

$sourceCommit = ((Invoke-NativeCaptured -FilePath 'git' -ArgumentList @('rev-parse', 'HEAD')) -join '').Trim()
$portableMigrationSetHash = Get-PortableMigrationSetHash -CommitSha $sourceCommit
$shortSha = $sourceCommit.Substring(0, 8)
$deploymentNonce = New-HexNonce128
$imageLabel = "prod-$shortSha-$(Get-Date -Format 'yyyyMMddHHmmss')"

Write-Host "App:            $App ($FlyConfig)"
Write-Host "DB App:         $DbApp ($VolumeId)"
Write-Host "Source commit:  $sourceCommit"
Write-Host "Migration hash: $portableMigrationSetHash"
Write-Host "Applied count:  $AppliedCount"
Write-Host "Key ID:         $KeyId"
Write-Host "Discovery:      $SnapshotDiscoveryMethod"
Write-Host "Nonce:          $deploymentNonce"
Write-Host "DryRun:         $DryRun"

if (-not $SkipTests) {
  Write-Step "Running typecheck and unit tests"
  if ($DryRun) {
    Write-Host "[DRY-RUN] npx tsc --noEmit"
    Write-Host "[DRY-RUN] npm test"
  } else {
    $null = Invoke-NativeCaptured -FilePath 'npx' -ArgumentList @('tsc', '--noEmit') -Stream
    $null = Invoke-NativeCaptured -FilePath 'npm' -ArgumentList @('test') -Stream
  }
}

# 2. Build image (with baked SOURCE_COMMIT + PORTABLE_MIGRATION_SET_HASH) & resolve digest
Write-Step "Building and pushing Fly image ($imageLabel)"
$targetImageRef = "registry.fly.io/${App}:${imageLabel}@sha256:" + ('0' * 64)
$targetImageDigest = 'sha256:' + ('0' * 64)

$buildArgs = @(
  'deploy', '-c', $FlyConfig, '-a', $App,
  '--build-only', '--push',
  '--image-label', $imageLabel,
  '--build-arg', "SOURCE_COMMIT=$sourceCommit",
  '--build-arg', "PORTABLE_MIGRATION_SET_HASH=$portableMigrationSetHash"
)

if ($DryRun) {
  Write-Host "[DRY-RUN] $flyCmd $($buildArgs -join ' ')"
  Write-Host "[DRY-RUN] Resolve sha256 digest -> $targetImageRef"
} else {
  $buildLines = Invoke-NativeCaptured -FilePath $flyCmd -ArgumentList $buildArgs -Stream

  $pushedLine = ($buildLines | Select-String -Pattern "registry\.fly\.io/${App}:[^\s]+" | Select-Object -Last 1)
  if (-not $pushedLine) { throw "Could not parse pushed image reference from fly deploy output." }
  $pushedTagRef = $pushedLine.Matches[0].Value

  $inlineDigest = ($buildLines | Select-String -Pattern '(sha256:[0-9a-f]{64})' | Select-Object -Last 1)

  if ($pushedTagRef -match '@(sha256:[0-9a-f]{64})$') {
    $targetImageDigest = $Matches[1]
    $targetImageRef = $pushedTagRef
  } elseif ($inlineDigest) {
    $targetImageDigest = $inlineDigest.Matches[0].Groups[1].Value
    $targetImageRef = "${pushedTagRef}@${targetImageDigest}"
  } else {
    Require-Command 'docker'
    $inspectLines = Invoke-NativeCaptured -FilePath 'docker' -ArgumentList @('buildx', 'imagetools', 'inspect', $pushedTagRef)
    $digestMatch = ($inspectLines | Select-String -Pattern 'Digest:\s+(sha256:[0-9a-f]{64})' | Select-Object -First 1)
    if (-not $digestMatch) { throw "Could not extract sha256 digest from docker imagetools output." }
    $targetImageDigest = $digestMatch.Matches[0].Groups[1].Value
    $targetImageRef = "${pushedTagRef}@${targetImageDigest}"
  }
  Write-Host "Resolved image: $targetImageRef" -ForegroundColor Green
}

# 3. Fly volume snapshot + discovery evidence
Write-Step "Creating Fly volume snapshot on $DbApp ($VolumeId)"
$snapshotRequestedAt = Format-UtcIsoFlooredSecond (Get-Date)
$snapshotId = 'vs_dryrun_placeholder'
$snapshotCreatedAt = $snapshotRequestedAt
$providerObservedAt = Format-UtcIso (Get-Date)
$createResponseSnapshotId = ''
$preRequestSetDigest = ''
$postRequestSetDigest = ''
$storedSizeBytes = ''

if ($DryRun) {
  if ($SnapshotDiscoveryMethod -eq 'unambiguous-list-diff') {
    $preRequestSetDigest = 'a' * 64
    $postRequestSetDigest = 'b' * 64
  } else {
    $createResponseSnapshotId = $snapshotId
  }
  Write-Host "[DRY-RUN] $flyCmd volumes snapshots list $VolumeId -a $DbApp --json"
  Write-Host "[DRY-RUN] $flyCmd volumes snapshots create $VolumeId -a $DbApp --json"
} else {
  # Union two consecutive baseline reads so Fly API replica lag never hides a historical snapshot
  $preJson1 = (Invoke-NativeCaptured -FilePath $flyCmd -ArgumentList @('volumes', 'snapshots', 'list', $VolumeId, '-a', $DbApp, '--json')) -join "`n"
  Start-Sleep -Seconds 2
  $preJson2 = (Invoke-NativeCaptured -FilePath $flyCmd -ArgumentList @('volumes', 'snapshots', 'list', $VolumeId, '-a', $DbApp, '--json')) -join "`n"
  $preSnaps1 = Parse-JsonArray $preJson1
  $preSnaps2 = Parse-JsonArray $preJson2
  $preById = @{}
  foreach ($s in @($preSnaps1) + @($preSnaps2)) {
    if ($null -ne $s -and [string]$s.id) { $preById[[string]$s.id] = $s }
  }
  $preSnaps = @($preById.Values)
  # Fail closed if another snapshot is currently in-flight ('running') before we start
  $inFlight = @($preSnaps | Where-Object { [string]$_.status -ne 'created' })
  if ($inFlight.Count -gt 0) {
    $inFlightIds = ($inFlight | ForEach-Object { "$($_.id)($($_.status))" }) -join ', '
    throw "Refusing snapshot request while existing snapshot(s) on $VolumeId are still in-flight: $inFlightIds"
  }
  $preIdSet = New-Object 'System.Collections.Generic.HashSet[string]'
  foreach ($k in $preById.Keys) { $null = $preIdSet.Add([string]$k) }
  $preIds = [string[]]@($preIdSet)

  # Floor to whole second so Fly's second-granularity created_at never predates snapshotRequestedAt
  $snapshotRequestedAt = Format-UtcIsoFlooredSecond (Get-Date)
  $reqEpoch = [datetime]::MinValue
  $null = TryParse-FlyUtc $snapshotRequestedAt ([ref]$reqEpoch)

  $createRaw = (Invoke-NativeCaptured -FilePath $flyCmd -ArgumentList @('volumes', 'snapshots', 'create', $VolumeId, '-a', $DbApp, '--json')) -join "`n"

  if ($SnapshotDiscoveryMethod -eq 'create-response-id') {
    $idMatch = [regex]::Match($createRaw, 'vs_[A-Za-z0-9]+')
    if (-not $idMatch.Success) {
      throw "create-response-id selected, but flyctl output did not contain a vs_* snapshot id."
    }
    $createResponseSnapshotId = $idMatch.Value
  }

  $snap = $null
  $snapCreatedUtc = [datetime]::MinValue
  $postIds = [string[]]@()
  for ($i = 0; $i -lt 45; $i++) {
    Start-Sleep -Seconds 4
    $postLines = Invoke-NativeCaptured -FilePath $flyCmd -ArgumentList @('volumes', 'snapshots', 'list', $VolumeId, '-a', $DbApp, '--json') -AllowNonZero
    if (-not $postLines) { continue }
    try {
      $postSnaps = Parse-JsonArray ($postLines -join "`n")
    } catch {
      continue
    }

    if ($SnapshotDiscoveryMethod -eq 'create-response-id') {
      $candidate = $postSnaps | Where-Object { [string]$_.id -eq $createResponseSnapshotId -and [string]$_.status -eq 'created' } | Select-Object -First 1
      if ($candidate -and (TryParse-FlyUtc $candidate.created_at ([ref]$snapCreatedUtc))) {
        $snap = $candidate
        break
      }
    } else {
      # Fold any late-appearing historical snapshot (created strictly >10s before snapshotRequestedAt) into baseline $preIdSet
      foreach ($ps in $postSnaps) {
        $psId = [string]$ps.id
        if (-not $psId -or $preIdSet.Contains($psId)) { continue }
        $psUtc = [datetime]::MinValue
        if (([string]$ps.status -eq 'created') -and (TryParse-FlyUtc $ps.created_at ([ref]$psUtc)) -and ($psUtc -lt $reqEpoch.AddSeconds(-10))) {
          Write-Host "Folding replica-lagged pre-existing snapshot into baseline: $psId (created $($ps.created_at) < requested $snapshotRequestedAt)" -ForegroundColor DarkYellow
          $null = $preIdSet.Add($psId)
        }
      }
      $preIds = [string[]]@($preIdSet)

      $newEntries = @($postSnaps | Where-Object { ([string]$_.id) -and (-not $preIdSet.Contains([string]$_.id)) })
      $newPending = @($newEntries | Where-Object { [string]$_.status -ne 'created' })
      $newCreated = @($newEntries | Where-Object {
        $cUtc = [datetime]::MinValue
        ([string]$_.status -eq 'created') -and (TryParse-FlyUtc $_.created_at ([ref]$cUtc)) -and ($cUtc -ge $reqEpoch.AddSeconds(-2))
      })

      if ($newEntries.Count -gt 1) {
        $detail = ($newEntries | ForEach-Object { "$($_.id)[status=$($_.status),created=$($_.created_at)]" }) -join ', '
        throw "Ambiguous snapshot list diff: found $($newEntries.Count) new snapshots on $VolumeId ($detail)."
      }
      if ($newCreated.Count -eq 1 -and $newPending.Count -eq 0) {
        $snap = $newCreated[0]
        $null = TryParse-FlyUtc $snap.created_at ([ref]$snapCreatedUtc)
        $postIds = [string[]]@($postSnaps | ForEach-Object { [string]$_.id } | Where-Object { $_ })
        break
      }
    }
  }

  if (-not $snap) {
    throw "Timed out waiting for Fly volume snapshot on $VolumeId to reach status 'created'."
  }

  $snapshotId = [string]$snap.id
  $snapshotCreatedAt = Format-UtcIso $snapCreatedUtc
  # Ensure snapshotRequestedAt <= snapshotCreatedAt even under 1-2s host clock skew
  if ($snapCreatedUtc -lt $reqEpoch) {
    $snapshotRequestedAt = Format-UtcIsoFlooredSecond $snapCreatedUtc
  }
  $providerObservedAt = Format-UtcIso (Get-Date)

  if ($snap.PSObject.Properties.Name -contains 'size' -and $null -ne $snap.size -and "$($snap.size)" -match '^\d+$') {
    $storedSizeBytes = "$($snap.size)"
  }

  if ($SnapshotDiscoveryMethod -eq 'unambiguous-list-diff') {
    $preRequestSetDigest = Get-SnapshotIdSetDigest -Ids $preIds
    $postRequestSetDigest = Get-SnapshotIdSetDigest -Ids $postIds
  }

  Write-Host "Snapshot ready: $snapshotId (created $snapshotCreatedAt, size=$storedSizeBytes, method=$SnapshotDiscoveryMethod)" -ForegroundColor Green
}

# 4. Sign production receipt (GitHub Actions - all 20 workflow_dispatch inputs)
Write-Step "Dispatching 'Sign production backup receipt' workflow"
$receiptCreatedAt = Format-UtcIso (Get-Date)
$expiresAt = Format-UtcIso ((Get-Date).AddHours($ReceiptExpiryHours))
$receiptMode = 'artifact-only'
$signerRunId = '0000000000'

$signArgs = @(
  'workflow', 'run', 'sign-production-receipt.yml', '--ref', 'main',
  '-f', "source_commit=$sourceCommit",
  '-f', "target_image_ref=$targetImageRef",
  '-f', "target_image_digest=$targetImageDigest",
  '-f', "deployment_nonce=$deploymentNonce",
  '-f', "database_system_identifier=$DatabaseSystemIdentifier",
  '-f', "snapshot_id=$snapshotId",
  '-f', "snapshot_requested_at=$snapshotRequestedAt",
  '-f', "snapshot_created_at=$snapshotCreatedAt",
  '-f', "provider_observed_at=$providerObservedAt",
  '-f', "receipt_created_at=$receiptCreatedAt",
  '-f', "expires_at=$expiresAt",
  '-f', "retention_days=$RetentionDays",
  '-f', "snapshot_discovery_method=$SnapshotDiscoveryMethod",
  '-f', "create_response_snapshot_id=$createResponseSnapshotId",
  '-f', "pre_request_set_digest=$preRequestSetDigest",
  '-f', "post_request_set_digest=$postRequestSetDigest",
  '-f', "stored_size_bytes=$storedSizeBytes",
  '-f', "key_id=$KeyId",
  '-f', "applied_count=$AppliedCount",
  '-f', "receipt_mode=$receiptMode"
)

if ($DryRun) {
  Write-Host "[DRY-RUN] gh $($signArgs -join ' ')"
} else {
  $dispatchedAt = (Get-Date).ToUniversalTime()
  $null = Invoke-NativeCaptured -FilePath 'gh' -ArgumentList $signArgs -Stream

  $signRun = Wait-ForLatestWorkflowRun -WorkflowFile 'sign-production-receipt.yml' -DispatchedAfterUtc $dispatchedAt
  $signerRunId = "$($signRun.databaseId)"
  Write-Host "Approve the 'production' environment gate if prompted: $($signRun.url)" -ForegroundColor Yellow
  $null = Invoke-NativeCaptured -FilePath 'gh' -ArgumentList @('run', 'watch', $signerRunId, '--exit-status') -Stream
}

# 5. Publish production receipt (GitHub Actions - all 9 workflow_dispatch inputs)
Write-Step "Dispatching 'Publish production backup receipt' workflow"
$publishArgs = @(
  'workflow', 'run', 'publish-production-receipt.yml', '--ref', 'main',
  '-f', "signer_run_id=$signerRunId",
  '-f', "source_commit=$sourceCommit",
  '-f', "target_image_ref=$targetImageRef",
  '-f', "target_image_digest=$targetImageDigest",
  '-f', "deployment_nonce=$deploymentNonce",
  '-f', "applied_count=$AppliedCount",
  '-f', "target_application=$App",
  '-f', "database_system_identifier=$DatabaseSystemIdentifier",
  '-f', "snapshot_id=$snapshotId"
)

if ($DryRun) {
  Write-Host "[DRY-RUN] gh $($publishArgs -join ' ')"
} else {
  $dispatchedAt = (Get-Date).ToUniversalTime()
  $null = Invoke-NativeCaptured -FilePath 'gh' -ArgumentList $publishArgs -Stream

  $pubRun = Wait-ForLatestWorkflowRun -WorkflowFile 'publish-production-receipt.yml' -DispatchedAfterUtc $dispatchedAt
  Write-Host "Approve the 'production' environment gate if prompted: $($pubRun.url)" -ForegroundColor Yellow
  $null = Invoke-NativeCaptured -FilePath 'gh' -ArgumentList @('run', 'watch', "$($pubRun.databaseId)", '--exit-status') -Stream
}

# 6. Stage DEPLOYMENT_NONCE secret & deploy digest-bound image with fly.production.toml
Write-Step "Staging DEPLOYMENT_NONCE and deploying digest-bound image to $App ($FlyConfig)"
if ($DryRun) {
  Write-Host "[DRY-RUN] $flyCmd secrets set DEPLOYMENT_NONCE=$deploymentNonce --stage -a $App"
  Write-Host "[DRY-RUN] $flyCmd deploy -c $FlyConfig -a $App --image $targetImageRef"
} else {
  $null = Invoke-NativeCaptured -FilePath $flyCmd -ArgumentList @('secrets', 'set', "DEPLOYMENT_NONCE=$deploymentNonce", '--stage', '-a', $App) -Stream
  $null = Invoke-NativeCaptured -FilePath $flyCmd -ArgumentList @('deploy', '-c', $FlyConfig, '-a', $App, '--image', $targetImageRef) -Stream
}

# 7. Post-deploy health verification
Write-Step "Verifying /api/health and /api/live"
if ($DryRun) {
  Write-Host "[DRY-RUN] GET https://${App}.fly.dev/api/health"
  Write-Host "[DRY-RUN] GET https://${App}.fly.dev/api/live"
} else {
  try {
    $health = Invoke-RestMethod -Uri "https://${App}.fly.dev/api/health" -TimeoutSec 15
    $live = Invoke-RestMethod -Uri "https://${App}.fly.dev/api/live" -TimeoutSec 15
    if ($health.status -ne 'ok' -or $live.status -ne 'alive') {
      throw "Unexpected health payload: health=$($health.status), live=$($live.status)"
    }
    Write-Host "Production healthy: /api/health=ok, /api/live=alive" -ForegroundColor Green
  } catch {
    Write-Host "Health check failed: $($_.Exception.Message)" -ForegroundColor Red
    Write-Host "Rollback hint: $flyCmd releases -a $App" -ForegroundColor Yellow
    throw
  }
}

Write-Step "Done"