# Regenerate Android launcher icons from the desktop app icon.
# Source of truth: windows\runner\resources\app_icon.ico (256x256 PNG frame).
#
# Key point (2026-11-29): the desktop icon's glyph is NOT bbox-centered - the
# lightning slash extends to the top-right, so centering by the full glyph bbox
# pushes the "N" left and down (looked off-center for many builds). We instead
# center the thick "N" body (eroded mask bbox) and compose the icon ourselves:
#   legacy  : rounded black square background + centered glyph
#   adaptive: transparent canvas + centered glyph (safe zone friendly)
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
Write-Host ("Icon source: {0}x{1}" -f $gw, $gh)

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

# Erode the coarse mask (3x3) so the thin lightning slash drops out and only
# the thick "N" body remains; use that body's bbox as the visual center.
$eroded = New-Object 'bool[]' ($cellsX * $cellsY)
for ($cy = 1; $cy -lt $cellsY - 1; $cy++) {
  for ($cx = 1; $cx -lt $cellsX - 1; $cx++) {
    $all = $true
    for ($oy = -1; $oy -le 1 -and $all; $oy++) {
      for ($ox = -1; $ox -le 1; $ox++) {
        if (-not $pool[($cy + $oy) * $cellsX + ($cx + $ox)]) { $all = $false; break }
      }
    }
    if ($all) { $eroded[$cy * $cellsX + $cx] = $true }
  }
}
$bMinX = $gw
$bMinY = $gh
$bMaxX = -1
$bMaxY = -1
for ($cy = 0; $cy -lt $cellsY; $cy++) {
  for ($cx = 0; $cx -lt $cellsX; $cx++) {
    if (-not $eroded[$cy * $cellsX + $cx]) { continue }
    $px = $cx * $cell
    $py = $cy * $cell
    if ($px -lt $bMinX) { $bMinX = $px }
    if ($py -lt $bMinY) { $bMinY = $py }
    if (($px + $cell - 1) -gt $bMaxX) { $bMaxX = $px + $cell - 1 }
    if (($py + $cell - 1) -gt $bMaxY) { $bMaxY = $py + $cell - 1 }
  }
}
if ($bMaxX -lt 0) {
  # Fallback: no thick body found, center the whole glyph bbox.
  $bMinX = $gboxX
  $bMinY = $gboxY
  $bMaxX = $maxX
  $bMaxY = $maxY
}
$bodyCX = ($bMinX + $bMaxX) / 2.0
$bodyCY = ($bMinY + $bMaxY) / 2.0
$bodyW = [Math]::Max(1.0, ($bMaxX - $bMinX + 1.0))
$anchorX = $bodyCX - $gboxX
$anchorY = $bodyCY - $gboxY
Write-Host ("glyph bbox: {0},{1} {2}x{3}; body center: {4},{5}; body width: {6}" -f $gboxX, $gboxY, $gwUsed, $ghUsed, $bodyCX, $bodyCY, $bodyW)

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
  # 2026-12-01: shrink the N (0.62 -> 0.56 -> 0.42). Adaptive icon foreground
  # is the real lever: only the center 72dp of the 108dp canvas is visible on
  # the launcher, so the N must sit inside the 66dp safe zone with clear margin.
  Draw-Glyph $g $s 0.42
  $g.Dispose()
  $outDir = Join-Path $resRoot $k
  New-Item -ItemType Directory -Force -Path $outDir | Out-Null
  $dst.Save((Join-Path $outDir "ic_launcher.png"), [System.Drawing.Imaging.ImageFormat]::Png)
  $dst.Dispose()
  Write-Host ("legacy {0}: {1}px" -f $k, $s)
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
  # 2026-12-01: shrink the N to fit the 66dp safe zone (0.60 -> 0.54 -> 0.40).
  # The launcher crops the outer 18dp of this 108dp canvas; 0.40 puts the N at
  # ~50dp wide, leaving a visible margin inside the mask (0.54 was 66.8dp,
  # i.e. still touching the safe-zone edge -> looked unshrunk on the desktop).
  Draw-Glyph $g $s 0.40
  $g.Dispose()
  $outDir = Join-Path $resRoot $k
  New-Item -ItemType Directory -Force -Path $outDir | Out-Null
  $canvas.Save((Join-Path $outDir "ic_launcher_foreground.png"), [System.Drawing.Imaging.ImageFormat]::Png)
  $canvas.Dispose()
  Write-Host ("foreground {0}: {1}px" -f $k, $s)
}

$glyph.Dispose()
$src.Dispose()
$ms.Dispose()
Write-Host "Android launcher icons regenerated (N body centered)." -ForegroundColor Cyan
exit 0
