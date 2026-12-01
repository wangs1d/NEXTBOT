# Compare original (0.62) vs current (0.56) launcher icons, legacy + adaptive foreground.
Add-Type -AssemblyName System.Drawing

$root = "D:\ws-project\Private-Agent\client\flutter_app\android\app\src\main\res\mipmap-xxxhdpi"
$origLegacy = "D:\ws-project\Private-Agent\scratch\icon_orig_legacy.png"
$origFg = "D:\ws-project\Private-Agent\scratch\icon_orig_fg.png"
$curLegacy = Join-Path $root "ic_launcher.png"
$curFg = Join-Path $root "ic_launcher_foreground.png"

# original versions already exported from git HEAD by bash into scratch/

function Get-WhiteRatio([string]$path) {
  $bmp = [System.Drawing.Bitmap]::FromFile($path)
  $minX = 99999; $maxX = -1
  for ($y = 0; $y -lt $bmp.Height; $y += 2) {
    for ($x = 0; $x -lt $bmp.Width; $x += 2) {
      $c = $bmp.GetPixel($x, $y)
      if ($c.A -gt 128 -and $c.R -gt 190 -and $c.G -gt 190 -and $c.B -gt 190) {
        if ($x -lt $minX) { $minX = $x }
        if ($x -gt $maxX) { $maxX = $x }
      }
    }
  }
  $w = $maxX - $minX + 1
  $bmp.Dispose()
  return [Math]::Round(100.0 * $w / 192, 1)
}

$o1 = Get-WhiteRatio $origLegacy
$c1 = Get-WhiteRatio $curLegacy
$o2 = Get-WhiteRatio $origFg
$c2 = Get-WhiteRatio $curFg
Write-Host ("legacy  white-width: original {0}%  ->  current {1}%" -f $o1, $c1)
Write-Host ("foreground white-width: original {0}%  ->  current {1}%" -f $o2, $c2)

# Build a side-by-side comparison: 2 rows x 2 cols, each cell 288px (192*1.5)
$cell = 288
$canvas = New-Object System.Drawing.Bitmap(($cell * 2 + 30), ($cell * 2 + 70))
$g = [System.Drawing.Graphics]::FromImage($canvas)
$g.Clear([System.Drawing.Color]::White)
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$font = New-Object System.Drawing.Font("Arial", 13, [System.Drawing.FontStyle]::Bold)
$brush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(30,30,30))

$g.DrawString("LEGACY (old devices)  original 0.62 -> now 0.56", $font, $brush, 10, 8)
$g.DrawString("original ~$o1%", $font, $brush, 10, 30)
$g.DrawString("current ~$c1%", $font, $brush, ($cell + 20), 30)
$g.DrawImage([System.Drawing.Bitmap]::FromFile($origLegacy), (New-Object System.Drawing.Rectangle(10, 55, $cell, $cell)))
$g.DrawImage([System.Drawing.Bitmap]::FromFile($curLegacy), (New-Object System.Drawing.Rectangle(($cell + 20), 55, $cell, $cell)))

$y2 = $cell + 75
$g.DrawString("ADAPTIVE foreground (Android 8+)  original 0.60 -> now 0.54", $font, $brush, 10, $y2)
$g.DrawString("original ~$o2%", $font, $brush, 10, ($y2 + 22))
$g.DrawString("current ~$c2%", $font, $brush, ($cell + 20), ($y2 + 22))
$g.DrawImage([System.Drawing.Bitmap]::FromFile($origFg), (New-Object System.Drawing.Rectangle(10, ($y2 + 47), $cell, $cell)))
$g.DrawImage([System.Drawing.Bitmap]::FromFile($curFg), (New-Object System.Drawing.Rectangle(($cell + 20), ($y2 + 47), $cell, $cell)))

$out = "D:\ws-project\Private-Agent\scratch\icon_shrink_compare.png"
$canvas.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $canvas.Dispose(); $font.Dispose(); $brush.Dispose()
Write-Host "Saved: $out"
