// CDN URL 鉴权（老版 API 2014-11-11 SetCdnDomainConfigs，ConfigList）
import crypto from "node:crypto";
import fs from "node:fs";
const env = fs.readFileSync("/root/.aliyun-ak.env", "utf8");
const get = (k) => env.match(new RegExp(k + "\\s+([A-Za-z0-9/+=_-]+)"))[1];
const [, , domain, key1, key2, delta = "86400"] = process.argv;
const configList = [
  { config: "auth_type", value: "type_a" },
  { config: "auth_key1", value: key1 },
  { config: "auth_key2", value: key2 },
  { config: "auth_delta", value: delta },
];
const params = {
  Action: "SetCdnDomainConfigs", Version: "2014-11-11", Format: "JSON",
  AccessKeyId: get("accessKeyId"), SignatureMethod: "HMAC-SHA1",
  SignatureVersion: "1.0", SignatureNonce: crypto.randomUUID(),
  Timestamp: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
  DomainName: domain, ConfigList: JSON.stringify(configList),
};
const pct = (s) => encodeURIComponent(String(s)).replace(/[!'()*]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
const canonical = Object.keys(params).sort().map(k => pct(k) + "=" + pct(params[k])).join("&");
params.Signature = crypto.createHmac("sha1", get("accessKeySecret") + "&")
  .update("POST&" + pct("/") + "&" + pct(canonical)).digest("base64");
const res = await fetch("https://cdn.aliyuncs.com/", { method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(params).toString() });
console.log("HTTP", res.status, (await res.text()).slice(0, 400));
