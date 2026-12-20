#!/usr/bin/env python3
"""查 OSS 桶属性（logging/stat）与云监控 OSS 指标。"""
import base64, hashlib, hmac, json, sys, urllib.parse, urllib.request, urllib.error, uuid
from datetime import datetime, timezone
sys.path.insert(0, "/root")
from aliyun_bill import AK, SK, call as rpc_call

def oss_get(bucket, sub="", params=None):
    host = f"{bucket}.oss-cn-hangzhou.aliyuncs.com"
    p = dict(params or {})
    q = "&".join(f"{urllib.parse.quote(k, safe='')}={urllib.parse.quote(v, safe='')}" for k, v in p.items())
    path = "/" + sub
    date = datetime.now(timezone.utc).strftime("%a, %d %b %Y %H:%M:%S GMT")
    sts = f"GET\n\n\n{date}\n/{bucket}/{sub}"
    sig = base64.b64encode(hmac.new(SK.encode(), sts.encode(), hashlib.sha1).digest()).decode()
    url = f"https://{host}{path}" + (("?" + q) if q else "")
    req = urllib.request.Request(url, headers={"Date": date, "Authorization": f"OSS {AK}:{sig}"})
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.read().decode()[:1500]
    except urllib.error.HTTPError as e:
        return f"HTTP {e.code}: {e.read().decode()[:300]}"

for sub, params in (("", {"stat": ""}), ("", {"logging": ""}), ("", {"versioning": ""}), ("", {"bucketInfo": ""})):
    print("==", sub or "/", params)
    print(oss_get("nextbot-ws", sub, params))

print("== CMS acs_oss_dashboard 指标 ==")
r = rpc_call("DescribeMetricMetaList", "2019-01-01", {"Namespace": "acs_oss_dashboard", "PageSize": 50}, host="metrics.cn-hangzhou.aliyuncs.com")
try:
    for m in r.get("Resources", {}).get("Resource", []):
        print(" ", m.get("MetricName"), m.get("Description"))
except Exception:
    print(json.dumps(r, ensure_ascii=False)[:500])