/**
 * 画像抽取状态账本（profileExtractionStatus，2026-12-20 · 第二阶段收尾）
 *
 * 背景：实时路径（T1，统一抽取捎带 profileOps）与夜间批（T2，读 turn-wal 全量重扫）
 * 是两套并存的画像抽取触发。同一轮对话一旦在 T1 已成功完成画像抽取，T2 不应再拿它
 * 重抽一遍——重复抽取既是 token 浪费，也会因两边证据 sourceId 不同（eventId vs
 * wal:ts）而让同一事实走两次候选/审计。
 *
 * 方案：每轮在 finalizeTurn 时把事件 id（eventId）随 WAL patch 行落盘；T1 的成功
 * 路径调用 `markProfileExtractionDone(actorId, sourceEventId)` 记账；T2 读 WAL 时按
 * `eventId` 查询 `isProfileExtractionDone`，已完成的事件直接跳过，只消费真实路径
 * 失败或未处理（无 eventId / 抽取失败 / 低信号未触发画像）的 backlog。
 *
 * 幂等：追加式 JSONL（一行一个状态事件），进程内缓存 Map<actorId\0eventId, status>。
 * 写入失败只降级为「T2 仍会重抽」（无害），不阻塞主链路。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { getDataDir } from "../config/data-dir.js";

const STATUS_FILE = "profile-extraction-status.jsonl";

export type ProfileExtractionStatus = "done" | "failed" | "pending";

interface StatusRow {
  actorId: string;
  eventId: string;
  status: ProfileExtractionStatus;
  /** 抽取器版本：便于将来「换 revision 全量重算」时按版本过滤。 */
  revision?: string;
  /**
   * 实时路径实际送入抽取器的文本指纹（2026-12-20）。
   * 实时 T1 只送首个句子（≤200 字），一条消息多句时后半句只有 T2 的全量 WAL 能覆盖；
   * T2 只有在「WAL 全文指纹 == 已抽取文本指纹」时才能跳过该轮，否则仍要补抽。
   */
  textHash?: string;
  ts: string;
}

/** 文本指纹口径（与 T2 折叠后的 WAL userText 同一归一化：压缩空白）。 */
export function profileCoveredTextHash(text: string | undefined | null): string | undefined {
  const normalized = (text ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[。！？!?.,，;；]+$/u, "");
  if (!normalized) return undefined;
  return createHash("sha1").update(normalized).digest("hex");
}

let cache: { path: string; states: Map<string, StatusRow>; loaded: boolean } | null = null;

function statusFilePath(): string {
  return join(getDataDir(), STATUS_FILE);
}

function keyOf(actorId: string, eventId: string): string {
  return `${actorId}\u0000${eventId}`;
}

function loadStates(): Map<string, StatusRow> {
  const p = statusFilePath();
  if (cache && cache.path === p && cache.loaded) return cache.states;
  const states = new Map<string, StatusRow>();
  try {
    if (existsSync(p)) {
      for (const line of readFileSync(p, "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const row = JSON.parse(line) as Partial<StatusRow>;
          if (!row.actorId || !row.eventId || !row.status) continue;
          states.set(keyOf(row.actorId, row.eventId), {
            actorId: row.actorId,
            eventId: row.eventId,
            status: row.status,
            ...(row.revision ? { revision: row.revision } : {}),
            ...(row.textHash ? { textHash: row.textHash } : {}),
            ts: typeof row.ts === "string" ? row.ts : "",
          });
        } catch {
          /* 单行损坏忽略：最多退回重抽 */
        }
      }
    }
  } catch {
    /* 读失败按空账本处理：T2 会兜底重抽 */
  }
  cache = { path: p, states, loaded: true };
  return states;
}

function appendRow(row: StatusRow): void {
  const p = statusFilePath();
  try {
    mkdirSync(dirname(p), { recursive: true });
    appendFileSync(p, `${JSON.stringify(row)}\n`, "utf8");
  } catch (err) {
    console.log(`[profile-extraction-status] 状态落盘失败（忽略，T2 会兜底）: ${err}`);
  }
}

/** 实时路径完成画像抽取后记账（同一 eventId 只影响 T2 的跳过判断）。 */
export function markProfileExtractionStatus(
  actorId: string,
  eventId: string,
  status: ProfileExtractionStatus,
  revision?: string,
  coveredText?: string,
): void {
  const a = actorId.trim();
  const e = eventId.trim();
  if (!a || !e) return;
  const textHash = status === "done" ? profileCoveredTextHash(coveredText) : undefined;
  const row: StatusRow = {
    actorId: a,
    eventId: e,
    status,
    ...(revision ? { revision } : {}),
    ...(textHash ? { textHash } : {}),
    ts: new Date().toISOString(),
  };
  const states = loadStates();
  states.set(keyOf(a, e), row);
  appendRow(row);
}

export function markProfileExtractionDone(
  actorId: string,
  eventId: string,
  revision?: string,
  coveredText?: string,
): void {
  markProfileExtractionStatus(actorId, eventId, "done", revision, coveredText);
}

/**
 * T2 判断某事件是否已在实时路径成功完成过画像抽取。
 * 传 fullUserText 时要求「已抽取文本指纹」与 WAL 全文一致才返回 true（多句消息仍交给 T2 补抽）。
 */
export function isProfileExtractionDone(
  actorId: string,
  eventId: string | undefined | null,
  fullUserText?: string,
): boolean {
  const e = (eventId ?? "").trim();
  if (!e) return false;
  const row = loadStates().get(keyOf(actorId.trim(), e));
  if (!row || row.status !== "done") return false;
  if (fullUserText === undefined) return true;
  if (!row.textHash) return false;
  return row.textHash === profileCoveredTextHash(fullUserText);
}

/** 仅测试用：清空进程内缓存（模拟重启后从磁盘恢复）。 */
export function resetProfileExtractionStatusCacheForTests(): void {
  cache = null;
}