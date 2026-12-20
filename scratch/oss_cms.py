#!/usr/bin/env python3
import json, sys
sys.path.insert(0, "/root")
from aliyun_bill import call as rpc_call

def cms_meta():
    r = rpc_call("DescribeMetricMetaList", "2019-01-01", {"Namespace": "acs_oss_dashboard", "PageSize": 100}, host="metrics.cn-hangzhou.aliyuncs.com")
    names = [(m.get("MetricName"), m.get("Description")) for m in r.get("Resources", {}).get("Resource", [])]
    for n, d in names:
        if "Internet" in n or "Send" in n or "Recv" in n or "Qps" in n:
            print(" ", n, "|", d)
    return names

cms_meta()

def query(metric, start="2026-12-14 00:00:00", end="2026-12-18 20:00:00", period=3600):
    r = rpc_call("DescribeMetricList", "2019-01-01", {"Namespace": "acs_oss_dashboard", "MetricName": metric,
        "Dimensions": json.dumps({"BucketName": "nextbot-ws"}), "StartTime": start, "EndTime": end, "Period": period},
        host="metrics.cn-hangzhou.aliyuncs.com")
    print("\n==", metric, "success=", r.get("Success"), str(r.get("Message") or r.get("__error"))[:100])
    try:
        pts = json.loads(r.get("Datapoints") or "[]")
    except Exception:
        pts = []
    from datetime import datetime
    for p in sorted(pts, key=lambda x: x.get("timestamp", 0))[-40:]:
        ts = datetime.fromtimestamp(p["timestamp"] / 1000).strftime("%m-%d %H:%M")
        v = {k: p[k] for k in ("Sum", "Value", "Average", "Maximum") if k in p}
        print(" ", ts, v)

for m in ("InternetOut", "InternetSend", "InternetSendBandwidth", "InternetIn", "InternetRecv", "CdnSend", "Qps", "GetObjectCount", "RequestCount"):
    query(m)
    if m == "GetObjectCount":
        break