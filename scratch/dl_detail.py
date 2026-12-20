#!/usr/bin/env python3
import glob, gzip, re

pat = re.compile(r'(\S+) \S+ \S+ \[([^\]]+)\] "(\S+) ([^ ]+)[^"]*" (\d+) (\d+) "([^"]*)" "([^"]*)"')

def read(path):
    op = gzip.open if path.endswith('.gz') else open
    with op(path, 'rt', errors='replace') as f:
        for line in f:
            yield line

print('== /downloads >=5MB ==')
for path in sorted(glob.glob('/var/log/nginx/access.log*')):
    for line in read(path):
        m = pat.search(line)
        if not m: continue
        if '/downloads' not in m.group(4): continue
        b = int(m.group(6))
        if b < 5*1024*1024: continue
        print(m.group(2)[:20], m.group(1), m.group(5), m.group(4).split('?')[0][:70], '%.1fMB' % (b/1024/1024))

print('== recent big responses ==')
for name in ('access.log.3.gz','access.log.2.gz','access.log.1','access.log'):
    rows = []
    for line in read('/var/log/nginx/'+name):
        m = pat.search(line)
        if not m: continue
        b = int(m.group(6))
        if b >= 1024*1024: rows.append((b, m.group(2)[:20], m.group(1), m.group(5), m.group(4)[:70]))
    rows.sort(reverse=True)
    print('--', name, 'big=', len(rows), 'sumMB=%.1f' % (sum(r[0] for r in rows)/1048576))
    for r in rows[:10]:
        print('  ', r[1], r[2], r[3], r[4], '%.1fMB' % (r[0]/1048576))