import { backgroundRuntime } from "../services/background-scheduler.js";
/**
 * 评测/测试 actor 数据的识别与 TTL 自动清除（2026-12-02，用户决策）。
 *
 * 规则（用户原话口径）：「只要是测试的这些数据，测试完一概直接清理，用 TTL」。
 * 即：测试内容不进夜间批、不等定时任务——按 TTL 过期即清。
 *
 * 机制：
 *   - 识别：`isEvalActorId` 前缀白名单（宁漏不误删真实账号）；
 *   - TTL：以「该 actor 最后一次写入时间」为基准（库表时间戳 / 文件 mtime /
 *     WAL 行 ts），超过 `AGENT_EVAL_ACTOR_TTL_MIN`（默认 30 分钟）即清。
 *     正在跑的测试持续产生新写入 → 时间戳不断刷新 → 不会被中途清掉；
 *     测试一结束，最迟 TTL 后被服务端 5 分钟一次的扫描清掉；
 *   - 清除：库走 `eraseActorRowsOnline`（在线、WAL 安全、不伪造完成），
 *     文件/流水走原子重写或删除。
 *
 * 服务端经 `startEvalActorTtlSweeper()` 常驻扫描；手动脚本
 * `npm run maintain:purge-eval-actors` 共用同一份白名单，可立即全量清。
 */
import { readdir, readFile, writeFile, rename, rm, stat } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Database as SqliteDatabase } from "better-sqlite3";

import { isTestActorId } from "../agent/actor-id.js";
import { eraseActorRowsOnline } from "./memory-erasure.js";
import type { LegacySlotKv } from "./append-slot-kv.js";

/** 测试/评测身份白名单：命中即视为可清除。 */
export const EVAL_ACTOR_PATTERNS: RegExp[] = [
  /^profile-(?:battery|sens|uv|eval|probe|demo|b47|cold|inc-[in]|stale|tool)-/i,
  /^persona-e2e-/i,
  /^probe[-.]/i,
  /^perf-(?:load|probe|after|final|prefix|weather)/i,
  /^eval-acc-/i,
  /^e2e-/i,
  /^bench(?:-|$)/i,
  /^test-/i,
  /^debug-(?:photo|probe)/i,
  /^inst\.probe/i,
  /^photo-probe/i,
  /^probe$/i,
  /^user-a$/i,
  /^u$/i,
  /^u1$/i,
  /^leak-(?:probe|test)-/i,
  /^mem\d+-/i,
  /^mem-test-/i,
  /^xiaoyu-e2e/i,
  /^session-mvp/i,
  /^smoke-/i,
  /^verify-images-/i,
  /^caps-probe-/i,
  /^llm-check-/i,
  /^m31-/i,
  /^pool-probe-/i,
  /^diag_test_actor$/i,
  /^presence-test-/i,
  // 2026-12-13 延迟诊断探针造的临时访客（探针已删，记忆行按 TTL 清）
  /^guest_(?:slow|timing)/i,
];

export function isEvalActorId(id: string): boolean {
  // 测试身份契约（test:/probe:/fixture:/e2e:/bench: 前缀 + 历史启发式）即用户
  // 2026-12-02 拍板的「测试数据测试完一概清理」口径，与夜间批过滤共用同一判定。
  if (isTestActorId(id)) return true;
  return EVAL_ACTOR_PATTERNS.some((re) => re.test(id));
}

/* ───────────────────────── TTL 配置 ───────────────────────── */

export function evalActorTtlMs(): number {
  const raw = Number.parseInt(process.env.AGENT_EVAL_ACTOR_TTL_MIN ?? "", 10);
  const minutes = Number.isFinite(raw) && raw > 0 ? raw : 30;
  return minutes * 60_000;
}

export function evalTtlSweepIntervalMs(): number {
  const raw = Number.parseInt(process.env.AGENT_EVAL_TTL_SWEEP_MIN ?? "", 10);
  const minutes = Number.isFinite(raw) && raw > 0 ? raw : 5;
  return minutes * 60_000;
}

export interface EvalPurgeSummary {
  dbActors: number;
  dbRows: number;
  /** 长期记忆图（hm_nodes/hm_edges）里被清掉的测试 actor / 节点数 */
  humanActors: number;
  humanNodes: number;
  kvSessions: number;
  userFactFiles: number;
  profileDirs: number;
  walLines: number;
  journalEntries: number;
  errors: string[];
}

function emptySummary(): EvalPurgeSummary {
  return { dbActors: 0, dbRows: 0, humanActors: 0, humanNodes: 0, kvSessions: 0, userFactFiles: 0, profileDirs: 0, walLines: 0, journalEntries: 0, errors: [] };
}

/* ───────────────────── 库内活动时间与过期判定 ───────────────────── */

/** 各 actor 表的「最后活动时间」候选列；缺列/缺表静默跳过。 */
const ACTIVITY_SOURCES: ReadonlyArray<readonly [table: string, column: string]> = [
  ["structured_facts", "updated_at"],
  ["ledger_records", "created_at"],
  ["bridge_links", "created_at"],
  ["memory_kv_slots", "updated_at"],
  ["memory_write_receipts", "created_at"],
  ["commitments", "updated_at"],
  ["memory_events", "recorded_at"],
  ["memory_events", "event_time"],
  ["memory_reinforcement", "last_access_at"],
  ["provenance_edges", "created_at"],
  ["memory_compile_ops", "applied_at"],
];

/** 该 actor 在库内的最后活动时间（ISO 字符串按字典序即时间序；无记录返回 null）。 */
export function latestEvalActivity(db: SqliteDatabase, actorId: string): string | null {
  let latest: string | null = null;
  for (const [table, column] of ACTIVITY_SOURCES) {
    try {
      const row = db
        .prepare(`SELECT MAX(${JSON.stringify(column).replace(/"/g, '"')}) AS t FROM "${table.replace(/"/g, '""')}" WHERE actor_id = ?`)
        .get(actorId) as { t: string | null } | undefined;
      const t = row?.t;
      if (typeof t === "string" && (!latest || t > latest)) latest = t;
    } catch {
      /* 表/列不存在 → 跳过 */
    }
  }
  return latest;
}

function isExpired(latestIso: string | null, ttlMs: number, now = Date.now()): boolean {
  // 无任何时间戳 = 陈旧残留（老代码写的没有时间戳列），按过期处理
  if (!latestIso) return true;
  const t = Date.parse(latestIso);
  if (!Number.isFinite(t)) return true;
  return now - t > ttlMs;
}

/* ───────────────────── 文件/流水的 TTL 清理 ───────────────────── */

async function latestFileMtimeMs(path: string): Promise<number> {
  let latest = 0;
  try {
    const info = await stat(path);
    if (info.isFile()) return info.mtimeMs;
    for (const name of await readdir(path)) {
      latest = Math.max(latest, await latestFileMtimeMs(join(path, name)));
    }
  } catch {
    /* 读不到 → 0（视为陈旧） */
  }
  return latest;
}

async function purgeWalFile(path: string, ttlMs: number, summary: EvalPurgeSummary): Promise<void> {
  const raw = await readFile(path, "utf8");
  const now = Date.now();
  const kept: string[] = [];
  let removed = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as { actorId?: unknown; ts?: unknown };
      if (typeof parsed.actorId === "string" && isEvalActorId(parsed.actorId)) {
        const t = typeof parsed.ts === "string" ? Date.parse(parsed.ts) : NaN;
        // 无 ts 的测试行按过期处理（诊断流水，不值得保守）
        if (!Number.isFinite(t) || now - t > ttlMs) {
          removed += 1;
          continue;
        }
      }
    } catch {
      /* 坏行保留，不因解析失败丢原文 */
    }
    kept.push(line);
  }
  if (removed > 0) {
    const tmp = `${path}.purge-tmp`;
    await writeFile(tmp, kept.length ? `${kept.join("\n")}\n` : "", "utf8");
    await rename(tmp, path);
    summary.walLines += removed;
  }
}

async function purgeTextStoresByTtl(dataDir: string, ttlMs: number, summary: EvalPurgeSummary): Promise<void> {
  const now = Date.now();

  const walDir = join(dataDir, "turn-wal");
  if (existsSync(walDir)) {
    for (const name of await readdir(walDir)) {
      const path = join(walDir, name);
      try {
        if (name.endsWith(".jsonl")) {
          await purgeWalFile(path, ttlMs, summary);
        } else if (name === "actors") {
          // 账号隔离后的目录布局（2026-12-13）：逐账号清过期测试轮次
          for (const actorDirName of await readdir(path)) {
            const actorDir = join(path, actorDirName);
            for (const f of await readdir(actorDir)) {
              if (!f.endsWith(".jsonl")) continue;
              await purgeWalFile(join(actorDir, f), ttlMs, summary);
            }
          }
        } else if (name.endsWith(".json")) {
          // checkpoint：actorId → ts(ms) 映射表；过期的测试键直接删
          const raw = await readFile(path, "utf8");
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          let changed = false;
          for (const key of Object.keys(parsed)) {
            if (!isEvalActorId(key)) continue;
            const ts = parsed[key];
            const t = typeof ts === "number" ? ts : typeof ts === "string" ? Date.parse(ts) : NaN;
            if (!Number.isFinite(t) || now - t > ttlMs) {
              delete parsed[key];
              changed = true;
            }
          }
          if (changed) {
            const tmp = `${path}.purge-tmp`;
            await writeFile(tmp, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
            await rename(tmp, path);
          }
        }
      } catch (err) {
        summary.errors.push(`turn-wal/${name}: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  const journalDir = join(dataDir, "journal");
  if (existsSync(journalDir)) {
    for (const name of await readdir(journalDir)) {
      if (!isEvalActorId(name.replace(/\.(md|json|jsonl)$/i, ""))) continue;
      try {
        const path = join(journalDir, name);
        const latest = await latestFileMtimeMs(path);
        if (latest > 0 && now - latest <= ttlMs) continue; // 还在写，留着
        await rm(path, { recursive: true, force: true });
        summary.journalEntries += 1;
      } catch (err) {
        summary.errors.push(`journal/${name}: ${err instanceof Error ? err.message : err}`);
      }
    }
  }

  // 抽取 checkpoint：不清理的话夜间批会一直「补跑」幽灵 actor
  const extractCheckpoint = join(dataDir, "profile-extract-checkpoint.json");
  if (existsSync(extractCheckpoint)) {
    try {
      const raw = await readFile(extractCheckpoint, "utf8");
      const parsed = JSON.parse(raw) as { actors?: Record<string, unknown> };
      if (parsed?.actors && typeof parsed.actors === "object") {
        let changed = false;
        for (const key of Object.keys(parsed.actors)) {
          if (!isEvalActorId(key)) continue;
          const ts = parsed.actors[key];
          const t = typeof ts === "string" ? Date.parse(ts) : NaN;
          if (!Number.isFinite(t) || now - t > ttlMs) {
            delete parsed.actors[key];
            changed = true;
          }
        }
        if (changed) {
          const tmp = `${extractCheckpoint}.purge-tmp`;
          await writeFile(tmp, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
          await rename(tmp, extractCheckpoint);
        }
      }
    } catch (err) {
      summary.errors.push(`profile-extract-checkpoint: ${err instanceof Error ? err.message : err}`);
    }
  }
}

/* ───────────────────── 两个入口 ───────────────────── */

type EvalActorHumanMemory = {
  /** actorId → 该 actor 在长期记忆图里的最后写入/触碰时间（ISO） */
  listActorActivity(): Map<string, string>;
  /** 级联删除该 actor 的节点/版本/边/社区，返回删除节点数 */
  clearActorMemory(actorId: string): number;
};

/**
 * TTL 清除：只清「最后写入已超过 TTL」的测试 actor。正在跑的测试（持续写入）
 * 不会被中途清掉；测试结束最迟 TTL + 一个扫描周期后被清。
 */
export async function purgeExpiredEvalActors(opts: {
  db?: SqliteDatabase | null;
  dataDir?: string;
  kv?: LegacySlotKv | null;
  /** 长期记忆图（human-memory.sqlite）：探针/测试数据的主要落点 */
  humanMemory?: EvalActorHumanMemory | null;
  ttlMs?: number;
}): Promise<EvalPurgeSummary> {
  const summary = emptySummary();
  const ttlMs = opts.ttlMs ?? evalActorTtlMs();
  const now = Date.now();

  if (opts.db) {
    try {
      const counts = collectActorsWithData(opts.db);
      for (const actorId of counts.keys()) {
        if (!isEvalActorId(actorId)) continue;
        const latest = latestEvalActivity(opts.db, actorId);
        if (!isExpired(latest, ttlMs, now)) continue;
        const result = eraseActorRowsOnline(opts.db, actorId);
        summary.dbActors += 1;
        summary.dbRows += result.removed;
      }
    } catch (err) {
      summary.errors.push(`db: ${err instanceof Error ? err.message : err}`);
    }
  }

  // 长期记忆图：测试 actor 的节点/边从这里真正消失，夜间批也不会再枚举到它们。
  if (opts.humanMemory) {
    try {
      for (const [actorId, latestIso] of opts.humanMemory.listActorActivity()) {
        if (!isEvalActorId(actorId)) continue;
        if (!isExpired(latestIso, ttlMs, now)) continue;
        summary.humanNodes += opts.humanMemory.clearActorMemory(actorId);
        summary.humanActors += 1;
      }
    } catch (err) {
      summary.errors.push(`human: ${err instanceof Error ? err.message : err}`);
    }
  }

  // KV 会话：测试会话是诊断暂存，按「条目内最新时间戳」判 TTL；无时间戳即清。
  if (opts.kv?.listSessionIds && opts.kv.applyPatch) {
    try {
      for (const sessionId of opts.kv.listSessionIds()) {
        if (!isEvalActorId(sessionId)) continue;
        const snapshot = opts.kv.getSnapshot(sessionId);
        const entries = snapshot?.entries ?? {};
        const keys = Object.keys(entries);
        if (keys.length === 0) continue;
        let latestMs = 0;
        for (const value of Object.values(entries)) {
          const text = JSON.stringify(value);
          for (const match of text.matchAll(/"(?:recalledAt|updatedAt|ts)"\s*:\s*"([^"]+)"/g)) {
            const t = Date.parse(match[1]!);
            if (Number.isFinite(t) && t > latestMs) latestMs = t;
          }
        }
        if (latestMs > 0 && now - latestMs <= ttlMs) continue;
        const result = await opts.kv.applyPatch(
          sessionId,
          snapshot!.revision,
          keys.map((key) => ({ key, op: "delete" as const })),
        );
        if (result.ok) summary.kvSessions += 1;
      }
    } catch (err) {
      summary.errors.push(`kv: ${err instanceof Error ? err.message : err}`);
    }
  }

  if (opts.dataDir) {
    const factsDir = join(opts.dataDir, "user-facts");
    if (existsSync(factsDir)) {
      try {
        for (const name of await readdir(factsDir)) {
          if (!name.endsWith(".json") || !isEvalActorId(name.replace(/\.json$/, ""))) continue;
          const path = join(factsDir, name);
          const mtime = (await stat(path).catch(() => null))?.mtimeMs ?? 0;
          if (mtime > 0 && now - mtime <= ttlMs) continue;
          await rm(path, { force: true });
          summary.userFactFiles += 1;
        }
      } catch (err) {
        summary.errors.push(`user-facts: ${err instanceof Error ? err.message : err}`);
      }
    }
    const profilesDir = join(opts.dataDir, "user_profiles");
    if (existsSync(profilesDir)) {
      try {
        for (const name of await readdir(profilesDir)) {
          if (!isEvalActorId(name)) continue;
          const path = join(profilesDir, name);
          const latest = await latestFileMtimeMs(path);
          if (latest > 0 && now - latest <= ttlMs) continue;
          await rm(path, { recursive: true, force: true });
          summary.profileDirs += 1;
        }
      } catch (err) {
        summary.errors.push(`user_profiles: ${err instanceof Error ? err.message : err}`);
      }
    }
    await purgeTextStoresByTtl(opts.dataDir, ttlMs, summary);
  }

  return summary;
}

/** 从库中收集仍持有数据的 actor（排除 clear barrier 墓碑）。 */
export function collectActorsWithData(db: SqliteDatabase): Map<string, number> {
  const counts = new Map<string, number>();
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all() as Array<{ name: string }>;
  for (const table of tables) {
    // barrier 是擦除墓碑，必须保留，不算残留数据
    if (table.name === "memory_actor_clear_barriers") continue;
    const cols = db.prepare(`PRAGMA table_info("${table.name.replace(/"/g, '""')}")`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === "actor_id")) continue;
    const rows = db.prepare(`SELECT actor_id AS id, COUNT(*) AS n FROM "${table.name}" GROUP BY actor_id`).all() as Array<{ id: string; n: number }>;
    for (const row of rows) {
      if (typeof row.id !== "string" || !row.id) continue;
      counts.set(row.id, (counts.get(row.id) ?? 0) + row.n);
    }
  }
  return counts;
}

/**
 * 全量清除（不看 TTL）：手动脚本 `purge-eval-actors --apply` 用。
 * 库 + KV + 全部文件/流水一次性清空测试内容。
 */
export async function purgeEvalActors(opts: {
  db?: SqliteDatabase | null;
  dataDir?: string;
  kv?: LegacySlotKv | null;
}): Promise<EvalPurgeSummary> {
  return purgeExpiredEvalActors({ ...opts, ttlMs: Number.MAX_SAFE_INTEGER });
}

/* ───────────────────── 服务端常驻扫描 ───────────────────── */

let sweepTimer: (() => void) | null = null;
let sweepDb: SqliteDatabase | null = null;

/**
 * 常驻 TTL 扫描（服务端启动时调用，默认每 5 分钟一轮）。
 * `AGENT_EVAL_TTL_SWEEP_MIN=0` 可关闭。
 */
export function startEvalActorTtlSweeper(opts: {
  dataDir: string;
  kv?: LegacySlotKv | null;
  humanMemory?: EvalActorHumanMemory | null;
  openDb: () => SqliteDatabase;
}): void {
  if (sweepTimer) return;
  const intervalMs = evalTtlSweepIntervalMs();
  if (process.env.AGENT_EVAL_TTL_SWEEP_MIN === "0") return;
  sweepDb = opts.openDb();
  sweepTimer = backgroundRuntime.schedule({
    name: "eval-actor-ttl-sweep",
    owner: "memory",
    criticality: "low",
    intervalMs,
    firstDelayMs: intervalMs,
    skipWhenBusy: true,
    timeoutMs: 120_000,
    run: async () => {
      try {
        const summary = await purgeExpiredEvalActors({
          db: sweepDb,
          dataDir: opts.dataDir,
          kv: opts.kv ?? null,
          humanMemory: opts.humanMemory ?? null,
        });
        if (
          summary.dbActors > 0 || summary.humanActors > 0 || summary.kvSessions > 0 || summary.userFactFiles > 0 ||
          summary.profileDirs > 0 || summary.walLines > 0 || summary.journalEntries > 0
        ) {
          console.log(
            `[eval-ttl] 过期测试数据已清: 库 actor=${summary.dbActors}(${summary.dbRows} 行) ` +
              `长期记忆 actor=${summary.humanActors}(${summary.humanNodes} 节点) KV=${summary.kvSessions} ` +
              `user-facts=${summary.userFactFiles} profiles=${summary.profileDirs} wal=${summary.walLines} journal=${summary.journalEntries}` +
              (summary.errors.length ? ` errors=[${summary.errors.join("; ")}]` : ""),
          );
        }
      } catch (err) {
        console.warn("[eval-ttl] 扫描失败（忽略）:", err instanceof Error ? err.message : err);
      }
    },
  });
  console.log(`[eval-ttl] 测试数据 TTL 扫描已启动（间隔 ${Math.round(intervalMs / 60_000)}min，TTL ${Math.round(evalActorTtlMs() / 60_000)}min）`);
}

export function stopEvalActorTtlSweeper(): void {
  if (sweepTimer) {
    sweepTimer();
    sweepTimer = null;
  }
  try {
    sweepDb?.close();
  } catch {
    /* 已关闭 */
  }
  sweepDb = null;
}
