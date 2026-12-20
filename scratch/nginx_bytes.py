#!/usr/bin/env python3
import glob, gzip, os, re
from collections import defaultdict

pat = re.compile(r'(\S+) \S+ \S+ \[([^\]]+)\] "(\S+) ([^ ]+)[^"]*" (\d+) (\d+) "([^"]*)" "([^"]*)"')

def read(path):
    op = gzip.open if path.endswith(".gz") else open
    with op(path, "rt", errors="replace") as f:
        for line in f:
            yield line

print("== 每天 nginx 总字节 ==")
for path in sorted(glob.glob("/var/log/nginx/access.log*")):
    tot = 0; day = None; top = []
    for line in read(path):
        m = pat.search(line)
        if not m: continue
        b = int(m.group(6)); tot += b
        top.append((b, m.group(2), m.group(1), m.group(4), m.group(5)))
        day = m.group(2)[:11]
    top.sort(reverse=True)
    print(f"{os.path.basename(path)} day={day} total={tot/1024/1024:.2f}MB n={len(top)}")
    for b, t, ip, url, st in top[:5]:
        if b > 1_000_000:
            print(f"     {t} {ip} {st} {url} {b/1024/1024:.1f}MB")