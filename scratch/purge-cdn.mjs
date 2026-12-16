// 刷新阿里云 CDN 缓存（RPC V1 签名，无 SDK 依赖）
// 用法: node /root/purge-cdn.mjs <url> [url2 ...]
import crypto from "node:crypto";
import fs from "node:fs";

const urls = process.argv.slice(2);
if (!urls.length) throw new Error("usage: node purge-cdn.mjs <url> [...]");
const env = fs.readFileSync("/root/.aliyun-ak.env", "utf8");
const get = (k) => {
  const m = env.match(new RegExp("^" + k + "\\s+([A-Za-z0-9/+=_-]+)", "m"));
  if (!m) throw new Error(`missing ${k} in /root/.aliyun-ak.env`);
  return m[1];
};

const params = {
  Action: "RefreshObjectCaches",
  Version: "2018-05-10",
  Format: "JSON",
  AccessKeyId: get("accessKeyId"),
  SignatureMethod: "HMAC-SHA1",
  SignatureVersion: "1.0",
  SignatureNonce: crypto.randomUUID(),
  Timestamp: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
  ObjectPath: urls.join("\n"),
  ObjectType: "File",
};

const pct = (s) =>
  encodeURIComponent(String(s)).replace(
    /[!'()*]/g,
    (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase(),
  );
const canonical = Object.keys(params)
  .sort()
  .map((k) => pct(k) + "=" + pct(params[k]))
  .join("&");
const stringToSign = "POST&" + pct("/") + "&" + pct(canonical);
params.Signature = crypto
  .createHmac("sha1", get("accessKeySecret") + "&")
  .update(stringToSign)
  .digest("base64");

const res = await fetch("https://cdn.aliyuncs.com/", {
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(params).toString(),
});
const text = await res.text();
console.log("HTTP", res.status);
console.log(text.slice(0, 500));
if (res.status !== 200 || /"Code"\s*:/.test(text)) process.exit(1);
