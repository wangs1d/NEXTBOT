#!/usr/bin/env python3
"""查询阿里云 BSS 账单 / 余额（RPC 签名，不依赖 SDK，读取 /root/.ossutilconfig）。"""
import base64, hashlib, hmac, json, sys, urllib.parse, urllib.request, uuid
from datetime import datetime, timezone

def creds():
    ak = sk = None
    with open("/root/.ossutilconfig") as f:
        for line in f:
            line = line.strip()
            if line.startswith("accessKeyID="):
                ak = line.split("=", 1)[1]
            elif line.startswith("accessKeySecret="):
                sk = line.split("=", 1)[1]
    return ak, sk

AK, SK = creds()

def call(action, version, params, host="bssopenapi.aliyuncs.com"):
    p = {
        "Action": action,
        "Version": version,
        "Format": "JSON",
        "AccessKeyId": AK,
        "SignatureMethod": "HMAC-SHA1",
        "SignatureVersion": "1.0",
        "SignatureNonce": uuid.uuid4().hex,
        "Timestamp": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }
    p.update({k: str(v) for k, v in params.items() if v is not None})
    q = "&".join(f"{urllib.parse.quote(k, safe='')}={urllib.parse.quote(v, safe='')}"
                 for k, v in sorted(p.items()))
    sts = f"GET&{urllib.parse.quote('/', safe='')}&{urllib.parse.quote(q, safe='')}"
    sig = base64.b64encode(hmac.new((SK + "&").encode(), sts.encode(), hashlib.sha1).digest()).decode()
    url = f"https://{host}/?Signature={urllib.parse.quote(sig, safe='')}&{q}"
    try:
        with urllib.request.urlopen(url, timeout=25) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        body = e.read().decode()
        return {"__error": e.code, "body": body[:800]}

if __name__ == "__main__":
    which = sys.argv[1] if len(sys.argv) > 1 else "balance"
    if which == "balance":
        print(json.dumps(call("QueryAccountBalance", "2017-12-14", {}), ensure_ascii=False, indent=1))
    elif which == "overview":
        print(json.dumps(call("QueryBillOverview", "2017-12-14", {"BillingCycle": sys.argv[2]}), ensure_ascii=False, indent=1))
    elif which == "bill":
        cycle = sys.argv[2]
        page = 1
        items = []
        while True:
            r = call("QueryBill", "2017-12-14", {"BillingCycle": cycle, "PageNum": page, "PageSize": 100})
            if r.get("__error") or not r.get("Success"):
                print(json.dumps(r, ensure_ascii=False)[:1000]); break
            d = r["Data"]
            its = (d.get("Items") or {}).get("Item") or []
            items.extend(its)
            if len(items) >= d.get("TotalCount", 0) or not its:
                break
            page += 1
        out = sys.argv[3] if len(sys.argv) > 3 else ""
        if out:
            open(out, "w").write(json.dumps(items, ensure_ascii=False))
        for it in items:
            print(it.get("PaymentTime", "")[:10], it.get("ProductName"), "|", it.get("Item"), "|", it.get("PretaxAmount"), "|", it.get("PaymentAmount"), "|", it.get("ResourcePackageDeduct", ""))
    elif which == "raw":
        print(json.dumps(call(sys.argv[2], "2017-12-14", dict(a.split("=", 1) for a in sys.argv[3:])), ensure_ascii=False, indent=1))