#!/usr/bin/env python3
import json, sys
sys.path.insert(0, "/root")
from aliyun_bill import call

r = call("QueryAccountTransactions", "2017-12-14", {"PageNum": 1, "PageSize": 50,
    "CreateTimeStart": "2026-11-01T00:00:00Z", "CreateTimeEnd": "2026-12-19T00:00:00Z"})
print(json.dumps(r, ensure_ascii=False)[:6000])