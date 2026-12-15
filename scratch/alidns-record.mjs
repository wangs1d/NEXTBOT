// 阿里云 DNS 记录查询/切换（V1 签名）
// 用法:
//   node alidns-record.mjs get              → 查看 dl.nextbot.top 当前记录
//   node alidns-record.mjs toA             → 切换为 A 47.98.122.29
//   node alidns-record.mjs toCNAME         → 切换为 CNAME dl.nextbot.top.w.kunlunaq.com
import crypto from "node:crypto";
import fs from "node:fs";

const env = fs.readFileSync("/root/.aliyun-ak.env", "utf8");
const get = (k) => env.match(new RegExp(k + "\\s+([A-Za-z0-9/+=_-]+)"))[1];

const DOMAIN = "nextbot.top";
const RR = "dl";
const CNAME_TARGET = "dl.nextbot.top.w.kunlunaq.com";
const A_TARGET = "47.98.122.29";

async function call(extra) {
  const params = {
    Action: "", Version: "2015-01-09", Format: "JSON",
    AccessKeyId: get("accessKeyId"), SignatureMethod: "HMAC-SHA1",
    SignatureVersion: "1.0", SignatureNonce: crypto.randomUUID(),
    Timestamp: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    ...extra,
  };
  const pct = (s) => encodeURIComponent(String(s)).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  const canonical = Object.keys(params).sort().map((k) => pct(k) + "=" + pct(params[k])).join("&");
  params.Signature = crypto.createHmac("sha1", get("accessKeySecret") + "&")
    .update("GET&" + pct("/") + "&" + pct(canonical)).digest("base64");
  const url = "https://alidns.aliyuncs.com/?" + new URLSearchParams(params).toString();
  const res = await fetch(url);
  const text = await res.text();
  if (!res.ok) throw new Error(text.slice(0, 300));
  return JSON.parse(text);
}

async function findRecordId(wantType) {
  const j = await call({ Action: "DescribeDomainRecords", DomainName: DOMAIN, RRKeyword: RR });
  const rec = (j.DomainRecords?.Record || []).find((r) => r.RR === RR && r.Type === wantType);
  return rec ? rec.RecordId : null;
}

const mode = process.argv[2] || "get";

if (mode === "get") {
  const j = await call({ Action: "DescribeDomainRecords", DomainName: DOMAIN });
  for (const r of j.DomainRecords?.Record || []) {
    console.log(`${r.RR}\t${r.Type}\t${r.Value}\tTTL=${r.TTL}\t${r.RecordId}`);
  }
} else if (mode === "toA" || mode === "toCNAME") {
  const type = mode === "toA" ? "A" : "CNAME";
  const value = mode === "toA" ? A_TARGET : CNAME_TARGET;
  const current = mode === "toA" ? "CNAME" : "A";
  let id = await findRecordId(current);
  if (id) {
    await call({ Action: "UpdateDomainRecord", RecordId: id, RR: RR, Type: type, Value: value, TTL: "600" });
    console.log(`updated record ${id}: ${current} -> ${type} ${value}`);
  } else {
    // 目标类型已存在则跳过；否则新建
    id = await findRecordId(type);
    if (id) {
      console.log(`already ${type}, skip`);
    } else {
      const j = await call({ Action: "AddDomainRecord", DomainName: DOMAIN, RR: RR, Type: type, Value: value, TTL: "600" });
      console.log(`added record ${j.RecordId}: ${type} ${value}`);
    }
  }
}
