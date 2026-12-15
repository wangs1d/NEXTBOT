// 阿里云 CDN 上传证书并绑定域名（RPC V1 签名，无 SDK 依赖）
// 用法: node /root/upload-cdn-cert.mjs <domain> <certName> <fullchain.pem> <privkey.pem>
// AK 从 /root/.aliyun-ak.env 读取（格式: accessKeyId <id> / accessKeySecret <secret>）
import crypto from "node:crypto";
import fs from "node:fs";

const [, , domain = "dl.nextbot.top", certName = `le-${Date.now()}`, certPath, keyPath] = process.argv;
const env = fs.readFileSync("/root/.aliyun-ak.env", "utf8");
const get = (k) => {
  const m = env.match(new RegExp(k + "\\s+([A-Za-z0-9/+=_-]+)"));
  if (!m) throw new Error(`missing ${k} in /root/.aliyun-ak.env`);
  return m[1];
};

const params = {
  Action: "SetCdnDomainSSLCertificate",
  Version: "2018-05-10",
  Format: "JSON",
  AccessKeyId: get("accessKeyId"),
  SignatureMethod: "HMAC-SHA1",
  SignatureVersion: "1.0",
  SignatureNonce: crypto.randomUUID(),
  Timestamp: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
  DomainName: domain,
  CertName: certName,
  CertDomain: domain,
  SSLProtocol: "on",
  SSLPub: fs.readFileSync(certPath, "utf8"),
  SSLPri: fs.readFileSync(keyPath, "utf8"),
};

// RFC3986 percent-encode
const pct = (s) => encodeURIComponent(String(s)).replace(
  /[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
const canonical = Object.keys(params).sort()
  .map((k) => pct(k) + "=" + pct(params[k])).join("&");
const stringToSign = "POST&" + pct("/") + "&" + pct(canonical);
params.Signature = crypto.createHmac("sha1", get("accessKeySecret") + "&")
  .update(stringToSign).digest("base64");

const res = await fetch("https://cdn.aliyuncs.com/", {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(params).toString(),
});
const text = await res.text();
console.log("HTTP", res.status);
console.log(text.slice(0, 800));
if (!/"Code"\s*:/.test(text) || res.status !== 200) {
  console.log("=> 可能成功（无 Code 字段即无错误）");
} else {
  process.exit(1);
}
