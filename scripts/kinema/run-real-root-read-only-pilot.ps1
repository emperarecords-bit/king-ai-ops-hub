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

function Assert-NoReparseChain {
  param([Parameter(Mandatory = $true)][string] $Target)

  $fullTarget = [System.IO.Path]::GetFullPath($Target)
  $current = [System.IO.Path]::GetPathRoot($fullTarget)
  $rootItem = Get-Item -LiteralPath $current -Force
  if (-not $rootItem.PSIsContainer -or (($rootItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) {
    throw 'The approved root chain contains a reparse boundary.'
  }
  $remainder = $fullTarget.Substring($current.Length)
  foreach ($component in $remainder.Split([System.IO.Path]::DirectorySeparatorChar, [System.StringSplitOptions]::RemoveEmptyEntries)) {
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
  Assert-NoReparseChain -Target $prefixPath
  $queue = [System.Collections.Generic.Queue[string]]::new()
  $queue.Enqueue($prefixPath)
  $entries = 0
  $files = 0
  $totalBytes = [long] 0
  $forbidden = [System.IO.FileAttributes]::ReparsePoint `
    -bor [System.IO.FileAttributes]::Hidden `
    -bor [System.IO.FileAttributes]::System `
    -bor [System.IO.FileAttributes]::Offline `
    -bor [System.IO.FileAttributes] 0x00040000 `
    -bor [System.IO.FileAttributes] 0x00400000

  while ($queue.Count -gt 0) {
    $directory = $queue.Dequeue()
    foreach ($entryPath in [System.IO.Directory]::EnumerateFileSystemEntries($directory)) {
      $entries += 1
      if ($entries -gt [int] $Policy.ExpectedEntries) { throw 'The approved prefix exceeds its exact entry geometry.' }
      $item = Get-Item -LiteralPath $entryPath -Force
      if (($item.Attributes -band $forbidden) -ne 0) { throw 'The approved prefix contains a forbidden filesystem attribute.' }
      $relative = [System.IO.Path]::GetRelativePath($Root, $item.FullName).Replace('/', '\')
      $segments = $relative.Split('\', [System.StringSplitOptions]::RemoveEmptyEntries).Count
      if ($segments -gt 4) { throw 'The approved prefix exceeds four root-relative path segments.' }
      if ($item.PSIsContainer) {
        $queue.Enqueue($item.FullName)
        continue
      }
      if ($item.Extension -cne $Policy.Extension) { throw 'The approved prefix contains an unexpected extension.' }
      if ($item.Length -gt [long] $Policy.MaxFileBytes) { throw 'The approved prefix exceeds its per-file byte cap.' }
      $files += 1
      $totalBytes += [long] $item.Length
      if ($files -gt [int] $Policy.ExpectedFiles -or $totalBytes -gt [long] $Policy.MaxTotalBytes) {
        throw 'The approved prefix exceeds its exact file or byte geometry.'
      }
    }
  }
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

  $tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar)
  if (-not [System.IO.Path]::GetPathRoot($tempRoot).StartsWith('C:', [System.StringComparison]::OrdinalIgnoreCase)) {
    throw 'Gate 3 requires TEMP on the fixed C: boundary.'
  }
  Assert-NoReparseChain -Target $tempRoot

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

  $sentinelPath = [System.IO.Path]::Combine($fullRoot, 'KINEMA_ROOT_IDENTITY.json')
  $sentinel = Get-Item -LiteralPath $sentinelPath -Force
  if ($sentinel.PSIsContainer -or $sentinel.Length -ne 174 -or (($sentinel.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) {
    throw 'The root sentinel does not match its approved file identity.'
  }
  $sentinelBytes = [System.IO.File]::ReadAllBytes($sentinelPath)
  $sentinelSha256 = [Convert]::ToHexString([System.Security.Cryptography.SHA256]::HashData($sentinelBytes)).ToLowerInvariant()
  if ($sentinelSha256 -cne $ExpectedRootIdentity) { throw 'The root sentinel hash does not match approval.' }

  $policies = @(
    [pscustomobject]@{ RelativePath = 'COSMIC_THRONES_CREATIVE_SOURCE_PACKAGE_v001/01_SCREENPLAYS'; ExpectedEntries = 1; ExpectedFiles = 1; Extension = '.md'; MaxFileBytes = 23KB; MaxTotalBytes = 23KB },
    [pscustomobject]@{ RelativePath = 'COSMIC_THRONES_CREATIVE_SOURCE_PACKAGE_v001/02_BIBLES'; ExpectedEntries = 5; ExpectedFiles = 5; Extension = '.md'; MaxFileBytes = 21KB; MaxTotalBytes = 77KB },
    [pscustomobject]@{ RelativePath = 'COSMIC_THRONES_CREATIVE_SOURCE_PACKAGE_v001/07_VISUAL_REFERENCE'; ExpectedEntries = 19; ExpectedFiles = 15; Extension = '.png'; MaxFileBytes = 375KB; MaxTotalBytes = 3193KB }
  )
  foreach ($policy in $policies) { Assert-PrefixMetadataPolicy -Root $fullRoot -Policy $policy }

  $nodePath = (Get-Command node.exe -ErrorAction Stop).Source
  $tsxCli = Join-Path $repoRoot 'node_modules\tsx\dist\cli.mjs'
  $runner = Join-Path $repoRoot 'scripts\kinema\real-root-read-only-pilot.ts'
  if (-not (Test-Path -LiteralPath $tsxCli -PathType Leaf) -or -not (Test-Path -LiteralPath $runner -PathType Leaf)) {
    throw 'The reviewed Gate 3 runner is unavailable.'
  }

  $start = [System.Diagnostics.ProcessStartInfo]::new()
  $start.FileName = $nodePath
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
  $stdout = $stdoutTask.GetAwaiter().GetResult()
  $stderr = $stderrTask.GetAwaiter().GetResult()
  if ([System.Text.Encoding]::UTF8.GetByteCount($stdout) -gt 32768 -or [System.Text.Encoding]::UTF8.GetByteCount($stderr) -gt 4096) {
    throw 'The Gate 3 runner exceeded its output cap.'
  }
  $summary = $stdout | ConvertFrom-Json
  if ($summary.schemaVersion -ne 1 -or $summary.pilot -cne 'kinema-real-root-read-only-v1') {
    throw 'The Gate 3 runner returned an invalid summary.'
  }
  [Console]::Out.Write($stdout)
  if ($process.ExitCode -ne 0 -or $summary.result -cne 'passed') { exit 1 }
  exit 0
} catch {
  [Console]::Error.WriteLine('KINEMA Gate 3B pilot stopped fail-closed.')
  exit 1
}
