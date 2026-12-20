#!/usr/bin/env python3
import gzip, re
from collections import Counter

line_re = re.compile(r'^(\S+) .*?\[([^\]]+)\] "(\S+) ([^ ]+)[^"]*" (\d+) (\d+) "([^"]*)" "([^"]*)"')
c = Counter(); byip = {}
for line in gzip.open("/var/log/nginx/access.log.4.gz", "rt", errors="replace"):
    if "/downloads/" not in line: continue
    m = line_re.match(line)
    if not m: continue
    if m.group(5) != "200": continue
    ip = m.group(1); ua = m.group(8)[:60]; b = int(m.group(6))
    c[ua] += 1
    byip.setdefault(ip, [ua, 0])
    byip[ip][1] += b
print("== UA (12-14 /downloads 200) ==")
for ua, n in c.most_common(12):
    print(n, "|", ua)
print("\n== 按IP汇总 ==")
for ip, (ua, b) in sorted(byip.items(), key=lambda x: -x[1][1]):
    print(f"{ip:16} {b/1048576:7.1f}MB  UA={ua}")
