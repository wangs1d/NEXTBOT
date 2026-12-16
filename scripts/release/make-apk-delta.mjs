#!/usr/bin/env node
/**
 * 安装包差量补丁生成（安卓 APK / 桌面 exe 通用，纯 Node、无原生依赖）。
 *
 * 用法：
 *   node scripts/release/make-apk-delta.mjs <旧版安装包> <新版安装包> [输出.patch]
 *
 * 输出：
 *   - 补丁文件（默认 <旧版本号>-to-<新版本号>.patch，版本号取文件名里的 x.y.z）
 *   - stdout 打印可直接粘进 client-manifest.<platform>.json 的 JSON 片段，
 *     含全量包 sha256/大小、补丁 sha256/大小、旧包大小。
 *   - 生成后立即用内置 apply 还原一遍并比对 sha256；不一致直接退出非 0。
 *
 * 为什么不用 bsdiff/HDiffPatch：那两者要么需要本地编译的二进制，要么需要
 * 原生库（Android 还得进 NDK + JNI）。本脚本与客户端共用同一份自研补丁格式
 * （PAIDLT01），服务端离线生成、客户端纯 Dart 合成，链路里没有任何原生依赖。
 * 匹配算法是 rsync 式「块弱校验 + 逐字节确认 + 命中后向后扩展」，对「大部分
 * 字节未变、只有局部重编译」的安装包效果接近整包二进制差分。
 *
 * 补丁格式（小端）：
 *   "PAIDLT01" | u32 headerLen | header JSON | 若干指令
 *   header: { baseSize, targetSize, targetSha256, blockSize }
 *   指令 0：ADD  u32 len + len 字节
 *   指令 1：COPY u64 offset + u32 len
 */
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, statSync, existsSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const MAGIC = Buffer.from("PAIDLT01", "ascii");
const BLOCK = 4096;
const MASK = 0xffff;

function fail(message) {
  console.error(`[delta] ${message}`);
  process.exit(1);
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function versionOf(file) {
  const m = basename(file).match(/(\d+\.\d+\.\d+)/);
  return m ? m[1] : null;
}

/** 4096 字节块的滚动弱校验（rsync 同款 a/b 累加，按 16 位取模） */
function weakOfBuffer(buf, start, len) {
  let a = 0;
  let b = 0;
  for (let i = 0; i < len; i++) {
    const v = buf[start + i];
    a = (a + v) & MASK;
    b = (b + (len - i) * v) & MASK;
  }
  return (a << 16) | b;
}

function rollWeak(weak, outByte, inByte, len) {
  let a = weak >>> 16;
  let b = weak & MASK;
  a = (a - outByte + inByte) & MASK;
  b = (b - len * outByte + a) & MASK;
  return (a << 16) | b;
}

/**
 * 生成补丁。返回 { patch, stats }。
 * 说明：匹配只在 4096 对齐块上建立索引，命中后逐字节向后扩展——
 * APK 内条目边界不对齐时依旧能吃到「未变长段」。
 */
function makePatch(base, target) {
  const baseLen = base.length;
  const targetLen = target.length;
  if (baseLen < BLOCK) fail("旧包小于一个块，直接全量更划算，不生成补丁");

  // 索引：弱校验 → 候选偏移列表（同类碰撞再用 memcmp 确认）
  const index = new Map();
  for (let off = 0; off + BLOCK <= baseLen; off += BLOCK) {
    const weak = weakOfBuffer(base, off, BLOCK);
    const list = index.get(weak);
    if (list) list.push(off);
    else index.set(weak, [off]);
  }

  const ops = []; // {type:'add', buf} | {type:'copy', off, len}
  let literalStart = 0;
  let pos = 0;
  let weak = targetLen >= BLOCK ? weakOfBuffer(target, 0, BLOCK) : 0;
  let copyBytes = 0;
  let addBytes = 0;

  const flushAdd = (end) => {
    if (end > literalStart) {
      const buf = target.subarray(literalStart, end);
      ops.push({ type: "add", buf });
      addBytes += buf.length;
    }
  };

  while (pos + BLOCK <= targetLen) {
    const candidates = index.get(weak);
    let matched = 0;
    let matchedOff = 0;
    if (candidates) {
      for (const off of candidates) {
        // Buffer.compare(target, targetStart, targetEnd, sourceStart, sourceEnd)
        // 比较的是 source（target 缓冲）[pos,pos+BLOCK) 与 base [off,off+BLOCK)
        if (target.compare(base, off, off + BLOCK, pos, pos + BLOCK) === 0) {
          matched = BLOCK;
          matchedOff = off;
          break;
        }
      }
    }
    if (matched === 0) {
      const out = target[pos];
      const next = pos + BLOCK;
      weak = rollWeak(weak, out, target[next], BLOCK);
      pos++;
      continue;
    }
    // 命中：先把前面未匹配的字节作为 ADD 落盘，再向后扩展
    flushAdd(pos);
    let len = matched;
    while (
      pos + len < targetLen &&
      matchedOff + len < baseLen &&
      target[pos + len] === base[matchedOff + len]
    ) {
      len++;
    }
    ops.push({ type: "copy", off: matchedOff, len });
    copyBytes += len;
    pos += len;
    literalStart = pos;
    if (pos + BLOCK <= targetLen) weak = weakOfBuffer(target, pos, BLOCK);
  }
  flushAdd(targetLen);

  const header = {
    baseSize: baseLen,
    targetSize: targetLen,
    targetSha256: sha256(target),
    blockSize: BLOCK,
  };
  const headerBuf = Buffer.from(JSON.stringify(header), "utf8");
  const chunks = [MAGIC, u32(headerBuf.length), headerBuf];
  for (const op of ops) {
    if (op.type === "add") {
      chunks.push(Buffer.from([0]), u32(op.buf.length), op.buf);
    } else {
      chunks.push(Buffer.from([1]), u64(op.off), u32(op.len));
    }
  }
  return {
    patch: Buffer.concat(chunks),
    stats: { ops: ops.length, addBytes, copyBytes },
  };
}

function u32(n) {
  const b = Buffer.allocUnsafe(4);
  b.writeUInt32LE(n >>> 0, 0);
  return b;
}

function u64(n) {
  const b = Buffer.allocUnsafe(8);
  b.writeBigUInt64LE(BigInt(n), 0);
  return b;
}

/** 内置还原（与客户端同一格式）：用于生成后自校验 */
function applyPatch(base, patch) {
  if (patch.compare(MAGIC, 0, MAGIC.length, 0, MAGIC.length) !== 0) {
    fail("补丁魔数不匹配");
  }
  let p = MAGIC.length;
  const headerLen = patch.readUInt32LE(p);
  p += 4;
  const header = JSON.parse(patch.subarray(p, p + headerLen).toString("utf8"));
  p += headerLen;
  if (base.length !== header.baseSize) fail("旧包大小与补丁头不一致");
  const out = Buffer.allocUnsafe(header.targetSize);
  let w = 0;
  while (p < patch.length) {
    const op = patch[p++];
    if (op === 0) {
      const len = patch.readUInt32LE(p);
      p += 4;
      patch.copy(out, w, p, p + len);
      p += len;
      w += len;
    } else if (op === 1) {
      const off = Number(patch.readBigUInt64LE(p));
      p += 8;
      const len = patch.readUInt32LE(p);
      p += 4;
      base.copy(out, w, off, off + len);
      w += len;
    } else {
      fail(`未知指令 ${op}`);
    }
  }
  if (w !== header.targetSize) fail(`还原长度 ${w} 与目标 ${header.targetSize} 不一致`);
  if (sha256(out) !== header.targetSha256) fail("还原结果 sha256 与目标不一致");
  return out;
}

function human(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

// --from / --to：显式指定版本键（不传则从文件名里的 x.y.z 猜；文件名不带
// 版本号时如 NEXTBOT.apk，猜出来是错的——build_apk.ps1 会显式传 pubspec 版本）。
// 顺序扫描剔除选项对：先 indexOf 再 splice 会让第二个下标失效（2026-12-14
// 实测 --to 被当成输出文件名，补丁落成 "--to"）。
const rawArgs = [];
let fromVersionOverride = null;
let toVersionOverride = null;
{
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--from") {
      fromVersionOverride = argv[i + 1] ?? null;
      i += 1;
    } else if (a === "--to") {
      toVersionOverride = argv[i + 1] ?? null;
      i += 1;
    } else {
      rawArgs.push(a);
    }
  }
}
const [baseArg, targetArg, outArg] = rawArgs;
if (!baseArg || !targetArg) {
  console.log("用法: node scripts/release/make-apk-delta.mjs <旧包> <新包> [输出.patch] [--from x.y.z] [--to x.y.z]");
  process.exit(1);
}
const basePath = resolve(baseArg);
const targetPath = resolve(targetArg);
if (!existsSync(basePath)) fail(`旧包不存在: ${basePath}`);
if (!existsSync(targetPath)) fail(`新包不存在: ${targetPath}`);

const base = readFileSync(basePath);
const target = readFileSync(targetPath);
const started = Date.now();
const { patch, stats } = makePatch(base, target);
console.log(
  `[delta] 生成耗时 ${((Date.now() - started) / 1000).toFixed(1)}s，` +
    `指令 ${stats.ops} 条（COPY ${human(stats.copyBytes)} / ADD ${human(stats.addBytes)}）`,
);
applyPatch(base, patch);
console.log("[delta] 还原校验通过（sha256 一致）");

const fromVersion = fromVersionOverride ?? versionOf(basePath) ?? basename(basePath);
const toVersion = toVersionOverride ?? versionOf(targetPath) ?? basename(targetPath);
// 补丁文件名带随机后缀（2026-12-15）：`0.2.9-to-0.2.10.patch` 这种名字太好猜，
// 补丁放在 OSS 上（桶 public-read，CDN 回源依赖），猜到名字就能绕过 CDN 直拉。
// 随机名 + 清单只向登录账号下发地址，让直链无法被扫描命中。
const outPath = resolve(
  outArg ??
    join(
      dirname(targetPath),
      `${fromVersion}-to-${toVersion}-${randomBytes(4).toString("hex")}.patch`,
    ),
);
writeFileSync(outPath, patch);

const fullSha = sha256(target);
console.log(`[delta] 旧包 ${human(base.length)} → 新包 ${human(target.length)}`);
console.log(
  `[delta] 补丁 ${outPath}（${human(patch.length)}，节省 ` +
    `${(100 - (patch.length / target.length) * 100).toFixed(1)}%）`,
);
console.log("\n粘贴到 client-manifest.<platform>.json 的字段：\n");
console.log(
  JSON.stringify(
    {
      sha256: fullSha,
      patches: {
        [fromVersion]: {
          // 下载域名用 CDN 签名域名（源站 /downloads 已于 2026-12-15 对公网关闭）
          url: `https://dl.nextbot.top/${basename(outPath)}`,
          size: patch.length,
          sha256: sha256(patch),
          baseSize: base.length,
        },
      },
    },
    null,
    2,
  ),
);
