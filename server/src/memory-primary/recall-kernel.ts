/**
 * 统一记忆召回内核（MemoryRecallKernel）—— 长期记忆召回的**唯一入口**。
 *
 * 所有需要长期记忆的路径（prompt 预取 unifiedRecall、brain.recall 工具、
 * profile.query 画像工具、记忆中心/画像面板、专家工具）都调用这里，scene 只影响
 * 条数预算与严格程度，不改变「查什么、信不信」的规则。
 *
 * 动态 Query 两段式召回（无词表硬规则）：
 *   1) 一阶段：query 原文直接做 BM25 + 向量混合检索取候选池（fact/episode 同池 RRF），
 *      不做谓词提示、槽位同义词、时间/否定/事件关键词等任何词表匹配；
 *   2) 二阶段：把 query 与候选文本交给 Agent 精排器逐条判断相关性（>=${AGENT_RELEVANCE_GATE} 才保留），
 *      再按 Top-P 动态截断；只有敏感事实（财务/健康）保留使用策略过滤。
 *
 * 返回结果是带原始信号与理由的 MemoryRecallHit（事实行 + 时间 + 证据原话），
 * 由调用方按场景渲染；内核本身不拼整段候选池。
 */

import { createHash } from "node:crypto";
import { factText, parseAsOf, type MemoryPrimaryService } from "./service.js";
import { rewriteMemoryQuery } from "./query-rewrite.js";
import type { MemoryCandidate, MemoryCandidateSignals, MemoryEpisode, MemoryFact, MemorySearchOptions } from "./types.js";
import { SENSITIVE_PROFILE_TAGS } from "../agentic-memory/field-taxonomy.js";
import { profileTagForPredicate } from "./profile-slots.js";

export type RecallScene = "prompt" | "tool" | "profile" | "expert" | "ui";

export interface MemoryRecallRequest {
  actorId: string;
  query: string;
  scene?: RecallScene;
  limit?: number;
  includeEpisodes?: boolean;
  asOf?: string;
  /**
   * 快速路径（2026-12-31 统一召回自动注入用）：跳过 LLM 查询改写与 LLM 精排，
   * 仅用本地 BM25+向量相似度与绝对阈值门控（毫秒级、零额外 LLM 调用）。
   */
  fast?: boolean;
  /**
   * 字面谓词/值锚定的判定基准（2026-12-31）：上层概念扩展会把同义词拼进 query
   * （「我叫什么名字」+「姓名/大名」）。字段级直击（0.78）只能来自**用户原词**
   * 逐字含谓词——扩展词命中属于低置信同义匹配，由上层统一按 0.56~0.86 评分，
   * 不在本层享受字段级直击。缺省回落 query（向上兼容）。
   */
  anchorQuery?: string;
}

export interface RecallPlan {
  query: string;
  /** 查询理解得到的槽位（语义原型分类为主 + 字面谓词/值直达补充） */
  slots: string[];
  /** 有明确意图约束（槽位/谓词/值）时为 slot 模式 */
  mode: "slot" | "semantic";
  /** 槽位来源：semantic=embedding 原型分类；lexical=无 embedding 兜底；literal=字面谓词/值；none */
  slotsSource: "semantic" | "lexical" | "literal" | "none";
  /** 语义分类的各槽位原型相似度（trace/校准用） */
  slotScores?: Array<{ slot: string; cos: number }>;
  /** 问题里原样出现的谓词名 */
  literalPredicates: string[];
  /** 是否事件回忆类问句（什么时候/第一次/…） */
  episodic: boolean;
  /** 是否关系/多跳类问句（语义意图判定：决定是否启用关系图谱召回） */
  relational?: boolean;
  relationalSource?: "semantic" | "lexical";
  /** 槽位分类置信度分层（top 原型余弦）：high≥0.66 严格槽位；medium 0.62~0.66 槽位优先；low<0.62 无槽位/字面 */
  slotConfidence?: "high" | "medium" | "low";
  asOf?: string;
}

export interface MemoryRecallHit {
  kind: "fact" | "episode";
  id: string;
  text: string;
  /** 融合原始分（未校准，调试/trace 用） */
  score: number;
  /** 校准后的绝对相关度（0~1，给 prompt 编译器排序/展示用） */
  relevance: number;
  /** 用户本轮明确问起（槽位/谓词/值直接命中） */
  explicit: boolean;
  /** 常驻必需（称呼） */
  required: boolean;
  channels: string[];
  reason: string;
  slot?: string;
  predicate?: string;
  value?: string;
  temporal?: string;
  updatedAt?: string;
  signals?: MemoryCandidateSignals;
  evidenceQuotes?: string[];
  fact?: MemoryFact;
  episode?: MemoryEpisode;
}

export interface MemoryRecallResult {
  actorId: string;
  query: string;
  scene: RecallScene;
  plan: RecallPlan;
  hits: MemoryRecallHit[];
  /** 被门控丢掉的高分候选（trace 审计：为什么没注入） */
  dropped: Array<{ id: string; predicate?: string; slot?: string; reason: string; score: number; vectorCos?: number }>;
  durationMs: number;
}

/** 绝对相关度阈值（语义/自动召回场景）。向量余弦同一模型（bge-m3）下校准。 */
export const RECALL_GATE = {
  /** 自动注入（prompt）：单靠向量的最低余弦 */
  promptVectorCos: 0.62,
  /** 自动注入：向量 + 至少一点词法重叠 */
  promptVectorCosWithLexical: 0.52,
  /** 自动注入：纯词法覆盖分下限（bigram overlap 分） */
  promptExactScore: 0.04,
  /** 工具/显式调用：单靠向量的最低余弦（比自动注入略宽，仍远高于旧 0.28 无门控） */
  toolVectorCos: 0.5,
  promptExactScoreWithLexical: 0.03,
  /** 显式槽位模式下，槽位约束已足够，无需阈值 */
  semanticMargin: 0.06,
} as const;

/** 槽位分类置信度分层：高置信严格槽位；中置信只保留 top1 槽位；低置信交回语义门控。 */
export const SLOT_CONFIDENCE = { high: 0.66, medium: 0.62 } as const;

function evidenceQuotesOf(primary: MemoryPrimaryService, actorId: string, fact: MemoryFact): string[] {
  const out: string[] = [];
  if (Array.isArray(fact.evidence)) for (const e of fact.evidence) if (e.quote) out.push(e.quote);
  if (!out.length) {
    try {
      for (const r of primary.getEvidence(actorId, fact.id)) if (r.quote) out.push(r.quote);
    } catch {
      // ignore
    }
  }
  return [...new Set(out)].slice(0, 3);
}

/** 动态查询理解：不做任何谓词/槽位/整词匹配；只解析时间点，相关性完全交给 query 向量召回 + Agent 精排判断。 */
export async function planMemoryQuery(_primary: MemoryPrimaryService, _actorId: string, query: string): Promise<RecallPlan> {
  const q = String(query ?? "").trim();
  const asOf = q ? parseAsOf(q) ?? undefined : undefined;
  return {
    query: q,
    slots: [],
    mode: "semantic",
    slotsSource: "none",
    literalPredicates: [],
    episodic: false,
    relational: true,
    relationalSource: "semantic",
    slotConfidence: "low",
    asOf,
  };
}

function isSensitiveFact(fact: MemoryFact): boolean {
  return SENSITIVE_PROFILE_TAGS.has(profileTagForPredicate(fact.predicate));
}

export interface RecallTraceEntry {
  at: number;
  queryHash: string;
  scene: RecallScene;
  slotsSource: RecallPlan["slotsSource"];
  slotConfidence?: RecallPlan["slotConfidence"];
  slots: string[];
  hitCount: number;
  droppedCount: number;
  topReason?: string;
  durationMs: number;
}
const RECALL_TRACE_RING: RecallTraceEntry[] = [];
const RECALL_TRACE_MAX = 200;
let recallStats = { total: 0, totalMs: 0, hits: 0, drops: 0 };

function pushRecallTrace(entry: RecallTraceEntry): void {
  RECALL_TRACE_RING.push(entry);
  if (RECALL_TRACE_RING.length > RECALL_TRACE_MAX) RECALL_TRACE_RING.shift();
  recallStats.total += 1;
  recallStats.totalMs += entry.durationMs;
  recallStats.hits += entry.hitCount;
  recallStats.drops += entry.droppedCount;
}

/** 可观测性：最近 N 次召回轨迹 + 聚合指标（重启清零，进程内环形缓冲）。 */
export function getRecallDiagnostics(limit = 20): {
  recent: RecallTraceEntry[];
  stats: { total: number; avgMs: number; avgHits: number; avgDrops: number };
} {
  return {
    recent: RECALL_TRACE_RING.slice(-Math.max(1, Math.min(limit, RECALL_TRACE_MAX))),
    stats: {
      total: recallStats.total,
      avgMs: recallStats.total ? Number((recallStats.totalMs / recallStats.total).toFixed(1)) : 0,
      avgHits: recallStats.total ? Number((recallStats.hits / recallStats.total).toFixed(2)) : 0,
      avgDrops: recallStats.total ? Number((recallStats.drops / recallStats.total).toFixed(2)) : 0,
    },
  };
}

export type RecallRerankerFn = (
  query: string,
  texts: string[],
  opts: { actorId: string; timeoutMs?: number },
) => Promise<Array<{ index: number; relevance: number }> | null>;

let recallRerankerOverride: RecallRerankerFn | null = null;

/** 测试注入：替换 Agent 精排器（生产默认走统一 LLM reranker 对 query↔候选做动态判断）。 */
export function setRecallRerankerForTest(fn: RecallRerankerFn | null): void {
  recallRerankerOverride = fn;
}

async function agentRerankCandidates(
  query: string,
  texts: string[],
  opts: { actorId: string; timeoutMs?: number },
): Promise<Array<{ index: number; relevance: number }> | null> {
  if (texts.length === 0) return [];
  if (recallRerankerOverride) return recallRerankerOverride(query, texts, opts);
  try {
    const { rerankTexts } = await import("../agentic-memory/reranker.js");
    return await rerankTexts(query, texts, { actorId: opts.actorId, timeoutMs: opts.timeoutMs ?? 5000 });
  } catch {
    return null;
  }
}

const AGENT_RELEVANCE_GATE = 0.6;

/**
 * 召回 Top-P 截断：对分数做 softmax(score / tau)，按降序累计到 p 即截断。
 * 用动态保留条数替代固定 Top-K：分数集中时自动收紧（1 条），多条并列高分时自动放宽（最多 max 条）。
 * 必须同时给绝对 floor（低分全丢）与 max cap（防止 token 膨胀）/ min（至少保留一条）。
 */
export const RECALL_TOPP = {
  stage1: { p: 0.9, tau: 0.08, min: 1, max: 6 },
  stage2: { p: 0.85, tau: 0.1, min: 1, max: 4, floor: AGENT_RELEVANCE_GATE },
} as const;

export function selectByTopP<T>(
  items: T[],
  scoreOf: (item: T) => number,
  opts: { p: number; tau: number; min: number; max: number; floor?: number },
): T[] {
  const floor = opts.floor ?? Number.NEGATIVE_INFINITY;
  const scored = items
    .map((item) => ({ item, score: scoreOf(item) }))
    .filter((x) => Number.isFinite(x.score) && x.score >= floor)
    .sort((a, b) => b.score - a.score);
  if (scored.length === 0) return [];
  const maxScore = scored[0]!.score;
  const weighted = scored.map((x) => ({ ...x, w: Math.exp((x.score - maxScore) / Math.max(1e-6, opts.tau)) }));
  const total = weighted.reduce((sum, x) => sum + x.w, 0);
  const out: T[] = [];
  let cumulative = 0;
  for (const x of weighted) {
    out.push(x.item);
    cumulative += x.w / total;
    if (out.length >= opts.max) break;
    if (out.length >= opts.min && cumulative >= opts.p) break;
  }
  return out;
}

function stage1FusedScore(c: MemoryCandidate): number {
  const cos = c.signals?.vectorCos ?? 0;
  const exact = c.signals?.exactScore ?? 0;
  const fts = c.signals?.ftsRank != null ? 1 / (1 + c.signals.ftsRank) : 0;
  return cos + exact * 4 + fts * 0.05;
}

export class MemoryRecallKernel {
  constructor(private readonly primary: MemoryPrimaryService) {}

  /**
   * 统一召回入口（动态 query + Agent 判断）：
   *   1) 用 query 的混合检索（向量语义 + 全文 + 精确值）拿到候选池，不做任何槽位/谓词硬过滤；
   *   2) 把 query 与候选文本交给 Agent 精排器逐条判断相关性，只保留直接相关的记忆；
   *   3) prompt 场景常驻称呼；关系类问句再附加有逐字证据的图谱多跳路径。
   *   Agent 不可用时仅按向量绝对相似度/精确命中兜底，不做谓词整词匹配。
   */
  async recall(req: MemoryRecallRequest): Promise<MemoryRecallResult> {
    const t0 = Date.now();
    const scene = req.scene ?? "prompt";
    const actorId = req.actorId;
    const query = String(req.query ?? "").trim();
    const limit = Math.max(1, Math.min(24, req.limit ?? (scene === "prompt" ? 10 : 12)));
    const plan = await planMemoryQuery(this.primary, actorId, query);
    const dropped: MemoryRecallResult["dropped"] = [];
    const drop = (id: string, predicate: string | undefined, slot: string | undefined, reason: string, score: number, vectorCos?: number) =>
      dropped.push({ id, predicate, slot, reason, score, ...(vectorCos != null ? { vectorCos } : {}) });

    if (!query) {
      const ms = Date.now() - t0;
      pushRecallTrace({ at: Date.now(), queryHash: "", scene, slotsSource: plan.slotsSource, slotConfidence: plan.slotConfidence, slots: [], hitCount: 0, droppedCount: 0, durationMs: ms });
      return { actorId, query, scene, plan, hits: [], dropped, durationMs: ms };
    }

    const asOf = req.asOf ?? plan.asOf;
    let candidates: MemoryCandidate[] = [];
    const searchOpts: MemorySearchOptions = {
      limit: Math.max(30, limit * 4),
      includeAsked: true,
      includeEpisodes: req.includeEpisodes !== false,
      // 历史版本（superseded/past）也进候选池：是否选它由 query 的 BM25+向量匹配与 Agent 精排决定，不再靠时间关键词规则。
      includeHistory: true,
      asOf,
    };
    try {
      candidates = await this.primary.search(actorId, query, searchOpts);
    } catch {
      candidates = [];
    }

    const usable = candidates.filter((c) => (c.kind === "fact" && c.fact) || (c.kind === "episode" && c.episode));
    // 多路召回（Query 改写）：首轮语义置信度不高时，让 LLM 把口语/比喻改写成 2 条规范检索句，
    // 每条改写再走一次同一套 BM25+多视图向量检索，候选并入同一池后再交给 Agent 精排。
    // 无 LLM 绑定 / 超时 / 高置信查询直接跳过，不增加正常召回延迟。
    const topCos = usable[0]?.signals?.vectorCos ?? 0;
    const secondCos = usable[1]?.signals?.vectorCos ?? 0;
    const lowConfidence = usable.length > 0 && (topCos < 0.72 || (topCos - secondCos < 0.03 && topCos < 0.85));
    // 2026-12-27 按需召回：重链路只留给显式工具/画像查询；prompt 场景不再由主对话每轮预取。
    if (!req.fast && lowConfidence && Date.now() - t0 < 800) {
      try {
        const variants = await rewriteMemoryQuery(query, { actorId, timeoutMs: 1200 });
        if (variants.length > 0) {
          const byKey = new Map(candidates.map((c) => [`${c.kind}:${c.id}`, c]));
          for (const variant of variants.slice(0, 2)) {
            if (Date.now() - t0 > 2600) break;
            const alt = await this.primary.search(actorId, variant, { ...searchOpts, limit: 12 });
            for (const c of alt) {
              const key = `${c.kind}:${c.id}`;
              const ex = byKey.get(key);
              if (!ex) {
                byKey.set(key, { ...c, channels: [...new Set([...c.channels, "rewrite"])] });
              } else {
                if (c.score > ex.score) {
                  ex.score = c.score;
                  if (c.signals?.vectorCos != null && c.signals.vectorCos > (ex.signals?.vectorCos ?? 0)) {
                    ex.signals = { ...(ex.signals ?? {}), ...c.signals };
                  }
                }
                if (!ex.channels.includes("rewrite")) ex.channels = [...ex.channels, "rewrite"];
              }
            }
          }
          candidates = [...byKey.values()].sort((a, b) => b.score - a.score);
        }
      } catch {
        // 改写是增强路线：任何异常保持首轮候选
      }
    }
    // 一阶段：多路融合候选按 kind:id 去重后，按分数分布 Top-P 动态截断（最多 6 条）后交 Agent 精排。
    // 去重在这里统一兜底：首轮检索、改写多路、图谱路径任一来源产生的同一事实/情景只进池一次，避免重复喂给精排/生成重复输入。
    const dedupedCandidates: MemoryCandidate[] = [];
    const seenCandidateKeys = new Set<string>();
    for (const c of candidates) {
      const key = `${c.kind}:${c.id}`;
      if (seenCandidateKeys.has(key)) continue;
      seenCandidateKeys.add(key);
      dedupedCandidates.push(c);
    }
    const pool = selectByTopP(
      dedupedCandidates.filter((c) => (c.kind === "fact" && c.fact) || (c.kind === "episode" && c.episode)).slice(0, 18),
      stage1FusedScore,
      RECALL_TOPP.stage1,
    );

    // 关系图谱多跳路径与普通候选一起交给 Agent 判断，不再靠关键词决定是否启用图谱。
    const graphEntries: Array<{
      id: string;
      text: string;
      hops: number;
      updatedAt: string;
      quotes: string[];
      pathQuotes: string[];
    }> = [];
    if (!req.fast) try {
      const paths = this.primary.queryGraph(actorId, query, { maxHops: 4, asOf, limit: 2 });
      for (const p of paths) {
        const first = p.facts[0];
        if (!first) continue;
        if (p.hops < 2) continue; // 1 跳路径就是普通事实本身，避免与事实召回重复
        const pathQuotes = [...new Set(p.facts.flatMap((f) => evidenceQuotesOf(this.primary, actorId, f)))];
        if (pathQuotes.length === 0) continue;
        if (p.facts.some((f) => isSensitiveFact(f))) continue;
        const id = `graph:${p.facts.map((f) => f.id).join(":")}`;
        const asOfLabel = asOf ? `，在 ${asOf.slice(0, 10)} 时点有效` : "";
        graphEntries.push({
          id,
          text: `关系链（${p.hops}跳${asOfLabel}）：${p.text}`,
          hops: p.hops,
          updatedAt: first.updatedAt,
          quotes: pathQuotes.slice(0, 8),
          pathQuotes,
        });
      }
    } catch {
      // 图检索异常不阻断常规召回
    }

    const texts = [
      ...pool.map((c) => (c.kind === "fact" ? factText(c.fact!) : c.episode!.summary)),
      ...graphEntries.map((g) => g.text),
    ];
    let scored: Array<{ index: number; relevance: number }> | null = null;
    if (pool.length > 0 && !req.fast) {
      scored = await agentRerankCandidates(query, texts, { actorId, timeoutMs: 5000 });
    }
    const relevanceByIdx = new Map<number, number>();
    if (scored) {
      for (const s of scored) relevanceByIdx.set(s.index, s.relevance);
    } else {
      // 精排不可用兜底：按向量余弦 / BM25 通道排名给绝对相关度；时间点问句候选集已由 asOf 区间约束。
      // 2026-12-31 补 predicate 锚定：问句逐字含事实字段名（「生日」问「生日：6月18」）→ 字段级直击。
      // 锚定基准 = anchorQuery（用户原词，见 MemoryRecallRequest 注释）——概念扩展词不参与，
      // 否则「我叫什么名字」扩展出「称呼」会把称呼事实也锚成 0.78（实测）。
      // 注意：词面重叠率在这里不可用——概念扩展同义词（居住↔住在）恰好是零词面重叠的真命中，
      // 噪声压制统一由上层 unified-recall 的 scoreRawHit（有扩展词信息）裁决。
      const anchorQuery = (req.anchorQuery ?? query).trim();
      if (pool.length > 0 && asOf) relevanceByIdx.set(0, 0.8);
      else {
        for (let i = 0; i < pool.length; i++) {
          const c = pool[i]!;
          const cos = c.signals?.vectorCos ?? 0;
          const bm25Rank = c.signals?.bm25Rank;
          const predicate = (c.fact?.predicate ?? "").trim();
          if (predicate && predicate.length <= 6 && anchorQuery.includes(predicate)) {
            relevanceByIdx.set(i, 0.78);
            continue;
          }
          if (cos >= 0.45) relevanceByIdx.set(i, Math.min(0.95, 0.6 + cos * 0.35));
          else if (bm25Rank != null && bm25Rank <= 5) relevanceByIdx.set(i, 0.72);
          else if (cos >= 0.35 && bm25Rank != null) relevanceByIdx.set(i, 0.62);
        }
      }
    }

    const hits: MemoryRecallHit[] = [];
    const agentHits: MemoryRecallHit[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < pool.length; i++) {
      const c = pool[i]!;
      const relevance = relevanceByIdx.get(i) ?? 0;
      if (relevance < AGENT_RELEVANCE_GATE) {
        const f = c.kind === "fact" ? c.fact : undefined;
        drop(c.id, f?.predicate, undefined, "agent_irrelevant", relevance, c.signals?.vectorCos);
        continue;
      }
      if (seen.has(c.id)) continue;
      seen.add(c.id);
      if (c.kind === "fact" && c.fact) {
        const f = c.fact;
        agentHits.push({
          kind: "fact",
          id: f.id,
          text: factText(f),
          score: c.score,
          relevance,
          explicit: relevance >= 0.9,
          required: false,
          channels: c.channels,
          reason: "agent_rerank",
          predicate: f.predicate,
          value: f.value,
          temporal: f.temporal,
          updatedAt: f.updatedAt,
          signals: c.signals,
          evidenceQuotes: evidenceQuotesOf(this.primary, actorId, f),
          fact: f,
        });
      } else if (c.kind === "episode" && c.episode) {
        agentHits.push({
          kind: "episode",
          id: c.episode.id,
          text: c.episode.summary,
          score: c.score,
          relevance,
          explicit: relevance >= 0.9,
          required: false,
          channels: c.channels,
          reason: "agent_rerank_episode",
          updatedAt: c.episode.updatedAt,
          signals: c.signals,
          episode: c.episode,
        });
      }
    }

    // prompt 场景常驻称呼（用户设定/提取的身份称呼，不占语义召回名额）。
    const active = this.primary.listFacts(actorId, { status: "active", limit: 500 });
    if (scene === "prompt") {
      const address = active.find((f) => f.predicate === "称呼" && f.temporal === "current");
      if (address && !seen.has(address.id)) {
        seen.add(address.id);
        hits.unshift({
          kind: "fact",
          id: address.id,
          text: factText(address),
          score: 0.05,
          relevance: 1,
          explicit: true,
          required: true,
          channels: ["resident"],
          reason: "resident_address",
          predicate: address.predicate,
          value: address.value,
          temporal: address.temporal,
          updatedAt: address.updatedAt,
          evidenceQuotes: evidenceQuotesOf(this.primary, actorId, address),
          fact: address,
        });
      }
    }

    // 图谱候选：有 Agent 精排时同样按 query 相关性门控；无精排可用时保留 grounded 路径。
    for (let j = 0; j < graphEntries.length; j++) {
      const g = graphEntries[j]!;
      if (seen.has(g.id)) continue;
      const relevance = scored ? relevanceByIdx.get(pool.length + j) ?? 0 : 0.9;
      if (relevance < AGENT_RELEVANCE_GATE) {
        drop(g.id, undefined, undefined, "agent_irrelevant_graph", relevance);
        continue;
      }
      seen.add(g.id);
      agentHits.push({
        kind: "fact",
        id: g.id,
        text: g.text,
        score: 0.03,
        relevance,
        explicit: true,
        required: false,
        channels: ["graph"],
        reason: "graph_multihop",
        updatedAt: g.updatedAt,
        evidenceQuotes: g.quotes,
      });
    }

    // 二阶段：通过绝对相关度 floor 的命中，再按 Agent 分数做 Top-P 动态保留（1~4 条）。
    const retained = selectByTopP(agentHits, (h) => h.relevance ?? 0, RECALL_TOPP.stage2);
    const retainedIds = new Set(retained.map((h) => h.id));
    for (const h of agentHits) {
      if (retainedIds.has(h.id)) continue;
      drop(h.id, h.predicate, undefined, "top_p_tail", h.relevance ?? 0);
    }
    hits.push(...retained);

    const sorted = hits.sort(
      (a, b) => Number(b.required) - Number(a.required) || Number(b.explicit) - Number(a.explicit) || b.relevance - a.relevance || b.score - a.score,
    );
    const finalHits = sorted.slice(0, limit);
    const ms = Date.now() - t0;
    pushRecallTrace({
      at: Date.now(),
      queryHash: createHash("sha1").update(query).digest("hex").slice(0, 10),
      scene,
      slotsSource: plan.slotsSource,
      slotConfidence: plan.slotConfidence,
      slots: plan.slots,
      hitCount: finalHits.length,
      droppedCount: dropped.length,
      topReason: finalHits[0]?.reason,
      durationMs: ms,
    });
    return { actorId, query, scene, plan, hits: finalHits, dropped: dropped.slice(0, 40), durationMs: ms };
  }
}

const KERNEL_CACHE = new WeakMap<MemoryPrimaryService, MemoryRecallKernel>();

/** 同一个主库实例复用同一个内核（无状态，仅缓存引用）。 */
export function getMemoryRecallKernel(primary: MemoryPrimaryService): MemoryRecallKernel {
  let k = KERNEL_CACHE.get(primary);
  if (!k) {
    k = new MemoryRecallKernel(primary);
    KERNEL_CACHE.set(primary, k);
  }
  return k;
}