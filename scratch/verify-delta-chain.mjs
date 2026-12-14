// 端到端验证：按 manifest 的三个补丁，从各自基线真实还原出 0.2.9，逐字节比对目标包。
// 复用 make-apk-delta.mjs 的 PAIDLT01 格式定义，独立实现 apply 以防生成器自证。
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const sha256 = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
const MAGIC = Buffer.from("PAIDLT01", "ascii");

function apply(base, patch) {
  if (patch.subarray(0, 8).compare(MAGIC) !== 0) throw new Error("魔数不符");
  let p = 8;
  const hlen = patch.readUInt32LE(p); p += 4;
  const header = JSON.parse(patch.subarray(p, p + hlen).toString("utf8")); p += hlen;
  if (base.length !== header.baseSize) throw new Error(`baseSize 不符 ${base.length}!=${header.baseSize}`);
  const out = Buffer.allocUnsafe(header.targetSize);
  let w = 0;
  while (p < patch.length) {
    const op = patch[p++];
    if (op === 0) {
      const len = patch.readUInt32LE(p); p += 4;
      patch.copy(out, w, p, p + len); p += len; w += len;
    } else if (op === 1) {
      const off = Number(patch.readBigUInt64LE(p)); p += 8;
      const len = patch.readUInt32LE(p); p += 4;
      base.copy(out, w, off, off + len); w += len;
    } else throw new Error("未知指令 " + op);
  }
  if (w !== header.targetSize) throw new Error(`长度不符 ${w}!=${header.targetSize}`);
  return { out, header };
}

const m = JSON.parse(readFileSync("scratch/client-manifest.android.final.json", "utf8"));
const target = "scratch/NEXTBOT-0.2.9.apk";
const targetSha = sha256(target);
console.log(`目标包 0.2.9 sha256=${targetSha}`);
console.log(`manifest 全量 sha256=${m.sha256}  ${targetSha === m.sha256 ? "OK" : "MISMATCH"}`);

const bases = {
  "0.2.6": "scratch/apk-0.2.6-orig/NEXTBOT-0.2.6-orig.apk",
  "0.2.7": "scratch/apk-0.2.7-base/NEXTBOT-0.2.7.apk",
  "0.2.8": "scratch/apk-0.2.8-base/NEXTBOT-0.2.8.apk",
};

let allOk = true;
for (const [ver, info] of Object.entries(m.patches)) {
  const patchPath = "scratch/" + info.url.split("/").pop();
  const patch = readFileSync(patchPath);
  const basePath = bases[ver];
  const base = readFileSync(basePath);
  const checks = [];
  checks.push(["补丁 sha256", sha256(patchPath) === info.sha256]);
  checks.push(["补丁 size", patch.length === info.size]);
  checks.push(["基线 size", base.length === info.baseSize]);
  let restored = null;
  try {
    const r = apply(base, patch);
    restored = r.out;
    checks.push(["还原长度", r.out.length === Buffer.byteLength(readFileSync(target))]);
  } catch (e) {
    checks.push([`还原异常:${e.message}`, false]);
  }
  if (restored) {
    const got = createHash("sha256").update(restored).digest("hex");
    checks.push(["还原sha256==0.2.9", got === targetSha]);
  }
  const bad = checks.filter(([, ok]) => !ok);
  if (bad.length) allOk = false;
  console.log(`\n[${ver} → 0.2.9] ${bad.length ? "FAIL" : "PASS"}`);
  for (const [name, ok] of checks) console.log(`  ${ok ? "OK  " : "FAIL"} ${name}`);
}
console.log(`\n总结果: ${allOk ? "全部通过，三档存量版本均可差量还原到 0.2.9" : "存在失败项"}`);
process.exit(allOk ? 0 : 1);
