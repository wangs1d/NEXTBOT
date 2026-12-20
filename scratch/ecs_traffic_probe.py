#!/usr/bin/env python3
"""分析服务器日志：找出公网出流量的主要来源。"""
import glob, gzip, os, re, subprocess, sys
from collections import defaultdict

print("== /var/log/nginx 文件 ==")
for p in sorted(glob.glob("/var/log/nginx/*")):
    if p.endswith(".gz") or "access.log" in p or "nextbot" in p or "api" in p:
        print(f"{os.path.getsize(p)/1024:9.1f}K  {p}")

# 1) nginx 主 access.log 按天/按 URL 汇总 bytes
def read_lines(path):
    op = gzip.open if path.endswith(".gz") else open
    with op(path, "rt", errors="replace") as f:
        for line in f:
            yield line

pat = re.compile(r'(\S+) \S+ \S+ \[([^\]]+)\] "(\S+) ([^ ]+)[^"]*" (\d+) (\d+) "([^"]*)" "([^"]*)"')
files = sorted(glob.glob("/var/log/nginx/access.log*") + glob.glob("/var/log/nginx/*access*.log*"))
print("\n== nginx access 日志汇总 ==")
for path in files:
    total = 0; per_url = defaultdict(int); per_day = defaultdict(int); n = 0
    for line in read_lines(path):
        m = pat.search(line)
        if not m: continue
        n += 1
        b = int(m.group(6)); total += b
        per_url[m.group(4).split("?")[0]] += b
        per_day[m.group(2)[:11]] += b
    print(f"{os.path.basename(path)}: {n} req, {total/1024/1024:.2f} MB")
    for d, v in sorted(per_day.items()):
        if v > 500*1024: print("   day", d, f"{v/1024/1024:.2f}MB")
    for u, v in sorted(per_url.items(), key=lambda x: -x[1])[:8]:
        if v > 500*1024: print("   url", u, f"{v/1024/1024:.2f}MB")

# 2) nextbot 服务日志
for d in ("/opt/nextbot", "/var/log", "/root"):
    pass
print("\n== nextbot 日志/目录大小 ==")
for cmd in ["du -sh /opt/nextbot/* 2>/dev/null | sort -h | tail -15",
            "ls -lh /var/log/nextbot* /opt/nextbot/logs/* 2>/dev/null | tail -20",
            "du -sh /var/log/* 2>/dev/null | sort -h | tail -10",
            "du -sh /root/* 2>/dev/null | sort -h | tail -10"]:
    print("$", cmd)
    print(subprocess.run(cmd, shell=True, capture_output=True, text=True).stdout)

# 3) 当前网络连接与网卡累计计数
print("== 网络累计 ==")
for p in ("/proc/net/dev",):
    print(open(p).read())
print(subprocess.run("ss -tnp state established 2>/dev/null | head -30", shell=True, capture_output=True, text=True).stdout)