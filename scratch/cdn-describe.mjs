// 查询 CDN 域名状态。用法: node /root/cdn-describe.mjs <domain>
import crypto from "node:crypto";
import fs from "node:fs";
const env = fs.readFileSync("/root/.aliyun-ak.env", "utf8");
const get = (k) => env.match(new RegExp(k + "\\s+([A-Za-z0-9/+=_-]+)"))[1];
const [, , domain = "dl.nextbot.top"] = process.argv;
const params = {
  Action: "DescribeCdnDomainDetail", Version: "2018-05-10", Format: "JSON",
  AccessKeyId: get("accessKeyId"), SignatureMethod: "HMAC-SHA1",
  SignatureVersion: "1.0", SignatureNonce: crypto.randomUUID(),
  Timestamp: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
  DomainName: domain,
};
const pct = (s) => encodeURIComponent(String(s)).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
const canonical = Object.keys(params).sort().map(k => pct(k) + "=" + pct(params[k])).join("&");
params.Signature = crypto.createHmac("sha1", get("accessKeySecret") + "&")
  .update("POST&" + pct("/") + "&" + pct(canonical)).digest("base64");
const res = await fetch("https://cdn.aliyuncs.com/", { method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(params).toString() });
const text = await res.text();
console.log("HTTP", res.status);
console.log("RAW:", text.slice(0, 800));
try {
  const j = JSON.parse(text);
  const d = j.DomainDetail ?? j;
  console.log(JSON.stringify({ Cname: d.Cname, Status: d.DomainStatus ?? d.Status, Scope: d.Scope, BusinessType: d.BusinessType, SslProtocol: d.SslProtocol }, null, 1));
} catch { console.log(text.slice(0, 400)); }
