#!/usr/bin/env python3
"""通用阿里云 RPC 调用：python3 aliyun_rpc.py <host> <version> <action> [k=v ...]"""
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


def call(host, version, action, params=None):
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
    p.update({k: str(v) for k, v in (params or {}).items()})
    q = "&".join(
        f"{urllib.parse.quote(k, safe='')}={urllib.parse.quote(v, safe='')}"
        for k, v in sorted(p.items())
    )
    sts = f"GET&{urllib.parse.quote('/', safe='')}&{urllib.parse.quote(q, safe='')}"
    sig = base64.b64encode(
        hmac.new((SK + "&").encode(), sts.encode(), hashlib.sha1).digest()
    ).decode()
    url = f"https://{host}/?Signature={urllib.parse.quote(sig, safe='')}&{q}"
    try:
        with urllib.request.urlopen(url, timeout=25) as r:
            return json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        return {"__error": e.code, "body": e.read().decode()[:800]}


if __name__ == "__main__":
    host, version, action = sys.argv[1], sys.argv[2], sys.argv[3]
    params = dict(a.split("=", 1) for a in sys.argv[4:])
    print(json.dumps(call(host, version, action, params), ensure_ascii=False, indent=1))