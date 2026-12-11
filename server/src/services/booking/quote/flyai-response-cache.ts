/**
 * 飞猪 FlyAI 响应缓存（跨进程 / 跨端共享）
 *
 * 背景：flyai CLI 没有批量命令、也没有常驻服务模式，每条命令都是一次独立进程 +
 * 一次 MCP streamable_http 会话（本机实测：城市景点榜 1.5s、城市酒店池 3.9s）。
 * 而一次规划里同一份数据会被反复问：候选卡、行程核价、住宿卡、订票比价。
 * 原来的缓存只在进程内（TTL 10~30 分钟），服务一重启、或手机端与电脑端分别
 * 规划，同一份榜单就要重新出网。
 *
 * 这里做第二层缓存，落在 SQLite（跨进程/跨端/跨重启共享）：
 *   L1 进程内 Map（命中不碰磁盘）
 *   L2 data/flyai-cache.db（key = 命令 + 参数原文）
 *
 * TTL 按品类给，不搞一刀切：
 *   - 榜单/图文类（search-poi、keyword-search）：变化慢，6 小时
 *   - 价格/班次类（search-hotel、search-flight、search-train）：15 分钟
 *   - 其余 10 分钟
 * 只缓存 status=0 的成功信封；错误一律不缓存，下次仍走真实请求。
 *
 * 关闭：FLYAI_CACHE=0；库路径：FLYAI_CACHE_DB（默认 getDataDir()/flyai-cache.db）。
 */

import path from "node:path";
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";

import { getDataDir } from "../../../config/data-dir.js";

/**
 * 最小 SQLite 依赖面（node:sqlite 的 DatabaseSync 结构子集）。
 * 用运行时 require 而不是静态 import：老 Node 没有 node:sqlite 时只降级缓存，
 * 不能让整个报价链路跟着崩。
 */
interface SqliteStatement {
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): unknown;
}
interface SqliteConnection {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
}

interface CacheEntry {
  stdout: string;
  expiresAt: number;
}

/** 进程内 L1（最多保留 MAX_MEMORY_ENTRIES 条，超出淘汰最早写入的）。 */
const memory = new Map<string, CacheEntry>();
const MAX_MEMORY_ENTRIES = 512;
/** 单条响应上限：超过就不落库，避免一条大 JSON 把库撑爆。 */
const MAX_STDOUT_BYTES = 2 * 1024 * 1024;
/** 落库行保留 7 天后清理（过期行本来就取不到，只是别让库无限长）。 */
const PRUNE_AFTER_MS = 7 * 24 * 60 * 60_000;
const PRUNE_INTERVAL_MS = 60 * 60_000;

const TTL_BY_COMMAND: Record<string, number> = {
  "search-poi": 6 * 60 * 60_000,
  "keyword-search": 6 * 60 * 60_000,
  "fliggy-fast-search": 6 * 60 * 60_000,
  "search-hotel": 15 * 60_000,
  "search-hotels": 15 * 60_000,
  "search-flight": 15 * 60_000,
  "search-train": 15 * 60_000,
  "ai-search": 30 * 60_000,
};
const DEFAULT_TTL_MS = 10 * 60_000;

let db: SqliteConnection | null = null;
let dbUnavailable = false;
let lastPruneAt = 0;

function cacheDisabled(): boolean {
  return process.env.FLYAI_CACHE === "0";
}

/** 命令级 TTL（FLYAI_CACHE_TTL_MS 可整体覆盖，排查问题用）。 */
export function flyaiCacheTtlMs(args: string[]): number {
  const override = Number(process.env.FLYAI_CACHE_TTL_MS);
  if (Number.isFinite(override) && override > 0) return override;
  return TTL_BY_COMMAND[args[0] ?? ""] ?? DEFAULT_TTL_MS;
}

function cacheKey(args: string[]): string {
  // \u0001 不会出现在命令行参数里，用它拼键避免「a b|c」与「a|b c」撞键
  return args.join("\u0001");
}

function database(): SqliteConnection | null {
  if (db) return db;
  if (dbUnavailable || cacheDisabled()) return null;
  try {
    // Node ≥22 内置 node:sqlite（与 travel-poi-db 同一引擎），不引原生依赖
    const require = createRequire(import.meta.url);
    const { DatabaseSync } = require("node:sqlite") as {
      DatabaseSync: new (file: string) => SqliteConnection;
    };
    const file = process.env.FLYAI_CACHE_DB?.trim() || path.join(getDataDir(), "flyai-cache.db");
    mkdirSync(path.dirname(file), { recursive: true });
    const conn = new DatabaseSync(file);
    conn.exec("PRAGMA journal_mode = WAL;");
    conn.exec("PRAGMA busy_timeout = 2000;");
    conn.exec(
      `CREATE TABLE IF NOT EXISTS flyai_cache (
         key TEXT PRIMARY KEY,
         stdout TEXT NOT NULL,
         created_at INTEGER NOT NULL
       );`,
    );
    conn.exec("CREATE INDEX IF NOT EXISTS idx_flyai_cache_created ON flyai_cache(created_at);");
    db = conn;
    return db;
  } catch (err) {
    dbUnavailable = true;
    console.warn(
      `[flyai] 响应缓存库不可用，降级为进程内缓存: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

function rememberInMemory(key: string, stdout: string, expiresAt: number): void {
  if (memory.size >= MAX_MEMORY_ENTRIES) {
    const oldest = memory.keys().next();
    if (!oldest.done) memory.delete(oldest.value);
  }
  memory.set(key, { stdout, expiresAt });
}

/** 读缓存；未命中/已过期返回 null（过期行留给定期清理，不在读路径上做写）。 */
export function readCachedFlyaiStdout(args: string[]): string | null {
  if (cacheDisabled()) return null;
  const key = cacheKey(args);
  const now = Date.now();
  const hit = memory.get(key);
  if (hit) {
    if (hit.expiresAt > now) return hit.stdout;
    memory.delete(key);
  }
  const conn = database();
  if (!conn) return null;
  try {
    const row = conn
      .prepare("SELECT stdout, created_at FROM flyai_cache WHERE key = ?")
      .get(key) as { stdout: string; created_at: number } | undefined;
    if (!row) return null;
    const expiresAt = row.created_at + flyaiCacheTtlMs(args);
    if (expiresAt <= now) return null;
    rememberInMemory(key, row.stdout, expiresAt);
    return row.stdout;
  } catch {
    return null;
  }
}

/** 写缓存（L1 + L2）。落库失败不影响主链路，内存层仍然生效。 */
export function writeCachedFlyaiStdout(args: string[], stdout: string): void {
  if (cacheDisabled() || !stdout) return;
  if (Buffer.byteLength(stdout, "utf-8") > MAX_STDOUT_BYTES) return;
  const key = cacheKey(args);
  rememberInMemory(key, stdout, Date.now() + flyaiCacheTtlMs(args));
  const conn = database();
  if (!conn) return;
  try {
    conn
      .prepare(
        `INSERT INTO flyai_cache (key, stdout, created_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET stdout = excluded.stdout, created_at = excluded.created_at`,
      )
      .run(key, stdout, Date.now());
    pruneIfDue(conn);
  } catch {
    /* 落库失败忽略：缓存是加速手段，不能影响查询结果 */
  }
}

function pruneIfDue(conn: SqliteConnection): void {
  const now = Date.now();
  if (now - lastPruneAt < PRUNE_INTERVAL_MS) return;
  lastPruneAt = now;
  try {
    conn.prepare("DELETE FROM flyai_cache WHERE created_at < ?").run(now - PRUNE_AFTER_MS);
  } catch {
    /* 清理失败忽略 */
  }
}

/** 测试/运维用：清空两层缓存。 */
export function clearFlyaiResponseCache(): void {
  memory.clear();
  const conn = database();
  if (!conn) return;
  try {
    conn.prepare("DELETE FROM flyai_cache").run();
  } catch {
    /* 忽略 */
  }
}
