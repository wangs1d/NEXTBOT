import json, os, glob, collections, sys

base = sys.argv[1] if len(sys.argv) > 1 else "/root/.local/share/Nextbot/data/turn-wal/actors/2378709729@qq.com"
byday = collections.Counter()
noseq_byday = collections.Counter()
turns = {}
CONTENT_KEYS = ("mediaCards", "bubbles", "pushedCards", "summaryCard", "eveningDigest", "userImageUrls", "voiceMessage")

for path in sorted(glob.glob(os.path.join(base, "*.jsonl"))):
    day = os.path.basename(path)[:10]
    for ln in open(path, encoding="utf-8", errors="replace"):
        ln = ln.strip()
        if not ln:
            continue
        try:
            row = json.loads(ln)
        except Exception:
            continue
        byday[day] += 1
        seq = row.get("seq")
        has_seq = isinstance(seq, int) and seq > 0
        content = bool(row.get("userText") or row.get("assistantText")) or any(k in row for k in CONTENT_KEYS)
        if content and not has_seq:
            noseq_byday[day] += 1
        mid = (row.get("messageId") or "").strip()
        key = mid or (str(row.get("ts")) + ":" + (row.get("userText") or "")[:40])
        prev = turns.get(key)
        if prev is None:
            turns[key] = {"seq": seq if has_seq else None}
        elif has_seq:
            prev["seq"] = seq if prev["seq"] is None else min(prev["seq"], seq)

print("days:", len(byday))
print("rows by day:", dict(sorted(byday.items())))
print("no-seq content rows by day:", dict(sorted(noseq_byday.items())))
noseq_turns = sum(1 for t in turns.values() if t["seq"] is None)
print("folded turns:", len(turns), "no-seq turns:", noseq_turns)