import json, datetime
p = '/root/.local/share/Nextbot/data/proactivity/sensor-fabric/streams/presence/2026-12-27.ndjson'
rows = []
for line in open(p):
    try:
        o = json.loads(line)
    except Exception:
        continue
    at = o.get('at', 0)
    if 1798375000000 <= at <= 1798379000000:
        t = datetime.datetime.utcfromtimestamp(at / 1000) + datetime.timedelta(hours=8)
        rows.append((t.strftime('%H:%M:%S'), o.get('payload', {}).get('state')))
for r in rows:
    print(r)