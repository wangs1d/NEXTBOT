# Build NextBot HarmonyOS companion HAP; optionally sign it with Huawei-issued certs.
#
# Usage (unsigned build):
#   .\build-hap.ps1
# Usage (signed build; requires AGC app cert + signed profile p7b + keystore p12):
#   .\build-hap.ps1 -P12 .\keys\app.p12 -P12Password *** -KeyAlias "debugKey" `
#       -Cer .\keys\app.cer -Profile .\keys\app.p7b
#
# NOTE: HarmonyOS NEXT retail phones only accept packages signed with a Huawei-issued
# certificate/profile. Self-signed or OpenHarmony test certs will fail to install.
param(
  [ValidateSet("debug", "release")]
  [string]$BuildMode = "release",
  [string]$SdkHome = "D:\command-line-tools\sdk",
  [string]$Hvigor = "D:\command-line-tools\bin\hvigorw.bat",
  [string]$P12 = "",
  [string]$P12Password = "",
  [string]$KeyAlias = "",
  [string]$KeyPassword = "",
  [string]$Cer = "",
  [string]$Profile = "",
  [string]$OutFile = ""
)

$ErrorActionPreference = "Continue"
$proj = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $proj
$env:DEVECO_SDK_HOME = $SdkHome

Write-Host "==> hvigor assembleHap ($BuildMode)"
& $Hvigor assembleHap --mode module -p module=entry@default -p product=default -p buildMode=$BuildMode --no-daemon
if ($LASTEXITCODE -ne 0) {
  Write-Host "hvigor exited with $LASTEXITCODE"
}

$unsigned = Join-Path $proj "entry\build\default\outputs\default\entry-default-unsigned.hap"
if (-not (Test-Path $unsigned)) {
  Write-Host "ERROR: unsigned HAP not found: $unsigned"
  exit 1
}
Write-Host "Unsigned HAP: $unsigned ($((Get-Item $unsigned).Length) bytes)"

$wantSign = ($P12 -ne "" -or $Cer -ne "" -or $Profile -ne "")
if (-not $wantSign) {
  Write-Host "No signing params supplied -> unsigned HAP only."
  Write-Host "Provide -P12/-P12Password/-KeyAlias/-Cer/-Profile to sign with Huawei-issued certs."
  exit 0
}

if ($P12 -eq "" -or $Cer -eq "" -or $Profile -eq "" -or $KeyAlias -eq "") {
  Write-Host "ERROR: signing requires -P12, -P12Password, -KeyAlias, -Cer, -Profile."
  exit 1
}
if ($KeyPassword -eq "") { $KeyPassword = $P12Password }
if ($OutFile -eq "") {
  $OutFile = Join-Path $proj "entry\build\default\outputs\default\entry-default-signed.hap"
}

$signTool = Join-Path $SdkHome "openharmony\toolchains\lib\hap-sign-tool.jar"
if (-not (Test-Path $signTool)) {
  Write-Host "ERROR: hap-sign-tool not found: $signTool"
  exit 1
}

Write-Host "==> signing -> $OutFile"
& java -jar $signTool sign-app -mode localSign -keyAlias $KeyAlias -keyPwd $KeyPassword `
  -appCertFile $Cer -profileFile $Profile -profileSigned 1 -inFile $unsigned `
  -signAlg SHA256withECDSA -keystoreFile $P12 -keystorePwd $P12Password `
  -outFile $OutFile -compatibleVersion 12
if ($LASTEXITCODE -ne 0) {
  Write-Host "ERROR: sign-app failed with $LASTEXITCODE"
  exit 1
}
Write-Host "Signed HAP: $OutFile ($((Get-Item $OutFile).Length) bytes)"
