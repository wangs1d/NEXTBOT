/**
 * 记忆统一写入服务（MemoryWriteService）
 * 
 * 目标：收敛所有记忆、事实、理解、画像写入到单一写入者，消除重复抽取和竞争覆盖。
 * 
 * 设计原则（对标主流 Agent 记忆系统）：
 * 1. 对话只产生事件和信号，不直接调用画像写入
 * 2. 统一抽取器输出候选，由策略引擎裁决是否提交
 * 3. 单一写入者处理所有候选来源，保证幂等和串行性
 * 4. 事实、事件、理解、偏好分型，不混为一行 Markdown
 * 5. 用户查看、修正、删除和关闭记忆的控制权
 */

import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import type { Database } from "better-sqlite3";
import { openAgenticSqlite } from "../agentic-memory/sqlite-store.js";
import { getDataDir } from "../config/data-dir.js";
import type { ClaimMetadata, ClaimEvidence } from "../agentic-memory/claim-metadata.js";
import { classifyClaimSensitivity } from "../agentic-memory/claim-sensitivity.js";
import { resolveExtractorRevision } from "../agentic-memory/extractor-revision.js";
import { computeEffectiveConfidence } from "../agentic-memory/effective-confidence.js";
import type { UnifiedProfileOp } from "../agentic-memory/unified-extractor.js";
import { recordProfileAudit } from "./user-personalization/profile-audit.js";
import {
  recordDuplicateSkips,
  recordMemoryWriteSample,
} from "./memory-write-metrics.js";

/* ───────────────────────── 候选层数据模型 ───────────────────────── */

export type MemoryCandidateKind =
  | "profile_fact"       // 用户稳定事实（称呼、职业、居住地等）
  | "preference"         // 长期偏好/厌恶
  | "communication"      // 沟通习惯偏好
  | "episodic"           // 事件记忆
  | "understanding"      // 语境理解
  | "follow_up"         // 未来跟进承诺
  | "behavior_observation" // 行为统计观察
  | "persona_setting"    // Agent 相处设置
  | "correction"         // 用户纠正
  | "deletion";          // 用户删除

export interface EvidenceEntry {
  /** 证据源标识（如 turn-wal 条目 ID） */
  sourceId: string;
  /** 原文引用片段 */
  quote: string;
  /** 观察时间 ISO */
  observedAt: string;
  /** 证据类型：用户自述、用户编辑、系统观察、导入等 */
  sourceType: "user_text" | "user_edit" | "observation" | "import";
}

export interface MemoryCandidate {
  /** 候选唯一标识 */
  candidateId: string;
  /** 用户标识 */
  actorId: string;
  /** 候选类型 */
  kind: MemoryCandidateKind;
  /** 目标字段（profile_fact 等类型使用） */
  field?: string;
  /** 值内容 */
  value: string;
  /** 操作类型 */
  operation: "add" | "update" | "supersede" | "delete";
  /** 证据链（至少一条证据） */
  evidence: EvidenceEntry[];
  /** 置信度 0-1（NULL 表示系统判定而非模型打分）；第六阶段起为可解释有效置信度 */
  confidence: number | null;
  /** 置信度的中文人话理由（来源/含糊措辞/时效/多证据/冲突），供记忆中心展示 */
  confidenceReasons?: string[];
  /** 敏感级别 */
  sensitivity: "normal" | "private" | "restricted";
  /** 作用域/语境标签 */
  scope?: string;
  /** UPDATE/DELETE 的稳定迁移期定位信息；最终落位仍由写入适配器校验。 */
  match?: string;
  /** 兼容画像聚合器的结构化操作，便于队列重放时不重新调用模型。 */
  profileOp?: UnifiedProfileOp;
  /** 幂等键（同一语义内容的唯一键） */
  idempotencyKey: string;
  /** 来源系统（unified-extractor, profile-write-scheduler, user-edit 等） */
  source: string;
  /** 创建时间 */
  createdAt: string;
  /** 提取器版本（用于重放和回归定位） */
  extractorRevision: string;
}

export type ClaimStatus =
  | "candidate"           // 初始候选状态
  | "pending_confirmation" // 等待用户确认（敏感内容）
  | "pending_review"      // 需要人工或策略进一步审查
  | "auto_committed"      // 自动提交到权威存储
  | "user_confirmed"      // 用户手动确认
  | "pinned"              // 用户固定（自动学习不能覆盖）
  | "superseded"          // 被新值替代
  | "suppressed"          // 用户抑制（软删除）
  | "rejected";           // 策略拒绝

export interface ClaimMetadataExtended extends ClaimMetadata {
  /** 最终处理状态 */
  status: ClaimStatus;
  /** 候选来源（与 candidate 关联） */
  candidateId?: string;
  /** 用户手动确认时间 */
  confirmedAt?: string | null;
  /** 有效时间区间 */
  validFrom?: string | null;
  validTo?: string | null;
  /** 替代了哪些旧 claim */
  supersedes?: string[];
}

/* ───────────────────────── 策略引擎配置 ───────────────────────── */

export interface WritePolicyConfig {
  /** 是否启用自动写入 */
  autoWriteEnabled: boolean;
  /** 自动写入置信度阈值 */
  autoCommitConfidenceThreshold: number;
  /** 敏感内容处理：auto_commit | pending_confirmation | reject */
  sensitiveContentHandling: "auto_commit" | "pending_confirmation" | "reject";
  /** 是否需要用户原句证据（true=禁止仅靠系统观察或助手推断） */
  requireUserTextEvidence: boolean;
  /** 冲突处理：supersede | pending_review | reject */
  conflictHandling: "supersede" | "pending_review" | "reject";
  /** 同义值判定相似度阈值 */
  semanticSimilarityThreshold: number;
  /** 最大候选队列长度 */
  maxCandidateQueueLength: number;
  /** 候选过期时间（毫秒） */
  candidateExpiryMs: number;
}

/* ───────────────────────── 策略判定结果 ───────────────────────── */

export interface PolicyDecision {
  /** 候选 ID */
  candidateId: string;
  /** 裁决结果 */
  decision: "auto_commit" | "pending_confirmation" | "pending_review" | "reject";
  /** 理由 */
  reason: string;
  /** 置信度调整（如有） */
  adjustedConfidence?: number;
  /** 建议有效时间（如有） */
  suggestedValidTo?: string;
}

export interface WriteBatchResult {
  /** 批处理 ID */
  batchId: string;
  /** 处理时间 */
  processedAt: string;
  /** 各状态计数 */
  counts: {
    autoCommitted: number;
    pendingConfirmation: number;
    pendingReview: number;
    rejected: number;
    duplicateSkipped: number;
  };
  /** 产生的 claim IDs */
  claimIds: string[];
  /** 审计条目 ID（可关联到 profile-audit） */
  auditEntryId?: string;
}

/* ───────────────────────── 服务接口 ───────────────────────── */

export interface MemoryWriteService {
  /**
   * 提交候选到写入队列
   * @param candidates 候选列表
   * @returns 已接受的候选 ID 列表
   */
  submitCandidates(candidates: MemoryCandidate[]): Promise<string[]>;

  /**
   * 处理队列中的候选
   * @param actorId 可选的特定用户，null 表示处理所有用户
   * @returns 处理结果
   */
  processCandidateQueue(actorId?: string): Promise<WriteBatchResult>;

  /**
   * 获取用户的候选状态
   * @param actorId 用户 ID
   * @returns 按状态分组的候选
   */
  getUserCandidateStatus(actorId: string): Promise<{
    pending: MemoryCandidate[];
    pendingConfirmation: MemoryCandidate[];
    pendingReview: MemoryCandidate[];
  }>;

  /**
   * 用户确认候选
   * @param actorId 用户 ID
   * @param candidateId 候选 ID
   * @param action confirm | reject | suppress
   * @param reason 用户理由（可选）
   * @returns 操作结果
   */
  userConfirmCandidate(
    actorId: string,
    candidateId: string,
    action: "confirm" | "reject" | "suppress",
    reason?: string
  ): Promise<{ success: boolean; claimId?: string }>;

  /**
   * 用户纠正现有 claim
   * @param actorId 用户 ID
   * @param claimId 要纠正的 claim ID
   * @param newValue 新值
   * @param reason 纠正理由
   * @returns 操作结果
   */
  userCorrectClaim(
    actorId: string,
    claimId: string,
    newValue: string,
    reason: string
  ): Promise<{ success: boolean; newClaimId: string }>;

  /**
   * 用户删除/遗忘 claim
   * @param actorId 用户 ID
   * @param claimId 要删除的 claim ID
   * @param scope 删除范围（如 memory_only | all_projections）
   * @returns 操作结果
   */
  userForgetClaim(
    actorId: string,
    claimId: string,
    scope: "memory_only" | "all_projections"
  ): Promise<{ success: boolean; affected: string[] }>;

  /**
   * 获取用户的学习设置
   */
  getLearningSettings(actorId: string): Promise<{
    enabled: boolean;
    autoCommitEnabled: boolean;
    pendingConfirmationEnabled: boolean;
  }>;

  /**
   * 更新用户的学习设置
   */
  updateLearningSettings(
    actorId: string,
    settings: Partial<{
      enabled: boolean;
      autoCommitEnabled: boolean;
      pendingConfirmationEnabled: boolean;
    }>
  ): Promise<{ success: boolean }>;

  /**
   * 从 UnifiedExtraction 转换到 MemoryCandidate
   * 兼容现有统一抽取器的输出
   */
  convertFromUnifiedExtraction(
    actorId: string,
    extraction: { profileOps?: UnifiedProfileOp[] },
    evidence: EvidenceEntry[]
  ): MemoryCandidate[];

  /**
   * 从旧的 profileOps 转换（迁移用）
   */
  convertFromProfileOps(
    actorId: string,
    ops: UnifiedProfileOp[],
    evidence: EvidenceEntry[]
  ): MemoryCandidate[];
}

export interface MemoryWriteServiceDeps {
  /** 唯一的画像确定性落位适配器。 */
  applyProfileCandidate?: (candidate: MemoryCandidate) => Promise<{ success: boolean; claimId?: string }>;
  /** 用户纠正/遗忘的生命周期适配器；缺失时操作会安全失败。 */
  correctClaim?: (input: {
    actorId: string;
    claimId: string;
    newValue: string;
    reason: string;
  }) => Promise<{ success: boolean; newClaimId?: string }>;
  forgetClaim?: (input: {
    actorId: string;
    claimId: string;
    scope: "memory_only" | "all_projections";
  }) => Promise<{ success: boolean; affected: string[] }>;
  filePath?: string;
}

type StoredCandidateState = ClaimStatus | "processing";

type CandidateRow = {
  candidate_id: string;
  actor_id: string;
  idempotency_key: string;
  payload: string;
  state: StoredCandidateState;
  reason: string | null;
  claim_id: string | null;
  updated_at: string;
};

export const DEFAULT_WRITE_POLICY: WritePolicyConfig = {
  autoWriteEnabled: true,
  autoCommitConfidenceThreshold: 0.72,
  sensitiveContentHandling: "pending_confirmation",
  requireUserTextEvidence: true,
  conflictHandling: "supersede",
  semanticSimilarityThreshold: 0.92,
  maxCandidateQueueLength: 2000,
  candidateExpiryMs: 30 * 24 * 60 * 60 * 1000,
};

/** 用户学习设置（策略裁决的另一半输入；评估与生产共用同一口径）。 */
export interface WritePolicySettings {
  enabled: boolean;
  autoCommitEnabled: boolean;
  pendingConfirmationEnabled: boolean;
}

/**
 * 纯策略裁决：候选 + 策略 + 用户设置 → 决定。
 *
 * 生产写入与离线评估必须走同一个函数——否则评估出来的「敏感自动落库为 0」
 * 不能证明线上也成立。调用方负责提供 actor 的 settings（缺省见 defaultSettingsForPolicy）。
 */
export function decideCandidate(
  candidate: Pick<MemoryCandidate, "candidateId" | "sensitivity" | "confidence" | "evidence">,
  policy: WritePolicyConfig,
  settings: WritePolicySettings,
): PolicyDecision {
  if (!settings.enabled || !settings.autoCommitEnabled) {
    return { candidateId: candidate.candidateId, decision: "pending_review", reason: "learning_disabled" };
  }
  if (policy.requireUserTextEvidence && !candidate.evidence.some(isUserEvidence)) {
    return { candidateId: candidate.candidateId, decision: "reject", reason: "missing_user_evidence" };
  }
  if (candidate.sensitivity === "restricted") {
    return settings.pendingConfirmationEnabled
      ? { candidateId: candidate.candidateId, decision: "pending_confirmation", reason: "restricted_content" }
      : { candidateId: candidate.candidateId, decision: "reject", reason: "restricted_content" };
  }
  if (candidate.sensitivity === "private" && policy.sensitiveContentHandling === "pending_confirmation") {
    return { candidateId: candidate.candidateId, decision: "pending_confirmation", reason: "private_content" };
  }
  if (candidate.confidence != null && candidate.confidence < policy.autoCommitConfidenceThreshold) {
    return { candidateId: candidate.candidateId, decision: "pending_review", reason: "low_confidence", adjustedConfidence: candidate.confidence };
  }
  return { candidateId: candidate.candidateId, decision: "auto_commit", reason: "policy_passed" };
}

/** 评估/缺省场景下的设置（与 production 默认一致）。 */
export function defaultSettingsForPolicy(policy: WritePolicyConfig): WritePolicySettings {
  return { enabled: true, autoCommitEnabled: policy.autoWriteEnabled, pendingConfirmationEnabled: true };
}

function envBool(name: string, fallback: boolean): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  if (!value) return fallback;
  return !["0", "false", "no", "off"].includes(value);
}

function envNumber(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) ? value : fallback;
}

function defaultWriteDbPath(): string {
  return process.env.MEMORY_WRITE_DB?.trim() || join(getDataDir(), "agentic_memory", "memory-write.db");
}

function candidateFromRow(row: CandidateRow): MemoryCandidate {
  return JSON.parse(row.payload) as MemoryCandidate;
}

function isUserEvidence(entry: EvidenceEntry): boolean {
  return entry.sourceType === "user_text" || entry.sourceType === "user_edit";
}

function claimEvidenceToCandidateEvidence(
  evidence: ClaimEvidence,
  fallback?: EvidenceEntry,
): EvidenceEntry {
  return {
    sourceId: evidence.sourceEventId || evidence.sourceRef || fallback?.sourceId || "unknown",
    quote: evidence.quote,
    observedAt: evidence.observedAt ?? fallback?.observedAt ?? new Date().toISOString(),
    sourceType: fallback?.sourceType === "user_edit" ? "user_edit" : "user_text",
  };
}

function sourceEvidenceForOp(op: UnifiedProfileOp, evidence: EvidenceEntry[]): EvidenceEntry[] {
  const existing = op.metadata?.evidence?.map((item) =>
    claimEvidenceToCandidateEvidence(item, evidence[0]),
  ) ?? [];
  if (existing.length > 0) return existing;
  const quote = op.evidenceQuote?.trim();
  if (!quote) return [];
  return evidence.map((item) => ({ ...item, quote, sourceType: "user_text" as const }));
}

function candidateKindForSection(section: UnifiedProfileOp["section"]): MemoryCandidateKind {
  if (section === "communication") return "communication";
  if (section === "interest") return "preference";
  return "profile_fact";
}

function confidenceForOp(op: UnifiedProfileOp): number | null {
  if (op.metadata?.verification === "grounded" && op.metadata.epistemicStatus === "self_reported") return 0.95;
  if (op.metadata?.verification === "grounded") return 0.82;
  return 0.65;
}

/** 第六阶段：基础分 + 证据上下文 → 可解释有效置信度（方案 §5.4）。 */
function effectiveConfidenceForOp(op: UnifiedProfileOp, evidence: EvidenceEntry[]): { score: number | null; reasons: string[] } {
  const result = computeEffectiveConfidence({
    baseConfidence: confidenceForOp(op),
    epistemicStatus: op.metadata?.epistemicStatus,
    evidence: evidence.map((item) => ({
      quote: item.quote,
      observedAt: item.observedAt,
      sourceType: item.sourceType,
      sourceId: item.sourceId,
    })),
    independentSources: new Set(evidence.map((item) => item.sourceId).filter(Boolean)).size,
    // UPDATE / DELETE / 显式纠正意味着在推翻旧值：按「存在冲突」扣分，仍保留用户原话证据的权重
    hasContradiction: op.op !== "ADD" || op.metadata?.changeKind === "correction",
  });
  return { score: result.score, reasons: result.reasons };
}

function candidateIdFor(actorId: string, idempotencyKey: string): string {
  return `cand_${createHash("sha256").update(`${actorId}\0${idempotencyKey}`).digest("hex").slice(0, 32)}`;
}

/**
 * SQLite-backed single writer for structured profile candidates.
 *
 * The service deliberately stores the original candidate and operation in the
 * inbox. A retry therefore replays the same decision and deterministic write;
 * it never asks the model to recreate a possibly different operation.
 */
export class PersistentMemoryWriteService implements MemoryWriteService {
  private readonly filePath: string;
  private readonly policy: WritePolicyConfig;
  private readonly actorTails = new Map<string, Promise<void>>();
  private readonly deps: MemoryWriteServiceDeps;

  constructor(deps: MemoryWriteServiceDeps = {}, policy?: Partial<WritePolicyConfig>) {
    this.deps = deps;
    this.filePath = deps.filePath ?? defaultWriteDbPath();
    this.policy = { ...DEFAULT_WRITE_POLICY, ...policy };
    this.use((db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS memory_write_candidates (
        candidate_id TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL UNIQUE,
        payload TEXT NOT NULL,
        state TEXT NOT NULL,
        reason TEXT,
        claim_id TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS memory_write_candidates_actor_state
        ON memory_write_candidates(actor_id, state, updated_at);
      CREATE TABLE IF NOT EXISTS memory_write_settings (
        actor_id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 1,
        auto_commit_enabled INTEGER NOT NULL DEFAULT 1,
        pending_confirmation_enabled INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );`);
    });
  }

  private use<T>(fn: (db: Database) => T): T {
    const db = openAgenticSqlite(this.filePath);
    db.pragma("synchronous = FULL");
    try { return fn(db); } finally { db.close(); }
  }

  private settings(actorId: string): { enabled: boolean; autoCommitEnabled: boolean; pendingConfirmationEnabled: boolean } {
    const row = this.use((db) => db.prepare(
      "SELECT enabled, auto_commit_enabled, pending_confirmation_enabled FROM memory_write_settings WHERE actor_id=?",
    ).get(actorId) as { enabled: number; auto_commit_enabled: number; pending_confirmation_enabled: number } | undefined);
    return row
      ? { enabled: row.enabled === 1, autoCommitEnabled: row.auto_commit_enabled === 1, pendingConfirmationEnabled: row.pending_confirmation_enabled === 1 }
      : { enabled: true, autoCommitEnabled: this.policy.autoWriteEnabled, pendingConfirmationEnabled: true };
  }

  async submitCandidates(candidates: MemoryCandidate[]): Promise<string[]> {
    if (candidates.length === 0) return [];
    const accepted: string[] = [];
    let duplicates = 0;
    const existing = this.use((db) => db.prepare(
      "SELECT idempotency_key, candidate_id FROM memory_write_candidates",
    ).all() as Array<{ idempotency_key: string; candidate_id: string }>);
    const byKey = new Map(existing.map((row) => [row.idempotency_key, row.candidate_id]));
    const currentCount = this.use((db) => Number((db.prepare(
      "SELECT COUNT(*) AS count FROM memory_write_candidates WHERE state IN ('candidate','pending_review','pending_confirmation')",
    ).get() as { count: number }).count));
    if (currentCount >= this.policy.maxCandidateQueueLength) throw new Error("memory write candidate queue is full");
    this.use((db) => db.transaction(() => {
      for (const candidate of candidates) {
        if (!candidate.actorId || !candidate.candidateId || !candidate.idempotencyKey || !candidate.value.trim()) continue;
        const prior = byKey.get(candidate.idempotencyKey);
        if (prior) { duplicates += 1; accepted.push(prior); continue; }
        this.putInDb(db, candidate, "candidate");
        byKey.set(candidate.idempotencyKey, candidate.candidateId);
        accepted.push(candidate.candidateId);
      }
    })());
    recordDuplicateSkips(duplicates);
    return accepted;
  }

  private putInDb(db: Database, candidate: MemoryCandidate, state: StoredCandidateState, reason?: string, claimId?: string): void {
    db.prepare(`INSERT INTO memory_write_candidates
      (candidate_id, actor_id, idempotency_key, payload, state, reason, claim_id, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(candidate.candidateId, candidate.actorId, candidate.idempotencyKey, JSON.stringify(candidate), state,
        reason ?? null, claimId ?? null, new Date().toISOString());
  }

  private async withActorLock<T>(actorId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.actorTails.get(actorId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    this.actorTails.set(actorId, previous.then(() => current));
    await previous;
    try { return await fn(); } finally {
      release();
      if (this.actorTails.get(actorId) === current) this.actorTails.delete(actorId);
    }
  }

  private rowsFor(actorId?: string): CandidateRow[] {
    return this.use((db) => {
      const sql = actorId
        ? "SELECT * FROM memory_write_candidates WHERE actor_id=? AND state='candidate' ORDER BY updated_at, rowid"
        : "SELECT * FROM memory_write_candidates WHERE state='candidate' ORDER BY updated_at, rowid";
      return (actorId ? db.prepare(sql).all(actorId) : db.prepare(sql).all()) as CandidateRow[];
    });
  }

  private decide(candidate: MemoryCandidate): PolicyDecision {
    return decideCandidate(candidate, this.policy, this.settings(candidate.actorId));
  }

  private setState(candidateId: string, state: StoredCandidateState, reason?: string, claimId?: string): void {
    this.use((db) => db.prepare(
      "UPDATE memory_write_candidates SET state=?, reason=?, claim_id=COALESCE(?, claim_id), updated_at=? WHERE candidate_id=?",
    ).run(state, reason ?? null, claimId ?? null, new Date().toISOString(), candidateId));
  }

  private async commit(candidate: MemoryCandidate, state: "auto_committed" | "user_confirmed" | "pinned"): Promise<{ success: boolean; claimId?: string }> {
    if (candidate.kind !== "profile_fact" && candidate.kind !== "preference" && candidate.kind !== "communication") {
      return { success: false };
    }
    if (!this.deps.applyProfileCandidate) return { success: false };
    const result = await this.deps.applyProfileCandidate(candidate);
    if (result.success) this.setState(candidate.candidateId, state, "committed", result.claimId);
    return result;
  }

  async processCandidateQueue(actorId?: string): Promise<WriteBatchResult> {
    const batchId = `batch_${randomUUID()}`;
    const processedAt = new Date().toISOString();
    const counts = { autoCommitted: 0, pendingConfirmation: 0, pendingReview: 0, rejected: 0, duplicateSkipped: 0 };
    const claimIds: string[] = [];
    for (const row of this.rowsFor(actorId)) {
      const candidate = candidateFromRow(row);
      const queuedAt = Date.parse(candidate.createdAt);
      const queueAgeMs = Number.isFinite(queuedAt) ? Math.max(0, Date.now() - queuedAt) : 0;
      await this.withActorLock(candidate.actorId, async () => {
        const startedAt = Date.now();
        let outcome: "committed" | "pending_confirmation" | "pending_review" | "rejected" | "commit_failed" = "commit_failed";
        let decisionReason = "";
        try {
          const decision = this.decide(candidate);
          decisionReason = decision.reason;
          recordProfileAudit({ actorId: candidate.actorId, writer: "MemoryWriteService", stage: "extract",
            outcome: decision.decision === "reject" ? "dropped" : "skipped", key: candidate.field, reason: decision.reason, line: candidate.value });
          if (decision.decision === "reject") {
            this.setState(candidate.candidateId, "rejected", decision.reason);
            counts.rejected += 1;
            outcome = "rejected";
            return;
          }
          if (decision.decision === "pending_confirmation") {
            this.setState(candidate.candidateId, "pending_confirmation", decision.reason);
            counts.pendingConfirmation += 1;
            outcome = "pending_confirmation";
            return;
          }
          if (decision.decision === "pending_review") {
            this.setState(candidate.candidateId, "pending_review", decision.reason);
            counts.pendingReview += 1;
            outcome = "pending_review";
            return;
          }
          const result = await this.commit(candidate, "auto_committed");
          if (!result.success) {
            this.setState(candidate.candidateId, "pending_review", "writer_unavailable");
            counts.pendingReview += 1;
            outcome = "pending_review";
            return;
          }
          counts.autoCommitted += 1;
          outcome = "committed";
          if (result.claimId) claimIds.push(result.claimId);
          recordProfileAudit({ actorId: candidate.actorId, writer: "MemoryWriteService", stage: "commit",
            outcome: candidate.operation === "add" ? "added" : candidate.operation === "delete" ? "deleted" : "updated",
            key: candidate.field, reason: decision.reason, line: candidate.value });
        } finally {
          // 指标只记裁决结果与耗时，不记 actorId/文本（隐私面最小）。
          recordMemoryWriteSample({
            at: new Date().toISOString(),
            kind: candidate.kind,
            sensitivity: candidate.sensitivity,
            outcome,
            queueAgeMs,
            processingMs: Math.max(0, Date.now() - startedAt),
            extractorRevision: candidate.extractorRevision || resolveExtractorRevision(),
            confidence: candidate.confidence,
            reason: decisionReason,
          });
        }
      });
    }
    return { batchId, processedAt, counts, claimIds };
  }

  async getUserCandidateStatus(actorId: string): Promise<{ pending: MemoryCandidate[]; pendingConfirmation: MemoryCandidate[]; pendingReview: MemoryCandidate[] }> {
    const rows = this.use((db) => db.prepare(
      "SELECT * FROM memory_write_candidates WHERE actor_id=? AND state IN ('candidate','pending_confirmation','pending_review') ORDER BY updated_at DESC",
    ).all(actorId) as CandidateRow[]);
    return {
      pending: rows.filter((row) => row.state === "candidate").map(candidateFromRow),
      pendingConfirmation: rows.filter((row) => row.state === "pending_confirmation").map(candidateFromRow),
      pendingReview: rows.filter((row) => row.state === "pending_review").map(candidateFromRow),
    };
  }

  async userConfirmCandidate(actorId: string, candidateId: string, action: "confirm" | "reject" | "suppress", reason?: string): Promise<{ success: boolean; claimId?: string }> {
    const row = this.use((db) => db.prepare(
      "SELECT * FROM memory_write_candidates WHERE actor_id=? AND candidate_id=?",
    ).get(actorId, candidateId) as CandidateRow | undefined);
    if (!row) return { success: false };
    const candidate = candidateFromRow(row);
    if (action === "reject") { this.setState(candidateId, "rejected", reason ?? "user_rejected"); return { success: true }; }
    if (action === "suppress") { this.setState(candidateId, "suppressed", reason ?? "user_suppressed"); return { success: true }; }
    return this.withActorLock(actorId, () => this.commit(candidate, "user_confirmed"));
  }

  async userCorrectClaim(actorId: string, claimId: string, newValue: string, reason: string): Promise<{ success: boolean; newClaimId: string }> {
    if (!this.deps.correctClaim) return { success: false, newClaimId: "" };
    const result = await this.deps.correctClaim({ actorId, claimId, newValue, reason });
    return { success: result.success, newClaimId: result.newClaimId ?? "" };
  }

  async userForgetClaim(actorId: string, claimId: string, scope: "memory_only" | "all_projections"): Promise<{ success: boolean; affected: string[] }> {
    if (!this.deps.forgetClaim) return { success: false, affected: [] };
    return this.deps.forgetClaim({ actorId, claimId, scope });
  }

  async getLearningSettings(actorId: string): Promise<{ enabled: boolean; autoCommitEnabled: boolean; pendingConfirmationEnabled: boolean }> {
    return this.settings(actorId);
  }

  async updateLearningSettings(actorId: string, settings: Partial<{ enabled: boolean; autoCommitEnabled: boolean; pendingConfirmationEnabled: boolean }>): Promise<{ success: boolean }> {
    const current = this.settings(actorId);
    const next = { ...current, ...settings };
    this.use((db) => db.prepare(`INSERT INTO memory_write_settings
      (actor_id, enabled, auto_commit_enabled, pending_confirmation_enabled, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(actor_id) DO UPDATE SET enabled=excluded.enabled,
        auto_commit_enabled=excluded.auto_commit_enabled,
        pending_confirmation_enabled=excluded.pending_confirmation_enabled,
        updated_at=excluded.updated_at`)
      .run(actorId, next.enabled ? 1 : 0, next.autoCommitEnabled ? 1 : 0, next.pendingConfirmationEnabled ? 1 : 0, new Date().toISOString()));
    return { success: true };
  }

  convertFromUnifiedExtraction(actorId: string, extraction: { profileOps?: UnifiedProfileOp[] }, evidence: EvidenceEntry[]): MemoryCandidate[] {
    return this.convertFromProfileOps(actorId, extraction.profileOps ?? [], evidence);
  }

  convertFromProfileOps(actorId: string, ops: UnifiedProfileOp[], evidence: EvidenceEntry[]): MemoryCandidate[] {
    return candidatesFromProfileOps(actorId, ops, evidence, resolveExtractorRevision());
  }
}

/**
 * profileOps → 候选（纯函数，写入服务与离线评估共用）。
 *
 * 敏感度在此裁决：健康/财务/感情等私密内容标记后由策略引擎送待确认，
 * 不再一律按 normal 直通提交（第五阶段评估目标的写入侧根修）。
 */
export function candidatesFromProfileOps(
  actorId: string,
  ops: UnifiedProfileOp[],
  evidence: EvidenceEntry[],
  extractorRevision: string,
): MemoryCandidate[] {
  const now = new Date().toISOString();
  return ops.map((op) => {
    const operation = op.op === "ADD" ? "add" : op.op === "UPDATE" ? "update" : "delete";
    const value = (op.line ?? op.match ?? op.section).trim();
    const opEvidence = sourceEvidenceForOp(op, evidence);
    const kind = candidateKindForSection(op.section);
    const idempotencyKey = `${actorId}:${generateIdempotencyKey(kind, op.section, value, operation, opEvidence.map((item) => item.sourceId))}`;
    const fieldLabel = op.line?.split(/[：:]/)[0]?.trim();
    const effective = effectiveConfidenceForOp(op, opEvidence);
    return {
      candidateId: candidateIdFor(actorId, idempotencyKey), actorId, kind,
      field: op.section, value, operation, evidence: opEvidence,
      confidence: effective.score,
      confidenceReasons: effective.reasons,
      sensitivity: classifyClaimSensitivity(fieldLabel, value),
      scope: op.scope,
      match: op.match, profileOp: op, idempotencyKey, source: "unified-extractor",
      createdAt: now, extractorRevision,
    } satisfies MemoryCandidate;
  });
}

export function createMemoryWriteService(deps: MemoryWriteServiceDeps = {}, policy?: Partial<WritePolicyConfig>): PersistentMemoryWriteService {
  return new PersistentMemoryWriteService(deps, {
    ...policy,
    autoWriteEnabled: policy?.autoWriteEnabled ?? envBool("MEMORY_AUTO_WRITE_ENABLED", DEFAULT_WRITE_POLICY.autoWriteEnabled),
    autoCommitConfidenceThreshold: policy?.autoCommitConfidenceThreshold ?? envNumber("MEMORY_AUTO_COMMIT_CONFIDENCE", DEFAULT_WRITE_POLICY.autoCommitConfidenceThreshold),
  });
}

let configuredMemoryWriteService: MemoryWriteService | null = null;

/** Bootstrap 配置的进程内单例；夜间批处理通过它复用同一写入者。 */
export function configureMemoryWriteService(service: MemoryWriteService | null): void {
  configuredMemoryWriteService = service;
}

export function getMemoryWriteService(): MemoryWriteService | null {
  return configuredMemoryWriteService;
}

/* ───────────────────────── 工具函数 ───────────────────────── */

/**
 * 生成幂等键：内容哈希 + 证据源 + 操作类型的组合
 */
export function generateIdempotencyKey(
  kind: MemoryCandidateKind,
  field: string | undefined,
  value: string,
  operation: "add" | "update" | "supersede" | "delete",
  evidenceSources: string[]
): string {
  const input = `${kind}\0${field ?? ""}\0${value.trim()}\0${operation}\0${[...evidenceSources].sort().join(",")}`;
  return `mem_${createHash("sha256").update(input).digest("hex").slice(0, 32)}`;
}

/**
 * 生成候选 ID
 */
export function generateCandidateId(): string {
  return `cand_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
}
