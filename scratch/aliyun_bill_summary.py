#!/usr/bin/env python3
"""汇总某账期账单明细：按产品、按天汇总，并列出关键条目。"""
import json, sys, urllib.request
sys.path.insert(0, "/root")
from aliyun_bill import call

cycle = sys.argv[1] if len(sys.argv) > 1 else "2026-12"
verbose = len(sys.argv) > 2 and sys.argv[2] == "v"

# 账单总览
ov = call("QueryBillOverview", "2017-12-14", {"BillingCycle": cycle})
print("== 账期", cycle, "总览（非零）==")
if not ov.get("Success"):
    print(json.dumps(ov, ensure_ascii=False)[:500])
else:
    for it in ov["Data"]["Items"]["Item"]:
        vals = {k: it.get(k) for k in ("PretaxAmount", "CashAmount", "DeductedByCoupons", "OutstandingAmount", "DeductedByPrepaidCard", "DeductedByCashCoupons")}
        if any(float(v or 0) for v in vals.values()):
            print(f"{it.get('ProductName')}({it.get('ProductCode')}) | 明细={it.get('ProductDetail')} | 应付={it.get('PretaxAmount')} 现金={it.get('CashAmount')} 券={it.get('DeductedByCoupons')} 预付卡={it.get('DeductedByPrepaidCard')} 未结={it.get('OutstandingAmount')}")

# 账单明细（按账期）
page = 1
items = []
while True:
    r = call("QueryBill", "2017-12-14", {"BillingCycle": cycle, "PageNum": page, "PageSize": 100})
    if not r.get("Success"):
        print("QueryBill err:", json.dumps(r, ensure_ascii=False)[:500]); break
    d = r["Data"]
    its = (d.get("Items") or {}).get("Item") or []
    items.extend(its)
    if len(items) >= d.get("TotalCount", 0) or not its:
        break
    page += 1
print("\n== QueryBill 明细条数:", len(items))
for it in items:
    amt = float(it.get("PretaxAmount") or 0); out = float(it.get("OutstandingAmount") or 0); cash = float(it.get("CashAmount") or 0); coup = float(it.get("DeductedByCoupons") or 0)
    if amt or out or cash or coup:
        print(f"{str(it.get('PaymentTime'))[:10]} | {it.get('ProductName')} | {it.get('Item')} | 账期{it.get('BillingCycle')} | 应付={amt} | 现金={cash} | 券={coup} | 未结={out} | {it.get('CommodityCode')}/{it.get('ProductType')}/{it.get('BizType')}")

# 按实例账单（每日消耗明细）
print("\n== QueryInstanceBill 按天明细 ==")
page = 1
rows = []
while True:
    r = call("QueryInstanceBill", "2017-12-14", {"BillingCycle": cycle, "PageNum": page, "PageSize": 300, "IsHideZeroCharge": "false"})
    if not r.get("Success"):
        print("InstanceBill err:", json.dumps(r, ensure_ascii=False)[:500]); break
    d = r.get("Data") or {}
    its = (d.get("Items") or {}).get("Item") or d.get("Items") or []
    rows.extend(its)
    if len(rows) >= (d.get("TotalCount") or 0) or not its:
        break
    page += 1
print("InstanceBill 条数:", len(rows))
if rows and verbose:
    for it in rows[:80]:
        print(json.dumps(it, ensure_ascii=False))
else:
    # 汇总：产品 + 计费日 => 金额/用量
    from collections import defaultdict
    agg = defaultdict(lambda: [0.0, 0.0, 0.0, 0.0, ""])
    for it in rows:
        k = (it.get("ProductCode"), it.get("BillingDate"), it.get("Item"), it.get("ChargeItem"))
        a = agg[k]
        a[0] += float(it.get("PretaxAmount") or 0)
        a[1] += float(it.get("DeductedByResourcePackage") or 0)
        a[2] += float(it.get("PaymentAmount") or 0)
        a[3] += float(it.get("Usage") or 0)
        a[4] = it.get("UsageUnit") or a[4]
    for k in sorted(agg, key=lambda x: (str(x[0]), str(x[1]))):
        a = agg[k]
        if a[0] or a[1] or a[3]:
            print(f"{k[0]} | {k[1]} | 计费项={k[2]} | 用量={a[3]:.4f}{a[4]} | 应付={a[0]:.4f} | 资源包抵扣={a[1]:.4f} | 实付={a[2]:.4f}")