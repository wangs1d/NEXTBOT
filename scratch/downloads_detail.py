#!/usr/bin/env python3
import glob, gzip, os, re
from collections import defaultdict

pat = re.compile(r'(\S+) \S+ \S+ \[([^\]]+)\] "(\S+) ([^ ]+)[^"]*" (\d+) (\d+) "([^"]*)" "([^"]*)"')

def read(path):
    op = gzip.open if path.endswith(".gz") else open
    with op(path, "rt", errors="replace") as f:
        for line in f:
            yield line

print("== /downloads 下载明细（>=5MB 的请求）==")
byday = defaultdict(lambda: defaultdict(int))
for path in sorted(glob.glob("/var/log/nginx/access.log*")):
    for line in read(path):
        m = pat.search(line)
        if not m: continue
        url = m.group(3) + " " + m.group(4)
        if "/downloads" not in url: continue
        b = m.group(5)
        if b < 5*1024*1024: continue
        day = m.group(2)[4:17]
        ip = m.group(1)
        byday[day][(ip, url.split("?")[0], int(YY6))] += b
        print(f"{m.group(2)[:20]} {ip:16} {m.group(6)} {url[:80]:80} {b/1024/1024:6.1f}MB")

print("\n== 12-16/12-17/12-18 大响应 top ==")
for name in ("access.log.2.gz", "access.log.1", "access.log"):
    p = "/var/log/nginx/" + name
    rows = []
    for line in read(p):
        m = pat.search(line)
        if not m: continue
        b = m.group(5)
        if b >= 3*1024*1024:
            rows.append((b, m.group(2)[:20], m.group(1), m.group(6), m.group(3), m.group(4)[:70]))
    rows.sort(reverse=True)
    print("--", name, "大响应数:", len(rows))
    for r in rows[:10]:
        print(f"   {r[1]} {r[2]:16} {r[3]} {r[4]} {r[5]} {r[0]/1024/1024:.1f}MB")
