import json
d = json.load(open("/opt/nextbot/server/config/client-manifest.android.json"))
print("latest:", d.get("latest"), "| pubDate:", d.get("pubDate"))
print("patches:", [(p.get("from"), p.get("to")) for p in (d.get("patches") or [])])
