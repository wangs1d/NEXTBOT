#!/usr/bin/env python3
import glob, os, subprocess
from collections import defaultdict

env = dict(os.environ, LC_ALL="C")
files = sorted(glob.glob("/var/log/sysstat/sa[0-9][0-9]"))
for f in files:
    day = os.path.basename(f)
    out = subprocess.run(["sar", "-n", "DEV", "-f", f], capture_output=True, text=True, env=env).stdout
    rx = tx = 0.0; n = 0; peak = []; byhour = defaultdict(float); nh = defaultdict(int)
    for line in out.splitlines():
        p = line.split()
        if len(p) < 7 or p[1] != "eth0" or ":" not in p[0]:
            continue
        try:
            t, rxk, txk = p[0], float(p[4]), float(p[5])
        except Exception:
            continue
        rx += rxk; tx += txk; n += 1
        peak.append((txk, t)); byhour[t[:2]] += txk; nh[t[:2]] += 1
    if not n:
        print(day, "no data"); continue
    peak.sort(reverse=True)
    hrs = " ".join(f"{h}:{byhour[h]/max(1,nh[h])*360*10/1024:.0f}MB" for h in sorted(byhour) if byhour[h]/max(1,nh[h]) > 5)
    print(f"{day}: n={n} 全天估 tx={tx/n*86400/1024/1024:6.2f}GB rx={rx/n*86400/1024/1024:6.2f}GB | tx峰值 {peak[0][0]:.1f}kB/s @ {peak[0][1]}")
    if hrs: print("    高分时段:", hrs)