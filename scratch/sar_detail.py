#!/usr/bin/env python3
import os, subprocess
env = dict(os.environ, LC_ALL="C")
for sa in ("sa14", "sa18"):
    out = subprocess.run(["sar", "-n", "DEV", "-f", f"/var/log/sysstat/{sa}"], capture_output=True, text=True, env=env).stdout
    print("==", sa)
    rows = []
    for line in out.splitlines():
        p = line.split()
        if len(p) < 7 or p[1] != "eth0" or ":" not in p[0]:
            continue
        try:
            rows.append((p[0], float(p[4]), float(p[5])))
        except Exception:
            pass
    # 合并成 1 小时窗口：只打印 tx 超过 10kB/s 的 10 分钟段
    for t, rx, tx in rows:
        if tx > 15:
            print(f"  {t}  rx={rx:7.1f}kB/s  tx={tx:7.1f}kB/s  (~{tx*600/1024:.0f}MB/10min)")