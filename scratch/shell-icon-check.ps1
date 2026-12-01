# Ask the Windows shell which icon it currently renders for a .lnk, save as PNG.
# Usage: powershell -File shell-icon-check.ps1 -Lnk <path.lnk> -Out <path.png>
param(
  [string] $Lnk,
  [string] $Out
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

Add-Type @"
using System;
using System.Runtime.InteropServices;
public class ShellIcon {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct SHFILEINFOW {
    public IntPtr hIcon;
    public int iIcon;
    public uint dwAttributes;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szDisplayName;
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  public static extern IntPtr SHGetFileInfo(string pszPath, uint dwFileAttributes, ref SHFILEINFOW psfi, uint cbFileInfo, uint uFlags);
  [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr hIcon);
}
"@
# SHGFI_ICON = 0x000000100, SHGFI_LARGEICON = 0x000000000
$info = New-Object ShellIcon+SHFILEINFOW
$cb = [System.Runtime.InteropServices.Marshal]::SizeOf([type][ShellIcon+SHFILEINFOW])
$ok = [ShellIcon]::SHGetFileInfo($Lnk, 0, [ref]$info, [uint32]$cb, 0x100)
if ($ok -eq [IntPtr]::Zero -or $info.hIcon -eq [IntPtr]::Zero) { Write-Error "SHGetFileInfo failed for $Lnk"; exit 1 }

$icon = [System.Drawing.Icon]::FromHandle($info.hIcon)
$bmp = $icon.ToBitmap()
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
$icon.Dispose()
[ShellIcon]::DestroyIcon($info.hIcon) | Out-Null
Write-Host "saved: $Out ($($icon.Width)x$($icon.Height))"
