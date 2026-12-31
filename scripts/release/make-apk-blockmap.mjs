#!/usr/bin/env node
/**
 * 安装包块级差分索引（blockmap）生成（安卓 APK，纯 Node、无原生依赖）。
 *
 * 用法：
 *   node scripts/release/make-apk-blockmap.mjs <新包.apk> [--out <file>] [--version x.y.z] [--base <旧包.apk>]
 *
 * 产出：
 *   - `<版本>-<随机8位>.blockmap`（默认写到系统临时目录 `nextbot-apk-blockmap/`，
 *     不落桌面/仓库；上传云端后即可删除，--out 可显式指定）：只依赖「新包」本身，
 *     不需要任何旧版基线包，每发一版生成一次即可，任意旧版本都能拿它对上。
 *   - stdout 打印可直接粘进 client-manifest.android.json 的 JSON 片段
 *     （sha256 + blockmap），含目标包 sha256、blockmap 地址/大小/sha256。
 *   - 传 --base 时附带估算：旧包能本地复用多少字节、需要走 Range 拉多少字节、
 *     合并后多少个缺失区间（仅统计，不影响产物）。
 *
 * 格式（小端，v2 内容定义分块 / CDC）：
 *   "NBAPKBM2" | u32 headerLen | header JSON(utf8) | chunkCount 条记录
 *   header: { chunking:"cdc-gear1", minSize, avgSize, maxSize,
 *             targetSize, targetSha256, chunkCount, hash:"sha256:8" }
 *   每条记录 16 字节：u32 offset | u32 length | u64 hash
 *   分块算法：Gear 滚动哈希（xorshift32 查表，见 GEAR_TABLE），块长到
 *   minSize 后低 log2(avgSize) 位为 0 即切块，最长不超过 maxSize。
 *   客户端（apk_blockmap_patcher.dart）用同一张表与同一算法扫描旧包：
 *   固定 4KB 对齐块在 APK 插入大资产后整体错位会 0 命中；CDC 边界由内容
 *   决定，同一段字节即使整体偏移也能重新对上（0.2.11→0.2.12 实测从 0%
 *   恢复到可复用 ~40MB）。
 */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const MAGIC = Buffer.from("NBAPKBM2", "ascii");
const CHUNKING = "cdc-gear1";
const MIN_SIZE = 4096;
const AVG_SIZE = 16384; // 必须是 2 的幂；mask = avgSize - 1
const MAX_SIZE = 65536;
/** 合并缺失区间时容忍的间隙：与客户端 kBlockmapMergeGap 一致 */
const MERGE_GAP = 128 * 1024;

/** Gear 滚动哈希查表：xorshift32(0x9e3779b9)，必须与 Dart 端逐位一致 */
function buildGearTable() {
  const t = new Uint32Array(256);
  let x = 0x9e3779b9;
  for (let i = 0; i < 256; i += 1) {
    x ^= x << 13;
    x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5;
    x >>>= 0;
    t[i] = x;
  }
  return t;
}
const GEAR_TABLE = buildGearTable();

function fail(message) {
  console.error(`[blockmap] ${message}`);
  process.exit(1);
}

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function chunkHash(buf, start, len) {
  const digest = createHash("sha256")
    .update(buf.subarray(start, start + len))
    .digest();
  return digest.readBigUInt64LE(0);
}

function u32(n) {
  const b = Buffer.allocUnsafe(4);
  b.writeUInt32LE(n >>> 0, 0);
  return b;
}

function human(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

/** 按 CDC（Gear 滚动哈希）把整个 buffer 切块；与客户端 _planSync 算法一致 */
function splitChunks(buf) {
  const mask = AVG_SIZE - 1;
  const out = [];
  let start = 0;
  let h = 0;
  for (let i = 0; i < buf.length; i += 1) {
    h = ((h << 1) + GEAR_TABLE[buf[i]]) >>> 0;
    const len = i + 1 - start;
    if (len >= MAX_SIZE || (len >= MIN_SIZE && (h & mask) === 0)) {
      out.push({ offset: start, length: len, hash: chunkHash(buf, start, len) });
      start = i + 1;
      h = 0;
    }
  }
  if (start < buf.length) {
    out.push({
      offset: start,
      length: buf.length - start,
      hash: chunkHash(buf, start, buf.length - start),
    });
  }
  return out;
}

/** 估算用：与客户端完全同一算法（扫描旧包建索引、按目标块命中/缺失、合并区间） */
function estimateWithBase(base, targetChunks) {
  const target = targetChunks.target;
  const chunks = targetChunks.chunks;
  const index = new Map();
  const lengths = new Map();
  for (const c of splitChunks(base)) {
    if (!index.has(c.hash)) {
      index.set(c.hash, c.offset);
      lengths.set(c.hash, c.length);
    }
  }
  const count = chunks.length;
  const hits = new Array(count).fill(-1);
  let copyBytes = 0;
  let missingBytes = 0;
  for (let i = 0; i < count; i += 1) {
    const c = chunks[i];
    const off = index.get(c.hash);
    if (off !== undefined && lengths.get(c.hash) === c.length) {
      hits[i] = off;
      copyBytes += c.length;
    } else {
      missingBytes += c.length;
    }
  }
  // 连续缺失块成段，再合并间隙 <= MERGE_GAP 的段（与客户端逻辑一致）
  const missingRuns = [];
  let start = -1;
  for (let i = 0; i < count; i += 1) {
    if (hits[i] < 0) {
      if (start < 0) start = i;
    } else if (start >= 0) {
      missingRuns.push([start, i]);
      start = -1;
    }
  }
  if (start >= 0) missingRuns.push([start, count]);
  const mergedRuns = [];
  for (const run of missingRuns) {
    if (mergedRuns.length > 0) {
      const prevEnd = mergedRuns[mergedRuns.length - 1][1];
      const prevEndByte = prevEnd < count ? chunks[prevEnd].offset : target.length;
      const runStartByte = chunks[run[0]].offset;
      if (runStartByte - prevEndByte <= MERGE_GAP) {
        mergedRuns[mergedRuns.length - 1][1] = run[1];
        continue;
      }
    }
    mergedRuns.push([run[0], run[1]]);
  }
  const ranges = mergedRuns.map(([s, e]) => [
    chunks[s].offset,
    e < count ? chunks[e].offset : target.length,
  ]);
  const rangeBytes = ranges.reduce((acc, [s, e]) => acc + (e - s), 0);
  return {
    copyBytes,
    missingBytes,
    rangeCount: ranges.length,
    rangeBytes,
    ranges,
    targetSize: target.length,
  };
}

// ── 参数解析 ──
const rawArgs = [];
let outOverride = null;
let versionOverride = null;
let baseArg = null;
{
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--out") {
      outOverride = argv[i + 1] ?? null;
      i += 1;
    } else if (a === "--version") {
      versionOverride = argv[i + 1] ?? null;
      i += 1;
    } else if (a === "--base") {
      baseArg = argv[i + 1] ?? null;
      i += 1;
    } else {
      rawArgs.push(a);
    }
  }
}
const targetArg = rawArgs[0];
if (!targetArg) {
  console.log(
    "用法: node scripts/release/make-apk-blockmap.mjs <新包.apk> [--out <file>] [--version x.y.z] [--base <旧包.apk>]",
  );
  process.exit(1);
}
const targetPath = resolve(targetArg);
if (!existsSync(targetPath)) fail(`新包不存在: ${targetPath}`);
if (baseArg && !existsSync(resolve(baseArg))) fail(`旧包不存在: ${resolve(baseArg)}`);

const target = readFileSync(targetPath);
if (target.length < MIN_SIZE) fail("安装包小于一个最小分块，不需要 blockmap");
if (target.length > 0xffffffff) fail("安装包超过 4GB，当前 u32 偏移格式不支持");

const started = Date.now();
const chunks = splitChunks(target);
const header = {
  chunking: CHUNKING,
  minSize: MIN_SIZE,
  avgSize: AVG_SIZE,
  maxSize: MAX_SIZE,
  targetSize: target.length,
  targetSha256: sha256Hex(target),
  chunkCount: chunks.length,
  hash: "sha256:8",
};
const headerBuf = Buffer.from(JSON.stringify(header), "utf8");
const recordsBuf = Buffer.allocUnsafe(chunks.length * 16);
for (let i = 0; i < chunks.length; i += 1) {
  const c = chunks[i];
  recordsBuf.writeUInt32LE(c.offset, i * 16);
  recordsBuf.writeUInt32LE(c.length, i * 16 + 4);
  recordsBuf.writeBigUInt64LE(c.hash, i * 16 + 8);
}
const blockmap = Buffer.concat([MAGIC, u32(headerBuf.length), headerBuf, recordsBuf]);

const versionMatch = basename(targetPath).match(/(\d+\.\d+\.\d+)/);
const toVersion = versionOverride ?? (versionMatch ? versionMatch[1] : "apk");
const outDir = join(tmpdir(), "nextbot-apk-blockmap");
mkdirSync(outDir, { recursive: true });
const outPath = resolve(
  outOverride ??
    join(outDir, `${toVersion}-${randomBytes(4).toString("hex")}.blockmap`),
);
writeFileSync(outPath, blockmap);

console.log(
  `[blockmap] 生成耗时 ${((Date.now() - started) / 1000).toFixed(1)}s，` +
    `目标 ${human(target.length)}，内容定义分块 ${chunks.length} 个（CDC ${MIN_SIZE}/${AVG_SIZE}/${MAX_SIZE}）`,
);
console.log(
  `[blockmap] 文件 ${outPath}（${human(blockmap.length)}，${blockmap.length} 字节）`,
);

if (baseArg) {
  const base = readFileSync(resolve(baseArg));
  const est = estimateWithBase(base, { target, chunks });
  console.log(
    `[blockmap] 估算（旧包 ${human(base.length)}）：本地复用 ${human(est.copyBytes)}，` +
      `需下载 ${human(est.rangeBytes)}（原始缺失 ${human(est.missingBytes)}，` +
      `合并为 ${est.rangeCount} 个 Range 区间），节省 ${(100 - (est.rangeBytes / target.length) * 100).toFixed(1)}%`,
  );
}

console.log("\n粘贴到 client-manifest.android.json 的字段：\n");
console.log(
  JSON.stringify(
    {
      sha256: header.targetSha256,
      blockmap: {
        // 下载域名用 CDN 签名域名（源站 /downloads 已于 2026-12-15 对公网关闭）
        url: `https://dl.nextbot.top/${basename(outPath)}`,
        size: blockmap.length,
        sha256: sha256Hex(blockmap),
      },
    },
    null,
    2,
  ),
);