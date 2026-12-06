[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string] $Target
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if ($PSVersionTable.PSVersion.Major -lt 7) {
  throw 'PowerShell 7 or later is required.'
}
if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
  throw 'The disposable lock holder is Windows-only.'
}
if (-not [System.IO.Path]::IsPathFullyQualified($Target)) {
  throw 'The lock target must be absolute.'
}

$tempRoot = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar)
if ([System.IO.Path]::GetPathRoot($tempRoot).StartsWith('E:', [System.StringComparison]::OrdinalIgnoreCase)) {
  throw 'The disposable lock holder refuses TEMP on E:\.'
}

$targetItem = Get-Item -LiteralPath $Target -Force
if ($targetItem.PSIsContainer -or (($targetItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)) {
  throw 'The lock target is not a direct regular file.'
}
$canonicalTarget = [System.IO.Path]::GetFullPath($targetItem.FullName)
$relativeTarget = [System.IO.Path]::GetRelativePath($tempRoot, $canonicalTarget).Replace('/', '\')
if ($relativeTarget -notmatch '^kinema-rehearsal-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}\\root\\pilot\\locked\.md$') {
  throw 'The lock target is outside the exact disposable rehearsal fixture.'
}

$current = [System.IO.Path]::GetPathRoot($canonicalTarget)
$remainder = $canonicalTarget.Substring($current.Length)
foreach ($component in $remainder.Split([System.IO.Path]::DirectorySeparatorChar, [System.StringSplitOptions]::RemoveEmptyEntries)) {
  $current = [System.IO.Path]::Combine($current, $component)
  $item = Get-Item -LiteralPath $current -Force
  if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw 'The lock target contains a reparse boundary.'
  }
}

$stream = $null
$hasher = $null
$rangeLocked = $false
try {
  $stream = [System.IO.File]::Open(
    $canonicalTarget,
    [System.IO.FileMode]::Open,
    [System.IO.FileAccess]::Read,
    [System.IO.FileShare]::Read
  )
  $hasher = [System.Security.Cryptography.SHA256]::Create()
  $hash = [Convert]::ToHexString($hasher.ComputeHash($stream)).ToLowerInvariant()
  $stream.Position = 0
  # The wrapper deliberately denies write access. Windows can downgrade a share-none read handle to
  # FILE_SHARE_READ when the caller lacks write permission, so use an exclusive byte-range lock instead.
  $stream.Lock(0, [long]::MaxValue)
  $rangeLocked = $true
  $encodedIdentity = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($canonicalTarget))
  [Console]::Out.WriteLine("LOCK_READY`t$encodedIdentity`t$hash")
  [Console]::Out.Flush()

  $command = [Console]::In.ReadLine()
  if ($command -cne 'RELEASE_LOCK') {
    throw 'The lock holder did not receive the exact release signal.'
  }
} finally {
  if ($rangeLocked -and $stream) { $stream.Unlock(0, [long]::MaxValue) }
  if ($hasher) { $hasher.Dispose() }
  if ($stream) { $stream.Dispose() }
}

[Console]::Out.WriteLine('LOCK_RELEASED')
[Console]::Out.Flush()
