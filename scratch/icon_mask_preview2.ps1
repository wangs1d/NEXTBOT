# Accurate adaptive-icon desktop simulation:
# Launcher shows the center 72dp of the 108dp layer, scaled up to fill the icon.
# So: take center 72dp (=2/3 of canvas), scale to display size.
Add-Type -AssemblyName System.Drawing

function Draw-DesktopIcon([System.Drawing.Graphics]$g, [string]$fgPath, [int]$x, [int]$y, [int]$size, [string]$label, [System.Drawing.Font]$font, [System.Drawing.SolidBrush]$brush) {
  $fg = [System.Drawing.Bitmap]::FromFile($fgPath)
  # center 72dp window = middle 2/3 of the 108dp canvas
  $m = [int][Math]::Round($fg.Width / 6.0)   # 1/6 margin each side
  $srcRect = New-Object System.Drawing.Rectangle($m, $m, ($fg.Width - 2 * $m), ($fg.Height - 2 * $m))
  $bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(7,7,7))
  $g.FillRectangle($bgBrush, $x, $y, $size, $size)
  $bgBrush.Dispose()
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.DrawImage($fg, (New-Object System.Drawing.Rectangle($x, $y, $size, $size)), $srcRect, [System.Drawing.GraphicsUnit]::Pixel)
  $fg.Dispose()
  $g.DrawString($label, $font, $brush, $x, ($y + $size + 8))
}

$root = "D:\ws-project\Private-Agent\client\flutter_app\android\app\src\main\res\mipmap-xxxhdpi"
$fgOriginal = "D:\ws-project\Private-Agent\scratch\icon_orig_fg.png"
$fgCurrent = Join-Path $root "ic_launcher_foreground.png"

$S = 320
$canvas = New-Object System.Drawing.Bitmap(($S * 2 + 30), ($S + 60))
$g = [System.Drawing.Graphics]::FromImage($canvas)
$g.Clear([System.Drawing.Color]::White)
$font = New-Object System.Drawing.Font("Arial", 13, [System.Drawing.FontStyle]::Bold)
$brush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(30,30,30))

Draw-DesktopIcon $g $fgOriginal 10 20 $S "ORIGINAL (N ~74dp) - desktop" $font $brush
Draw-DesktopIcon $g $fgCurrent ($S + 20) 20 $S "NOW (N ~49dp) - desktop" $font $brush

$out = "D:\ws-project\Private-Agent\scratch\icon_launcher_preview2.png"
$canvas.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $canvas.Dispose(); $font.Dispose(); $brush.Dispose()
Write-Host "Saved: $out"
