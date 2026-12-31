$ErrorActionPreference = 'Continue'
$win = 'E:\ws-project\NextBot\client\flutter_app\windows'
$bak = 'E:\ws-project\NextBot\client\flutter_app\windows.__apkbuild'
$log = 'E:\ws-project\NextBot\.tmp_test\apk-build-030.log'
[System.IO.File]::AppendAllText($log, "=== retry without windows symlinks $(Get-Date -Format 'HH:mm:ss') ===`n")
try {
  if (Test-Path -LiteralPath $win) { [System.IO.Directory]::Move($win, $bak) }
  Set-Location 'E:\ws-project\NextBot\client\flutter_app'
  & .\build_apk.ps1 *>> $log
  "EXIT=$LASTEXITCODE" | Out-File -LiteralPath $log -Append -Encoding UTF8
} catch {
  "ERROR: $_" | Out-File -LiteralPath $log -Append -Encoding UTF8
} finally {
  if (-not (Test-Path -LiteralPath $win) -and (Test-Path -LiteralPath $bak)) {
    try { [System.IO.Directory]::Move($bak, $win); "RESTORED_WINDOWS" | Out-File -LiteralPath $log -Append -Encoding UTF8 }
    catch { "RESTORE_FAILED: $_" | Out-File -LiteralPath $log -Append -Encoding UTF8 }
  }
}
