#!/usr/bin/env python3
"""查询云监控：ECS 公网出流量、OSS 外网流出，按天汇总。"""
import json, sys, urllib.parse, urllib.request, urllib.error
from datetime import datetime, timezone
sys.path.insert(0, "/root")
from aliyun_bill import AK, SK
import base64, hashlib, hmac, uuid

def call(action, version, params, host="metrics.cn-hangzhou.aliyuncs.com"):
    p = {
        "Action": action, "Version": version, "Format": "JSON",
        "AccessKeyId": AK, "SignatureMethod": "HMAC-SHA1", "SignatureVersion": "1.0",
        "SignatureNonce": uuid.uuid4().hex,
        "Timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    p.update({k: str(v) for k, v in params.items() if v is not None})
    q = "&".join(f"{urllib.parse.quote(k, safe='')}={urllib.parse.quote(v, safe='')}" for k, v in sorted(p.items()))
    sts = f"GET&{urllib.parse.quote('/', safe='')}&{urllib.parse.quote(q, safe='')}"
    sig = base64.b64encode(hmac.new((SK + "&").encode(), sts.encode(), hashlib.sha1).digest()).decode()
    url = f"https://{host}/?Signature={urllib.parse.quote(sig, safe='')}&{q}"
    try:
        with urllib.request.urlopen(url, timeout=30) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        return {"__error": e.code, "body": e.read().decode()[:600]}

def show(label, ns, metric, dims, start="2026-12-01 00:00:00", end="2026-12-18 23:59:59", period=86400):
    r = call("DescribeMetricList", "2019-01-01", {
        "Namespace": ns, "MetricName": metric, "Dimensions": json.dumps(dims),
        "StartTime": start, "EndTime": end, "Period": period,
    })
    print(f"\n== {label} [{metric}] ==")
    if r.get("__error"):
        print(r); return
    if not r.get("Success"):
        print(json.dumps(r, ensure_ascii=False)[:400]); return
    pts = json.loads(r.get("Datapoints") or "[]")
    for pt in sorted(pts, key=lambda x: x.get("timestamp")):
        ts = datetime.fromtimestamp(pt["timestamp"] / 1000, timezone.utc).strftime("%m-%d %H:%M")
        extra = {k: v for k, v in pt.items() if k not in ("timestamp", "instanceId", "userId")}
        print(ts, extra)

iid = "i-bp14e42saoertnzwi0xk"
show("ECS InternetOutRate", "acs_ecs_dashboard", "InternetOutRate", {"instanceId": iid})
show("ECS InternetOutRate (hourly 12-14~18)", "acs_ecs_dashboard", "InternetOutRate", {"instanceId": iid},
     start="2026-12-14 00:00:00", end="2026-12-18 23:59:59", period=3600)
show("ECS InternetOutRate_After_Vpc", "acs_ecs_dashboard", "InternetOutRate_After_Vpc", {"instanceId": iid},
     start="2026-12-14 00:00:00", end="2026-12-18 23:59:59", period=3600)
show("OSS InternetOut (bucket nextbot-ws)", "acs_oss_dashboard", "InternetOut", {"BucketName": "nextbot-ws"})
show("OSS 外网流出带宽", "acs_oss_dashboard", "InternetOutRate", {"BucketName": "nextbot-ws"})