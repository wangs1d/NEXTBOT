/**
 * 记忆数据目录卫生（离线维护脚本）
 *
 * 解决的实际问题：atomic-json 在崩溃/并发下会留下孤儿 `*.tmp`，实测生产数据根
 * 累计 491 个、21MB；`agentic_memory/` 里还有多份历史 `.bak` 库与 4 套 embedding
 * 模型空间的向量库，合计占 71MB 中的大头。这些都不是记忆本身，却会拖慢目录扫描、
 * 备份和迁移。
 *
 * 默认只做 dry-run 报告，不加 --apply 不删任何文件。
 *
 * 用法（server 目录）：
 *   npx tsx scripts/memory-data-hygiene.ts
 *   npx tsx scripts/memory-data-hygiene.ts --apply --tmp-only
 *   npx tsx scripts/memory-data-hygiene.ts --apply --bak --vector
 *   npx tsx scripts/memory-data-hygiene.ts --dir=D:/AppData/Nextbot/data
 *
 * 安全边界：
 *   - 只删本脚本列出的文件模式，不递归删目录、不删 *.db 主库、不碰 *.json 正文；
 *   - 旧备份默认保留 7 天，tmp 默认保留 24 小时；
 *   - 当前模型空间的向量库永不删除（按文件名前缀识别）。
 */
import { readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";

import { getDataDir } from "../src/config/data-dir.js";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const tmpOnly = args.includes("--tmp-only");
const withBak = args.includes("--bak");
const withVector = args.includes("--vector");
const dirArg = args.find((a) => a.startsWith("--dir="))?.slice("--dir=".length);
const root = dirArg || getDataDir();

const num = (name: string, fallback: number) => {
  const raw = args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
};

const TMP_AGE_HOURS = num("tmp-age-hours", 24);
const BAK_AGE_DAYS = num("bak-age-days", 7);

/** 当前 embedding 模型空间（保持与 env 一致；改动模型后旧向量库才可清）。 */
const CURRENT_VECTOR_HINTS = (process.env.AGENT_MEMORY_EMBEDDING_MODEL || "bge-small-zh-v1.5")
  .split(/[/\\]/)
  .pop()!
  .toLowerCase();

type Candidate = { path: string; bytes: number; kind: string; mtime: Date };

const fmt = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)}MB`;

async function listFiles(dir: string): Promise<Array<{ name: string; path: string; mtime: Date; bytes: number }>> {
  const out: Array<{ name: string; path: string; mtime: Date; bytes: number }> = [];
  let entries: string[] = [];
  try {
    entries = await readdir(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    const path = join(dir, name);
    try {
      const info = await stat(path);
      if (info.isFile()) out.push({ name, path, mtime: info.mtime, bytes: info.size });
    } catch {
      /* 并发删除/权限 → 跳过 */
    }
  }
  return out;
}

const olderThan = (mtime: Date, ms: number) => Date.now() - mtime.getTime() > ms;

async function main() {
  console.log(`[hygiene] 数据根：${root}`);
  console.log(`[hygiene] 模式：${apply ? "APPLY（会删除）" : "DRY-RUN（只报告）"}`);
  const candidates: Candidate[] = [];

  // 1) 孤儿临时文件：两处目录（根 + agentic_memory），按 tmp-age-hours 过滤。
  for (const dir of [root, join(root, "agentic_memory")]) {
    for (const file of await listFiles(dir)) {
      if (!/\.tmp$/i.test(file.name)) continue;
      if (!olderThan(file.mtime, TMP_AGE_HOURS * 3600_000)) continue;
      candidates.push({ path: file.path, bytes: file.bytes, kind: "orphan-tmp", mtime: file.mtime });
    }
  }

  if (!tmpOnly) {
    // 2) 历史备份库：只认 agentic_memory 下明确的备份命名模式。
    if (withBak) {
      for (const file of await listFiles(join(root, "agentic_memory"))) {
        // 备份命名有两种：`xxx.db.bak-memopt-2026-11-20` 与 `agentic-memory.bak-20261120-*.db`。
        // 只按「主库名 + .bak/.backup」判定，不能要求文件以 .db 结尾——那会漏掉
        // 前者这类没有后缀的备份（实测漏掉 2 个共 17.7MB）。
        const isLiveDb = /^agentic-memory\.db(-wal|-shm)?$/i.test(file.name);
        const isBak = !isLiveDb && /^agentic-memory.*\.(bak|backup)/i.test(file.name);
        if (!isBak) continue;
        if (!olderThan(file.mtime, BAK_AGE_DAYS * 86400_000)) continue;
        candidates.push({ path: file.path, bytes: file.bytes, kind: "stale-db-backup", mtime: file.mtime });
      }
    }
    // 3) 非当前模型空间的向量库：文件名含模型名，保留当前模型。
    if (withVector) {
      for (const file of await listFiles(join(root, "agentic_memory"))) {
        if (!/^vectors-.*\.db$/i.test(file.name)) continue;
        const lower = file.name.toLowerCase();
        const current = lower.includes(CURRENT_VECTOR_HINTS) || lower.startsWith("vectors.db");
        if (current) continue;
        if (!olderThan(file.mtime, 7 * 86400_000)) continue;
        candidates.push({ path: file.path, bytes: file.bytes, kind: "stale-vector-db", mtime: file.mtime });
      }
    }
  }

  candidates.sort((a, b) => b.bytes - a.bytes);
  const byKind = new Map<string, { count: number; bytes: number }>();
  for (const c of candidates) {
    const slot = byKind.get(c.kind) ?? { count: 0, bytes: 0 };
    slot.count += 1;
    slot.bytes += c.bytes;
    byKind.set(c.kind, slot);
  }
  for (const [kind, slot] of byKind) {
    console.log(`[hygiene] ${kind}: ${slot.count} 个 / ${fmt(slot.bytes)}`);
  }
  const total = candidates.reduce((sum, c) => sum + c.bytes, 0);
  console.log(`[hygiene] 可回收合计：${fmt(total)}（${candidates.length} 个文件）`);

  if (!apply) {
    for (const c of candidates.slice(0, 12)) {
      console.log(`   - [${c.kind}] ${c.path} (${fmt(c.bytes)})`);
    }
    if (candidates.length > 12) console.log(`   … 其余 ${candidates.length - 12} 个略`);
    console.log("[hygiene] dry-run 结束；确认后加 --apply 执行（建议先 --tmp-only）。");
    return;
  }

  let removed = 0;
  let freed = 0;
  let failed = 0;
  for (const c of candidates) {
    try {
      await unlink(c.path);
      removed += 1;
      freed += c.bytes;
    } catch (err) {
      failed += 1;
      console.warn(`[hygiene] 删除失败 ${c.path}: ${err instanceof Error ? err.message : err}`);
    }
  }
  console.log(`[hygiene] 已删除 ${removed} 个 / ${fmt(freed)}；失败 ${failed} 个。`);
}

await main();
