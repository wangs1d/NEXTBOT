/**
 * 独立记忆主库（memory-primary）类型定义。
 *
 * 定位（2026-12-23）：
 *   - L0 来源证据事件（不可变）
 *   - L1 语义事实（唯一权威）
 *   - L2 情景/事件记忆（短期流水自动到期 + 长期重要事件）
 *   - L3 派生实体关系（读侧投影，由 L1 事实确定性生成）
 *   - FTS / 向量仅为主库的读侧投影，不是真相源
 *
 * 所有实体的第一字段都是 actor_id，所有查询/写入都强制按 actor_id 隔离。
 */

export type SpeakerRole = "user" | "assistant" | "tool" | "system" | "unknown";

export type MemoryMessageKind =
  | "chat"
  | "assistant_reply"
  | "tool_result"
  | "system_note"
  | "timeline"
  | "legacy_import"
  | "manual"
  | "episode";

export type FactPolarity = "positive" | "negative";
export type FactValueArity = "single" | "multi";
export type FactTemporal = "current" | "past" | "upcoming";
export type FactStatus = "active" | "superseded" | "archived" | "forgotten";
export type FactEpistemic = "self_reported" | "inferred" | "unconfirmed";
export type FactUsagePolicy = "background" | "only_when_asked";
export type EpisodeStatus = "active" | "archived" | "forgotten";

export interface MemorySourceEvent {
  id: string;
  actorId: string;
  sessionId: string | null;
  channel: string;
  speakerRole: SpeakerRole;
  messageKind: MemoryMessageKind;
  text: string;
  eventTime: string;
  observedAt: string;
  contentHash: string;
  expiresAt: string | null;
  createdAt: string;
}

export interface FactEvidence {
  id?: string;
  actorId?: string;
  factId?: string;
  eventId: string | null;
  quote: string;
  quoteStart: number | null;
  quoteEnd: number | null;
  sourceRole: string;
  observedAt: string;
  createdAt?: string;
}

export interface MemoryFact {
  id: string;
  actorId: string;
  entity: string;
  predicate: string;
  value: string;
  valueKey: string;
  polarity: FactPolarity;
  category: string | null;
  valueArity: FactValueArity;
  temporal: FactTemporal;
  status: FactStatus;
  validFrom: string | null;
  validTo: string | null;
  observedAt: string;
  confidence: number;
  epistemic: FactEpistemic;
  usagePolicy: FactUsagePolicy;
  pinned: boolean;
  supersedesId: string | null;
  supersededBy: string | null;
  supersededAt: string | null;
  sourceEventId: string | null;
  sourceRef: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
  evidence?: FactEvidence[];
}

export interface MemoryEpisode {
  id: string;
  actorId: string;
  occurredAt: string;
  summary: string;
  participants: string[];
  topics: string[];
  salience: number;
  permanent: boolean;
  expiresAt: string | null;
  status: EpisodeStatus;
  consolidatedInto: string | null;
  sourceEventIds: string[];
  metadata: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryEntity {
  id: string;
  actorId: string;
  entityKey: string;
  kind: string;
  name: string;
  aliases: string[];
  createdAt: string;
  updatedAt: string;
}

export interface MemoryRelation {
  id: string;
  actorId: string;
  fromEntity: string;
  predicate: string;
  toEntity: string;
  factId: string | null;
  status: "active" | "superseded" | "forgotten";
  validFrom: string | null;
  validTo: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SourceEventInput {
  eventId?: string;
  sessionId?: string | null;
  channel?: string;
  speakerRole: SpeakerRole;
  messageKind?: MemoryMessageKind;
  text: string;
  eventTime?: string;
  observedAt?: string;
  expiresAt?: string | null;
}

export interface EvidenceInput {
  quote: string;
  eventId?: string | null;
  sourceRole?: string;
  observedAt?: string;
}

export interface ApplyFactInput {
  entity?: string;
  predicate: string;
  value: string;
  polarity?: FactPolarity;
  category?: string | null;
  valueArity?: FactValueArity;
  temporal?: FactTemporal;
  validFrom?: string | null;
  validTo?: string | null;
  observedAt?: string;
  confidence?: number;
  epistemic?: FactEpistemic;
  usagePolicy?: FactUsagePolicy;
  pinned?: boolean;
  evidence?: EvidenceInput;
  sourceEventId?: string | null;
  sourceRef?: string | null;
  metadata?: Record<string, unknown> | null;
  /** 手动编辑/记忆中心确认：允许覆盖 pinned 值，并跳过用户原话逐字校验 */
  manual?: boolean;
  /** 自动抽取：默认禁止覆盖 pinned 事实 */
  overridePinned?: boolean;
  /** 同一轮用户原话显式「忘掉旧值 + 改口新值」时允许解除该字段的刚立墓碑（仍需原话证据） */
  allowExplicitRelearn?: boolean;
  /** 用户在记忆中心/导入等显式手动确认重写的动作：允许解除匹配的 predicate/payload 墓碑 */
  clearTombstone?: boolean;
}

export type ApplyFactOutcome =
  | { ok: true; fact: MemoryFact; created: boolean; updated: boolean; superseded: MemoryFact[]; evidence: FactEvidence[] }
  | { ok: false; reason: "empty" | "forgotten" | "pinned" | "evidence_not_user" | "evidence_not_grounded" | "invalid" | "field_value_mismatch" | "non_profile_board_field" };

export interface GraphPath {
  nodes: string[];
  displayNodes: string[];
  facts: MemoryFact[];
  text: string;
  hops: number;
  score: number;
}

export interface MemoryProcedure {
  id: string;
  actorId: string;
  triggerText: string;
  triggerKey: string;
  instruction: string;
  status: "candidate" | "active" | "superseded" | "archived";
  supportCount: number;
  confidence: number;
  sourceEventId: string | null;
  evidenceQuote: string;
  sourceRole: string;
  createdAt: string;
  updatedAt: string;
  lastMatchedAt: string | null;
  metadata: Record<string, unknown> | null;
}

export interface MemoryProcedureInput {
  triggerText: string;
  instruction: string;
  evidenceQuote: string;
  sourceEventId?: string | null;
  sourceRef?: string | null;
  supportCount?: number;
  explicit?: boolean;
}

export interface ApplyEpisodeInput {
  episodeId?: string;
  summary: string;
  occurredAt?: string;
  participants?: string[];
  topics?: string[];
  salience?: number;
  permanent?: boolean;
  expiresAt?: string | null;
  sourceEventIds?: string[];
  metadata?: Record<string, unknown> | null;
}

export interface MemorySearchOptions {
  limit?: number;
  /** 包含已 superseded 的历史值（「以前住哪」类查询） */
  includeHistory?: boolean;
  /** 有效时间 as-of（现实时间轴 validFrom/validTo）：返回该时间点成立的事实 */
  asOf?: string;
  /** 事务时间 tx-at（系统认知时间轴 createdAt/supersededAt）：截至何时系统已知道这些事实（默认 now） */
  txAt?: string;
  includeEpisodes?: boolean;
  /** 显式传入 query 向量（调用方批量预计算用）；不传则尝试现算 */
  queryVector?: number[] | null;
  /** 禁用 embedding（纯词法/精确寻址，测试与离线用） */
  disableEmbedding?: boolean;
  /** 只返回指定 predicate（精确寻址） */
  predicate?: string;
  /** 包含 only_when_asked 使用策略的事实（用户明确询问时） */
  includeAsked?: boolean;
}

/** 检索原始信号（未融合前的分通道分数；召回内核做绝对相关度门控/校准排序用，不直接展示给模型）。 */
export interface MemoryCandidateSignals {
  /** 向量余弦（仅当存在向量投影且参与检索时） */
  vectorCos?: number;
  /** 向量通道内部排名（1 起） */
  vectorRank?: number;
  /** 命中的向量视图（fact / fact_predicate / fact_evidence） */
  vectorView?: string;
  /** FTS（BM25）通道内部排名（1 起） */
  ftsRank?: number;
  /** BM25 通道全局排名（1 起，fact+episode 同池） */
  bm25Rank?: number;
  /** BM25 原始分（-bm25()，越大越相关） */
  bm25Score?: number;
  /** 精确词法/谓词重叠分（0~0.12 量纲） */
  exactScore?: number;
  /** 是否命中显式谓词寻址（问题直接点名谓词或同槽位词） */
  exactPredicate?: boolean;
}

export interface MemoryCandidate {
  kind: "fact" | "episode";
  id: string;
  text: string;
  score: number;
  channels: string[];
  signals?: MemoryCandidateSignals;
  fact?: MemoryFact;
  episode?: MemoryEpisode;
}

export interface MemoryContextOptions {
  maxChars?: number;
  maxRecallItems?: number;
  includeEpisodes?: boolean;
}

export interface MemoryPrimaryStats {
  actors: number;
  events: number;
  factsActive: number;
  factsSuperseded: number;
  factsArchived: number;
  factsForgotten: number;
  episodesActive: number;
  episodesExpired: number;
  vectors: number;
  vectorOutboxPending: number;
}