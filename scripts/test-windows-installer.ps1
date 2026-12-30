# Use only on a fresh GitHub-hosted Windows VM. Never update an existing install.
param(
  [Parameter(Mandatory = $true)][ValidateSet('nsis', 'msi')][string]$Format,
  [Parameter(Mandatory = $true)][string]$Bundle
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
if (-not $IsWindows -or $env:GITHUB_ACTIONS -ne 'true' -or $env:ER_RUNNER_KIND -ne 'github-hosted') {
  throw 'Installer lifecycle tests require a disposable GitHub-hosted Windows runner.'
}
$keys = @(
  'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
)
function Get-EchoRelayInstall {
  Get-ItemProperty -Path $keys -Name DisplayName -ErrorAction SilentlyContinue |
    Where-Object { $_.DisplayName -eq 'EchoRelay' }
}
function Invoke-Installer([string]$File, [string]$Arguments) {
  $proc = Start-Process -FilePath $File -ArgumentList $Arguments -PassThru -Wait
  if ($proc.ExitCode -ne 0) { throw "$File exited with $($proc.ExitCode)" }
}
if ((Get-EchoRelayInstall) -or (Test-Path "$env:LOCALAPPDATA\EchoRelay") -or
    (Test-Path "$env:ProgramFiles\EchoRelay") -or (Get-Process -Name 'echo-relay-desktop' -ErrorAction SilentlyContinue)) {
  throw 'EchoRelay is already installed or running'
}
$extension = if ($Format -eq 'nsis') { '.exe' } else { '.msi' }
$files = @(Get-ChildItem -LiteralPath $Bundle -File | Where-Object Extension -eq $extension)
if ($files.Count -ne 1) { throw "Expected one $extension file" }
$installer = $files[0].FullName
$root = Join-Path $env:RUNNER_TEMP "安装 EchoRelay $Format"
if (Test-Path -LiteralPath $root) { throw 'Test target exists' }
$msiLog = Join-Path $env:RUNNER_TEMP 'install.log'
Write-Host ([Environment]::OSVersion.VersionString)
Write-Host "SHA256 $((Get-FileHash -LiteralPath $installer).Hash) $($files[0].Name)"
Write-Host "Installer Authenticode: $((Get-AuthenticodeSignature -LiteralPath $installer).Status)"
try {
  if ($Format -eq 'nsis') {
    # NSIS parses everything after /D= as a literal path, including spaces.
    Invoke-Installer $installer "/S /D=$root"
  } else {
    $arguments = '/i "{0}" /qn /norestart INSTALLDIR="{1}" /l*v "{2}"' -f $installer,$root,$msiLog
    Invoke-Installer 'msiexec.exe' $arguments
  }
  if (-not (Test-Path -LiteralPath $root)) {
    throw "Missing installation directory $root"
  }
  $apps = @(Get-ChildItem -LiteralPath $root -File | Where-Object Name -In @('EchoRelay.exe', 'echo-relay-desktop.exe'))
  if ($apps.Count -ne 1) {
    Get-ChildItem -LiteralPath $root | Select-Object Name,Length
    throw 'Missing installed EchoRelay executable'
  }
  $binary = $apps[0].FullName
  Write-Host "Application Authenticode: $((Get-AuthenticodeSignature -LiteralPath $binary).Status)"
  $version = (Get-Content -Raw -LiteralPath 'package.json' | ConvertFrom-Json).version
  if ($apps[0].VersionInfo.ProductVersion -notin @($version, "$version.0")) {
    throw "Unexpected installed version $($apps[0].VersionInfo.ProductVersion), expected $version"
  }
  if (-not (Get-EchoRelayInstall)) { throw 'Missing installed product registration' }
  Write-Host "PASS $Format silent install, version $version, registered product"
  node scripts/test-installed-desktop.mjs $binary
  if ($LASTEXITCODE -ne 0) { throw "Installed $Format app failed its smoke test" }
} catch {
  if (Test-Path -LiteralPath $msiLog) {
    Select-String -LiteralPath $msiLog -Pattern 'Return value 3|error [0-9]+|Installation success or error status' | Select-Object -Last 12
  }
  throw
} finally {
  if ($Format -eq 'msi' -and (Get-EchoRelayInstall)) {
    Invoke-Installer 'msiexec.exe' ('/x "{0}" /qn /norestart' -f $installer)
  } elseif ($Format -eq 'nsis' -and (Test-Path -LiteralPath "$root\uninstall.exe")) {
    Invoke-Installer "$root\uninstall.exe" '/S'
  }
}
$components = @($binary, "$root\echorelay-node.exe", "$root\uninstall.exe")
foreach ($resources in @($root, "$root\resources")) {
  $components += @("$resources\server\server.mjs", "$resources\wecom\wecom-bridge.mjs", "$resources\wecom\wecom-uia.exe")
}
$limit = (Get-Date).AddSeconds(30)
do {
  $leftovers = @($components | Where-Object { Test-Path -LiteralPath $_ })
  $remaining = $leftovers.Count -gt 0 -or (Get-EchoRelayInstall)
  if (-not $remaining) { break }
  Start-Sleep -Milliseconds 400
} while ((Get-Date) -lt $limit)
if ($remaining) { throw "$Format left installed components or product registration: $leftovers" }
Write-Host "PASS $Format uninstall, application, runtime, bridge and registration removed"
