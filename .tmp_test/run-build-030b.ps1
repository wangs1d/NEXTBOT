$ErrorActionPreference = 'Continue'
$log = 'E:\ws-project\NextBot\.tmp_test\apk-build-030.log'
[System.IO.File]::AppendAllText($log, "=== disable windows-desktop then build $(Get-Date -Format 'HH:mm:ss') ===`n")
try {
  & flutter config --no-enable-windows-desktop *>> $log
  Set-Location 'E:\ws-project\NextBot\client\flutter_app'
  & .\build_apk.ps1 *>> $log
  "EXIT=$LASTEXITCODE" | Out-File -LiteralPath $log -Append -Encoding UTF8
} catch {
  "ERROR: $_" | Out-File -LiteralPath $log -Append -Encoding UTF8
} finally {
  & flutter config --enable-windows-desktop *>> $log
  "WINDOWS_DESKTOP_REENABLED" | Out-File -LiteralPath $log -Append -Encoding UTF8
}
