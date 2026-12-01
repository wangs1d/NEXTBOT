# Simulate how the launcher renders the adaptive icon: layer 108dp canvas,
# circular mask over the center 72dp (visible), N in foreground over black.
Add-Type -AssemblyName System.Drawing

function Draw-MaskedIcon([System.Drawing.Graphics]$g, [string]$fgPath, [int]$x, [int]$y, [int]$size, [string]$label, [System.Drawing.Font]$font, [System.Drawing.SolidBrush]$brush) {
  $fg = [System.Drawing.Bitmap]::FromFile($fgPath)
  # foreground canvas is 108dp; visible window is center 72dp -> crop factor 72/108 = 2/3
  $crop = [int][Math]::Round($fg.Width / 3.0)
  $srcRect = New-Object System.Drawing.Rectangle($crop, $crop, ($fg.Width - 2 * $crop), ($fg.Height - 2 * $crop))
  # black background
  $bgBrush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(7,7,7))
  $g.FillRectangle($bgBrush, $x, $y, $size, $size)
  $bgBrush.Dispose()
  # draw the visible 72dp window scaled to icon size
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.DrawImage($fg, (New-Object System.Drawing.Rectangle($x, $y, $size, $size)), $srcRect, [System.Drawing.GraphicsUnit]::Pixel)
  $fg.Dispose()
  $g.DrawString($label, $font, $brush, $x, ($y + $size + 6))
}

$root = "D:\ws-project\Private-Agent\client\flutter_app\android\app\src\main\res\mipmap-xxxhdpi"
$fgOriginal = "D:\ws-project\Private-Agent\scratch\icon_orig_fg.png"
$fgCurrent = Join-Path $root "ic_launcher_foreground.png"

$S = 300
$canvas = New-Object System.Drawing.Bitmap(($S * 2 + 30), ($S + 60))
$g = [System.Drawing.Graphics]::FromImage($canvas)
$g.Clear([System.Drawing.Color]::White)
$font = New-Object System.Drawing.Font("Arial", 13, [System.Drawing.FontStyle]::Bold)
$brush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(30,30,30))

Draw-MaskedIcon $g $fgOriginal 10 20 $S "ORIGINAL (N ~74dp) on desktop" $font $brush
Draw-MaskedIcon $g $fgCurrent ($S + 20) 20 $S "NOW (N ~49dp) on desktop" $font $brush

$out = "D:\ws-project\Private-Agent\scratch\icon_launcher_preview.png"
$canvas.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $canvas.Dispose(); $font.Dispose(); $brush.Dispose()
Write-Host "Saved: $out"
