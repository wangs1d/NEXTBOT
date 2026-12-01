# Extract the largest frame of an .ico file to PNG. Handles PNG-compressed frames.
# Usage: powershell -File ico-extract-largest.ps1 -Ico <path.ico> -Out <path.png>
param(
  [string] $Ico,
  [string] $Out
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

$fs = [System.IO.File]::OpenRead($Ico)
$br = New-Object System.IO.BinaryReader($fs)
$null = $br.ReadUInt16()  # reserved
$null = $br.ReadUInt16()  # type (1=ico)
$count = $br.ReadUInt16()
$bestOff = -1; $bestLen = -1; $bestDim = -1
for ($i = 0; $i -lt $count; $i++) {
  $w = $br.ReadByte(); $h = $br.ReadByte()
  $null = $br.ReadByte()  # color count
  $null = $br.ReadByte()  # reserved
  $null = $br.ReadUInt16() # planes
  $null = $br.ReadUInt16() # bit count
  $len = $br.ReadInt32(); $off = $br.ReadInt32()
  $dw = $(if ($w -eq 0) { 256 } else { $w })
  $dh = $(if ($h -eq 0) { 256 } else { $h })
  $dim = [Math]::Max($dw, $dh)
  if ($dim -gt $bestDim) { $bestDim = $dim; $bestOff = $off; $bestLen = $len }
}
$fs.Position = $bestOff
$data = $br.ReadBytes($bestLen)
$br.Close(); $fs.Close()

if ($data.Length -ge 4 -and $data[0] -eq 0x89 -and $data[1] -eq 0x50 -and $data[2] -eq 0x4E -and $data[3] -eq 0x47) {
  [System.IO.File]::WriteAllBytes($Out, $data)
  Write-Host "$Out <- PNG frame ($($bestLen) bytes, dim=$($bestDim))"
} else {
  $ms = New-Object System.IO.MemoryStream(,$data)
  $bmp = [System.Drawing.Image]::FromStream($ms)
  $bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
  $bmp.Dispose(); $ms.Dispose()
  Write-Host "$Out <- BMP frame ($($bestLen) bytes, dim=$($bestDim))"
}
