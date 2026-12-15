// CDN 私有 Bucket 回源：SetCdnDomainStagingConfig(oss_auth) → PublishStagingConfigToProduction
import crypto from "node:crypto";
import fs from "node:fs";

const env = fs.readFileSync("/root/.aliyun-ak.env", "utf8");
const get = (k) => {
  const m = env.match(new RegExp(k + "\\s+([A-Za-z0-9/+=_-]+)"));
  if (!m) throw new Error(`missing ${k}`);
  return m[1];
};

const [, , domain = "dl.nextbot.top"] = process.argv;
const pct = (s) => encodeURIComponent(String(s)).replace(
  /[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());

async function call(action, extra) {
  const params = {
    Action: action,
    Version: "2018-05-10",
    Format: "JSON",
    AccessKeyId: get("accessKeyId"),
    SignatureMethod: "HMAC-SHA1",
    SignatureVersion: "1.0",
    SignatureNonce: crypto.randomUUID(),
    Timestamp: new Date().toISOString().replace(/\.\d+Z$/, "Z"),
    DomainName: domain,
    ...extra,
  };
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
  console.log(action, "-> HTTP", res.status, text.slice(0, 400));
  if (res.status !== 200) process.exit(1);
}

await call("SetCdnDomainStagingConfig", {
  Functions: JSON.stringify([{
    functionName: "oss_auth",
    functionArgs: [
      { argName: "private_oss_auth", argValue: "on" },
    ],
  }]),
});
await call("PublishStagingConfigToProduction", { FunctionName: "oss_auth" });
