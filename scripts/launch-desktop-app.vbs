' Nextbot desktop shortcut entry: runs launch-desktop-app.ps1 hidden (no console flash).
' Keep this file pure ASCII: wscript decodes .vbs as ANSI/GBK and UTF-8 Chinese comments
' can swallow the newline and break parsing (same iron rule as build .ps1 scripts).
' Repo root derived from this script's location (scripts\..) so the repo can live
' anywhere (it used to be hardcoded to E:\ws-project\NextBot and broke on rename).
Set fso = CreateObject("Scripting.FileSystemObject")
root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
Set sh = CreateObject("WScript.Shell")
sh.CurrentDirectory = root
sh.Run "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & root & "\scripts\launch-desktop-app.ps1""", 0, False
