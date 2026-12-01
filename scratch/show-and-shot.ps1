# Force-show the hidden main window of NEXTBOT (by PID) then capture it.
# Pure ASCII only. Usage: powershell -File show-and-shot.ps1 -Pid 1234 -Out shot.png
param(
  [int] $TargetPid,
  [string] $Out
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

Add-Type @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class WShow {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lp);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr h, StringBuilder sb, int n);
  public static IntPtr Found = IntPtr.Zero;
  public static bool Cb(IntPtr h, IntPtr lp) {
    uint pid; GetWindowThreadProcessId(h, out pid);
    StringBuilder c = new StringBuilder(256);
    GetClassName(h, c, 256);
    if (pid == WShow.Pid && c.ToString() == "FLUTTER_RUNNER_WIN32_WINDOW") { Found = h; }
    return true;
  }
  public static uint Pid;
  public static void Run() { EnumWindows(Cb, IntPtr.Zero); }
}
"@
[WShow]::Pid = [uint32]$TargetPid
[WShow]::Run()
if ([WShow]::Found -eq [IntPtr]::Zero) { Write-Error "no FLUTTER_RUNNER_WIN32_WINDOW for pid $TargetPid"; exit 1 }

[WShow]::ShowWindow([WShow]::Found, 9) | Out-Null   # SW_RESTORE
Start-Sleep -Milliseconds 1500

$r = New-Object System.Drawing.Rectangle
# GetWindowRect via existing capture logic: reuse simple P/Invoke
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class WCap2 {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
}
"@
$rect = New-Object WCap2+RECT
[WCap2]::GetWindowRect([WShow]::Found, [ref]$rect) | Out-Null
$w = $rect.R - $rect.L; $h = $rect.B - $rect.T
$bmp = New-Object System.Drawing.Bitmap($w, $h)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $g.GetHdc()
[WCap2]::PrintWindow([WShow]::Found, $hdc, 2) | Out-Null
$g.ReleaseHdc($hdc)
$g.Dispose()
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$bmp.Dispose()
Write-Host "saved: $Out (${w}x${h})"
