/**
 * 画像写入审计（Profile Write Audit，2026-12-02）。
 *
 * 动机：排查「为什么没记住 / 为什么重复」时，此前要翻三处日志
 * （ProfileAggregator 的 decisions、ProfilePlaces 的同一性判定、commit 的钩子），
 * 且三处措辞不同、没有统一的「这次写入到底做了什么」。
 *
 * 本模块把一次写入的决策记成结构化记录：谁写的、加了什么、被哪条判据拦下、
 * 为什么拦。进程内环形缓冲（默认 200 条）+ 可选 JSONL 落地，供
 * /api/profile/* 诊断接口与人工复盘使用。
 *
 * 设计取舍：
 *   - **不落库**：审计是诊断工具不是事实，重启即可丢；需要长期留存的场景
 *     用 env 打开 JSONL 追加。
 *   - **有界**：环形缓冲固定上限，避免长跑进程内存增长。
 *   - **永不抛错**：审计失败绝不影响画像主链路。
 */

import { appendFileSync } from "node:fs";

export type ProfileAuditStage =
  | "extract" // LLM 抽取得到操作
  | "gate" // 自动写入分流闸（稳定事实 / 瞬时状态 / 不确定）
  | "identity" // 同一性判定（字段路由/单行制/实体/语义）
  | "apply" // 确定性落位
  | "commit" // 唯一落盘口
  | "places"; // 地点实体合并

export type ProfileAuditOutcome =
  | "added"
  | "updated"
  | "deleted"
  | "dropped" // 被判据拦下（重复/噪声/越权）
  | "unchanged" // 落盘前比对无变化
  | "skipped";

export interface ProfileAuditEntry {
  /** ISO 时间 */
  at: string;
  actorId: string;
  /** 写入者模块名（与 memory-authority 的生产者 id 同口径） */
  writer: string;
  stage: ProfileAuditStage;
  outcome: ProfileAuditOutcome;
  /** 涉及的字段/实体关键词（用于按「家」「居住地」等检索） */
  key?: string;
  /** 一句话说明：命中了哪条判据、为什么 */
  reason?: string;
  /** 相关行的短摘要（截断，避免审计里出现长文本） */
  line?: string;
}

const MAX_ENTRIES = 200;
const buffer: ProfileAuditEntry[] = [];

function auditJsonlPath(): string | null {
  const p = process.env.PROFILE_AUDIT_JSONL?.trim();
  return p || null;
}

function truncate(text: string | undefined, max = 80): string | undefined {
  if (!text) return undefined;
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/**
 * 记一条画像写入审计。
 *
 * 刻意同步、非阻塞、吞掉所有异常——审计是旁路，绝不能拖慢或打断写入。
 */
export function recordProfileAudit(entry: Omit<ProfileAuditEntry, "at" | "line"> & { line?: string }): void {
  const record: ProfileAuditEntry = {
    at: new Date().toISOString(),
    actorId: entry.actorId,
    writer: entry.writer,
    stage: entry.stage,
    outcome: entry.outcome,
    ...(entry.key ? { key: entry.key } : {}),
    ...(entry.reason ? { reason: truncate(entry.reason, 160) } : {}),
    ...(entry.line ? { line: truncate(entry.line) } : {}),
  };
  buffer.push(record);
  if (buffer.length > MAX_ENTRIES) buffer.splice(0, buffer.length - MAX_ENTRIES);

  const path = auditJsonlPath();
  if (!path) return;
  try {
    appendFileSync(path, `${JSON.stringify(record)}\n`, "utf8");
  } catch {
    /* 审计落地失败不影响写入 */
  }
}

/**
 * 读取审计记录（最新在前）。
 * @param filter.actorId 只看某个用户
 * @param filter.key 按字段/实体关键词过滤（包含匹配）
 * @param filter.limit 最多返回条数
 */
export function readProfileAudit(filter?: {
  actorId?: string;
  key?: string;
  stage?: ProfileAuditStage;
  outcome?: ProfileAuditOutcome;
  limit?: number;
}): ProfileAuditEntry[] {
  const key = filter?.key?.trim();
  const limit = Math.max(1, Math.min(MAX_ENTRIES, filter?.limit ?? 50));
  return buffer
    .filter((e) => (!filter?.actorId || e.actorId === filter.actorId))
    .filter((e) => (!filter?.stage || e.stage === filter.stage))
    .filter((e) => (!filter?.outcome || e.outcome === filter.outcome))
    .filter((e) => (!key || [e.key, e.line, e.reason].some((v) => v?.includes(key))))
    .slice(-limit)
    .reverse();
}

/** 测试用：清空缓冲。 */
export function resetProfileAudit(): void {
  buffer.length = 0;
}
