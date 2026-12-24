import type { ClaimMetadata } from "../agentic-memory/claim-metadata.js";
import type { StructuredFact } from "../agentic-memory/structured-fact-store.js";
import type { UnderstandingNote } from "../agentic-memory/user-understanding-store.js";
import { inferFreshnessDomain, recordTimeAnchorLabel, staleRecordHint } from "../agentic-memory/time-anchor.js";

/** The compiler consumes data, not reparsed prose. IDs/evidence survive until final rendering. */
export interface MemoryContextCandidate {
  id: string;
  source: "fact" | "understanding" | "profile" | "relationship" | "pending" | "recall";
  section: "state" | "pending" | "recall";
  text: string;
  field?: string;
  conflictKey?: string;
  kind?: string;
  temporal?: "current" | "past" | "upcoming";
  confidence?: number | null;
  metadata?: ClaimMetadata;
  relevance: number;
  reason: string;
  required?: boolean;
  explicit?: boolean;
  updatedAt?: string;
  /** 累计确认次数：复现越多，生命周期半衰期越长（动态衰减）。 */
  seenCount?: number;
  firstSeenAt?: string;
}

export function factCandidate(fact: StructuredFact, relevance: number, reason: string, explicit = false): MemoryContextCandidate {
  return {
    id: fact.id, source: "fact", section: fact.temporal === "current" ? "state" : "recall",
    text: `${fact.field}：${fact.value}${fact.field === "称呼" ? "（这是用户希望被称呼的名字，不是助手名字）" : ""}${fact.eventTime ? `（事发 ${fact.eventTime}）` : ""}`,
    field: fact.field, conflictKey: fact.temporal === "current" ? `${fact.entity}:${fact.field}:current` : undefined,
    temporal: fact.temporal, confidence: fact.confidence, metadata: fact.metadata,
    relevance, reason, explicit, updatedAt: fact.updatedAt, seenCount: fact.confirmCount, firstSeenAt: fact.createdAt,
  };
}

export function understandingCandidate(note: UnderstandingNote, relevance: number, reason: string, explicit = false): MemoryContextCandidate {
  return {
    id: note.id, source: "understanding", section: "state", text: `关于「${note.topic}」：${note.note}`,
    field: note.topic, kind: note.kind, metadata: note.metadata, confidence: note.confidence,
    relevance, reason, explicit, updatedAt: note.lastConfirmedAt,
    seenCount: Math.max(1, note.metadata?.evidence?.length ?? 1),
    firstSeenAt: note.createdAt,
  };
}

/** Never infer these labels back from the statement. They are preserved typed constraints. */
export function renderMemoryCandidate(candidate: MemoryContextCandidate, now = Date.now()): string {
  const labels: string[] = [];
  // 时间锚放在最前：先让模型知道这条是多久前记的，再看属性标签。
  const anchor = recordTimeAnchorLabel(candidate.updatedAt, now);
  if (anchor) labels.push(anchor);
  const climate = {
    domain: inferFreshnessDomain(candidate.text),
    seenCount: candidate.seenCount ?? 1,
    firstSeenAt: candidate.firstSeenAt,
  };
  const stale = staleRecordHint(candidate.updatedAt, now, climate);
  if (stale) labels.push(stale);
  if (candidate.temporal === "past") labels.push("历史，非现状");
  if (candidate.temporal === "upcoming") labels.push("计划，尚未确认发生");
  if (candidate.field?.startsWith("指代·")) labels.push("仅记录用户这样指代，不证明真实亲属关系");
  if (candidate.kind && ["joke", "fandom", "figurative"].includes(candidate.kind)) labels.push("玩笑/粉丝式/比喻，不是真实关系事实");
  if (candidate.metadata?.epistemicStatus === "inferred") labels.push("推测，不得当作用户明确自述");
  if (candidate.metadata?.epistemicStatus === "unverified") labels.push("旧记录未核实");
  if (candidate.confidence != null && candidate.confidence < 0.6) labels.push("置信度低，不要说满");
  if (candidate.metadata?.scope) labels.push(`仅适用于：${candidate.metadata.scope}`);
  if (candidate.metadata?.usagePolicy === "only_when_asked") labels.push("用户主动问起才可使用");
  return candidate.text + (labels.length ? `〔${labels.join("；")}〕` : "");
}
