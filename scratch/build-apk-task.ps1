$ErrorActionPreference = 'Continue'
$log = 'E:\ws-project\NextBot\scratch\build-task.log'
"=== start $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') ===" | Out-File -LiteralPath $log -Encoding UTF8
"flutter: $((Get-Command flutter -ErrorAction SilentlyContinue).Source)" | Out-File -LiteralPath $log -Append -Encoding UTF8
"java: $((Get-Command java -ErrorAction SilentlyContinue).Source)" | Out-File -LiteralPath $log -Append -Encoding UTF8
"ANDROID_HOME: $env:ANDROID_HOME" | Out-File -LiteralPath $log -Append -Encoding UTF8
Set-Location 'E:\ws-project\NextBot\client\flutter_app'
& .\build_apk.ps1 *>> $log
"=== exit $LASTEXITCODE $(Get-Date -Format 'HH:mm:ss') ===" | Out-File -LiteralPath $log -Append -Encoding UTF8