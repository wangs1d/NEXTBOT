# bluetooth-control wrapper: finds a Python that has the dependencies, then runs bt.py with all args.
# Usage:  powershell -NoProfile -ExecutionPolicy Bypass -File bt.ps1 <command> [options]
$ErrorActionPreference = 'Stop'
$bt = Join-Path $PSScriptRoot 'bt.py'
$probe = 'import importlib.util as u, sys; sys.exit(0 if (u.find_spec("bleak") and u.find_spec("winrt")) else 1)'

$cands = New-Object System.Collections.ArrayList
if ($env:BT_PYTHON) { [void]$cands.Add(@($env:BT_PYTHON)) }
if (Get-Command py -ErrorAction SilentlyContinue) {
  [void]$cands.Add(@('py', '-3.11'))
  [void]$cands.Add(@('py'))
}
foreach ($n in @('python', 'python3')) {
  $c = Get-Command $n -ErrorAction SilentlyContinue
  if ($c) { [void]$cands.Add(@($c.Source)) }
}

$chosen = $null
foreach ($cand in $cands) {
  $exe = $cand[0]
  $pre = @()
  if ($cand.Count -gt 1) { $pre = $cand[1..($cand.Count - 1)] }
  try { & $exe @pre -c $probe 2>$null | Out-Null } catch { continue }
  if ($LASTEXITCODE -eq 0) { $chosen = $cand; break }
}

if (-not $chosen) {
  [Console]::Error.WriteLine((@{ ok = $false; error = 'bluetooth-control dependencies are not installed'; hint = "install once: py -3.11 -m pip install -r `"$PSScriptRoot\requirements.txt`" (or set BT_PYTHON to a python.exe that has them)" } | ConvertTo-Json -Compress))
  exit 1
}

$exe = $chosen[0]
$pre = @()
if ($chosen.Count -gt 1) { $pre = $chosen[1..($chosen.Count - 1)] }
& $exe @pre $bt @args
exit $LASTEXITCODE