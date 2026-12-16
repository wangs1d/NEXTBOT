#!/usr/bin/env python3
"""查询阿里云 CDN 资源包与计费方式（RPC 签名，不依赖 SDK）。"""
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

def call(action, version, params, host="cdn.aliyuncs.com"):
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
        with urllib.request.urlopen(url, timeout=20) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        body = e.read().decode()
        return {"__error": e.code, "body": body[:600]}

if __name__ == "__main__":
    which = sys.argv[1] if len(sys.argv) > 1 else "packages"
    if which == "packages":
        print(json.dumps(call("DescribeCdnUserResourcePackage", "2018-05-10", {"Status": "Valid"}), ensure_ascii=False, indent=1))
    elif which == "billtype":
        print(json.dumps(call("DescribeCdnUserBillType", "2018-05-10",
                              {"StartTime": sys.argv[2], "EndTime": sys.argv[3]}), ensure_ascii=False, indent=1))
    elif which == "raw":
        print(json.dumps(call(sys.argv[2], "2018-05-10", dict(a.split("=", 1) for a in sys.argv[3:])), ensure_ascii=False, indent=1))