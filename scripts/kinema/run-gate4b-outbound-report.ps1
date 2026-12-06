[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][switch] $ConfirmGate4BOutboundReport,
  [Parameter(Mandatory = $true)][string] $RootPath,
  [Parameter(Mandatory = $true)][string] $ExpectedRootPathSha256,
  [Parameter(Mandatory = $true)][string] $ExpectedRootIdentity,
  [Parameter(Mandatory = $true)][string] $Endpoint,
  [Parameter(Mandatory = $true)][string] $HostInstanceId,
  [Parameter(Mandatory = $true)][string] $InstalledContractSha256
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not $ConfirmGate4BOutboundReport) { throw 'Explicit Gate 4B outbound-report confirmation is required.' }
if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) { throw 'Gate 4B outbound reporting is Windows-only.' }
if (-not [System.IO.Path]::IsPathFullyQualified($RootPath)) { throw 'Gate 4B root must be an absolute local path.' }
if ($Endpoint -notmatch '^https://') { throw 'Gate 4B Hub endpoint must use HTTPS.' }
if ([string]::IsNullOrEmpty($env:KINEMA_BRIDGE_CREDENTIAL)) { throw 'The dedicated KINEMA credential environment input is unavailable.' }

$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
$runner = Join-Path $PSScriptRoot 'gate4b-outbound-report.ts'
$tsx = Join-Path $repoRoot 'node_modules\.bin\tsx.cmd'
if (-not (Test-Path -LiteralPath $runner -PathType Leaf)) { throw 'Gate 4B runner is missing.' }
if (-not (Test-Path -LiteralPath $tsx -PathType Leaf)) { throw 'Local tsx is missing; install the reviewed lockfile first.' }

& $tsx $runner `
  --confirm-gate-4b-outbound-report `
  --root $RootPath `
  --expected-root-path-sha256 $ExpectedRootPathSha256 `
  --expected-root-identity $ExpectedRootIdentity `
  --endpoint $Endpoint `
  --host-instance-id $HostInstanceId `
  --installed-contract-sha256 $InstalledContractSha256
exit $LASTEXITCODE
