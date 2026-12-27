/**
 * 统一记忆主库（memory-primary）→ Prompt typed 候选转换器（2026-12-24）。
 *
 * 主库是事实唯一权威源。这里直接把 MemoryFact / MemoryEpisode 转成 MemoryContextCandidate，
 * 走 compileMemoryContext 统一编译（保留极性/时态/实体/使用策略/证据 id），
 * 不再把主库文本塞 formatNarrativeRecallPrompt 字符串管道（会被截断成 6 条、丢失 conflictKey 与证据）。
 */
import type { ClaimEvidence, ClaimMetadata } from "../agentic-memory/claim-metadata.js";
import { sensitiveMemoryAllowed } from "./memory-needs.js";
import type { MemoryContextCandidate } from "./memory-context-candidate.js";
import { factText, type MemoryPrimaryService } from "../memory-primary/service.js";
import type { FactEvidence, MemoryEpisode, MemoryFact } from "../memory-primary/types.js";

function evidenceRowsOf(primary: MemoryPrimaryService, actorId: string, fact: MemoryFact): FactEvidence[] {
  if (Array.isArray(fact.evidence)) return fact.evidence;
  try {
    return primary.getEvidence(actorId, fact.id);
  } catch {
    return [];
  }
}

export function primaryFactClaimMetadata(primary: MemoryPrimaryService, actorId: string, fact: MemoryFact): ClaimMetadata {
  const rows = evidenceRowsOf(primary, actorId, fact);
  const claimEv: ClaimEvidence[] = [];
  for (const r of rows) {
    if (!r.quote || r.quote.length < 2 || claimEv.some((e) => e.id === (r.id ?? ""))) continue;
    const start = r.quoteStart ?? 0;
    claimEv.push({
      id: r.id ?? `evd:${fact.id}:${claimEv.length}`,
      sourceRef: fact.sourceRef ?? "memory_primary",
      sourceEventId: r.eventId ?? fact.sourceEventId ?? fact.id,
      quote: r.quote,
      start,
      end: r.quoteEnd ?? start + r.quote.length,
      ...(r.observedAt ? { observedAt: r.observedAt } : {}),
    });
  }
  const epistemicStatus = fact.epistemic === "inferred" ? "inferred"
    : fact.epistemic === "unconfirmed" ? "unverified" : "self_reported";
  const metaRaw = (fact.metadata ?? {}) as Record<string, unknown>;
  return {
    epistemicStatus,
    verification: claimEv.length > 0 ? "grounded" : "needs_review",
    evidence: claimEv,
    ...(typeof metaRaw.scope === "string" && metaRaw.scope ? { scope: metaRaw.scope } : {}),
    ...(fact.usagePolicy ? { usagePolicy: fact.usagePolicy } : {}),
    ...(fact.pinned ? { pinned: true } : {}),
    ...(metaRaw.userConfirmedAt && typeof metaRaw.userConfirmedAt === "string" ? { userConfirmedAt: metaRaw.userConfirmedAt } : {}),
  };
}

function isUnderstandingFact(fact: MemoryFact): boolean {
  const meta = (fact.metadata ?? {}) as Record<string, unknown>;
  return fact.category === "understanding" || meta.kind === "understanding" || fact.predicate.startsWith("理解·");
}

export function primaryFactCandidate(
  primary: MemoryPrimaryService,
  actorId: string,
  fact: MemoryFact,
  opts: { relevance?: number; reason?: string; explicit?: boolean; required?: boolean; historicalLabel?: string } = {},
): MemoryContextCandidate {
  const explicit = opts.explicit ?? false;
  const isHistorical = !!opts.historicalLabel || fact.status === "superseded" || fact.temporal !== "current";
  const isAddress = fact.predicate === "称呼" && !isHistorical;
  const isUnderstanding = isUnderstandingFact(fact);
  const singleSlot = fact.valueArity !== "multi";
  const meta = (fact.metadata ?? {}) as Record<string, unknown>;
  const topic = typeof meta.topic === "string" && meta.topic.trim()
    ? meta.topic.trim()
    : fact.predicate.replace(/^理解[·:：]?/, "") || "印象";
  const factLine = isUnderstanding
    ? `关于他的「${topic}」（我的理解，未必准）：${fact.value}`
    : factText(fact);
  const baseText = `${factLine}${isAddress ? "（这是用户希望被称呼的名字，不是助手名字）" : ""}`;
  const text = opts.historicalLabel ? `${opts.historicalLabel} ${baseText}` : (fact.status === "superseded" && fact.temporal === "current" ? `${baseText}（已失效，非当前状态）` : baseText);
  return {
    id: fact.id,
    source: isUnderstanding ? "understanding" : "fact",
    kind: isUnderstanding ? (typeof meta.understandingKind === "string" ? meta.understandingKind : "understanding") : "memory_primary",
    section: isHistorical ? "recall" : "state",
    text,
    ...(isHistorical ? {} : { field: fact.predicate }),
    ...(!isHistorical && fact.temporal === "current" && singleSlot && !isUnderstanding ? { conflictKey: `${fact.entity}:${fact.predicate}:current` } : {}),
    temporal: isHistorical ? "past" : fact.temporal,
    confidence: fact.confidence,
    metadata: primaryFactClaimMetadata(primary, actorId, fact),
    relevance: opts.relevance ?? (isAddress ? 1 : explicit ? 0.99 : 0.85),
    reason: opts.reason ?? (isHistorical ? "primary_historical" : isAddress ? "resident_address" : explicit ? "primary_lexical" : "primary_recall"),
    ...(opts.required || isAddress ? { required: true } : {}),
    explicit,
    updatedAt: fact.updatedAt,
  };
}

export function primaryEpisodeCandidate(
  primary: MemoryPrimaryService,
  actorId: string,
  episode: MemoryEpisode,
  opts: { relevance?: number; explicit?: boolean } = {},
): MemoryContextCandidate {
  const claimEv: ClaimEvidence[] = [];
  for (const eid of (episode.sourceEventIds ?? []).slice(0, 3)) {
    const l0 = primary.store.getEvent(actorId, eid);
    if (!l0 || l0.speakerRole !== "user" || !l0.text) continue;
    const quote = l0.text.slice(0, 160);
    if (quote.length < 2) continue;
    claimEv.push({
      id: `ep-evd:${l0.id}:${claimEv.length}`,
      sourceRef: l0.channel,
      sourceEventId: l0.id,
      quote,
      start: 0,
      end: quote.length,
      observedAt: l0.eventTime,
    });
  }
  const metadata: ClaimMetadata = {
    epistemicStatus: "self_reported",
    verification: claimEv.length ? "grounded" : "needs_review",
    evidence: claimEv,
  };
  return {
    id: episode.id,
    source: "recall",
    section: "recall",
    text: `（${episode.occurredAt.slice(0, 10)}）${episode.summary}`,
    relevance: opts.relevance ?? 0.86,
    reason: "primary_episode",
    explicit: opts.explicit ?? false,
    metadata,
    updatedAt: episode.updatedAt,
  };
}

const EN_STOPWORDS = new Set(["when", "what", "where", "who", "whom", "whose", "why", "how", "did", "does", "do", "was", "were", "is", "are", "the", "a", "an", "to", "for", "in", "on", "at", "of", "and", "or", "my", "your", "his", "her", "their", "i", "me", "you", "we", "she", "he", "it", "that", "this", "have", "has", "had", "with", "from", "by", "about"]);

/**
 * 统一召回内核结果 → Prompt typed 候选（prefetchProfileContext / buildTypedProfileCandidates 共用）。
 * 内核已完成槽位约束与绝对相关度门控，这里只做类型转换，不再做二次放大。
 */
export function recallResultToPromptCandidates(
  primary: MemoryPrimaryService,
  actorId: string,
  result: import("../memory-primary/recall-kernel.js").MemoryRecallResult,
): MemoryContextCandidate[] {
  const out: MemoryContextCandidate[] = [];
  const seen = new Set<string>();
  const asOf = result.plan.asOf;
  for (const hit of result.hits) {
    if (seen.has(hit.id)) continue;
    seen.add(hit.id);
    if (hit.kind === "episode" && hit.episode) {
      out.push(primaryEpisodeCandidate(primary, actorId, hit.episode, { relevance: hit.relevance, explicit: hit.explicit }));
      continue;
    }
    if (hit.fact) {
      const isAddress = hit.reason === "resident_address";
      const historicalLabel = asOf ? `〔在 ${asOf.slice(0, 10)} 时点有效，非当前现状〕` : undefined;
      out.push(primaryFactCandidate(primary, actorId, hit.fact, {
        relevance: hit.relevance,
        reason: isAddress ? "resident_address_primary" : hit.reason,
        explicit: hit.explicit,
        ...(historicalLabel ? { historicalLabel } : {}),
        ...(hit.required || isAddress ? { required: true } : {}),
      }));
      continue;
    }
    // 图谱关系链等无单条 fact 的合成候选：带上逐字证据，过 compiler 的 grounded 门槛
    const quotes = hit.evidenceQuotes ?? [];
    const evidence: ClaimEvidence[] = quotes.map((quote, i) => ({
      id: `graph-evd:${hit.id}:${i}`,
      sourceRef: "memory_primary",
      sourceEventId: hit.id,
      quote,
      start: 0,
      end: quote.length,
    }));
    out.push({
      id: hit.id,
      source: "fact",
      kind: "memory_primary",
      section: "recall",
      text: hit.text,
      temporal: "current",
      confidence: 0.9,
      metadata: {
        epistemicStatus: "self_reported",
        verification: evidence.length ? "grounded" : "needs_review",
        evidence,
      },
      relevance: hit.relevance,
      reason: hit.reason,
      explicit: hit.explicit,
      updatedAt: hit.updatedAt,
    } as MemoryContextCandidate);
  }
  return out;
}

function contentTokensForVerbatim(q: string): string[] {
  const lower = q.toLowerCase();
  const en = (lower.match(/[a-z0-9]{2,}/g) ?? []).filter((w) => !EN_STOPWORDS.has(w) && w.length >= 3);
  const cjk = lower.replace(/[a-z0-9\W_]+/g, "").replace(/什么时候|在哪|哪里|是谁|什么|多少|为什么|我|你|的|了|吗|呢|过|有/g, "");
  const cn: string[] = [];
  for (let i = 0; i < cjk.length - 1; i++) cn.push(cjk.slice(i, i + 2));
  return [...new Set([...en, ...cn])];
}

/**
 * L0 原始来源事件逐字溯源召回（零模型推断、零持久化联想）：
 * 当 L1 抽象把相对日期/具体宾语压掉时，用原话原文 + 原始 event_time 兜底还原事实细节。
 */
const VERBATIM_DF_CACHE = new WeakMap<object, Map<string, { n: number; lastId: string; df: Map<string, number> }>>();

function verbatimIdfWeights(store: unknown, actorId: string, events: Array<{ id: string; text: string }>): Map<string, number> {
  let byActor = VERBATIM_DF_CACHE.get(store as object);
  if (!byActor) { byActor = new Map(); VERBATIM_DF_CACHE.set(store as object, byActor); }
  const all = events;
  const lastId = all[0]?.id ?? "";
  const cached = byActor.get(actorId);
  if (cached && cached.n === all.length && cached.lastId === lastId) {
    return cached.df; // 注意：缓存的是 df 计数，由调用方换算 idf
  }
  const df = new Map<string, number>();
  const vocab = new Set<string>();
  for (const e of all) for (const t of contentTokensForVerbatim(e.text.slice(0, 240))) vocab.add(t);
  for (const e of all) {
    const hay = e.text.toLowerCase();
    for (const t of vocab) if (hay.includes(t)) df.set(t, (df.get(t) ?? 0) + 1);
  }
  byActor.set(actorId, { n: all.length, lastId, df });
  return df;
}

export function searchSourceEventVerbatimCandidates(
  primary: MemoryPrimaryService,
  actorId: string,
  query: string,
  opts: { limit?: number; asOf?: string } = {},
): MemoryContextCandidate[] {
  const tokens = contentTokensForVerbatim(query);
  if (tokens.length === 0) return [];
  const events = primary.store.listEvents(actorId, 2000)
    .filter((e) => !opts.asOf || e.eventTime <= opts.asOf || e.observedAt <= opts.asOf)
    .slice(0, 2000);
  const nDoc = Math.max(1, events.length);
  const dfMap = verbatimIdfWeights(primary.store, actorId, events);
  const idfOf = (t: string) => Math.log(1 + (nDoc + 1) / ((dfMap.get(t) ?? 0) + 1));
  const qIdf = tokens.map((t) => ({ t, idf: idfOf(t) }));
  const totalIdf = qIdf.reduce((s, x) => s + x.idf, 0) || 1;
  const scored: Array<{ e: (typeof events)[number]; score: number; coverage: number }> = [];
  for (const e of events) {
    if (sensitiveMemoryAllowed("event", e.text.slice(0, 20), query) === false) continue;
    const hay = e.text.toLowerCase();
    let mIdf = 0;
    let hit = 0;
    let rareHit = false;
    for (const { t, idf } of qIdf) {
      if (hay.includes(t)) {
        mIdf += idf;
        hit += 1;
        // 非常见泛词（文档频率 < 45%）命中才算有效区分信息，避免只命中 Caroline/Melanie 等人名刷屏
        if ((dfMap.get(t) ?? 0) / nDoc < 0.45 && t.length >= 3) rareHit = true;
      }
    }
    if (!rareHit) continue;
    const coverage = mIdf / totalIdf;
    if (coverage < 0.16) continue;
    scored.push({ e, score: coverage * 6 + Math.min(2, hit) * 0.05, coverage });
  }
  scored.sort((a, b) => b.score - a.score || a.e.eventTime.localeCompare(b.e.eventTime));
  const out: MemoryContextCandidate[] = [];
  for (const item of scored.slice(0, Math.max(1, Math.min(opts.limit ?? 4, 10)))) {
    const e = item.e;
    const dateLabel = (e.eventTime || e.observedAt).slice(0, 10);
    const snippet = e.text.length > 220 ? `${e.text.slice(0, 220)}…` : e.text;
    const quote = e.text.slice(0, 160);
    out.push({
      id: `l0-verbatim:${e.id}`,
      source: "recall",
      section: "recall",
      text: `（${dateLabel} 原始记录）${snippet}`,
      relevance: Math.min(0.94, 0.74 + item.coverage * 0.2),
      reason: "primary_source_event_verbatim",
      explicit: false,
      metadata: {
        epistemicStatus: "self_reported",
        verification: "grounded",
        evidence: [{
          id: `l0-evd:${e.id}`,
          sourceRef: e.channel,
          sourceEventId: e.id,
          quote,
          start: 0,
          end: quote.length,
          observedAt: e.eventTime,
        }],
      },
      updatedAt: e.eventTime,
    } as MemoryContextCandidate);
  }
  return out;
}
