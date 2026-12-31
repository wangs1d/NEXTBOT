/**
 * 统一召回权威源（2026-12-31）。
 *
 * 用户裁决：召回只能有一个权威入口——各记忆层（会话原话 episodic、跨会话历史、
 * 记忆主库事实/情景/程序性记忆、事件回忆、旧叙事）只作为**内部数据源**产出候选，
 * 由本模块一次性融合、去重、门控、重排后返回；调用方（prompt 装配 / 三个召回工具）
 * 不再各自检索、各自去重、各自返回。
 *
 * 两条场景共用同一套裁决：
 *  - prompt：显式线索（还记得/上次…）、回指（刚才那个…）、实体弱线索（叫什么/几点…）
 *    与**无明显线索时的隐式语义自动召回**都由本模块触发；窗口内已有的原话不重复注入；
 *  - tool：brain.recall / memory.recall_episodic / memory.recall_history 的显式调用，
 *    同一融合/门控/重排逻辑，额外允许密集语义重排与 LLM 精排把最相关的排到最前。
 *
 * 精度原则：宁缺毋滥——低相关候选直接丢弃并记录 dropped 原因；隐式召回使用更高阈值，
 * 且必须命中「用户原词 / 概念扩展词 / 高相似语义」之一。
 */

import type { ChatThreadPersistence } from "../external-model/chat-thread-persist.js";
import { getChatThreadStore } from "../external-model/chat-thread-store.js";
import { getChatThreadPersistence } from "../external-model/chat-thread-persist.js";
import { getMemoryComponents } from "../agentic-memory/index.js";
import { getMemoryDocStore, pickMemoryDocLines } from "../agentic-memory/memory-doc.js";
import { buildEventRecallBlock } from "../agentic-memory/event-auto-recall.js";
import { contentRevision } from "../agentic-memory/claim-metadata.js";
import { rerankTexts } from "../agentic-memory/reranker.js";
import { embedTexts, resolveEmbeddingModel } from "../services/openai-embedding-client.js";
import { getMemoryRecallKernel, type MemoryRecallRequest } from "../memory-primary/recall-kernel.js";
import { factText, type MemoryPrimaryService } from "../memory-primary/service.js";
import { SNAPSHOT_CONSTANT_FIELDS } from "../brain/profile-router.js";
import type { MemoryFact, MemoryEpisode } from "../memory-primary/types.js";
import { recallResultToPromptCandidates } from "./primary-memory-candidates.js";
import { searchCrossSessionHistory, type HistoryHit } from "../services/cross-session-history.js";
import {
  getRecallIndex,
  isRecallIndexEnabled,
  type RecallIndexDocKind,
  type RecallIndexHit,
  type RecallIndexLike,
} from "../services/recall-index.js";
import type { EpisodicEpisodeSegment, EpisodicSearchHit, EpisodicTurn } from "../services/short-term-memory-gateway.js";
import { recordContextTrace } from "./context-trace.js";
import { estimateTextTokens } from "./context-trace.js";
import { shortTermConfig } from "./short-term-config.js";
import type { MemoryContextCandidate } from "./memory-context-candidate.js";
import { detectRecallCue, isRecallSuppressed, type RecallCueKind } from "./recall-cue.js";
import {
  expandRecallQuery,
  idfWeightedCoverage,
  matchedExpansionTerms,
  predicateAnchorLevel,
  queryTokenCoverage,
  stripImplicitFillers,
  type RecallQueryExpansion,
} from "./recall-query-expansion.js";

export type UnifiedRecallScene = "prompt" | "tool";
export type UnifiedRecallScope = "all" | "episodic" | "history" | "primary";
export type UnifiedRecallCueKind = RecallCueKind | "implicit" | "tool";

export type UnifiedRecallSource =
  | "episodic"
  | "history"
  | "fact"
  | "episode"
  | "procedure"
  | "memory_doc"
  | "event"
  | "narrative"
  | "tail_fact";

export interface UnifiedRecallHit {
  id: string;
  source: UnifiedRecallSource;
  /** 写入 prompt 的整行证据（带指针/时间） */
  snippet: string;
  /** 纯正文（去重指纹与相关性判断用） */
  text: string;
  /** 融合后的最终相关度（0..1） */
  relevance: number;
  /** 融合前原始相关度（trace/diagnostics） */
  rawRelevance: number;
  reason: string;
  explicit: boolean;
  channels: string[];
  matchedTerms?: string[];
  ts?: number;
  turnIdx?: number;
  episodeId?: string;
  time?: string;
  sessionKind?: string;
  role?: "用户" | "助手";
  /** 供工具层回传原始结构 */
  turn?: EpisodicTurn;
  fact?: MemoryFact;
  episode?: MemoryEpisode;
  /** prompt 场景下已构造好的 typed 候选 */
  candidate?: MemoryContextCandidate;
}

export interface UnifiedRecallDropped {
  id: string;
  source: string;
  reason: string;
  relevance?: number;
}

export interface UnifiedRecallResult {
  query: string;
  cue: UnifiedRecallCueKind | null;
  hits: UnifiedRecallHit[];
  /** prompt 场景：直接交给 compileMemoryContext 的 typed 候选 */
  candidates: MemoryContextCandidate[];
  dropped: UnifiedRecallDropped[];
  tokens: number;
  durationMs: number;
  /** 供观测/测试：本轮尝试过的数据源 */
  sources: UnifiedRecallSource[];
  windowSkipped: number;
}

export interface UnifiedEpisodicGateway {
  searchEpisodicScored?: (sessionId: string, query: string, k?: number) => EpisodicSearchHit[];
  searchEpisodic?: (sessionId: string, query: string, k?: number) => EpisodicTurn[];
  getEpisodes?: (sessionId: string) => EpisodicEpisodeSegment[];
}

export interface UnifiedRecallDeps {
  gateway?: UnifiedEpisodicGateway | null;
  persistence?: ChatThreadPersistence | null;
  /** prompt 场景当前窗口文本（用于窗口优先去重；缺省从线程存储读取） */
  windowText?: string;
  primary?: MemoryPrimaryService | null;
  /** 测试注入：替换 LLM/API 精排 */
  rerank?: (query: string, texts: string[]) => Promise<Array<{ index: number; relevance: number }> | null>;
  /** 测试注入：替换索引查询向量的 embedding 调用 */
  embedQuery?: (query: string) => Promise<number[] | null>;
  /** 测试注入：统一检索索引（缺省按 AGENT_RECALL_INDEX 取单例；传 null 强制关闭） */
  recallIndex?: RecallIndexLike | null;
  /** 测试/离线：跳过所有嵌入与精排（纯本地词法） */
  skipSemantic?: boolean;
  skipPrimary?: boolean;
  now?: number;
}

export interface UnifiedRecallRequest {
  actorId?: string;
  sessionId?: string;
  query: string;
  scene?: UnifiedRecallScene;
  scope?: UnifiedRecallScope;
  limit?: number;
  understanding?: import("./task-router.js").TurnUnderstanding;
  /** 旧叙事输入（仅兼容旧调用方；仍走同一融合/门控，不再有独立渲染位） */
  legacyNarrativeBlock?: string;
  deps?: UnifiedRecallDeps;
  /** 显式关闭隐式自动召回（测试/离线） */
  disableImplicit?: boolean;
}

// ── 常量与配置 ──────────────────────────────────────────────────────────────

const UNIFIED_RECALL_GATE_DEFAULTS: Record<UnifiedRecallCueKind, number> = {
  explicit_recall: 0.3,
  anaphora: 0.35,
  // entity 弱线索（2026-12-31 从 0.62 降到 0.55）：概念扩展单命中得分 0.60，
  // 原 0.62 会把「住在哪个城市→居住地」这类概念组命中恰好砍掉（基准实测漏召回）。
  entity: 0.55,
  /** 隐式语义自动召回：必须高于普通 BM25 单 token 噪声，宁缺毋滥 */
  implicit: 0.5,
  tool: 0.3,
};

/** 兼容导出：默认门控值（实际判定走 unifiedRecallGates()，env 可覆盖）。 */
export const UNIFIED_RECALL_GATES: Record<UnifiedRecallCueKind, number> = Object.freeze({ ...UNIFIED_RECALL_GATE_DEFAULTS });

const GATE_ENV_KEYS: Record<UnifiedRecallCueKind, string> = {
  explicit_recall: "RECALL_GATE_EXPLICIT",
  anaphora: "RECALL_GATE_ANAPHORA",
  entity: "RECALL_GATE_ENTITY",
  implicit: "RECALL_GATE_IMPLICIT",
  tool: "RECALL_GATE_TOOL",
};

/**
 * 当前生效的召回门控阈值（每次实时读 env → 支持按 trace 数据热调参，重启生效或测试动态改写）。
 * 环境变量按 cue 类型独立覆盖：RECALL_GATE_EXPLICIT / RECALL_GATE_ANAPHORA / RECALL_GATE_ENTITY /
 * RECALL_GATE_IMPLICIT / RECALL_GATE_TOOL；非法/越界（超出 0..1）回落默认值。
 */
export function unifiedRecallGates(): Record<UnifiedRecallCueKind, number> {
  const out = { ...UNIFIED_RECALL_GATE_DEFAULTS };
  for (const kind of Object.keys(out) as UnifiedRecallCueKind[]) {
    const raw = process.env[GATE_ENV_KEYS[kind]!]?.trim();
    if (!raw) continue;
    const n = Number.parseFloat(raw);
    if (Number.isFinite(n) && n >= 0 && n <= 1) out[kind] = n;
  }
  return out;
}

// 2026-12-31 用户拍板删除隐性截断：原 3 条/600 token 把隐式召回压到几乎不可见。
// 上限只作防失控安全网（gate 与相关度排序仍在前面把关）。
const PROMPT_MAX_ITEMS = 12;
const PROMPT_MAX_TOKENS = 6000;
const TOOL_MAX_ITEMS = 8;
const EPISODIC_SEARCH_K = 8;
const HISTORY_SEARCH_K = 12;
const MAX_CROSS_SESSION_ITEMS = 3;

/** 隐式自动召回开关（默认开启；0/off/false 可回滚）。 */
export function isImplicitRecallEnabled(): boolean {
  const raw = process.env.AGENT_IMPLICIT_RECALL?.trim().toLowerCase();
  return !(raw === "0" || raw === "off" || raw === "false");
}

// ── 小工具 ──────────────────────────────────────────────────────────────────

function normText(text: string): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

function clip(text: string, max: number): string {
  const s = normText(text);
  if (s.length <= max) return s;
  return `${s.slice(0, max)}…`;
}

function formatWhen(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 内容指纹（去标点/空白/大小写），用于跨源同文去重。 */
function fingerprintOf(text: string): string {
  return (text ?? "").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "").slice(0, 200);
}

function buildEpisodicSnippet(turn: EpisodicTurn): string {
  const user = clip(turn.user, 180);
  const assistant = clip(turn.assistant, 120);
  const header = `[epi#${turn.idx} · ${formatWhen(turn.ts)} · 会话片段]`;
  if (user && assistant) return `${header} 用户：${user} ｜ 助手：${assistant}`;
  return user ? `${header} 用户：${user}` : `${header} 助手：${assistant}`;
}

/** 原文是否已在当前窗口中出现（窗口优先去重）。 */
function coveredByWindow(turn: EpisodicTurn, windowText: string): boolean {
  if (!windowText) return false;
  const w = normText(windowText);
  const user = normText(turn.user);
  if (user.length >= 8 && w.includes(user.slice(0, 40))) return true;
  const assistant = normText(turn.assistant);
  if (assistant.length >= 12 && w.includes(assistant.slice(0, 40))) return true;
  return false;
}

function resolveWindowText(req: UnifiedRecallRequest): string {
  if (req.deps && req.deps.windowText !== undefined) return req.deps.windowText;
  if (!req.sessionId) return "";
  try {
    const messages = getChatThreadStore().thread(req.sessionId, "");
    return messages
      .slice(-shortTermConfig().maxMessages)
      .map((msg) => (typeof msg.content === "string" ? msg.content : ""))
      .filter(Boolean)
      .join("\n");
  } catch {
    return "";
  }
}

function resolvePersistence(req: UnifiedRecallRequest): ChatThreadPersistence | null {
  if (req.deps && "persistence" in req.deps) return req.deps.persistence ?? null;
  try {
    return getChatThreadPersistence();
  } catch {
    return null;
  }
}

/**
 * 把上游召回块（叙事/事件/长尾事实）转成统一候选（section=recall）。
 * 块头/说明行/检索序号一律剥掉，只保留条目正文；是否进 prompt、排序与预算
 * 全部交给 memory-context-compiler 唯一裁决。
 */
export function buildRecallCandidatesFromBlock(
  block: string | undefined,
  opts: { prefix: string; reason: string; relevance: number; maxChars?: number },
): MemoryContextCandidate[] {
  if (!block?.trim()) return [];
  const maxChars = opts.maxChars ?? 220;
  const out: MemoryContextCandidate[] = [];
  const seen = new Set<string>();
  for (const raw of block.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (/^(【|（|\(|#|>|\||NR\|)/.test(line)) continue;
    let content = line.replace(/^[-*]\s+/, "").replace(/^r\d+\|/, "");
    content = content
      .replace(/\s*←\s*本轮提问相关，基于此(?:理解)?回答/g, "")
      .replace(/\s*（此前：[^）]*）/g, "")
      .replace(/\s*理解演变：.*$/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (content.length < 4) continue;
    if (content.length > maxChars) content = `${content.slice(0, maxChars)}…`;
    const id = `${opts.prefix}:${contentRevision(content)}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      source: "recall",
      section: "recall",
      text: content,
      relevance: opts.relevance,
      reason: opts.reason,
      explicit: false,
    });
  }
  return out;
}

// ── 原始候选收集 ────────────────────────────────────────────────────────────

type RawHit = {
  id: string;
  source: UnifiedRecallSource;
  /** 正文（去重/相关性） */
  coreText: string;
  snippet: string;
  relevance: number;
  reason: string;
  explicit: boolean;
  channels: string[];
  ts?: number;
  turnIdx?: number;
  episodeId?: string;
  time?: string;
  sessionKind?: string;
  role?: "用户" | "助手";
  turn?: EpisodicTurn;
  fact?: MemoryFact;
  episode?: MemoryEpisode;
  candidate?: MemoryContextCandidate;
  /** 统一检索索引里的文档引用（工具场景向量回填用） */
  indexRef?: { docKind: RecallIndexDocKind; docId: string };
};

function collectEpisodic(args: {
  req: UnifiedRecallRequest;
  searchQuery: string;
  expansion: RecallQueryExpansion;
  cueKind: UnifiedRecallCueKind;
  windowText: string;
}): { raw: RawHit[]; windowSkipped: number; searched: boolean } {
  const { req, searchQuery, expansion, cueKind, windowText } = args;
  const gateway = req.deps?.gateway;
  const sessionId = req.sessionId;
  if (!gateway || !sessionId) return { raw: [], windowSkipped: 0, searched: false };
  const k = req.scene === "tool" ? Math.min(20, Math.max(1, req.limit ?? 6)) : EPISODIC_SEARCH_K;
  const variants: Array<{ query: string; expanded: boolean }> = [{ query: searchQuery, expanded: false }];
  if (expansion.addedTerms.length > 0 && expansion.expanded !== searchQuery) {
    variants.push({ query: expansion.expanded, expanded: true });
  }
  const out: RawHit[] = [];
  let windowSkipped = 0;
  for (const variant of variants) {
    let hits: EpisodicSearchHit[] = [];
    if (typeof gateway.searchEpisodicScored === "function") {
      hits = gateway.searchEpisodicScored(sessionId, variant.query, k) ?? [];
    } else if (typeof gateway.searchEpisodic === "function") {
      const turns = gateway.searchEpisodic(sessionId, variant.query, k) ?? [];
      hits = turns.map((turn) => ({
        turn,
        score: 1,
        relevance: Math.max(0.52, queryTokenCoverage(variant.query, `${turn.user} ${turn.assistant}`)),
        bm25: 0,
      }));
    }
    for (const hit of hits) {
      const turn = hit.turn;
      if (!turn) continue;
      if (req.scene === "prompt" && coveredByWindow(turn, windowText)) {
        windowSkipped += 1;
        continue;
      }
      const relevance = Number.isFinite(hit.relevance) ? Math.max(0, Math.min(1, hit.relevance)) : 0;
      if (relevance <= 0) continue;
      const episodeId =
        hit.episodeId ??
        (() => {
          try {
            return gateway.getEpisodes?.(sessionId)?.find((e) => e.turnIdxs.includes(turn.idx))?.id;
          } catch {
            return undefined;
          }
        })();
      out.push({
        id: `recall:epi:${turn.idx}`,
        source: "episodic",
        coreText: `${turn.user} ${turn.assistant}`,
        snippet: buildEpisodicSnippet(turn),
        relevance,
        reason: req.scene === "tool" ? "tool_recall:episodic" : `recall_controller:${cueKind}`,
        explicit: req.scene === "prompt" && cueKind !== "implicit",
        channels: variant.expanded ? ["episodic", "concept_expansion"] : ["episodic", "bm25_vector"],
        ts: turn.ts,
        turnIdx: turn.idx,
        ...(episodeId ? { episodeId } : {}),
        turn,
      });
    }
  }
  return { raw: out, windowSkipped, searched: true };
}

function collectHistory(args: {
  req: UnifiedRecallRequest;
  searchQuery: string;
  expansion: RecallQueryExpansion;
  cueKind: UnifiedRecallCueKind;
}): RawHit[] {
  const { req, searchQuery, cueKind } = args;
  const persistence = resolvePersistence(req);
  const actorId = (req.actorId ?? "").trim();
  if (!persistence || !actorId) return [];
  const k = req.scene === "tool" ? Math.min(20, Math.max(1, req.limit ?? 6)) : HISTORY_SEARCH_K;
  let hits: HistoryHit[] = [];
  try {
    hits = searchCrossSessionHistory(persistence, {
      actorId,
      excludeSessionId: req.sessionId,
      query: searchQuery,
      k,
    });
  } catch {
    hits = [];
  }
  const out: RawHit[] = [];
  const maxItems = req.scene === "tool" ? hits.length : MAX_CROSS_SESSION_ITEMS;
  for (const h of hits.slice(0, Math.max(maxItems, k))) {
    if (!h.text || h.score <= 0) continue;
    // score 归一化：单字面命中≈0.44，多词命中≈0.6~0.75；概念扩展命中在融合阶段再加分。
    const relevance = Math.min(0.9, 0.3 + 0.55 * (1 - Math.exp(-h.score / 3)));
    out.push({
      id: `recall:history:${contentRevision(h.text)}`,
      source: "history",
      coreText: h.text,
      snippet: `[跨会话 · ${h.time} · ${h.sessionKind}] ${h.role}：${clip(h.text, 160)}`,
      relevance,
      reason: req.scene === "tool" ? "tool_recall:history" : `unified_recall:${cueKind}:cross_session`,
      explicit: req.scene === "prompt" && cueKind !== "implicit",
      channels: ["cross_session", "lexical_concept"],
      time: h.time,
      sessionKind: h.sessionKind,
      role: h.role,
    });
  }
  return out;
}

function rawFromCandidate(
  candidate: MemoryContextCandidate,
  meta: { source: UnifiedRecallSource; reason: string; channels: string[]; fact?: MemoryFact; episode?: MemoryEpisode },
): RawHit {
  return {
    id: candidate.id,
    source: meta.source,
    coreText: candidate.text,
    snippet: candidate.text,
    relevance: candidate.relevance ?? 0,
    reason: meta.reason,
    explicit: candidate.explicit === true,
    channels: meta.channels,
    ...(meta.fact ? { fact: meta.fact } : {}),
    ...(meta.episode ? { episode: meta.episode } : {}),
    candidate,
  };
}

function resolvePrimary(req: UnifiedRecallRequest): MemoryPrimaryService | null {
  if (req.deps && "primary" in req.deps) return req.deps.primary ?? null;
  try {
    return getMemoryComponents().primary ?? null;
  } catch {
    return null;
  }
}

async function collectPrimarySemantic(args: {
  req: UnifiedRecallRequest;
  searchQuery: string;
  primary: MemoryPrimaryService;
  actorId: string;
}): Promise<RawHit[]> {
  const { req, searchQuery, primary, actorId } = args;
  const scene = req.scene ?? "prompt";
  const limit = scene === "tool" ? Math.min(20, Math.max(1, req.limit ?? 8)) : 8;
  // 2026-12-31 修正：primary 语义路此前只拿原词检索，概念扩展词从未参与——
  // 「我的工作→职业」「住在哪个城市→居住地」这类词面失配全部零命中（基准实测漏召回）。
  // FTS 是 OR 匹配 + BM25 IDF 归一，拼上扩展词只增加命中路、不抬高噪声权重。
  const expansion = expandRecallQuery(searchQuery);
  const recallReq: MemoryRecallRequest = {
    actorId,
    query: expansion.addedTerms.length > 0 ? expansion.expanded : searchQuery,
    // 字面谓词锚定只认用户原词：扩展词（姓名↔称呼这类同概念词）命中由上层
    // scoreRawHit 按低置信评分，不在 kernel 兜底层享受字段级 0.78 直击。
    anchorQuery: searchQuery,
    scene,
    limit,
    fast: scene === "prompt" && req.deps?.skipSemantic === true ? true : scene === "prompt",
  };
  const result = await getMemoryRecallKernel(primary).recall(recallReq);
  const candidates = recallResultToPromptCandidates(primary, actorId, result);
  const out: RawHit[] = [];
  for (let i = 0; i < result.hits.length; i++) {
    const hit = result.hits[i]!;
    const candidate = candidates[i];
    if (!candidate) continue;
    // 常驻画像恒带字段（SNAPSHOT_CONSTANT_FIELDS：称呼等）在稳定层常驻画像里
    // 永远可见，不是本轮召回证据。此前只按 reason==="resident_address" 跳过，
    // 但同一 fact 以其它检索原因（概念扩展词命中/字面值命中）进池时 seen 冲突
    // 会让 kernel 的 resident_address unshift 失效，称呼以普通命中身份漏出
    // （「我叫什么名字」注入「称呼：大哥」，基准实测）。机制统一为：凡常驻
    // 字段的 fact，无论以什么原因被检索到，一律不出现在召回层。
    if (
      hit.reason === "resident_address" ||
      (hit.fact && SNAPSHOT_CONSTANT_FIELDS.includes(hit.fact.predicate.trim()))
    ) {
      continue;
    }
    const raw = rawFromCandidate(candidate, {
      source: hit.kind === "episode" ? "episode" : "fact",
      reason: candidate.reason,
      channels: [...(hit.channels ?? []), "primary_semantic"],
      ...(hit.fact ? { fact: hit.fact } : {}),
      ...(hit.episode ? { episode: hit.episode } : {}),
    });
    raw.relevance = hit.relevance;
    raw.explicit = hit.explicit;
    out.push(raw);
  }
  return out;
}

function collectPrimaryAncillary(args: {
  req: UnifiedRecallRequest;
  searchQuery: string;
  primary: MemoryPrimaryService;
  actorId: string;
}): RawHit[] {
  const { req, searchQuery, primary, actorId } = args;
  const out: RawHit[] = [];
  try {
    for (const p of primary.searchProcedures(actorId, searchQuery, { limit: 3 })) {
      // 评分与匹配强度挂钩（2026-12-31 修正硬编码 0.84 与实际匹配脱钩的问题）：
      // 做事要求按原词覆盖+扩展词命中评分，零覆盖的 procedure 不会过隐式门控。
      const haystack = `${p.instruction} ${p.triggerKey ?? ""}`;
      const cov = queryTokenCoverage(searchQuery, haystack);
      if (cov <= 0 && matchedExpansionTerms(expandRecallQuery(searchQuery).addedTerms, haystack).length === 0) continue;
      const relevance = Math.min(0.85, 0.58 + 0.27 * cov);
      const snippet = `用户此前的做事要求（仅在适用时照做）：${p.instruction}`;
      out.push({
        id: `proc:${p.id}`,
        source: "procedure",
        coreText: haystack,
        snippet,
        relevance,
        reason: "procedure",
        explicit: false,
        channels: ["primary_procedure"],
      });
    }
  } catch { /* ignore */ }
  try {
    const expansion = expandRecallQuery(searchQuery);
    for (const line of pickMemoryDocLines(getMemoryDocStore().peekText(actorId), searchQuery, 3)) {
      // 记忆文档行同样按匹配强度评分（原硬编码 0.8 会让弱相关行压过真实语义命中）。
      const cov = queryTokenCoverage(searchQuery, line);
      const expansionHits = matchedExpansionTerms(expansion.addedTerms, line).length;
      const relevance = Math.min(0.82, 0.55 + 0.24 * cov + 0.05 * expansionHits);
      out.push({
        id: `mdoc:${contentRevision(line)}`,
        source: "memory_doc",
        coreText: line,
        snippet: `我们之间：${line}`,
        relevance,
        reason: "memory_doc",
        explicit: false,
        channels: ["primary_memory_doc"],
      });
    }
  } catch { /* ignore */ }
  return out;
}

function collectLegacyAndEvent(args: {
  req: UnifiedRecallRequest;
  searchQuery: string;
}): RawHit[] {
  const { req } = args;
  const out: RawHit[] = [];
  const pushParsed = (
    block: string | undefined,
    opts: { prefix: string; reason: string; relevance: number; source: UnifiedRecallSource; channel: string },
  ): void => {
    for (const cand of buildRecallCandidatesFromBlock(block, {
      prefix: opts.prefix,
      reason: opts.reason,
      relevance: opts.relevance,
    })) {
      out.push({
        id: cand.id,
        source: opts.source,
        coreText: cand.text,
        snippet: cand.text,
        relevance: cand.relevance ?? opts.relevance,
        reason: opts.reason,
        explicit: false,
        channels: [opts.channel],
      });
    }
  };
  if (req.legacyNarrativeBlock) {
    pushParsed(req.legacyNarrativeBlock, {
      prefix: "recall:narrative",
      reason: "narrative_recall",
      relevance: 0.76,
      source: "narrative",
      channel: "legacy_narrative",
    });
  }
  if ((req.scene ?? "prompt") === "prompt" && req.actorId) {
    try {
      const eventBlock = buildEventRecallBlock(req.actorId, req.query, req.understanding);
      pushParsed(eventBlock, {
        prefix: "recall:event",
        reason: "event_recall",
        relevance: 0.8,
        source: "event",
        channel: "event_recall",
      });
    } catch { /* event layer optional */ }
    // 旧 structured_facts 长尾事实仅在主库未装配时作为迁移期兜底（与画像 legacy 路径同口径）。
    try {
      if (!resolvePrimary(req)) {
        const store = getMemoryComponents().factStore;
        const tailBlock = store?.renderTailRecallBlock?.(req.actorId, req.query) ?? undefined;
        pushParsed(tailBlock, {
          prefix: "recall:tail_fact",
          reason: "tail_facts_recall",
          relevance: 0.78,
          source: "tail_fact",
          channel: "legacy_tail_facts",
        });
      }
    } catch { /* ignore */ }
  }
  return out;
}

// ── 统一检索索引（单一可检索索引，一次查询；2026-12-31 夜） ──────────────────

function resolveRecallIndex(req: UnifiedRecallRequest): RecallIndexLike | null {
  if (req.deps && "recallIndex" in req.deps) return req.deps.recallIndex ?? null;
  try {
    return isRecallIndexEnabled() ? getRecallIndex() : null;
  } catch {
    return null;
  }
}

/** 索引是否覆盖当前 scope 需要的全部来源（测试替身缺 turns 访问器时回退旧路径）。 */
function indexCoversScope(req: UnifiedRecallRequest, index: RecallIndexLike | null): index is RecallIndexLike {
  if (!index) return false;
  const scope = req.scope ?? "all";
  if (scope === "all" || scope === "episodic") {
    const gw = req.deps?.gateway as { getEpisodicTurns?: unknown } | null | undefined;
    if (gw && typeof gw.getEpisodicTurns !== "function") return false;
  }
  if (scope === "history") {
    const p = resolvePersistence(req) as { getActorThreads?: unknown } | null;
    if (!p || typeof p.getActorThreads !== "function") return false;
  }
  return true;
}

/** 索引查询向量是否开启（默认开；RECALL_INDEX_VECTOR=0 回滚纯词法）。 */
function indexVectorEnabled(): boolean {
  const raw = process.env.RECALL_INDEX_VECTOR?.trim().toLowerCase();
  return !(raw === "0" || raw === "off" || raw === "false");
}

async function resolveIndexQueryVector(req: UnifiedRecallRequest, query: string): Promise<number[] | null> {
  if (req.deps?.skipSemantic || !indexVectorEnabled()) return null;
  if (req.deps?.embedQuery) {
    try {
      return await req.deps.embedQuery(query);
    } catch {
      return null;
    }
  }
  const scene = req.scene ?? "prompt";
  const timeoutMs = scene === "tool" ? 1200 : 300;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const vectors = await Promise.race([
      embedTexts([query]),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
    return vectors?.[0] ?? null;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * 从统一检索索引收集候选（episodic / history / fact / episode 一次查询）。
 * 索引不可用/未注入/scope 不覆盖 → 返回 null，调用方回退旧的逐源收集路径。
 */
function collectFromRecallIndex(args: {
  req: UnifiedRecallRequest;
  index: RecallIndexLike;
  searchQuery: string;
  expansion: RecallQueryExpansion;
  cueKind: UnifiedRecallCueKind;
  windowText: string;
  queryVector?: number[] | null;
}): { raw: RawHit[]; windowSkipped: number; sources: Set<UnifiedRecallSource> } {
  const { req, index, searchQuery, expansion, cueKind, windowText, queryVector } = args;
  const scene = req.scene ?? "prompt";
  const scope = req.scope ?? "all";
  const actorId = (req.actorId ?? "").trim();
  if (!actorId) return { raw: [], windowSkipped: 0, sources: new Set() };
  const primary = resolvePrimary(req);
  try {
    index.ensureSynced({
      actorId,
      ...(req.sessionId ? { sessionId: req.sessionId } : {}),
      gateway: (req.deps?.gateway ?? null) as never,
      persistence: resolvePersistence(req) as never,
      primary: (scope === "history" ? null : primary) as never,
      ...(req.deps?.now ? { now: req.deps.now } : {}),
    });
  } catch {
    /* 索引同步失败不阻塞，索引为空则结果为空，调用方仍有主库/旧路径兜底 */
  }
  const kinds: RecallIndexDocKind[] =
    scope === "episodic"
      ? ["episodic"]
      : scope === "history"
        ? ["history"]
        : scope === "primary"
          ? ["fact", "episode"]
          : ["episodic", "history", "fact", "episode"];
  const searchLimit = scene === "tool" ? Math.min(30, Math.max(6, (req.limit ?? 6) * 4)) : 24;
  let hits: RecallIndexHit[] = [];
  try {
    hits = index.search({
      actorId,
      query: searchQuery,
      expandedQuery: expansion.expanded,
      limit: searchLimit,
      kinds,
      ...(req.sessionId ? { includeSessionId: req.sessionId, excludeSessionId: req.sessionId } : {}),
      ...(queryVector?.length ? { queryVector } : {}),
      ...(req.deps?.now ? { now: req.deps.now } : {}),
    });
  } catch {
    hits = [];
  }
  const raw: RawHit[] = [];
  const sources = new Set<UnifiedRecallSource>();
  let windowSkipped = 0;
  const explicit = scene === "prompt" && cueKind !== "implicit";
  for (const hit of hits) {
    const channels = ["recall_index", ...(hit.vectorCos != null ? ["vector"] : []), ...(hit.bm25Rank > 0 ? ["bm25"] : [])];
    const reason =
      scene === "tool"
        ? `tool_recall:${hit.docKind}`
        : hit.docKind === "history"
          ? `unified_recall:${cueKind}:cross_session`
          : `unified_recall:${cueKind}:${hit.docKind}`;
    if (hit.docKind === "episodic") {
      const turn = hit.payload?.turn as EpisodicTurn | undefined;
      if (!turn) continue;
      if (scene === "prompt" && coveredByWindow(turn, windowText)) {
        windowSkipped += 1;
        continue;
      }
      raw.push({
        id: `recall:epi:${turn.idx}`,
        source: "episodic",
        coreText: `${turn.user} ${turn.assistant}`,
        snippet: hit.snippet,
        relevance: hit.relevance,
        reason,
        explicit,
        channels,
        ts: turn.ts,
        turnIdx: turn.idx,
        ...(typeof hit.payload?.episodeId === "string" ? { episodeId: hit.payload.episodeId } : {}),
        turn,
        indexRef: { docKind: "episodic", docId: hit.docId },
      });
      sources.add("episodic");
    } else if (hit.docKind === "history") {
      raw.push({
        id: `recall:history:${contentRevision(hit.text)}`,
        source: "history",
        coreText: hit.text,
        snippet: hit.snippet,
        relevance: hit.relevance,
        reason,
        explicit,
        channels,
        ...(hit.timeLabel ? { time: hit.timeLabel } : {}),
        ...(hit.sessionKind ? { sessionKind: hit.sessionKind } : {}),
        ...(hit.role ? { role: hit.role } : {}),
        indexRef: { docKind: "history", docId: hit.docId },
      });
      sources.add("history");
    } else if (hit.docKind === "fact") {
      const factId = String(hit.payload?.factId ?? hit.docId);
      raw.push({
        id: factId,
        source: "fact",
        coreText: hit.text,
        snippet: hit.snippet,
        relevance: hit.relevance,
        reason,
        explicit,
        channels,
        ...(hit.ts != null ? { ts: hit.ts } : {}),
      });
      sources.add("fact");
    } else if (hit.docKind === "episode") {
      const episodeId = String(hit.payload?.episodeId ?? hit.docId);
      raw.push({
        id: episodeId,
        source: "episode",
        coreText: hit.text,
        snippet: hit.snippet,
        relevance: hit.relevance,
        reason,
        explicit,
        channels,
        ...(hit.ts != null ? { ts: hit.ts } : {}),
      });
      sources.add("episode");
    }
  }
  return { raw, windowSkipped, sources };
}

/**
 * 索引 prompt scope=all 的 history 语义：
 *  - 回指/实体/隐式：不回退跨会话（只有明确在回忆旧事才查历史）；
 *  - 显式回忆：以「同一结果池」处理，而不是一刀切丢弃历史——本会话命中较弱时全部保留历史；
 *    本会会话已过门控时，仍保留**明显更相关**（≥ 本会话最佳命中）的最多 1 条历史，
 *    避免「上次说过」这类线索词造成的本会话弱命中挡住真正要回忆的跨会话旧事。
 */
function applyPromptCrossSessionGate(args: {
  raw: RawHit[];
  req: UnifiedRecallRequest;
  cueKind: UnifiedRecallCueKind;
  searchQuery: string;
  expansion: RecallQueryExpansion;
}): RawHit[] {
  const { raw, req, cueKind, searchQuery, expansion } = args;
  if ((req.scene ?? "prompt") !== "prompt" || (req.scope ?? "all") !== "all") return raw;
  if (cueKind !== "explicit_recall") return raw.filter((r) => r.source !== "history");
  let bestEpi = 0;
  for (const r of raw) {
    if (r.source !== "episodic") continue;
    const sc = scoreRawHit(r, searchQuery, expansion, dfMapOf(req), cueKind);
    if (passesGate(cueKind, sc.relevance) && sc.relevance > bestEpi) bestEpi = sc.relevance;
  }
  if (bestEpi <= 0) return raw;
  const history = raw
    .filter((r) => r.source === "history")
    .map((r) => ({ r, rel: scoreRawHit(r, searchQuery, expansion, dfMapOf(req), cueKind).relevance }))
    .filter((x) => x.rel >= bestEpi)
    .sort((a, b) => b.rel - a.rel)
    .slice(0, 1)
    .map((x) => x.r);
  const keep = new Set(history);
  return raw.filter((r) => r.source !== "history" || keep.has(r));
}

// ── 融合 / 去重 / 门控 / 重排 ────────────────────────────────────────────────

/** IDF 词频表（语料自适应覆盖率的输入）：主库不可用时返回 null（等权退化）。
 *  store 内部有缓存，FTS 写入自动失效，这里每次取引用成本可忽略。 */
function dfMapOf(req: UnifiedRecallRequest): ReadonlyMap<string, number> | null {
  try {
    if (!req.actorId) return null;
    const primary = resolvePrimary(req);
    return primary ? primary.tokenDocumentFrequency(req.actorId) : null;
  } catch {
    return null;
  }
}

function scoreRawHit(
  raw: RawHit,
  searchQuery: string,
  expansion: RecallQueryExpansion,
  df?: ReadonlyMap<string, number> | null,
  cueKind?: UnifiedRecallCueKind | null,
): {
  relevance: number;
  matched: string[];
  coverage: number;
} {
  // fact 检索语料含证据原话（2026-12-31）：fact 的 coreText 是结构化词面
  // （「姓名：王铭川」），与口语问句（「我叫什么名字」）天然零交叠，但 fact
  // 自带的 evidence.quote 是它的事实来源原话（「我叫王铭川」）——问句与原话
  // 高度重叠。这是词面失配的结构性根源（原话→结构化抽取时确定），不需要词表：
  // 有 evidence 的 fact 天然对齐口语问法，无 evidence 的档案型 fact 由概念组兜底。
  const evidenceQuotes = (raw.fact?.evidence ?? [])
    .map((e) => (typeof e?.quote === "string" ? e.quote : ""))
    .filter((q) => q.trim().length > 0);
  const haystack = [raw.coreText, raw.snippet, ...evidenceQuotes].join("\n");
  const matched = matchedExpansionTerms(expansion.addedTerms, haystack);
  // IDF 加权覆盖率（2026-12-31）：口语填充词（我的/记得/什么）在语料里到处出现、
  // 权重自然趋零；字段词（生日/居住地）稀缺、权重自然最高。语料自适应，无词表。
  const coverage = idfWeightedCoverage(searchQuery, haystack, df);
  // 概念扩展命中：0.56 起步（过隐式阈值），最多 0.86；原词覆盖再略加权。
  const conceptRelevance = matched.length > 0
    ? Math.min(0.86, 0.56 + 0.07 * matched.length + 0.04 * coverage)
    : 0;
  // predicate 锚定（2026-12-31，两级特异性）：问句含字段名整词 → 0.78；
  // 仅 bigram 词根交叠（「咖啡」↔「咖啡口味」）→ 0.66（generic bigram 如
  // 「城市」↔「常去城市」会误触发，弱分让 BM25 强证据仍排前面）。
  // predicate 是抽取期确定的结构化词面，字段级直击不受口语填充稀释影响。
  let anchorRelevance = 0;
  const predicate = (raw.fact?.predicate ?? "").trim();
  const anchorLevel = predicateAnchorLevel(predicate, searchQuery);
  if (anchorLevel === "full") anchorRelevance = 0.78;
  else if (anchorLevel === "bigram") anchorRelevance = 0.66;
  // 原始检索分的采信分级（2026-12-31）：
  //  - 回指/显式回忆（anaphora/explicit_recall）：模糊召回本就是目的，原话零词面
  //    交叠（「上次说的那个方案」↔「选 B 路线」）也要召回——raw 无条件采信；
  //  - 其余线索：结构化事实（fact/procedure）凭 anchor/扩展命中/覆盖率 ≥25% 采信；
  //    原话闲聊（episode/history 等非回指场景）门槛更高（覆盖率 ≥60%，近乎复述），
  //    否则「明天北京天气怎么样」会捞回旧天气闲聊（实测）。语义级的"过去聊过类似
  //    话题"召回由线上向量路（bge-m3）承担，词法层不越权。
  const pastReferencing = cueKind === "anaphora" || cueKind === "explicit_recall";
  const chatterSource = raw.source !== "fact" && raw.source !== "procedure";
  const coverageBar = chatterSource ? 0.6 : 0.25;
  const lexicalFloor =
    pastReferencing || anchorRelevance > 0 || matched.length > 0 || coverage >= coverageBar
      ? raw.relevance
      : 0;
  return { relevance: Math.max(lexicalFloor, conceptRelevance, anchorRelevance), matched, coverage };
}

function passesGate(kind: UnifiedRecallCueKind, relevance: number): boolean {
  return relevance >= unifiedRecallGates()[kind];
}

async function rerankUnifiedHits(args: {
  req: UnifiedRecallRequest;
  query: string;
  cueKind?: UnifiedRecallCueKind;
  hits: Array<{ raw: RawHit; relevance: number; matched: string[]; coverage: number }>;
}): Promise<void> {
  const { req, query, hits } = args;
  if (hits.length === 0) return;
  const deps = req.deps;
  const scene = req.scene ?? "prompt";
  const nonPrimary = hits.filter((h) => h.raw.source !== "fact" && h.raw.source !== "episode");
  // 1) 可选 LLM/API 精排：工具调用与 prompt 显式召回可接受一次精排（用户意图明确、
  //    等待可容忍 1~2s）；隐式自动召回不调 LLM（首字延迟敏感，词法+语义分已足够）。
  const cueAllowsLlm = scene === "tool" || (scene === "prompt" && args.cueKind !== undefined && args.cueKind !== "implicit");
  if (cueAllowsLlm && !deps?.skipSemantic && nonPrimary.length > 1) {
    try {
      const reranker = deps?.rerank ?? ((q: string, texts: string[]) => rerankTexts(q, texts, { actorId: req.actorId, timeoutMs: scene === "tool" ? 2500 : 1200 }));
      const scored = await reranker(query, nonPrimary.map((h) => h.raw.coreText));
      if (scored) {
        for (const s of scored) {
          const target = nonPrimary[s.index];
          if (!target) continue;
          // 精排分数与词法/概念分融合：精排可修正词面误匹配，但不完全丢掉原始证据。
          target.relevance = Math.max(0, Math.min(1, 0.7 * s.relevance + 0.3 * target.relevance));
        }
      }
    } catch { /* 精排降级不阻塞 */ }
  }
  // 2) 密集语义重排（仅工具场景）：把 query 与候选文案嵌入后按余弦再校准，
  //    解决「召回到了但排序不是最相关」的问题（无端点时自动降级为词法哈希向量）。
  if (scene === "tool" && !deps?.skipSemantic && nonPrimary.length > 1) {
    try {
      const vectors = await embedTexts([query, ...nonPrimary.map((h) => h.raw.coreText)]);
      if (vectors && vectors.length === nonPrimary.length + 1) {
        const qv = vectors[0]!;
        for (let i = 0; i < nonPrimary.length; i++) {
          const v = vectors[i + 1]!;
          const cos = cosine(qv, v);
          if (Number.isFinite(cos) && cos > 0) {
            const target = nonPrimary[i]!;
            target.relevance = Math.max(target.relevance, Math.min(0.98, 0.35 + 0.7 * cos));
          }
        }
      }
    } catch { /* 嵌入不可用保持原序 */ }
  }
}

function cosine(a: number[], b: number[]): number {
  if (!a?.length || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  if (na <= 0 || nb <= 0) return 0;
  return dot / Math.sqrt(na * nb);
}

function finalizeUnifiedRecall(args: {
  query: string;
  cueKind: UnifiedRecallCueKind;
  searchQuery: string;
  expansion: RecallQueryExpansion;
  raw: RawHit[];
  req: UnifiedRecallRequest;
  windowSkipped: number;
  sources: Set<UnifiedRecallSource>;
  startedAt: number;
  droppedPre: UnifiedRecallDropped[];
}): UnifiedRecallResult {
  const { query, cueKind, searchQuery, expansion, raw, req, windowSkipped, sources, startedAt, droppedPre } = args;
  const scene = req.scene ?? "prompt";
  const scored = raw
    .map((r) => {
      const s = scoreRawHit(r, searchQuery, expansion, dfMapOf(req), cueKind);
      return { raw: r, relevance: s.relevance, matched: s.matched, coverage: s.coverage };
    })
    .filter((h) => passesGate(cueKind, h.relevance));
  const dropped: UnifiedRecallDropped[] = [...droppedPre];
  for (const r of raw) {
    const s = scoreRawHit(r, searchQuery, expansion, dfMapOf(req), cueKind);
    if (!passesGate(cueKind, s.relevance)) {
      dropped.push({ id: r.id, source: r.source, reason: "below_threshold", relevance: Number(s.relevance.toFixed(3)) });
    }
  }

  // 单次去重（按内容指纹 + 身份 id）：保留相关度最高的来源，合并 channels。
  const byFingerprint = new Map<string, { raw: RawHit; relevance: number; matched: string[]; coverage: number }>();
  const byId = new Map<string, string>();
  for (const h of scored.sort((a, b) => b.relevance - a.relevance)) {
    const fp = fingerprintOf(h.raw.coreText) || h.raw.id;
    const existingFp = byFingerprint.get(fp);
    if (existingFp) {
      existingFp.relevance = Math.max(existingFp.relevance, h.relevance);
      existingFp.raw.channels = [...new Set([...existingFp.raw.channels, ...h.raw.channels])];
      existingFp.raw.explicit = existingFp.raw.explicit || h.raw.explicit;
      dropped.push({ id: h.raw.id, source: h.raw.source, reason: "duplicate_content", relevance: h.relevance });
      continue;
    }
    const duplicateId = byId.get(h.raw.id);
    if (duplicateId) {
      dropped.push({ id: h.raw.id, source: h.raw.source, reason: "duplicate_id", relevance: h.relevance });
      continue;
    }
    byFingerprint.set(fp, h);
    byId.set(h.raw.id, fp);
  }

  const merged = [...byFingerprint.values()].sort((a, b) => {
    const relDiff = b.relevance - a.relevance;
    if (Math.abs(relDiff) > 1e-9) return relDiff;
    // 同分优先近期原文（episodic/history），其次是事实/程序性记忆
    const recency = (b.raw.ts ?? 0) - (a.raw.ts ?? 0);
    if (recency !== 0) return recency;
    const priority: Record<UnifiedRecallSource, number> = {
      episodic: 7, history: 6, fact: 5, episode: 4, procedure: 3, memory_doc: 2, event: 2, tail_fact: 1, narrative: 1,
    };
    return priority[b.raw.source] - priority[a.raw.source];
  });

  const limit = scene === "tool"
    ? Math.min(20, Math.max(1, req.limit ?? TOOL_MAX_ITEMS))
    : PROMPT_MAX_ITEMS;
  const capped = merged.slice(0, limit);
  for (const extra of merged.slice(limit)) {
    dropped.push({ id: extra.raw.id, source: extra.raw.source, reason: "limit", relevance: Number(extra.relevance.toFixed(3)) });
  }

  // prompt 预算：总 token 与条数双重上限（编译前先裁，避免超预算候选挤掉其他召回来源）
  let tokens = 0;
  const hits: UnifiedRecallHit[] = [];
  for (const item of capped) {
    const hitTokens = estimateTextTokens(item.raw.snippet);
    if (scene === "prompt" && hits.length > 0 && tokens + hitTokens > PROMPT_MAX_TOKENS) {
      dropped.push({ id: item.raw.id, source: item.raw.source, reason: "token_budget", relevance: Number(item.relevance.toFixed(3)) });
      continue;
    }
    tokens += hitTokens;
    const explicit = cueKind !== "implicit" && cueKind !== "tool";
    const baseReason = item.raw.reason;
    const reason = scene === "tool" ? baseReason : explicit || scene === "prompt" ? `${baseReason}` : baseReason;
    hits.push({
      id: item.raw.id,
      source: item.raw.source,
      snippet: item.raw.snippet,
      text: item.raw.coreText,
      relevance: Number(item.relevance.toFixed(4)),
      rawRelevance: Number(item.raw.relevance.toFixed(4)),
      reason,
      explicit,
      channels: item.raw.channels,
      ...(item.matched.length ? { matchedTerms: item.matched } : {}),
      ...(item.raw.ts != null ? { ts: item.raw.ts } : {}),
      ...(item.raw.turnIdx != null ? { turnIdx: item.raw.turnIdx } : {}),
      ...(item.raw.episodeId ? { episodeId: item.raw.episodeId } : {}),
      ...(item.raw.time ? { time: item.raw.time } : {}),
      ...(item.raw.sessionKind ? { sessionKind: item.raw.sessionKind } : {}),
      ...(item.raw.role ? { role: item.raw.role } : {}),
      ...(item.raw.turn ? { turn: item.raw.turn } : {}),
      ...(item.raw.fact ? { fact: item.raw.fact } : {}),
      ...(item.raw.episode ? { episode: item.raw.episode } : {}),
    });
  }

  const candidates: MemoryContextCandidate[] = [];
  if (scene === "prompt") {
    for (const h of hits) {
      const rawItem = capped.find((x) => x.raw.id === h.id)?.raw;
      if (rawItem?.candidate) {
        candidates.push({
          ...rawItem.candidate,
          relevance: h.relevance,
          explicit: rawItem.candidate.explicit === true || h.explicit,
          reason: rawItem.candidate.reason || h.reason,
        });
        continue;
      }
      candidates.push({
        id: h.id,
        source: "recall",
        section: "recall",
        text: h.snippet,
        relevance: h.relevance,
        reason: h.reason,
        explicit: h.explicit,
      });
    }
  }

  const result: UnifiedRecallResult = {
    query,
    cue: cueKind,
    hits,
    candidates,
    dropped,
    tokens,
    durationMs: Date.now() - startedAt,
    sources: [...sources],
    windowSkipped,
  };
  if (scene === "prompt") {
    try {
      const sourceHits: Record<string, number> = {};
      for (const h of hits) sourceHits[h.source] = (sourceHits[h.source] ?? 0) + 1;
      const droppedReasons: Record<string, number> = {};
      for (const d of dropped) droppedReasons[d.reason] = (droppedReasons[d.reason] ?? 0) + 1;
      recordContextTrace({
        recall: {
          sessionId: req.sessionId,
          triggered: true,
          cue: cueKind,
          injected: hits.length,
          tokens,
          durationMs: result.durationMs,
          ...(windowSkipped > 0 ? { windowCovered: true } : {}),
          ...(hits.length === 0 ? { droppedReason: dropped[0]?.reason ?? "no_hit" } : {}),
          ...(Object.keys(sourceHits).length > 0 ? { sourceHits } : {}),
          ...(Object.keys(droppedReasons).length > 0 ? { droppedReasons } : {}),
        },
      });
    } catch { /* diagnostics must not affect the reply */ }
  }
  return result;
}

// ── 同步路径（builder 无预取时的本地降级：不含异步主库语义检索） ─────────────

function collectSync(args: {
  req: UnifiedRecallRequest;
  searchQuery: string;
  expansion: RecallQueryExpansion;
  cueKind: UnifiedRecallCueKind;
  windowText: string;
}): { raw: RawHit[]; windowSkipped: number; sources: Set<UnifiedRecallSource>; dropped: UnifiedRecallDropped[] } {
  const { req, searchQuery, expansion, cueKind, windowText } = args;
  const raw: RawHit[] = [];
  const sources = new Set<UnifiedRecallSource>();
  const dropped: UnifiedRecallDropped[] = [];
  const scope = req.scope ?? "all";
  const scene = req.scene ?? "prompt";
  let windowSkipped = 0;
  if (scope === "all" || scope === "episodic") {
    const epi = collectEpisodic({ req, searchQuery, expansion, cueKind, windowText });
    raw.push(...epi.raw);
    windowSkipped = epi.windowSkipped;
    if (epi.searched) sources.add("episodic");
    if (scope === "all" && scene === "prompt") {
      const epiPass = epi.raw.some((r) => passesGate(cueKind, scoreRawHit(r, searchQuery, expansion, dfMapOf(req), cueKind).relevance));
      if (cueKind === "explicit_recall" && !epiPass) {
        raw.push(...collectHistory({ req, searchQuery, expansion, cueKind }));
        sources.add("history");
      }
    }
  }
  if (scope === "history") {
    raw.push(...collectHistory({ req, searchQuery, expansion, cueKind }));
    sources.add("history");
  }
  if (scope === "all" || scope === "primary") {
    const primary = resolvePrimary(req);
    if (primary && req.actorId) {
      raw.push(...collectPrimaryAncillary({ req, searchQuery, primary, actorId: req.actorId }));
      sources.add("procedure");
      sources.add("memory_doc");
    }
    if (scope === "all" && scene === "prompt") {
      raw.push(...collectLegacyAndEvent({ req, searchQuery }));
    }
    for (const r of raw) sources.add(r.source);
  }
  return { raw, windowSkipped, sources, dropped };
}

/**
 * 同步统一召回（builder 的同步降级路径）：
 * 只做本轮可同步取得的来源（会话原话 / 跨会话历史 / 程序性记忆 / 事件 / 旧块）。
 * 语义主库召回（embedding/内核）由 agent-core 预取异步结果后传入 builder。
 */
export function unifiedRecallSync(req: UnifiedRecallRequest): UnifiedRecallResult {
  const startedAt = Date.now();
  const scene = req.scene ?? "prompt";
  const scope = req.scope ?? "all";
  const rawQuery = normText(req.query);
  const empty = (cueKind: UnifiedRecallCueKind | null, droppedReason: string): UnifiedRecallResult => {
    if (scene === "prompt") {
      try {
        recordContextTrace({
          recall: { sessionId: req.sessionId, triggered: Boolean(cueKind), ...(cueKind ? { cue: cueKind } : {}), injected: 0, tokens: 0, droppedReason },
        });
      } catch { /* ignore */ }
    }
    return { query: rawQuery, cue: cueKind, hits: [], candidates: [], dropped: [{ id: "", source: "", reason: droppedReason }], tokens: 0, durationMs: Date.now() - startedAt, sources: [], windowSkipped: 0 };
  };
  try {
    if (!rawQuery) return empty(null, "empty_query");
    if (scene === "prompt" && isRecallSuppressed(rawQuery)) return empty(null, "suppressed_by_user");
    const cue = scene === "tool" ? null : detectRecallCue(rawQuery);
    if (scene === "prompt" && !cue && (req.disableImplicit || !isImplicitRecallEnabled())) return empty(null, "no_cue");
    const cueKind: UnifiedRecallCueKind = scene === "tool" ? "tool" : cue?.kind ?? "implicit";
    const searchQuery = cue ? cue.query : stripImplicitFillers(rawQuery);
    const expansion = expandRecallQuery(searchQuery);
    const windowText = resolveWindowText(req);
    const index = resolveRecallIndex(req);
    let collected: {
      raw: RawHit[];
      windowSkipped: number;
      sources: Set<UnifiedRecallSource>;
      dropped: UnifiedRecallDropped[];
    };
    if (indexCoversScope(req, index)) {
      // 同步降级路径同样优先走单一检索索引（纯词法；异步语义由 agent-core 预取结果承担）。
      const indexed = collectFromRecallIndex({ req, index, searchQuery, expansion, cueKind, windowText });
      const raw = applyPromptCrossSessionGate({
        raw: indexed.raw,
        req,
        cueKind,
        searchQuery,
        expansion,
      });
      const sources = new Set(indexed.sources);
      if (scope === "all" || scope === "primary") {
        const primary = resolvePrimary(req);
        if (primary && req.actorId) {
          raw.push(...collectPrimaryAncillary({ req, searchQuery, primary, actorId: req.actorId }));
          sources.add("procedure");
          sources.add("memory_doc");
        }
        if (scope === "all" && scene === "prompt") {
          const legacy = collectLegacyAndEvent({ req, searchQuery });
          raw.push(...legacy);
          for (const r of legacy) sources.add(r.source);
        }
      }
      collected = { raw, windowSkipped: indexed.windowSkipped, sources, dropped: [] };
    } else {
      collected = collectSync({ req, searchQuery, expansion, cueKind, windowText });
    }
    return finalizeUnifiedRecall({
      query: rawQuery,
      cueKind,
      searchQuery,
      expansion,
      raw: collected.raw,
      req: { ...req, scene, scope },
      windowSkipped: collected.windowSkipped,
      sources: collected.sources,
      startedAt,
      droppedPre: collected.dropped,
    });
  } catch {
    return empty(null, "error");
  }
}

// ── 异步统一召回（唯一权威入口） ─────────────────────────────────────────────

/**
 * 统一召回唯一入口（prompt 预取与工具调用共用）。
 * - 内部按 scope 调数据源，但只在这里做一次融合/去重/门控/重排；
 * - 任何异常 fail-open，返回空结果不阻塞主回复；
 * - prompt 场景：有线索走线索，无线索走隐式语义自动召回（高阈值）；
 * - tool 场景：显式 query，允许密集语义重排 + 可选 LLM 精排。
 */
export async function unifiedRecall(req: UnifiedRecallRequest): Promise<UnifiedRecallResult> {
  const startedAt = Date.now();
  const scene = req.scene ?? "prompt";
  const scope = req.scope ?? "all";
  const rawQuery = normText(req.query);
  const empty = (cueKind: UnifiedRecallCueKind | null, droppedReason: string): UnifiedRecallResult => {
    if (scene === "prompt") {
      try {
        recordContextTrace({
          recall: { sessionId: req.sessionId, triggered: Boolean(cueKind), ...(cueKind ? { cue: cueKind } : {}), injected: 0, tokens: 0, droppedReason },
        });
      } catch { /* ignore */ }
    }
    return { query: rawQuery, cue: cueKind, hits: [], candidates: [], dropped: [{ id: "", source: "", reason: droppedReason }], tokens: 0, durationMs: Date.now() - startedAt, sources: [], windowSkipped: 0 };
  };
  try {
    if (!rawQuery) return empty(null, "empty_query");
    if (scene === "prompt" && isRecallSuppressed(rawQuery)) return empty(null, "suppressed_by_user");
    const cue = scene === "tool" ? null : detectRecallCue(rawQuery);
    if (scene === "prompt" && !cue && (req.disableImplicit || !isImplicitRecallEnabled())) return empty(null, "no_cue");
    const cueKind: UnifiedRecallCueKind = scene === "tool" ? "tool" : cue?.kind ?? "implicit";
    const searchQuery = cue ? cue.query : stripImplicitFillers(rawQuery);
    const expansion = expandRecallQuery(searchQuery);
    const windowText = resolveWindowText(req);

    let raw: RawHit[] = [];
    const sources = new Set<UnifiedRecallSource>();
    let windowSkipped = 0;

    // 1) 单一可检索索引（2026-12-31 夜）：可用时**一次查询**拿回会话原话 + 跨会话历史
    //    （以及主库 fact/episode 的只读投影），BM25 与向量按名次 RRF 融合、分数同尺度；
    //    索引不可用/未注入/测试替身缺 turns 访问器 → 回退下方旧逐源收集路径。
    const index = resolveRecallIndex(req);
    if (indexCoversScope(req, index)) {
      const queryVector = await resolveIndexQueryVector(req, searchQuery);
      const indexed = collectFromRecallIndex({
        req,
        index,
        searchQuery,
        expansion,
        cueKind,
        windowText,
        queryVector,
      });
      raw = applyPromptCrossSessionGate({
        raw: indexed.raw,
        req,
        cueKind,
        searchQuery,
        expansion,
      });
      windowSkipped = indexed.windowSkipped;
      for (const s of indexed.sources) sources.add(s);
      // 工具场景：把本轮命中原文的向量回填进索引缓存，后续查询即可直接走 BM25+向量混合。
      if (scene === "tool" && queryVector?.length && !req.deps?.skipSemantic && req.actorId) {
        const need = raw.filter((r) => r.indexRef && r.source !== "fact" && r.source !== "episode").slice(0, 12);
        if (need.length > 0) {
          try {
            const vectors = await embedTexts(need.map((r) => r.coreText));
            if (vectors && vectors.length === need.length) {
              index.cacheVectors(
                req.actorId,
                need.map((r, i) => ({
                  docKind: r.indexRef!.docKind,
                  docId: r.indexRef!.docId,
                  vector: vectors[i]!,
                })),
                resolveEmbeddingModel(),
              );
            }
          } catch {
            /* 向量回填失败不影响召回 */
          }
        }
      }
    } else {
      // 回退路径（索引关闭/不可用/测试替身）：旧的逐源收集保持原语义。
      // 1) 会话原话（episodic）
      if (scope === "all" || scope === "episodic") {
        const epi = collectEpisodic({ req, searchQuery, expansion, cueKind, windowText });
        raw.push(...epi.raw);
        windowSkipped += epi.windowSkipped;
        if (epi.searched) sources.add("episodic");
      }

      // 2) 跨会话历史：prompt 仅显式回忆才查历史（prompt 场景的 history/本会话取舍统一交给
      //    applyPromptCrossSessionGate：同一结果池比较，不再一刀切丢弃）；tool 按 scope 直接查。
      if (scope === "history" || (scope === "all" && (scene === "tool" || cueKind === "explicit_recall"))) {
        const hist = collectHistory({ req, searchQuery, expansion, cueKind });
        raw.push(...hist);
        if (hist.length > 0) sources.add("history");
      }
      if (scene === "prompt" && scope === "all") {
        raw = applyPromptCrossSessionGate({ raw, req, cueKind, searchQuery, expansion });
        if (!raw.some((r) => r.source === "history")) sources.delete("history");
      }
    }

    // 3) 记忆主库（统一内核）+ 程序性记忆/记忆文档（+ 迁移期降级来源）
    const primary = resolvePrimary(req);
    if ((scope === "all" || scope === "primary") && req.actorId && primary && !req.deps?.skipPrimary) {
      try {
        const primaryHits = await collectPrimarySemantic({ req, searchQuery, primary, actorId: req.actorId });
        // 索引里的 fact/episode 只是只读投影；主库内核已命中同一 id 时以内核的 typed 候选为准。
        const kernelIds = new Set(
          primaryHits.map((h) => (h.source === "episode" ? h.episode?.id : h.fact?.id) ?? h.id),
        );
        if (kernelIds.size > 0) {
          raw = raw.filter(
            (r) =>
              !(
                r.channels.includes("recall_index") &&
                (r.source === "fact" || r.source === "episode") &&
                kernelIds.has(r.id)
              ),
          );
        }
        raw.push(...primaryHits);
        if (primaryHits.length > 0) sources.add("fact");
      } catch { /* primary optional */ }
      raw.push(...collectPrimaryAncillary({ req, searchQuery, primary, actorId: req.actorId }));
      sources.add("procedure");
      sources.add("memory_doc");
    }
    if (scene === "prompt" && scope === "all") {
      const legacy = collectLegacyAndEvent({ req, searchQuery });
      raw.push(...legacy);
      for (const r of legacy) sources.add(r.source);
    }

    // 4) 融合前做一次统一重排（工具场景 + prompt 显式召回；隐式召回保持零 LLM、零额外嵌入）。
    //    2026-12-31 修复死代码：原 `scene === "tool" || req.scene === undefined && false`
    //    恒 false，注释宣称的「显式回忆可接受一次精排」从未生效——显式 cue
    //    （还记得/上次说/实体问句）用户意图明确，一次精排显著提升 recall@1。
    const scored = raw.map((r) => {
      const s = scoreRawHit(r, searchQuery, expansion, dfMapOf(req), cueKind);
      return { raw: r, relevance: s.relevance, matched: s.matched, coverage: s.coverage };
    });
    if (scene === "tool" || (scene === "prompt" && cueKind !== "implicit")) {
      await rerankUnifiedHits({
        req: { ...req, scene, scope },
        query: rawQuery,
        cueKind,
        hits: scored.filter((h) => passesGate(cueKind, h.relevance)),
      });
      // 重排结果回写 raw.relevance（finalize 会再按 max(raw, concept) 计算）
      for (const h of scored) h.raw.relevance = h.relevance;
    }

    return finalizeUnifiedRecall({
      query: rawQuery,
      cueKind,
      searchQuery,
      expansion,
      raw,
      req: { ...req, scene, scope },
      windowSkipped,
      sources,
      startedAt,
      droppedPre: [],
    });
  } catch {
    return empty(null, "error");
  }
}

/**
 * prompt 预取入口（agent-core 调用）：加超时保护，超时降级由 builder 的同步路径兜底。
 */
export async function prefetchUnifiedRecall(
  req: UnifiedRecallRequest,
  opts?: { timeoutMs?: number },
): Promise<UnifiedRecallResult | undefined> {
  const timeoutMs = opts?.timeoutMs ?? 0;
  if (!timeoutMs) return unifiedRecall(req);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      unifiedRecall(req),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
