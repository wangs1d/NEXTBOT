// 给 AliyunCDNAccessingPrivateOSSRole 挂系统策略 AliyunOSSReadOnlyAccess
import crypto from "node:crypto";
import fs from "node:fs";

const env = fs.readFileSync("/root/.aliyun-ak.env", "utf8");
const get = (k) => env.match(new RegExp(k + "\\s+([A-Za-z0-9/+=_-]+)"))[1];

const params = {
  Action: "AttachPolicyToRole", Version: "2015-05-01", Format: "JSON",
  AccessKeyId: get("accessKeyId"), SignatureMethod: "HMAC-SHA1",
  SignatureVersion: "1.0", SignatureNonce: crypto.randomUUID(),
  Timestamp: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
  PolicyType: "System", PolicyName: "AliyunOSSReadOnlyAccess",
  RoleName: "AliyunCDNAccessingPrivateOSSRole",
};
const pct = (s) => encodeURIComponent(String(s)).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
const canonical = Object.keys(params).sort().map((k) => pct(k) + "=" + pct(params[k])).join("&");
params.Signature = crypto.createHmac("sha1", get("accessKeySecret") + "&")
  .update("GET&" + pct("/") + "&" + pct(canonical)).digest("base64");
const res = await fetch("https://ram.aliyuncs.com/?" + new URLSearchParams(params).toString());
console.log(res.status, (await res.text()).slice(0, 400));
