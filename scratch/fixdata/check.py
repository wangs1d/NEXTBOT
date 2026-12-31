import json, os

data = "/root/.local/share/Nextbot/data"
p = os.path.join(data, "turn-wal/actors/2378709729@qq.com/2026-12-29.jsonl")
lines = open(p, encoding="utf-8").read().splitlines()
print("lines", len(lines))
mx = 0
for l in lines:
    try:
        o = json.loads(l)
    except Exception:
        continue
    for k in ("seq", "updatedSeq"):
        v = o.get(k)
        if isinstance(v, int):
            mx = max(mx, v)
print("maxseq", mx)
for f in ("seq-counter.json", "order-counter.json", "deleted-turns.json", "cleared-at.json"):
    fp = os.path.join(data, "turn-wal", f)
    print(f, os.path.exists(fp))
    if os.path.exists(fp):
        s = open(fp, encoding="utf-8").read()
        try:
            j = json.loads(s)
            if isinstance(j, dict):
                print("  actor=", j.get("2378709729@qq.com"), "keys", len(j))
                if "deleted" in f:
                    print("  deleted:", j.get("2378709729@qq.com"))
        except Exception as e:
            print("  err", e, s[:200])
sp = os.path.join(data, "sandbox/2378709729_qq_com/default/tree.html")
print("tree.html", os.path.exists(sp), os.path.getsize(sp) if os.path.exists(sp) else 0)
