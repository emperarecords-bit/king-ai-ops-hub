[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [switch] $ConfirmRealRootReadOnlyPilot,

  [Parameter(Mandatory = $true)]
  [string] $RootPath,

  [Parameter(Mandatory = $true)]
  [string] $ExpectedRootPathSha256,

  [Parameter(Mandatory = $true)]
  [string] $ExpectedRootIdentity
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$failureStage = 'argument_validation'

function Assert-NoReparseChain {
  param([Parameter(Mandatory = $true)][string] $Target)

  $stagePrefix = $script:failureStage
  $fullTarget = [System.IO.Path]::GetFullPath($Target)
  $current = [System.IO.Path]::GetPathRoot($fullTarget)
  $script:failureStage = "${stagePrefix}_root"
  $rootItem = Get-Item -LiteralPath $current -Force
  if (-not $rootItem.PSIsContainer -or (($rootItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) {
    throw 'The approved root chain contains a reparse boundary.'
  }
  $remainder = $fullTarget.Substring($current.Length)
  foreach ($component in $remainder.Split([System.IO.Path]::DirectorySeparatorChar, [System.StringSplitOptions]::RemoveEmptyEntries)) {
    $script:failureStage = "${stagePrefix}_component"
    $current = [System.IO.Path]::Combine($current, $component)
    $item = Get-Item -LiteralPath $current -Force
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw 'The approved root chain contains a reparse boundary.'
    }
  }
}

function Assert-PrefixMetadataPolicy {
  param(
    [Parameter(Mandatory = $true)][string] $Root,
    [Parameter(Mandatory = $true)][pscustomobject] $Policy
  )

  $prefixPath = [System.IO.Path]::Combine($Root, $Policy.RelativePath.Replace('/', [System.IO.Path]::DirectorySeparatorChar))
  $script:failureStage = 'prefix_chain'
  Assert-NoReparseChain -Target $prefixPath
  $queue = [System.Collections.Generic.Queue[string]]::new()
  $queue.Enqueue($prefixPath)
  $entries = 0
  $files = 0
  $totalBytes = [long] 0
  $script:failureStage = 'prefix_attribute_mask'
  $forbidden = [int][System.IO.FileAttributes]::ReparsePoint `
    -bor [int][System.IO.FileAttributes]::Hidden `
    -bor [int][System.IO.FileAttributes]::System `
    -bor [int][System.IO.FileAttributes]::Offline `
    -bor 0x00040000 `
    -bor 0x00400000

  while ($queue.Count -gt 0) {
    $directory = $queue.Dequeue()
    $script:failureStage = 'prefix_enumeration'
    foreach ($entryPath in [System.IO.Directory]::EnumerateFileSystemEntries($directory)) {
      $entries += 1
      if ($entries -gt [int] $Policy.ExpectedEntries) { throw 'The approved prefix exceeds its exact entry geometry.' }
      $script:failureStage = 'prefix_attributes'
      $item = Get-Item -LiteralPath $entryPath -Force
      if (([int]$item.Attributes -band $forbidden) -ne 0) { throw 'The approved prefix contains a forbidden filesystem attribute.' }
      $script:failureStage = 'prefix_segment_limit'
      $relative = [System.IO.Path]::GetRelativePath($Root, $item.FullName).Replace('/', '\')
      $segments = $relative.Split('\', [System.StringSplitOptions]::RemoveEmptyEntries).Count
      if ($segments -gt 4) { throw 'The approved prefix exceeds four root-relative path segments.' }
      if ($item.PSIsContainer) {
        $queue.Enqueue($item.FullName)
        continue
      }
      $script:failureStage = 'prefix_extension'
      if ($item.Extension -cne $Policy.Extension) { throw 'The approved prefix contains an unexpected extension.' }
      $script:failureStage = 'prefix_size'
      if ($item.Length -gt [long] $Policy.MaxFileBytes) { throw 'The approved prefix exceeds its per-file byte cap.' }
      $files += 1
      $totalBytes += [long] $item.Length
      if ($files -gt [int] $Policy.ExpectedFiles -or $totalBytes -gt [long] $Policy.MaxTotalBytes) {
        throw 'The approved prefix exceeds its exact file or byte geometry.'
      }
    }
  }
  $script:failureStage = 'prefix_geometry'
  if ($entries -ne [int] $Policy.ExpectedEntries -or $files -ne [int] $Policy.ExpectedFiles) {
    throw 'The approved prefix does not match its exact entry geometry.'
  }
}

try {
  if (-not $ConfirmRealRootReadOnlyPilot) { throw 'Explicit Gate 3B confirmation is required.' }
  if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 or later is required.' }
  if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) { throw 'Gate 3B is Windows-only.' }
  if (-not [System.IO.Path]::IsPathFullyQualified($RootPath)) { throw 'The approved root must be absolute.' }
  if ($ExpectedRootPathSha256 -cnotmatch '^[0-9a-f]{64}$' -or $ExpectedRootIdentity -cnotmatch '^[0-9a-f]{64}$') {
    throw 'The approved root bindings must be lowercase SHA-256 values.'
  }

  $failureStage = 'manifest_lock'
  $repoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
  $transportManifest = Get-Content -Raw -LiteralPath (Join-Path $repoRoot 'config\kinema\windows-host-transport.manifest.json') | ConvertFrom-Json
  $bridgeManifest = Get-Content -Raw -LiteralPath (Join-Path $repoRoot 'config\kinema\bridge.manifest.json') | ConvertFrom-Json
  if ($transportManifest.enabled -ne $false -or $transportManifest.transport.pollingEnabled -ne $false -or $transportManifest.transport.reportingEnabled -ne $false) {
    throw 'The Windows host transport manifest is not OFF.'
  }
  if ($bridgeManifest.enabled -ne $false) { throw 'The KINEMA bridge manifest is not OFF.' }
  foreach ($capability in $transportManifest.capabilities.PSObject.Properties) {
    if ($capability.Value -ne $false) { throw 'A Windows host transport capability is not OFF.' }
  }
  foreach ($capability in $bridgeManifest.capabilities.PSObject.Properties) {
    if ($capability.Value -ne $false) { throw 'A KINEMA bridge capability is not OFF.' }
  }

  $failureStage = 'temp_boundary'
  $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar)
  if (-not [System.IO.Path]::GetPathRoot($tempRoot).StartsWith('C:', [System.StringComparison]::OrdinalIgnoreCase)) {
    throw 'Gate 3 requires TEMP on the fixed C: boundary.'
  }
  Assert-NoReparseChain -Target $tempRoot

  $failureStage = 'root_binding'
  $fullRoot = [System.IO.Path]::GetFullPath($RootPath).TrimEnd([System.IO.Path]::DirectorySeparatorChar)
  if ($fullRoot.StartsWith('\\', [System.StringComparison]::Ordinal)) { throw 'The approved root cannot be UNC.' }
  if ($fullRoot -ceq [System.IO.Path]::GetPathRoot($fullRoot).TrimEnd([System.IO.Path]::DirectorySeparatorChar)) {
    throw 'The approved root cannot be a drive root.'
  }
  $normalizedRoot = $fullRoot.Normalize([System.Text.NormalizationForm]::FormC).ToLowerInvariant()
  $rootHashBytes = [System.Security.Cryptography.SHA256]::HashData([System.Text.Encoding]::UTF8.GetBytes($normalizedRoot))
  $calculatedRootPathSha256 = [Convert]::ToHexString($rootHashBytes).ToLowerInvariant()
  if ($calculatedRootPathSha256 -cne $ExpectedRootPathSha256) { throw 'The configured root path hash does not match approval.' }
  $drive = [System.IO.DriveInfo]::new([System.IO.Path]::GetPathRoot($fullRoot))
  if ($drive.DriveType -ne [System.IO.DriveType]::Fixed) { throw 'The approved root must be on a fixed volume.' }
  Assert-NoReparseChain -Target $fullRoot

  $failureStage = 'sentinel_validation'
  $sentinelPath = [System.IO.Path]::Combine($fullRoot, 'KINEMA_ROOT_IDENTITY.json')
  $sentinel = Get-Item -LiteralPath $sentinelPath -Force
  if ($sentinel.PSIsContainer -or $sentinel.Length -ne 174 -or (($sentinel.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) {
    throw 'The root sentinel does not match its approved file identity.'
  }
  $sentinelBytes = [System.IO.File]::ReadAllBytes($sentinelPath)
  $sentinelSha256 = [Convert]::ToHexString([System.Security.Cryptography.SHA256]::HashData($sentinelBytes)).ToLowerInvariant()
  if ($sentinelSha256 -cne $ExpectedRootIdentity) { throw 'The root sentinel hash does not match approval.' }

  $failureStage = 'prefix_geometry'
  $policies = @(
    [pscustomobject]@{ RelativePath = 'COSMIC_THRONES_CREATIVE_SOURCE_PACKAGE_v001/01_SCREENPLAYS'; ExpectedEntries = 1; ExpectedFiles = 1; Extension = '.md'; MaxFileBytes = 23KB; MaxTotalBytes = 23KB },
    [pscustomobject]@{ RelativePath = 'COSMIC_THRONES_CREATIVE_SOURCE_PACKAGE_v001/02_BIBLES'; ExpectedEntries = 5; ExpectedFiles = 5; Extension = '.md'; MaxFileBytes = 21KB; MaxTotalBytes = 77KB },
    [pscustomobject]@{ RelativePath = 'COSMIC_THRONES_CREATIVE_SOURCE_PACKAGE_v001/07_VISUAL_REFERENCE'; ExpectedEntries = 19; ExpectedFiles = 15; Extension = '.png'; MaxFileBytes = 375KB; MaxTotalBytes = 3193KB }
  )
  foreach ($policy in $policies) { Assert-PrefixMetadataPolicy -Root $fullRoot -Policy $policy }

  $failureStage = 'runner_resolution'
  $nodePath = (Get-Command node.exe -ErrorAction Stop).Source
  $tsxCli = Join-Path $repoRoot 'node_modules\tsx\dist\cli.mjs'
  $runner = Join-Path $repoRoot 'scripts\kinema\real-root-read-only-pilot.ts'
  if (-not (Test-Path -LiteralPath $tsxCli -PathType Leaf) -or -not (Test-Path -LiteralPath $runner -PathType Leaf)) {
    throw 'The reviewed Gate 3 runner is unavailable.'
  }

  $failureStage = 'runner_launch'
  $start = [System.Diagnostics.ProcessStartInfo]::new()
  $start.FileName = $nodePath
  $start.WorkingDirectory = $repoRoot
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  [void] $start.ArgumentList.Add($tsxCli)
  [void] $start.ArgumentList.Add($runner)
  [void] $start.ArgumentList.Add('--confirm-real-root-read-only-pilot')
  [void] $start.ArgumentList.Add('--root')
  [void] $start.ArgumentList.Add($fullRoot)
  [void] $start.ArgumentList.Add('--expected-root-path-sha256')
  [void] $start.ArgumentList.Add($ExpectedRootPathSha256)
  [void] $start.ArgumentList.Add('--expected-root-identity')
  [void] $start.ArgumentList.Add($ExpectedRootIdentity)

  $process = [System.Diagnostics.Process]::new()
  $process.StartInfo = $start
  if (-not $process.Start()) { throw 'The reviewed Gate 3 runner did not start.' }
  $stdoutTask = $process.StandardOutput.ReadToEndAsync()
  $stderrTask = $process.StandardError.ReadToEndAsync()
  if (-not $process.WaitForExit(60000)) {
    $process.Kill($true)
    $process.WaitForExit()
    throw 'The Gate 3 runner exceeded its hard timeout.'
  }
  $failureStage = 'runner_output'
  $stdout = $stdoutTask.GetAwaiter().GetResult()
  $stderr = $stderrTask.GetAwaiter().GetResult()
  if ([System.Text.Encoding]::UTF8.GetByteCount($stdout) -gt 32768 -or [System.Text.Encoding]::UTF8.GetByteCount($stderr) -gt 4096) {
    throw 'The Gate 3 runner exceeded its output cap.'
  }
  $failureStage = 'runner_summary'
  $summary = $stdout | ConvertFrom-Json
  if ($summary.schemaVersion -ne 1 -or $summary.pilot -cne 'kinema-real-root-read-only-v1') {
    throw 'The Gate 3 runner returned an invalid summary.'
  }
  if ($summary.writesAttempted -ne 0 -or $summary.rawContentLogged -ne $false -or $summary.secretsLogged -ne $false) {
    throw 'The Gate 3 runner returned an unsafe summary.'
  }
  if ($summary.result -ceq 'blocked') {
    $allowedAnomalyCodes = @(
      'manifest_not_off', 'root_path_mismatch', 'sentinel_invalid', 'reparse_boundary', 'hard_link',
      'case_collision', 'extension_policy', 'inventory_geometry', 'cap_or_timeout', 'unstable_source', 'read_failed'
    )
    if (
      $process.ExitCode -eq 0 `
      -or $summary.rejectedAnomalies.Count -ne 1 `
      -or $allowedAnomalyCodes -cnotcontains $summary.rejectedAnomalies[0].code `
      -or $null -ne $summary.rejectedAnomalies[0].relativePathSha256 `
      -or $summary.rejectedAnomalies[0].count -ne 1
    ) {
      throw 'The Gate 3 runner returned an invalid blocked summary.'
    }
    [Console]::Out.Write($stdout)
    exit 1
  }
  if ($summary.result -cne 'passed' -or $process.ExitCode -ne 0 -or $summary.rejectedAnomalies.Count -ne 0) {
    throw 'The Gate 3 runner result and exit status do not agree.'
  }
  [Console]::Out.Write($stdout)
  exit 0
} catch {
  [Console]::Error.WriteLine("KINEMA Gate 3B pilot stopped fail-closed: $failureStage.")
  exit 1
}
