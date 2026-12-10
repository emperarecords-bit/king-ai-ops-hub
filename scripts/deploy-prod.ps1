<#
.SYNOPSIS
  Automates the gated production deployment for king-ai-ops-hub-prod:
  pre-flight checks -> image build + digest lookup -> Fly volume snapshot ->
  GitHub Actions receipt signing -> receipt publication -> Fly.io deploy -> health check.

.EXAMPLE
  .\scripts\deploy-prod.ps1 -AppliedCount 70 -DryRun

.EXAMPLE
  .\scripts\deploy-prod.ps1 -AppliedCount 70 -VolumeId vol_xxxxxxxx
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [int]$AppliedCount,

  [string]$App = 'king-ai-ops-hub-prod',
  [string]$DbApp = 'king-ai-ops-hub-prod-db',
  [string]$VolumeId = '',
  [string]$DatabaseSystemIdentifier = '7673854635852591781',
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

function Wait-ForLatestWorkflowRun([string]$WorkflowFile, [datetime]$DispatchedAfterUtc) {
  for ($i = 0; $i -lt 24; $i++) {
    Start-Sleep -Seconds 3
    $runs = gh run list --workflow $WorkflowFile --branch main --limit 5 --json databaseId,createdAt,url,status | ConvertFrom-Json
    $match = $runs | Where-Object {
      ([datetime]::Parse($_.createdAt).ToUniversalTime()) -ge $DispatchedAfterUtc.AddSeconds(-5)
    } | Select-Object -First 1
    if ($match) { return $match }
  }
  throw "Timed out waiting for GitHub Actions run to appear for $WorkflowFile."
}

# 1. Pre-flight checks
Write-Step "Pre-flight checks"
Require-Command 'git'
Require-Command 'gh'
$flyCmd = if (Get-Command 'flyctl' -ErrorAction SilentlyContinue) { 'flyctl' } else { 'fly' }
Require-Command $flyCmd

$branch = (git rev-parse --abbrev-ref HEAD).Trim()
if ($branch -ne 'main') {
  throw "Deployments must run from 'main' (currently on '$branch')."
}

$dirty = (git status --porcelain)
if ($dirty -and -not $DryRun) {
  throw "Working tree is not clean. Commit or stash changes before deploying."
}

$sourceCommit = (git rev-parse HEAD).Trim()
$shortSha = $sourceCommit.Substring(0, 8)
$deploymentNonce = New-HexNonce128
$imageLabel = "prod-$shortSha-$(Get-Date -Format 'yyyyMMddHHmmss')"

Write-Host "App:            $App"
Write-Host "Source commit:  $sourceCommit"
Write-Host "Applied count:  $AppliedCount"
Write-Host "Nonce:          $deploymentNonce"
Write-Host "DryRun:         $DryRun"

if (-not $SkipTests) {
  Write-Step "Running typecheck and unit tests"
  if ($DryRun) {
    Write-Host "[DRY-RUN] npx tsc --noEmit"
    Write-Host "[DRY-RUN] npm test"
  } else {
    npx tsc --noEmit
    npm test
  }
}

# 2. Build image & resolve digest
Write-Step "Building and pushing Fly image ($imageLabel)"
$targetImageRef = "registry.fly.io/${App}:${imageLabel}@sha256:" + ('0' * 64)
$targetImageDigest = 'sha256:' + ('0' * 64)

if ($DryRun) {
  Write-Host "[DRY-RUN] $flyCmd deploy -a $App --build-only --push --image-label $imageLabel"
  Write-Host "[DRY-RUN] Resolve sha256 digest -> $targetImageRef"
} else {
  $buildOutput = & $flyCmd deploy -a $App --build-only --push --image-label $imageLabel 2>&1 | Tee-Object -Variable buildLines
  if ($LASTEXITCODE -ne 0) { throw "Fly image build failed." }

  $pushedLine = ($buildLines | Select-String -Pattern "registry\.fly\.io/${App}:[^\s]+" | Select-Object -Last 1)
  if (-not $pushedLine) { throw "Could not parse pushed image reference from fly deploy output." }
  $pushedTagRef = $pushedLine.Matches[0].Value

  if ($pushedTagRef -match '@(sha256:[0-9a-f]{64})$') {
    $targetImageDigest = $Matches[1]
    $targetImageRef = $pushedTagRef
  } else {
    Require-Command 'docker'
    $inspectOut = docker buildx imagetools inspect $pushedTagRef 2>&1
    if ($LASTEXITCODE -ne 0) { throw "Failed to inspect image digest for $pushedTagRef." }
    $digestMatch = ($inspectOut | Select-String -Pattern 'Digest:\s+(sha256:[0-9a-f]{64})' | Select-Object -First 1)
    if (-not $digestMatch) { throw "Could not extract sha256 digest from docker imagetools output." }
    $targetImageDigest = $digestMatch.Matches[0].Groups[1].Value
    $targetImageRef = "${pushedTagRef}@${targetImageDigest}"
  }
  Write-Host "Resolved image: $targetImageRef"
}

# 3. Fly volume snapshot
Write-Step "Creating Fly volume snapshot"
$snapshotRequestedAt = Format-UtcIso (Get-Date)
$snapshotId = 'vs_dryrun_placeholder'
$snapshotCreatedAt = $snapshotRequestedAt
$providerObservedAt = $snapshotRequestedAt

if ($DryRun) {
  Write-Host "[DRY-RUN] Resolve volume on $DbApp (or use -VolumeId '$VolumeId')"
  Write-Host "[DRY-RUN] $flyCmd volumes snapshots create <volumeId> -a $DbApp"
} else {
  if (-not $VolumeId) {
    $vols = & $flyCmd volumes list -a $DbApp --json | ConvertFrom-Json
    if ($vols.Count -ne 1) {
      throw "Expected exactly 1 volume on $DbApp, found $($vols.Count). Pass -VolumeId explicitly."
    }
    $VolumeId = $vols[0].id
  }

  $snapshotRequestedAt = Format-UtcIso (Get-Date)
  & $flyCmd volumes snapshots create $VolumeId -a $DbApp
  if ($LASTEXITCODE -ne 0) { throw "Failed to request Fly volume snapshot for $VolumeId." }

  $snap = $null
  for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Seconds 4
    $snaps = & $flyCmd volumes snapshots list $VolumeId -a $DbApp --json | ConvertFrom-Json
    $latest = $snaps | Sort-Object { [datetime]::Parse($_.created_at) } -Descending | Select-Object -First 1
    if ($latest -and $latest.status -eq 'created' -and ([datetime]::Parse($latest.created_at).ToUniversalTime()) -ge ([datetime]::Parse($snapshotRequestedAt).AddMinutes(-1))) {
      $snap = $latest
      break
    }
  }
  if (-not $snap) { throw "Timed out waiting for Fly volume snapshot on $VolumeId to reach status 'created'." }

  $snapshotId = $snap.id
  $snapshotCreatedAt = Format-UtcIso ([datetime]::Parse($snap.created_at))
  $providerObservedAt = Format-UtcIso (Get-Date)
  Write-Host "Snapshot ready: $snapshotId (created $snapshotCreatedAt)"
}

# 4. Sign production receipt (GitHub Actions)
Write-Step "Dispatching 'Sign production backup receipt' workflow"
$receiptCreatedAt = Format-UtcIso (Get-Date)
$expiresAt = Format-UtcIso ((Get-Date).AddHours($ReceiptExpiryHours))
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
  '-f', "retention_days=$RetentionDays"
)

if ($DryRun) {
  Write-Host "[DRY-RUN] gh $($signArgs -join ' ')"
} else {
  $dispatchedAt = (Get-Date).ToUniversalTime()
  & gh @signArgs
  if ($LASTEXITCODE -ne 0) { throw "Failed to dispatch sign-production-receipt.yml." }

  $signRun = Wait-ForLatestWorkflowRun -WorkflowFile 'sign-production-receipt.yml' -DispatchedAfterUtc $dispatchedAt
  $signerRunId = "$($signRun.databaseId)"
  Write-Host "Approve the 'production' environment gate if prompted: $($signRun.url)" -ForegroundColor Yellow
  gh run watch $signerRunId --exit-status
  if ($LASTEXITCODE -ne 0) { throw "Sign production receipt workflow failed ($signerRunId)." }
}

# 5. Publish production receipt (GitHub Actions)
Write-Step "Dispatching 'Publish production backup receipt' workflow"
$publishArgs = @(
  'workflow', 'run', 'publish-production-receipt.yml', '--ref', 'main',
  '-f', "signer_run_id=$signerRunId",
  '-f', "source_commit=$sourceCommit",
  '-f', "target_image_ref=$targetImageRef",
  '-f', "target_image_digest=$targetImageDigest",
  '-f', "deployment_nonce=$deploymentNonce",
  '-f', "applied_count=$AppliedCount"
)

if ($DryRun) {
  Write-Host "[DRY-RUN] gh $($publishArgs -join ' ')"
} else {
  $dispatchedAt = (Get-Date).ToUniversalTime()
  & gh @publishArgs
  if ($LASTEXITCODE -ne 0) { throw "Failed to dispatch publish-production-receipt.yml." }

  $pubRun = Wait-ForLatestWorkflowRun -WorkflowFile 'publish-production-receipt.yml' -DispatchedAfterUtc $dispatchedAt
  Write-Host "Approve the 'production' environment gate if prompted: $($pubRun.url)" -ForegroundColor Yellow
  gh run watch "$($pubRun.databaseId)" --exit-status
  if ($LASTEXITCODE -ne 0) { throw "Publish production receipt workflow failed ($($pubRun.databaseId))." }
}

# 6. Deploy to Fly.io
Write-Step "Deploying digest-bound image to $App"
if ($DryRun) {
  Write-Host "[DRY-RUN] $flyCmd deploy -a $App --image $targetImageRef"
} else {
  & $flyCmd deploy -a $App --image $targetImageRef
  if ($LASTEXITCODE -ne 0) { throw "Fly.io deploy failed." }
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

