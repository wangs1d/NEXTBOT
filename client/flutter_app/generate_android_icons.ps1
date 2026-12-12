# Regenerate Android launcher icons from the desktop app icon.
# Source of truth: windows\runner\resources\app_icon.ico (256x256 PNG frame).
#
# 2026-12-12: app icon switched from the old "N + lightning" mark to the
# symmetric glowing trident (Ws.png). The old erosion trick below existed only
# because the lightning slash skewed the "N" bbox; for a symmetric glyph it
# would push the mark off-center. We now center the full glyph bbox directly
# and size it to fill ~60% (adaptive) / ~72% (legacy) of the canvas, matching
# the icons authored from source. Compose ourselves:
#   legacy  : rounded black square background + centered glyph
#   adaptive: transparent canvas + centered glyph (inside the 66dp safe zone)
# Keep this file ASCII-only (Windows PowerShell 5.1 encoding safety).
param(
  [string] $IconPath = ""
)

$ErrorActionPreference = "Stop"
Set-Location -LiteralPath $PSScriptRoot
Add-Type -AssemblyName System.Drawing

if ([string]::IsNullOrWhiteSpace($IconPath)) {
  $IconPath = Join-Path $PSScriptRoot "windows\runner\resources\app_icon.ico"
}
if (-not (Test-Path -LiteralPath $IconPath)) {
  throw "Missing desktop icon: $IconPath"
}

# --- Read the largest frame of the .ico directly -------------------------
# System.Drawing.Icon.ToBitmap() mis-decodes PNG-compressed 256px frames
# (produces noise), so parse the ICO directory and load the embedded PNG.
$bytes = [IO.File]::ReadAllBytes($IconPath)
$count = [BitConverter]::ToUInt16($bytes, 4)
$bestOffset = -1
$bestSize = 0
$bestDim = 0
for ($i = 0; $i -lt $count; $i++) {
  $off = 6 + $i * 16
  $w = [int]$bytes[$off]
  if ($w -eq 0) { $w = 256 }
  $size = [BitConverter]::ToUInt32($bytes, $off + 8)
  $pos = [BitConverter]::ToUInt32($bytes, $off + 12)
  if ($w -gt $bestDim) {
    $bestDim = $w
    $bestSize = [int]$size
    $bestOffset = [int]$pos
  }
}
if ($bestOffset -lt 0 -or $bestSize -le 0) {
  throw "Cannot parse icon file: $IconPath"
}
$png = New-Object byte[] $bestSize
[Array]::Copy($bytes, $bestOffset, $png, 0, $bestSize)
$ms = New-Object System.IO.MemoryStream
$ms.Write($png, 0, $png.Length)
$ms.Position = 0
$src = [System.Drawing.Bitmap]::FromStream($ms)
$gw = $src.Width
$gh = $src.Height

# --- Extract glyph (white on transparent) + body center ------------------
$cell = [Math]::Max(1, [int][Math]::Round($gw / 64.0))
$cellsX = [int][Math]::Ceiling($gw / $cell)
$cellsY = [int][Math]::Ceiling($gh / $cell)
$pool = New-Object 'bool[]' ($cellsX * $cellsY)

$glyph = New-Object System.Drawing.Bitmap($gw, $gh, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
$minX = $gw
$minY = $gh
$maxX = -1
$maxY = -1
for ($y = 0; $y -lt $gh; $y++) {
  $cy = [int][Math]::Floor($y / $cell)
  for ($x = 0; $x -lt $gw; $x++) {
    $c = $src.GetPixel($x, $y)
    $lum = [Math]::Max([int]$c.R, [Math]::Max([int]$c.G, [int]$c.B))
    if ($lum -lt 30) { $a = 0 } else { $a = [int]$lum }
    if ($a -gt 0) {
      $glyph.SetPixel($x, $y, [System.Drawing.Color]::FromArgb($a, 255, 255, 255))
      if ($x -lt $minX) { $minX = $x }
      if ($x -gt $maxX) { $maxX = $x }
      if ($y -lt $minY) { $minY = $y }
      if ($y -gt $maxY) { $maxY = $y }
    }
    if ($lum -gt 128) {
      $cx = [int][Math]::Floor($x / $cell)
      $pool[$cy * $cellsX + $cx] = $true
    }
  }
}
if ($maxX -lt 0) {
  throw "No foreground glyph found in icon: $IconPath"
}
$gboxX = $minX
$gboxY = $minY
$gwUsed = $maxX - $minX + 1
$ghUsed = $maxY - $minY + 1

# 2026-12-12: symmetric trident glyph -> center the full glyph bbox directly.
# (Old builds eroded a coarse mask to isolate the thick "N" body; that logic is
#  intentionally removed because it is meaningless for a symmetric mark.)
$bodyCX = ($minX + $maxX) / 2.0
$bodyCY = ($minY + $maxY) / 2.0
$bodyW = [Math]::Max(1.0, [double]$gwUsed)
$anchorX = $bodyCX - $gboxX
$anchorY = $bodyCY - $gboxY

$resRoot = Join-Path $PSScriptRoot "android\app\src\main\res"
$srcRect = New-Object System.Drawing.Rectangle($gboxX, $gboxY, $gwUsed, $ghUsed)

function New-RoundedPath([int]$s, [int]$radius) {
  $path = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $radius * 2
  $path.AddArc(0, 0, $d, $d, 180, 90)
  $path.AddArc($s - $d, 0, $d, $d, 270, 90)
  $path.AddArc($s - $d, $s - $d, $d, $d, 0, 90)
  $path.AddArc(0, $s - $d, $d, $d, 90, 90)
  $path.CloseFigure()
  return $path
}

function Draw-Glyph([System.Drawing.Graphics]$g, [int]$s, [double]$bodyRatio) {
  $sc = ($bodyRatio * $s) / $bodyW
  $nw = [Math]::Max(1, [int][Math]::Round($gwUsed * $sc))
  $nh = [Math]::Max(1, [int][Math]::Round($ghUsed * $sc))
  $dx = [int][Math]::Round($s / 2.0 - $anchorX * $sc)
  $dy = [int][Math]::Round($s / 2.0 - $anchorY * $sc)
  $destRect = New-Object System.Drawing.Rectangle($dx, $dy, $nw, $nh)
  $g.DrawImage($glyph, $destRect, $srcRect, [System.Drawing.GraphicsUnit]::Pixel)
}

# --- Legacy icons (API < 26, fallback): rounded black square + glyph -----
$legacy = [ordered]@{
  "mipmap-mdpi" = 48
  "mipmap-hdpi" = 72
  "mipmap-xhdpi" = 96
  "mipmap-xxhdpi" = 144
  "mipmap-xxxhdpi" = 192
}
foreach ($k in $legacy.Keys) {
  $s = [int]$legacy[$k]
  $dst = New-Object System.Drawing.Bitmap($s, $s, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($dst)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)
  $radius = [Math]::Max(2, [int][Math]::Round($s * 0.22))
  $path = New-RoundedPath $s $radius
  $brush = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(13, 13, 14))
  $g.FillPath($brush, $path)
  $brush.Dispose()
  $path.Dispose()
  # Trident legacy icon: glyph fills ~72% of the square, centered.
  Draw-Glyph $g $s 0.72
  $g.Dispose()
  $outDir = Join-Path $resRoot $k
  New-Item -ItemType Directory -Force -Path $outDir | Out-Null
  $dst.Save((Join-Path $outDir "ic_launcher.png"), [System.Drawing.Imaging.ImageFormat]::Png)
  $dst.Dispose()
}

# --- Adaptive foreground (API 26+): transparent + centered glyph ---------
$fg = [ordered]@{
  "mipmap-mdpi" = 108
  "mipmap-hdpi" = 162
  "mipmap-xhdpi" = 216
  "mipmap-xxhdpi" = 324
  "mipmap-xxxhdpi" = 432
}
foreach ($k in $fg.Keys) {
  $s = [int]$fg[$k]
  $canvas = New-Object System.Drawing.Bitmap($s, $s, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($canvas)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::HighQuality
  $g.Clear([System.Drawing.Color]::Transparent)
  # Trident fills ~60% of the 108dp canvas -> ~65dp wide, inside the 66dp
  # safe zone with clear margin. Round/roundrect OEM masks keep both tips.
  Draw-Glyph $g $s 0.60
  $g.Dispose()
  $outDir = Join-Path $resRoot $k
  New-Item -ItemType Directory -Force -Path $outDir | Out-Null
  $canvas.Save((Join-Path $outDir "ic_launcher_foreground.png"), [System.Drawing.Imaging.ImageFormat]::Png)
  $canvas.Dispose()
}

$glyph.Dispose()
$src.Dispose()
$ms.Dispose()
Write-Host "Android launcher icons regenerated (N body centered)." -ForegroundColor Cyan
exit 0
