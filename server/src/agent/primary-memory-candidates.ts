/**
 * 统一记忆主库（memory-primary）→ Prompt typed 候选转换器（2026-12-24）。
 *
 * 主库是事实唯一权威源。这里直接把 MemoryFact / MemoryEpisode 转成 MemoryContextCandidate，
 * 走 compileMemoryContext 统一编译（保留极性/时态/实体/使用策略/证据 id），
 * 不再把主库文本塞 formatNarrativeRecallPrompt 字符串管道（会被截断成 6 条、丢失 conflictKey 与证据）。
 */
import { SNAPSHOT_CONSTANT_FIELDS } from "../brain/profile-router.js";
import type { ClaimEvidence, ClaimMetadata } from "../agentic-memory/claim-metadata.js";
import { profileFieldMatchesNeed, sensitiveMemoryAllowed, requestedProfileTimes } from "./memory-needs.js";
import type { MemoryContextCandidate } from "./memory-context-candidate.js";
import { factText, isPastQuery, parseAsOf, type MemoryPrimaryService } from "../memory-primary/service.js";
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

export function primaryFactCandidate(
  primary: MemoryPrimaryService,
  actorId: string,
  fact: MemoryFact,
  opts: { relevance?: number; reason?: string; explicit?: boolean; required?: boolean; historicalLabel?: string } = {},
): MemoryContextCandidate {
  const explicit = opts.explicit ?? false;
  const isHistorical = !!opts.historicalLabel || fact.status === "superseded" || fact.temporal !== "current";
  const isAddress = fact.predicate === "称呼" && !isHistorical;
  const singleSlot = fact.valueArity !== "multi";
  const baseText = `${factText(fact)}${isAddress ? "（这是用户希望被称呼的名字，不是助手名字）" : ""}`;
  const text = opts.historicalLabel ? `${opts.historicalLabel} ${baseText}` : (fact.status === "superseded" && fact.temporal === "current" ? `${baseText}（已失效，非当前状态）` : baseText);
  return {
    id: fact.id,
    source: "fact",
    kind: "memory_primary",
    section: isHistorical ? "recall" : "state",
    text,
    ...(isHistorical ? {} : { field: fact.predicate }),
    ...(!isHistorical && fact.temporal === "current" && singleSlot ? { conflictKey: `${fact.entity}:${fact.predicate}:current` } : {}),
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

function primaryFactExplicit(fact: MemoryFact, query: string, availableFields: Set<string>): boolean {
  if (!query) return false;
  if (query.includes(fact.predicate)) return true;
  if (fact.value.length >= 2 && query.includes(fact.value)) return true;
  if (profileFieldMatchesNeed(fact.predicate, query, availableFields)) return true;
  // 常见自然指代 → 主库谓词的桥接（LLM 自由谓词常与用户口语不完全同名）
  if (/宠物/.test(fact.predicate) && /宠物|猫|狗|柯基|布偶|喵|汪|毛孩子/.test(query)) return true;
  if (/喜欢|爱好/.test(fact.predicate) && /爱好|兴趣|喜欢/.test(query)) return true;
  if (/公司地点|办公地点/.test(fact.predicate) && /工作地点|办公|上班|公司.*(哪|在哪)|搬到哪|调去哪/.test(query)) return true;
  if (/称呼|姓名/.test(fact.predicate) && /我叫|怎么称呼|名字/.test(query)) return true;
  return false;
}

/** 同步候选（每轮 assembleMemory 必跑）：常驻称呼 + pinned + 与 query 显式相关的主库事实。 */
export function buildPrimarySyncCandidates(
  primary: MemoryPrimaryService | null | undefined,
  actorId: string,
  query: string,
  opts: { max?: number } = {},
): { candidates: MemoryContextCandidate[]; activeCurrentFields: Set<string>; primaryFactIds: Set<string> } {
  if (!primary) return { candidates: [], activeCurrentFields: new Set(), primaryFactIds: new Set() };
  const active = primary.listFacts(actorId, { status: "active", limit: 500 });
  const primaryFactIds = new Set(active.map((f) => f.id));
  const activeCurrentFields = new Set(active.filter((f) => f.temporal === "current").map((f) => f.predicate));
  const availableFields = new Set(active.map((f) => f.predicate));
  const times = requestedProfileTimes(query);
  const asOf = parseAsOf(query);
  const out: MemoryContextCandidate[] = [];
  const outIds = new Set<string>();
  for (const f of active) {
    if (asOf) continue; // 历史时点查询只注入该时点有效的事实，不混当前值
    if (!sensitiveMemoryAllowed(f.category ?? "", f.predicate, query)) continue;
    const resident = (SNAPSHOT_CONSTANT_FIELDS.includes(f.predicate) || f.pinned) && f.temporal === "current" && f.predicate === "称呼";
    const pinnedBg = f.pinned && f.temporal === "current";
    const explicit = f.usagePolicy === "only_when_asked"
      ? primaryFactExplicit(f, query, availableFields)
      : primaryFactExplicit(f, query, availableFields) && times.has(f.temporal);
    if (!resident && !pinnedBg && !explicit) continue;
    out.push(primaryFactCandidate(primary, actorId, f, {
      relevance: resident ? 1 : explicit ? 0.99 : 0.92,
      reason: resident ? "resident_address_primary" : "primary_sync_explicit",
      explicit: explicit || resident,
      ...(resident ? { required: true } : {}),
    }));
    outIds.add(f.id);
  }

  // 双时态历史时间点召回（同步直读 queryAt）：「2023年2月我住哪 / 去年我住哪」
  if (asOf) {
    const label = `〔在 ${asOf.slice(0, 10)} 时点有效，非当前现状〕`;
    const hist = primary.queryAt(actorId, asOf, { limit: 40 });
    for (const f of hist) {
      if (!queryMatchesFactNeed(f, query, availableFields)) continue;
      if (!sensitiveMemoryAllowed(f.category ?? "", f.predicate, query)) continue;
      if (outIds.has(f.id)) continue;
      out.push(primaryFactCandidate(primary, actorId, f, {
        relevance: 0.97,
        reason: "primary_bitemporal_asof",
        explicit: true,
        historicalLabel: label,
      }));
      outIds.add(f.id);
    }
  }

  // 图谱多跳路径候选（只读 BFS 结果，候选合并路径各边真实证据；不写库）
  try {
    const paths = primary.queryGraph(actorId, query, { maxHops: 4, asOf: asOf ?? undefined, limit: 3 });
    for (const p of paths) {
      const first = p.facts[0]!;
      if (!p.facts.some((f) => evidenceRowsOf(primary, actorId, f).some((r) => r.quote))) continue;
      // 用首条边的 grounded metadata 并合并全路径证据，保证过 verification=grounded 门槛
      const meta = primaryFactClaimMetadata(primary, actorId, first);
      for (const f of p.facts.slice(1)) {
        const m = primaryFactClaimMetadata(primary, actorId, f);
        for (const ev of m.evidence) if (!meta.evidence.some((x) => x.id === ev.id)) meta.evidence.push(ev);
      }
      const id = `graph:${p.facts.map((f) => f.id).join(":")}`;
      if (outIds.has(id)) continue;
      out.push({
        id,
        source: "fact",
        kind: "memory_primary",
        section: "recall",
        text: `关系链（${p.hops}跳${asOf ? `，在 ${asOf.slice(0, 10)} 时点有效` : ""}）：${p.text}`,
        temporal: asOf ? "past" : "current",
        confidence: 0.9,
        metadata: meta,
        relevance: 0.995,
        reason: "primary_graph_multihop",
        explicit: true,
        updatedAt: first.updatedAt,
      });
      outIds.add(id);
    }
  } catch {
    // 图检索异常不阻断常规召回
  }

  out.sort((a, b) => Number(!!b.required) - Number(!!a.required) || Number(!!b.explicit) - Number(!!a.explicit) || b.relevance - a.relevance);
  return { candidates: out.slice(0, opts.max ?? 16), activeCurrentFields: asOf ? new Set<string>() : activeCurrentFields, primaryFactIds };
}

function queryMatchesFactNeed(f: MemoryFact, query: string, availableFields: Set<string>): boolean {
  if (primaryFactExplicit(f, query, availableFields)) return true;
  const q = query.toLowerCase();
  if (q.includes(f.predicate.toLowerCase())) return true;
  if (/where|住|城市|live/i.test(q) && /居住地|城市|location|lives_in|live/i.test(f.predicate)) return true;
  if (/work|job|工作|职业|company/i.test(q) && /工作|职业|公司|work|job|employer/i.test(f.predicate)) return true;
  if (/like|hobby|喜欢|爱好/i.test(q) && /喜欢|爱好|like|hobby/i.test(f.predicate)) return true;
  return false;
}

/** 异步混合检索候选（prefetchProfileContext）：主库向量+FTS+精确寻址召回的事实与情景 + 按需 L0 原文溯源。 */
export async function searchPrimaryRecallCandidates(
  primary: MemoryPrimaryService | null | undefined,
  actorId: string,
  query: string,
  opts: { limit?: number; includeSourceEvents?: boolean } = {},
): Promise<MemoryContextCandidate[]> {
  if (!primary || !query.trim()) return [];
  const includeHistory = isPastQuery(query) || /以前|之前|曾经|过去/.test(query) || /\b(when|previously|before|used to|originally|last year)\b/i.test(query);
  const asOf = parseAsOf(query) ?? undefined;
  const found = await primary.search(actorId, query, { limit: opts.limit ?? 12, includeHistory, includeAsked: true, asOf }).catch(() => []);
  const active = primary.listFacts(actorId, { status: "active", limit: 500 });
  const availableFields = new Set(active.map((f) => f.predicate));
  const out: MemoryContextCandidate[] = [];
  const seen = new Set<string>();
  for (const item of found) {
    if (item.kind === "fact" && item.fact) {
      const f = item.fact;
      if (!sensitiveMemoryAllowed(f.category ?? "", f.predicate, query)) continue;
      if (f.usagePolicy === "only_when_asked" && !primaryFactExplicit(f, query, availableFields)) continue;
      if (seen.has(f.id)) continue;
      seen.add(f.id);
      const explicit = primaryFactExplicit(f, query, availableFields) || (asOf ? queryMatchesFactNeed(f, query, availableFields) : false);
      const histLabel = asOf ? `〔在 ${asOf.slice(0, 10)} 时点有效，非当前现状〕` : undefined;
      out.push(primaryFactCandidate(primary, actorId, f, {
        relevance: explicit ? 0.99 : 0.86,
        reason: explicit ? "primary_search_explicit" : "primary_search_semantic",
        explicit: explicit || !!asOf,
        ...(histLabel ? { historicalLabel: histLabel } : {}),
      }));
    } else if (item.kind === "episode" && item.episode && item.episode.status === "active") {
      if (!sensitiveMemoryAllowed("", item.episode.summary, query)) continue;
      if (seen.has(item.episode.id)) continue;
      seen.add(item.episode.id);
      out.push(primaryEpisodeCandidate(primary, actorId, item.episode, { relevance: 0.85 }));
    }
  }
  const limit = opts.limit ?? 12;
  if (opts.includeSourceEvents !== false) {
    const l0Cands = searchSourceEventVerbatimCandidates(primary, actorId, query, { limit: Math.min(6, limit), ...(asOf ? { asOf } : {}) });
    if (l0Cands.length > 0) {
      // 预留 L0 原文溯源槽位（最多约 1/3 预算、4 条），防止 L1 显式谓词命中把带日期原话全部挤出
      const reservedL0 = l0Cands.slice(0, Math.max(1, Math.min(4, Math.floor(limit / 3))));
      const l0Ids = new Set(reservedL0.map((c) => c.id));
      const merged = [...out.filter((c) => !l0Ids.has(c.id)), ...reservedL0];
      merged.sort((a, b) => Number(!!b.explicit) - Number(!!a.explicit) || (b.relevance ?? 0) - (a.relevance ?? 0));
      const dedup: MemoryContextCandidate[] = [];
      const ids = new Set<string>();
      for (const c of merged) {
        if (ids.has(c.id)) continue;
        ids.add(c.id);
        dedup.push(c);
        if (dedup.length >= limit) break;
      }
      // 若排序后 L0 仍被挤出（如 explicit 事实过多），强制把至少前 2 条高覆盖 L0 放进尾部槽位
      const keptL0 = dedup.filter((c) => c.reason === "primary_source_event_verbatim").length;
      if (keptL0 < Math.min(2, reservedL0.length)) {
        for (const lc of reservedL0) {
          if (dedup.length >= limit && dedup.filter((d) => d.reason === "primary_source_event_verbatim").length >= Math.min(2, reservedL0.length)) break;
          if (dedup.some((d) => d.id === lc.id)) continue;
          let replaceIdx = -1;
          for (let i = dedup.length - 1; i >= 0; i--) {
            const d = dedup[i]!;
            if (d.reason !== "primary_source_event_verbatim" && !d.required && d.relevance !== undefined && d.relevance < 0.98) { replaceIdx = i; break; }
          }
          if (replaceIdx >= 0) dedup[replaceIdx] = lc;
          else if (dedup.length < limit) dedup.push(lc);
        }
      }
      return dedup;
    }
  }
  return out.slice(0, limit);
}

const EN_STOPWORDS = new Set(["when", "what", "where", "who", "whom", "whose", "why", "how", "did", "does", "do", "was", "were", "is", "are", "the", "a", "an", "to", "for", "in", "on", "at", "of", "and", "or", "my", "your", "his", "her", "their", "i", "me", "you", "we", "she", "he", "it", "that", "this", "have", "has", "had", "with", "from", "by", "about"]);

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
