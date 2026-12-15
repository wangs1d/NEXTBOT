// 创建 CDN 回源私有 OSS Bucket 所需的 RAM 角色与策略（官方 SLR 结构）
// AliyunCDNAccessingPrivateOSSRole + AliyunCDNAccessingPrivateOSSRolePolicy (oss:List*/oss:Get* 只读)
import crypto from "node:crypto";
import fs from "node:fs";

const env = fs.readFileSync("/root/.aliyun-ak.env", "utf8");
const get = (k) => env.match(new RegExp(k + "\\s+([A-Za-z0-9/+=_-]+)"))[1];

async function call(extra) {
  const params = {
    Action: "", Version: "2018-01-01", Format: "JSON",
    AccessKeyId: get("accessKeyId"), SignatureMethod: "HMAC-SHA1",
    SignatureVersion: "1.0", SignatureNonce: crypto.randomUUID(),
    Timestamp: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    ...extra,
  };
  const pct = (s) => encodeURIComponent(String(s)).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  const canonical = Object.keys(params).sort().map((k) => pct(k) + "=" + pct(params[k])).join("&");
  params.Signature = crypto.createHmac("sha1", get("accessKeySecret") + "&")
    .update("GET&" + pct("/") + "&" + pct(canonical)).digest("base64");
  const res = await fetch("https://ram.aliyuncs.com/?" + new URLSearchParams(params).toString());
  const text = await res.text();
  return { status: res.status, text: text.slice(0, 500) };
}

const TRUST = JSON.stringify({
  Statement: [{ Action: "sts:AssumeRole", Effect: "Allow", Principal: { Service: ["cdn.aliyuncs.com"] } }],
  Version: "1",
});
const POLICY = JSON.stringify({
  Version: "1",
  Statement: [{ Action: ["oss:List*", "oss:Get*"], Resource: "*", Effect: "Allow" }],
});

console.log("=== CreatePolicy ===");
let r = await call({ Action: "CreatePolicy", PolicyName: "AliyunCDNAccessingPrivateOSSRolePolicy", PolicyDocument: POLICY, Description: "CDN回源私有OSS Bucket只读授权" });
console.log(r.status, r.text);
console.log("=== CreateRole ===");
r = await call({ Action: "CreateRole", RoleName: "AliyunCDNAccessingPrivateOSSRole", AssumeRolePolicyDocument: TRUST, Description: "CDN回源私有OSS Bucket" });
console.log(r.status, r.text);
console.log("=== AttachPolicyToRole ===");
r = await call({ Action: "AttachPolicyToRole", PolicyType: "Custom", PolicyName: "AliyunCDNAccessingPrivateOSSRolePolicy", RoleName: "AliyunCDNAccessingPrivateOSSRole" });
console.log(r.status, r.text);
