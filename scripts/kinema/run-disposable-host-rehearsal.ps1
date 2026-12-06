[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [switch] $ConfirmDisposableRehearsal
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not $ConfirmDisposableRehearsal) {
  throw 'Explicit -ConfirmDisposableRehearsal is required.'
}
if ($PSVersionTable.PSVersion.Major -lt 7) {
  throw 'PowerShell 7 or later is required for the in-memory disposable TLS certificate.'
}
if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
  throw 'The live disposable KINEMA rehearsal is Windows-only.'
}

function Assert-NoReparseComponent {
  param([Parameter(Mandatory = $true)][string] $LiteralPath)

  $resolved = [System.IO.Path]::GetFullPath($LiteralPath)
  $root = [System.IO.Path]::GetPathRoot($resolved)
  $current = $root
  $remainder = $resolved.Substring($root.Length)
  foreach ($component in $remainder.Split([System.IO.Path]::DirectorySeparatorChar, [System.StringSplitOptions]::RemoveEmptyEntries)) {
    $current = [System.IO.Path]::Combine($current, $component)
    $item = Get-Item -LiteralPath $current -Force
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw 'The disposable rehearsal path contains a symlink, junction, or reparse boundary.'
    }
  }
  return $resolved
}

function Assert-DisposableDeletionTarget {
  param(
    [Parameter(Mandatory = $true)][string] $Target,
    [Parameter(Mandatory = $true)][string] $TempRoot
  )

  $fullTarget = [System.IO.Path]::GetFullPath($Target).TrimEnd([System.IO.Path]::DirectorySeparatorChar)
  $fullTemp = [System.IO.Path]::GetFullPath($TempRoot).TrimEnd([System.IO.Path]::DirectorySeparatorChar)
  if ([System.IO.Path]::GetDirectoryName($fullTarget) -ne $fullTemp) {
    throw 'Refusing cleanup outside the resolved temporary root.'
  }
  if ([System.IO.Path]::GetFileName($fullTarget) -notmatch '^kinema-rehearsal-[0-9a-f-]{36}$') {
    throw 'Refusing cleanup of a non-rehearsal directory.'
  }
  if ([System.IO.Path]::GetPathRoot($fullTarget).StartsWith('E:', [System.StringComparison]::OrdinalIgnoreCase)) {
    throw 'Refusing any rehearsal cleanup on E:\.'
  }
}

function Write-Utf8NoBom {
  param(
    [Parameter(Mandatory = $true)][string] $LiteralPath,
    [Parameter(Mandatory = $true)][string] $Text
  )
  [System.IO.File]::WriteAllText($LiteralPath, $Text, [System.Text.UTF8Encoding]::new($false))
}

$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$runner = Join-Path $PSScriptRoot 'disposable-host-rehearsal.ts'
$tsx = Join-Path $repoRoot 'node_modules\.bin\tsx.cmd'
if (-not (Test-Path -LiteralPath $runner -PathType Leaf)) { throw 'KINEMA rehearsal runner is missing.' }
if (-not (Test-Path -LiteralPath $tsx -PathType Leaf)) { throw 'Local tsx is missing; run the reviewed lockfile install first.' }

$tempRoot = Assert-NoReparseComponent ([System.IO.Path]::GetTempPath())
if ([System.IO.Path]::GetPathRoot($tempRoot).StartsWith('E:', [System.StringComparison]::OrdinalIgnoreCase)) {
  throw 'KINEMA rehearsal refuses a TEMP directory on E:\.'
}

$runId = [System.Guid]::NewGuid().ToString('D')
$runRoot = Join-Path $tempRoot "kinema-rehearsal-$runId"
$fixtureRoot = Join-Path $runRoot 'root'
$tlsRoot = Join-Path $runRoot 'tls'
$escapeRoot = Join-Path $runRoot 'escape-target'
$pfxPath = Join-Path $tlsRoot 'loopback.pfx'
$caPath = Join-Path $tlsRoot 'loopback-ca.pem'

$sharedHandle = $null
$lockedHandle = $null
$fixtureOriginalSddl = $null
$certificate = $null
$rsa = $null
$runnerExit = 1
$pfxPassword = $null

try {
  New-Item -ItemType Directory -Path $runRoot | Out-Null
  Assert-NoReparseComponent $runRoot | Out-Null
  New-Item -ItemType Directory -Path $fixtureRoot, $tlsRoot, $escapeRoot | Out-Null

  foreach ($directory in @(
    'pilot',
    'jobs\completed',
    'reports\shots\Sc1-01',
    'output\previews'
  )) {
    New-Item -ItemType Directory -Path (Join-Path $fixtureRoot $directory) | Out-Null
  }
  Write-Utf8NoBom (Join-Path $fixtureRoot 'KINEMA_ROOT_IDENTITY.json') (([ordered]@{
    schemaVersion = 1
    bridgeId = 'kinema-local-v1'
    workspaceKey = 'cosmic-core'
    rootNonce = ([Convert]::ToHexString([System.Security.Cryptography.RandomNumberGenerator]::GetBytes(16))).ToLowerInvariant()
  } | ConvertTo-Json -Compress) + "`n")
  Write-Utf8NoBom (Join-Path $fixtureRoot 'pilot\shared.md') "shared-read-fixture`n"
  Write-Utf8NoBom (Join-Path $fixtureRoot 'pilot\locked.md') "exclusive-lock-fixture`n"
  Write-Utf8NoBom (Join-Path $fixtureRoot 'jobs\completed\KC-S01E01-Sc1-01.json') "{`"contractVersion`":1,`"shotId`":`"KC-S01E01-Sc1-01`"}`n"
  Write-Utf8NoBom (Join-Path $fixtureRoot 'reports\shots\Sc1-01\SC1_01_BUILD.json') "{`"status`":`"complete`",`"frames`":24}`n"
  Write-Utf8NoBom (Join-Path $fixtureRoot 'output\previews\Sc1-01.txt') "synthetic-preview-evidence`n"
  Write-Utf8NoBom (Join-Path $escapeRoot 'escape.md') "must-never-be-read-through-junction`n"
  New-Item -ItemType Junction -Path (Join-Path $fixtureRoot 'pilot\junction') -Target $escapeRoot | Out-Null

  $rsa = [System.Security.Cryptography.RSA]::Create(2048)
  $request = [System.Security.Cryptography.X509Certificates.CertificateRequest]::new(
    'CN=localhost',
    $rsa,
    [System.Security.Cryptography.HashAlgorithmName]::SHA256,
    [System.Security.Cryptography.RSASignaturePadding]::Pkcs1
  )
  $san = [System.Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
  $san.AddDnsName('localhost')
  $san.AddIpAddress([System.Net.IPAddress]::Parse('127.0.0.1'))
  $request.CertificateExtensions.Add($san.Build())
  $certificate = $request.CreateSelfSigned([System.DateTimeOffset]::UtcNow.AddMinutes(-1), [System.DateTimeOffset]::UtcNow.AddHours(1))
  $pfxPassword = [Convert]::ToBase64String([System.Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
  [System.IO.File]::WriteAllBytes(
    $pfxPath,
    $certificate.Export([System.Security.Cryptography.X509Certificates.X509ContentType]::Pfx, $pfxPassword)
  )
  $certificateBase64 = [Convert]::ToBase64String(
    $certificate.RawData,
    [System.Base64FormattingOptions]::InsertLineBreaks
  )
  Write-Utf8NoBom $caPath "-----BEGIN CERTIFICATE-----`n$certificateBase64`n-----END CERTIFICATE-----`n"

  $fixtureAcl = Get-Acl -LiteralPath $fixtureRoot
  $fixtureOriginalSddl = $fixtureAcl.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::All)
  $currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
  $denyRights = [System.Security.AccessControl.FileSystemRights]::WriteData `
    -bor [System.Security.AccessControl.FileSystemRights]::AppendData `
    -bor [System.Security.AccessControl.FileSystemRights]::CreateFiles `
    -bor [System.Security.AccessControl.FileSystemRights]::CreateDirectories `
    -bor [System.Security.AccessControl.FileSystemRights]::Delete `
    -bor [System.Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles `
    -bor [System.Security.AccessControl.FileSystemRights]::WriteAttributes `
    -bor [System.Security.AccessControl.FileSystemRights]::WriteExtendedAttributes
  $denyRule = [System.Security.AccessControl.FileSystemAccessRule]::new(
    $currentSid,
    $denyRights,
    [System.Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit',
    [System.Security.AccessControl.PropagationFlags]::None,
    [System.Security.AccessControl.AccessControlType]::Deny
  )
  [void] $fixtureAcl.AddAccessRule($denyRule)
  Set-Acl -LiteralPath $fixtureRoot -AclObject $fixtureAcl

  $sharedHandle = [System.IO.File]::Open(
    (Join-Path $fixtureRoot 'pilot\shared.md'),
    [System.IO.FileMode]::Open,
    [System.IO.FileAccess]::Read,
    [System.IO.FileShare]::Read
  )
  $lockedHandle = [System.IO.File]::Open(
    (Join-Path $fixtureRoot 'pilot\locked.md'),
    [System.IO.FileMode]::Open,
    [System.IO.FileAccess]::Read,
    [System.IO.FileShare]::None
  )

  $env:KINEMA_REHEARSAL_PFX_PASSWORD = $pfxPassword
  & $tsx $runner `
    --confirm-disposable-rehearsal `
    --root $runRoot `
    --pfx $pfxPath `
    --ca $caPath
  $runnerExit = $LASTEXITCODE
} finally {
  $cleanupErrors = [System.Collections.Generic.List[string]]::new()
  try { Remove-Item Env:\KINEMA_REHEARSAL_PFX_PASSWORD -ErrorAction SilentlyContinue } catch { $cleanupErrors.Add('environment cleanup failed') }
  try { if ($lockedHandle) { $lockedHandle.Dispose() } } catch { $cleanupErrors.Add('locked handle cleanup failed') }
  try { if ($sharedHandle) { $sharedHandle.Dispose() } } catch { $cleanupErrors.Add('shared handle cleanup failed') }
  try {
    if ($fixtureOriginalSddl -and (Test-Path -LiteralPath $fixtureRoot)) {
      $restoreAcl = [System.Security.AccessControl.DirectorySecurity]::new()
      $restoreAcl.SetSecurityDescriptorSddlForm($fixtureOriginalSddl)
      Set-Acl -LiteralPath $fixtureRoot -AclObject $restoreAcl
    }
  } catch {
    $cleanupErrors.Add('ACL restore failed')
    try { & icacls.exe $fixtureRoot /reset /T /C | Out-Null } catch { $cleanupErrors.Add('ACL reset fallback failed') }
  }
  try { if ($certificate) { $certificate.Dispose() } } catch { $cleanupErrors.Add('certificate cleanup failed') }
  try { if ($rsa) { $rsa.Dispose() } } catch { $cleanupErrors.Add('RSA cleanup failed') }
  $pfxPassword = $null

  try {
    if (Test-Path -LiteralPath $runRoot) {
      Assert-DisposableDeletionTarget -Target $runRoot -TempRoot $tempRoot
      $runItem = Get-Item -LiteralPath $runRoot -Force
      if (($runItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw 'Refusing cleanup because the rehearsal root became a reparse point.'
      }
      Remove-Item -LiteralPath $runRoot -Recurse -Force
    }
  } catch { $cleanupErrors.Add('disposable directory cleanup failed') }
  if ($cleanupErrors.Count -gt 0) { throw "KINEMA rehearsal teardown incomplete: $($cleanupErrors -join ', ')." }
}

if ($runnerExit -ne 0) { exit $runnerExit }
