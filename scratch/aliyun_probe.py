#!/usr/bin/env python3
"""解析 /root/ib.json 并把其他关键信息打印出来。"""
import json, subprocess, sys
sys.path.insert(0, "/root")
from aliyun_bill import call

d = call("QueryInstanceBill", "2017-12-14", {"BillingCycle": "2026-12", "PageNum": 1, "PageSize": 50, "IsHideZeroCharge": "false", "IsBillingItem": "true"})
print("== InstanceBill 计费项 ==")
for i in (d.get("Data", {}).get("Items", {}).get("Item") or []):
    print(" | ".join(str(x) for x in [
        i.get("ProductName"), i.get("InstanceID"), "BillingItem=" + str(i.get("BillingItem")),
        "Spec=" + str(i.get("InstanceSpec")), "Config=" + str(i.get("InstanceConfig"))[:120],
        "应付=" + str(i.get("PretaxAmount")), "用量=" + str(i.get("Usage")) + str(i.get("UsageUnit")),
        "资源包抵扣=" + str(i.get("DeductedByResourcePackage")),
    ]))

print("\n== 最近账期汇总（2026-10~12）==")
for c in ("2026-10", "2026-11", "2026-12"):
    r = call("QueryBillOverview", "2017-12-14", {"BillingCycle": c})
    if not r.get("Success"):
        print(c, "ERR", json.dumps(r, ensure_ascii=False)[:200]); continue
    print("账期", c)
    for it in r["Data"]["Items"]["Item"]:
        amt = float(it.get("PretaxAmount") or 0); coup = float(it.get("DeductedByCoupons") or 0)
        cash = float(it.get("CashAmount") or 0); out = float(it.get("OutstandingAmount") or 0)
        if amt or coup or cash or out:
            print("  ", it.get("ProductName"), it.get("ProductDetail"), "应付", amt, "券", coup, "现金", cash, "未结", out)

print("\n== CDN 资源包 ==")
r = call("DescribeCdnUserResourcePackage", "2018-05-10", {"Status": "Valid"}, host="cdn.aliyuncs.com")
print(json.dumps(r, ensure_ascii=False, indent=1)[:2000])

print("\n== CDN 近7天用量(DescribeCdnUserBillHistory) ==")
r = call("DescribeCdnUserBillHistory", "2018-05-10", {"StartTime": "2026-12-11T00:00:00Z", "EndTime": "2026-12-18T16:00:00Z"}, host="cdn.aliyuncs.com")
print(json.dumps(r, ensure_ascii=False, indent=1)[:4000])