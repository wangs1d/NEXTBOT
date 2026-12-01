# Analyze launcher icons packed inside the APK.
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.IO.Compression.FileSystem

$apk = "C:\Users\lenovo\Desktop\NEXTBOT.apk"
$zip = [System.IO.Compression.ZipFile]::OpenRead($apk)

$targets = @(192, 432)
foreach ($e in $zip.Entries) {
  if ($e.FullName -notlike "res/*.png") { continue }
  $ms = New-Object System.IO.MemoryStream
  $s = $e.Open()
  $s.CopyTo($ms)
  $s.Dispose()
  $ms.Position = 0
  try {
    $bmp = [System.Drawing.Bitmap]::FromStream($ms)
    if ($targets -contains $bmp.Width -and $bmp.Width -eq $bmp.Height) {
      $minX = 99999; $minY = 99999; $maxX = -1; $maxY = -1
      $step = 2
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
      $pw = [Math]::Round(100.0 * $w / $bmp.Width, 1)
      $ph = [Math]::Round(100.0 * $h / $bmp.Height, 1)
      Write-Host ("{0,-28} size={1}x{2} white-bbox={3},{4} {5}x{6} ratio={7}%x{8}% bytes={9}" -f $e.FullName, $bmp.Width, $bmp.Height, $minX, $minY, $w, $h, $pw, $ph, $e.Length)
    }
    $bmp.Dispose()
  } catch { }
  $ms.Dispose()
}
$zip.Dispose()
