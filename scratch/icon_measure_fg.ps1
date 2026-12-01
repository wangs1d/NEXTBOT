# Get-NWhiteBBox the white N bbox in the adaptive foreground PNG in dp units.
# xxxhdpi foreground canvas = 432px = 108dp => 4px per dp.
Add-Type -AssemblyName System.Drawing

function Get-NWhiteBBox([string]$path, [string]$label) {
  $bmp = [System.Drawing.Bitmap]::FromFile($path)
  $step = 1
  $minX = 99999; $minY = 99999; $maxX = -1; $maxY = -1
  for ($y = 0; $y -lt $bmp.Height; $y += $step) {
    for ($x = 0; $x -lt $bmp.Width; $x += $step) {
      $c = $bmp.GetPixel($x, $y)
      if ($c.A -gt 128 -and $c.R -gt 190 -and $c.G -gt 190 -and $c.B -gt 190) {
        if ($x -lt $minX) { $minX = $x }
        if ($x -gt $maxX) { $maxX = $x }
        if ($y -lt $minY) { $minY = $y }
        if ($y -gt $maxY) { $maxY = $y }
      }
    }
  }
  $w = $maxX - $minX + 1
  $h = $maxY - $minY + 1
  $dpPerPx = 108.0 / $bmp.Width
  $wdp = [Math]::Round($w * $dpPerPx, 1)
  $hdp = [Math]::Round($h * $dpPerPx, 1)
  Write-Host ("{0,-24} canvas={1}px bbox={2},{3} {4}x{5}px = {6}x{7}dp" -f $label, $bmp.Width, $minX, $minY, $w, $h, $wdp, $hdp)
  $bmp.Dispose()
}

$root = "D:\ws-project\Private-Agent\client\flutter_app\android\app\src\main\res\mipmap-xxxhdpi"
Get-NWhiteBBox "D:\ws-project\Private-Agent\scratch\icon_orig_fg.png" "ORIGINAL fg (0.60)"
Get-NWhiteBBox (Join-Path $root "ic_launcher_foreground.png") "CURRENT fg (0.54)"
