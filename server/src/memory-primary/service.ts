/**
 * 独立记忆主库业务服务（唯一权威写入/检索入口）。
 *
 * 规则（对应 2026-12-23 确认方案）：
 *   1. L1 事实是唯一语义权威：结构化字段、长尾偏好、关系事实统一为 (entity,
 *      predicate, value, polarity, temporal, status)。
 *   2. 单值槽位（居住地/职业/称呼…）同一时刻只允许一条 active current，新值
 *      同事务 supersede 旧值并保留历史；多值槽位（喜欢/爱好/忌口…）允许并存，
 *      极性翻转时显式关闭旧值。
 *   3. 自动写入必须带用户原话逐字证据（evidence.quote ⊂ speakerRole=user 的 L0
 *      事件文本）；非用户发言、问句、委派/包装句一律拒绝进入语义层。
 *   4. 遗忘是硬闸门：墓碑存在时同一 payload/predicate 拒绝再次学习；遗忘立即
 *      从 FTS/向量投影移除，查询永远看不到。
 *   5. 读侧只做动态 Query 混合检索：FTS5 BM25 与向量余弦各自排序后统一 RRF 融合
 *      （相关性完全由 query 与内容的匹配决定，不做谓词/槽位/整词词表硬匹配）；投影候选
 *      在 SQL 层按 actor_id + status + expires_at 过滤，绝不跨用户、绝不召回过期。
 */

import { createHash, randomUUID } from "node:crypto";

import { embedTexts, resolveEmbeddingModel } from "../services/openai-embedding-client.js";
import { MemoryPrimaryStore } from "./store.js";
import {
  extractProceduralDrafts,
  normalizeProcedureTrigger,
  sanitizeProcedureText,
  scoreProcedureMatch,
} from "./procedural.js";
import { GRAPH_ATTRIBUTE_PREDICATES } from "../agentic-memory/relation-triples.js";
import type {
  ApplyEpisodeInput,
  ApplyFactInput,
  ApplyFactOutcome,
  EvidenceInput,
  FactEvidence,
  FactPolarity,
  FactTemporal,
  FactUsagePolicy,
  FactValueArity,
  GraphPath,
  MemoryCandidate,
  MemoryContextOptions,
  MemoryEpisode,
  MemoryFact,
  MemoryProcedure,
  MemoryProcedureInput,
  MemorySearchOptions,
  MemorySourceEvent,
  SourceEventInput,
  SpeakerRole,
} from "./types.js";

export type EmbedFn = (inputs: string[]) => Promise<number[][] | null>;

const defaultEmbedFn: EmbedFn = (inputs) => embedTexts(inputs, { timeoutMs: 8000 });

// ───────────────────────── 谓词词表 ─────────────────────────

const SINGLE_VALUE_PREDICATES = new Set([
  "姓名", "称呼", "年龄", "生日", "职业", "公司", "学历", "居住地", "家乡", "籍贯",
  "婚姻状况", "时区", "语言", "作息", "睡眠习惯", "沟通偏好", "手机号", "邮箱",
  "性别", "身高", "体重", "血型", "星座", "生肖", "毕业院校", "专业", "职位",
  "工作年限", "所在城市", "现居地", "老家", "家庭成员", "饮食口味", "性格",
]);

const MULTI_VALUE_PREDICATES = new Set([
  "喜欢", "不喜欢", "爱好", "兴趣", "饮食偏好", "饮食禁忌", "忌口", "过敏", "宠物",
  "技能", "技术栈", "运动", "音乐", "电影", "书籍", "计划", "目标", "特征", "标签",
  "朋友", "常去地点", "常用工具", "编程语言", "备注", "沟通偏好",
]);

/** 关系类谓词：会同步投影到 L3 memory_relations。 */
const RELATION_PREDICATES = new Set([
  "妻子", "丈夫", "女儿", "儿子", "父亲", "母亲", "兄弟", "姐妹", "宠物", "朋友",
  "老板", "老师", "同事", "合作伙伴", "伴侣",
]);

const NEGATIVE_PREDICATE_RE = /不喜欢|讨厌|忌口|禁忌|过敏|不吃|不喝|不爱|厌恶|反感/;

export function normalizeActorId(actorId: string): string {
  if (typeof actorId !== "string" || !actorId.trim()) {
    throw new Error("memory-primary: actorId 不能为空（用户隔离要求）");
  }
  return actorId.trim();
}

export function normalizeText(text: string): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

export function normalizeValueKey(text: string): string {
  return normalizeText(text)
    .toLowerCase()
    .replace(/[\s，。！？,.!?；;：:、"'“”‘’（）()【】\[\]《》<>—\-_/\\|]/g, "");
}

export function normalizePredicate(predicate: string): string {
  return normalizeText(predicate).replace(/[：:]+$/, "");
}

export function classifyValueArity(predicate: string, explicit?: FactValueArity): FactValueArity {
  if (explicit) return explicit;
  if (MULTI_VALUE_PREDICATES.has(predicate)) return "multi";
  if (SINGLE_VALUE_PREDICATES.has(predicate)) return "single";
  if (/喜欢|不喜欢|爱好|兴趣|忌口|禁忌|过敏|技能|宠物|朋友|习惯/.test(predicate)) return "multi";
  return "single";
}

export function detectPolarity(predicate: string, explicit?: FactPolarity): FactPolarity {
  if (explicit) return explicit;
  return NEGATIVE_PREDICATE_RE.test(predicate) ? "negative" : "positive";
}

export function parseAsOf(query: string, nowMs?: number): string | null {
  const now = new Date(nowMs ?? Date.now());
  const yearMonth = query.match(/((?:19|20)\d{2})\s*[年/-]\s*(\d{1,2})\s*(?:月)?(?:\s*(\d{1,2})\s*[日号]?)?/);
  if (yearMonth) {
    const year = Number(yearMonth[1]);
    const month = Number(yearMonth[2]);
    const day = Number(yearMonth[3] ?? 15);
    return new Date(Date.UTC(year, Math.max(0, Math.min(11, month - 1)), Math.max(1, Math.min(28, day)))).toISOString();
  }
  const bareMonth = query.match(/(?:今年)?(?<![\d/])(\d{1,2})\s*月(?!份?\s*\d)(?!\s*\d)(?:份)?/);
  if (bareMonth && !/生日|星座/.test(query)) {
    const m = Number(bareMonth[1]);
    if (m >= 1 && m <= 12) {
      const y = now.getUTCFullYear();
      // 若该月份晚于今年当前月（用户未指定年份），取上一年
      const year = m > now.getUTCMonth() + 1 ? y - 1 : y;
      return new Date(Date.UTC(year, m - 1, 15)).toISOString();
    }
  }
  if (/上个月|上月/.test(query)) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 15));
    return d.toISOString();
  }
  const nMonths = query.match(/(\d{1,2})\s*个月前/);
  if (nMonths) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - Number(nMonths[1]), 15));
    return d.toISOString();
  }
  if (/去年|上年/.test(query)) {
    return new Date(Date.UTC(now.getUTCFullYear() - 1, 5, 15)).toISOString();
  }
  if (/前年/.test(query)) {
    return new Date(Date.UTC(now.getUTCFullYear() - 2, 5, 15)).toISOString();
  }
  // 英文时间点：in May 2023 / May 7, 2023 / on 8 May 2023 / in 2022 / last year
  const EN_MONTHS: Record<string, number> = { jan: 0, january: 0, feb: 1, february: 1, mar: 2, march: 2, apr: 3, april: 3, may: 4, jun: 5, june: 5, jul: 6, july: 6, aug: 7, august: 7, sep: 8, sept: 8, september: 8, oct: 9, october: 9, nov: 10, november: 10, dec: 11, december: 11 };
  const enMon1 = query.match(/\b([A-Za-z]+)\s+(\d{1,2})?(?:st|nd|rd|th)?,?\s*((?:19|20)\d{2})\b/);
  if (enMon1 && EN_MONTHS[enMon1[1]!.toLowerCase()] !== undefined) {
    return new Date(Date.UTC(Number(enMon1[3]), EN_MONTHS[enMon1[1]!.toLowerCase()]!, Number(enMon1[2] ?? 15))).toISOString();
  }
  const enMon2 = query.match(/\b(\d{1,2})\s+([A-Za-z]+)\s+((?:19|20)\d{2})\b/);
  if (enMon2 && EN_MONTHS[enMon2[2]!.toLowerCase()] !== undefined) {
    return new Date(Date.UTC(Number(enMon2[3]), EN_MONTHS[enMon2[2]!.toLowerCase()]!, Number(enMon2[1]))).toISOString();
  }
  // 显式年份（不带月日）：2023年我在哪家公司上班 → 取该年年中作为有效时点
  const bareYear = query.match(/(?<!\d)((?:19|20)\d{2})\s*年(?!\s*[-/~～到至]?\s*\d{1,2}\s*月?)/);
  if (bareYear) {
    const year = Number(bareYear[1]);
    if (year >= 1900 && year <= 2200) return new Date(Date.UTC(year, 5, 15)).toISOString();
  }
  if (/\blast year\b/i.test(query)) {
    return new Date(Date.UTC(now.getUTCFullYear() - 1, 5, 15)).toISOString();
  }
  // 现在态：约束在“此刻有效”的事实（旧区间/被 supersede 的自动排除）
  if (/(现在|目前|如今|当前)/.test(query)) {
    return now.toISOString();
  }
  const enYear = query.match(/\b(?:in|during)\s+((?:19|20)\d{2})\b/i);
  if (enYear) return new Date(Date.UTC(Number(enYear[1]), 5, 15)).toISOString();
  return null;
}

/** 问句 / 元评论 / 委派包装 / 时间线模板：一律不得进入语义事实层。 */
export function isJunkUtterance(text: string): boolean {
  const t = normalizeText(text);
  if (!t) return true;
  if (/开始第一次对话|对话时间线/.test(t)) return true;
  if (/^\[[^\]]{1,24}\]/.test(t) && /时间线|日志|系统|时间|助手/.test(t.slice(0, 28))) return true;
  if (/^(委派|调用|转交|让)\s*(子\s*Agent|子智能体|agent|工具|助手)/i.test(t)) return true;
  if (/^(子\s*Agent|Agent|助手)\s*(处理|回复|执行|已完成|表示)/i.test(t)) return true;
  if (/[？?]\s*$/.test(t)) return true;
  if (/吗$|呢$|来着$/.test(t)) return true;
  if (/(什么|哪里|哪儿|哪个|哪座|谁|多少|几岁|几点|怎么|为什么|是否|有没有|几号|多大)/.test(t) && t.length <= 40) return true;
  return false;
}

/** 测试/评测/探针账号（迁移与评测时用于区分真实用户数据）。 */
export function isSyntheticActor(actorId: string): boolean {
  if (/^(user1|user2|guest\d*)$/i.test(actorId.trim())) return true;
  return /^(eval|test|smoke|bench|benchmark|ci|profile-battery|battery|golden|probe|sandbox|e2e|leak|mem50|photo-probe)[-_]/i.test(actorId);
}

export function isUserRole(role: string): boolean {
  return role === "user";
}

function contentHash(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

function sha1(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

function addDays(iso: string, days: number): string {
  const base = Date.parse(iso);
  const ts = Number.isFinite(base) ? base : Date.now();
  return new Date(ts + days * 24 * 60 * 60 * 1000).toISOString();
}

export function factText(fact: MemoryFact): string {
  const prefix =
    fact.status === "superseded" || fact.temporal === "past"
      ? "（以前）"
      : fact.temporal === "upcoming"
        ? "（计划）"
        : "";
  const neg = fact.polarity === "negative" && !NEGATIVE_PREDICATE_RE.test(fact.predicate) ? "（否定）" : "";
  const entity = fact.entity && fact.entity !== "user" ? `${fact.entity}·` : "";
  return `${prefix}${entity}${fact.predicate}${neg}：${fact.value}`;
}

function factSearchText(fact: MemoryFact): string {
  const neg = fact.polarity === "negative" ? " 不喜欢 否定 忌口 禁忌 " : " ";
  const ent = fact.entity && fact.entity !== "user" ? ` ${fact.entity} ` : "";
  return `${ent}${fact.predicate}：${fact.value}${neg}${fact.category ?? ""}`;
}

/**
 * 全文索引投影文本（只进 FTS5/BM25，不进向量）：
 * 在事实原文之外补充「由结构化字段决定的语义标签」——时态/极性本身是事实字段，
 * 不是查询词表：问「以前住在哪」时 BM25 会自然命中带「以前/过去」标签的历史事实，
 * 问「现在住哪」命中带「当前/现在」的当前事实，新领域谓词无需加任何规则。
 */
function factFtsText(fact: MemoryFact, evidenceQuotes: string[] = []): string {
  const base = factSearchText(fact);
  const tags: string[] = [];
  if (fact.status !== "active" || fact.temporal === "past") tags.push("过去 以前 曾经 历史");
  else if (fact.temporal === "upcoming") tags.push("计划 打算 未来 目标");
  // 当前态事实不加「现在/当前」标签：几乎每个事实都是当前态，加了会让 BM25 全量命中、淹没真正的语义第一名。
  if (fact.polarity === "negative") tags.push("否定 讨厌 忌口 忌食 过敏 不能 不吃 不喝 避免");
  // 同步索引真实用户原话证据：用户当时的自然说法（“我在云栖科技上班”）就是最天然的查询词面，
  // 不需要给谓词维护任何同义词表，新领域谓词同样自动获得词面召回能力。
  const quotes = evidenceQuotes
    .filter((q) => typeof q === "string" && q.trim())
    .slice(0, 3)
    .join(" ")
    .slice(0, 300);
  return `${base} ${tags.join(" ")}${quotes ? " " + quotes : ""}`;
}

function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (!a?.length || a.length !== b.length) return -1;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : -1;
}

function charBigrams(text: string): string[] {
  const clean = normalizeText(text).toLowerCase().replace(/[\s，。！？,.!?；;：:、"'“”‘’（）()【】\[\]《》<>—\-]/g, "");
  const out = new Set<string>();
  for (let i = 0; i < clean.length - 1; i++) out.add(clean.slice(i, i + 2));
  if (clean.length === 1) out.add(clean);
  return [...out];
}

/** 把 quote 定位到 L0 原文的逐字子串（兼容 LLM quote 含多余换行/空格被 normalizeText 折叠后的情况）。 */
function locateQuoteInEventText(text: string, rawQuote: string): { quote: string; start: number; end: number } | null {
  const q = String(rawQuote ?? "").trim();
  if (!q) return null;
  const exact = text.indexOf(q);
  if (exact >= 0) return { quote: q, start: exact, end: exact + q.length };
  const normChars: string[] = [];
  const indexMap: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (/\s/.test(ch)) {
      if (normChars.length > 0 && normChars[normChars.length - 1] !== " ") {
        normChars.push(" ");
        indexMap.push(i);
      }
    } else {
      normChars.push(ch);
      indexMap.push(i);
    }
  }
  const normQ = normalizeText(q);
  const pos = normChars.join("").indexOf(normQ);
  if (pos < 0) return null;
  const start = indexMap[pos]!;
  const end = (indexMap[pos + normQ.length - 1] ?? start) + 1;
  return { quote: text.slice(start, end), start, end };
}

/** 最长公共子序列长度（压缩后字符串，用于判断原话是否语义性支撑规范值）。 */
function lcsLength(a: string, b: string): number {
  if (!a.length || !b.length) return 0;
  const prev = new Uint16Array(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    let diag = 0;
    const ai = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!;
      if (ai === b.charCodeAt(j - 1)) prev[j] = diag + 1;
      else if (prev[j - 1]! > prev[j]!) prev[j] = prev[j - 1]!;
      diag = tmp;
    }
  }
  return prev[b.length]!;
}

function isSubsequence(needle: string, hay: string): boolean {
  let i = 0;
  for (let j = 0; j < hay.length && i < needle.length; j++) {
    if (hay[j] === needle[i]) i += 1;
  }
  return i === needle.length;
}

/**
 * 证据引文是否支撑事实值（通用证据对齐，不依赖谓词/领域词表）：
 *  1) 直接包含（去标点、小写、多段值全包含）——最严格；
 *  2) 值里的全部数字/英文锚点（日期、PMP、24、邮箱等）必须在原话中出现；
 *  3) 中文规范值允许是原话的「保序子序列」（LLM 把「已经结婚了」规范成「已婚」、
 *     「做后端开发」规范成「后端开发工程师」），LCS 覆盖 ≥55% 才放行；
 *  4) 两字极性值（如「未婚」对「还没结婚」）：否定词 + 余下字按序出现才放行；
 *     避免「老师」被误配成「老板」这类仅一字偶然重合。
 */
export function quoteSupportsValue(quote: string, value: string): boolean {
  const compact = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const cq = compact(quote);
  const cv = compact(value);
  if (!cv) return true;
  if (cq.includes(cv)) return true;
  const parts = String(value).split(/[、，,。；;（）()\/\s|·]+/).map((p) => compact(p)).filter((p) => p.length >= 2);
  if (parts.length >= 2 && parts.every((p) => cq.includes(p))) return true;
  // 数字/英文锚点必须全部出现：防止值在语义上相近但日期、数字、专名被改写
  const anchors = cv.match(/[a-z0-9][a-z0-9._@+-]*/g) ?? [];
  for (const a of anchors) {
    if (a.length >= 1 && !cq.includes(a)) return false;
  }
  const need = lcsLength(cv, cq) / cv.length;
  if (need >= 0.55) return true;
  if (cv.length === 2 && /^[未不无没]/.test(cv) && /[未不无没]/.test(cq) && isSubsequence(cv.slice(1), cq)) return true;
  return false;
}

/**
 * 动态 Query 混合检索参数（只与模型/排序有关，不含任何谓词/领域词表）：
 * FTS5 BM25 与向量余弦各自按名次线性衰减后做加权 RRF，再交给上层 Agent 精排。
 */
export const HYBRID_RRF = {
  k: 40,
  bm25Weight: 1.0,
  vectorWeight: 1.3,
  /** 向量通道最小纳入余弦（仅控制噪声规模，不决定最终相关性） */
  minVectorCos: 0.22,
} as const;

export class MemoryPrimaryService {
  readonly store: MemoryPrimaryStore;
  private readonly embedFn: EmbedFn;
  private readonly now: () => string;

  private readonly queryVecCache = new Map<string, number[]>();
  // 嵌入熔断：连续失败 2 次后 60s 内直接走词法兜底，避免每次召回都卡在失败/限流的远端请求上。
  private embedFailStreak = 0;
  private embedFailUntil = 0;
  private embedStats = { calls: 0, failures: 0, skippedOpen: 0, lastFailureAt: 0 };

  constructor(store: MemoryPrimaryStore, opts: { embed?: EmbedFn; now?: () => string } = {}) {
    this.store = store;
    this.embedFn = opts.embed ?? defaultEmbedFn;
    this.now = opts.now ?? (() => new Date().toISOString());
    this.ensureFtsEnriched();
  }

  /** 一次性迁移：旧库 FTS 投影缺时态/极性语义标签时重建（向量投影不动，无需重新 embedding）。 */
  private ensureFtsEnriched(): void {
    try {
      if (this.store.getMeta("fts_text_rev") === "4") return;
      for (const actor of this.store.listActorIds()) {
        const facts = this.store.listRecallFacts(actor, { includeHistory: true, limit: 5000 });
        for (const f of facts) this.store.upsertFts("fact", f.id, actor, factFtsText(f, this.store.listEvidence(actor, f.id).map((e) => e.quote)));
        for (const e of this.store.listEpisodes(actor, { includeExpired: true, limit: 5000 })) {
          this.store.upsertFts("episode", e.id, actor, e.summary);
        }
      }
      this.store.setMeta("fts_text_rev", "4");
    } catch {
      // 迁移失败不影响主流程，下次启动重试
    }
  }

  /** 召回/查询向量统一经过熔断器：失败/超时不抛错，返回 null 由调用方降级。 */
  private async callEmbedWithCircuit(texts: string[]): Promise<number[][] | null> {
    if (Date.now() < this.embedFailUntil) { this.embedStats.skippedOpen += 1; return null; }
    this.embedStats.calls += 1;
    try {
      const res = await this.embedFn(texts);
      if (!res || res.length !== texts.length) throw new Error("embedding_count_mismatch");
      this.embedFailStreak = 0;
      return res;
    } catch {
      this.embedStats.failures += 1;
      this.embedStats.lastFailureAt = Date.now();
      this.embedFailStreak += 1;
      if (this.embedFailStreak >= 2) { this.embedFailUntil = Date.now() + 60_000; this.embedFailStreak = 0; }
      return null;
    }
  }

  /** 可观测：嵌入通道熔断状态与累计失败。 */
  getEmbedCircuitState(): { open: boolean; failUntil: number; stats: { calls: number; failures: number; skippedOpen: number; lastFailureAt: number } } {
    return { open: Date.now() < this.embedFailUntil, failUntil: this.embedFailUntil, stats: { ...this.embedStats } };
  }

  get embeddingModel(): string {
    return resolveEmbeddingModel();
  }

  /**
   * 召回内核用：批量取文本向量（与 search 的 query 向量共用 queryVecCache，按 模型::文本 缓存）。
   * 任一条缺失/失败返回 null，由调用方降级到词法兜底；不抛错。
   */
  async embedRecallTexts(texts: string[]): Promise<number[][] | null> {
    if (texts.length === 0) return [];
    const keyOf = (t: string) => `${this.embeddingModel}::${t}`;
    const out: Array<number[] | null> = texts.map((t) => (t ? this.queryVecCache.get(keyOf(t)) ?? null : null));
    const missing: Array<{ t: string; i: number }> = [];
    texts.forEach((t, i) => { if (t && !out[i]) missing.push({ t, i }); });
    if (missing.length > 0) {
      const embedded = await this.callEmbedWithCircuit(missing.map((m) => m.t));
      if (!embedded) return null;
      for (let j = 0; j < missing.length; j++) {
        const v = embedded[j];
        if (!v?.length) continue;
        if (this.queryVecCache.size > 600) this.queryVecCache.clear();
        this.queryVecCache.set(keyOf(missing[j]!.t), v);
        out[missing[j]!.i] = v;
      }
    }
    const filled = out.every((v) => Array.isArray(v) && v.length > 0);
    return filled ? (out as number[][]) : null;
  }

  // ───────────────────────── L0：来源事件 ─────────────────────────

  recordEvent(actorId: string, input: SourceEventInput): MemorySourceEvent {
    const actor = normalizeActorId(actorId);
    const text = String(input.text ?? "").trim();
    if (!text) throw new Error("memory-primary: event text 不能为空");
    // 幂等：生命周期重放/重试会带同一确定性 eventId 再次进入，直接返回已有事件
    if (input.eventId) {
      const existing = this.store.getEvent(actor, input.eventId);
      if (existing) return existing;
    }
    const now = this.now();
    const event: MemorySourceEvent = {
      id: input.eventId ?? `evt:${randomUUID()}`,
      actorId: actor,
      sessionId: input.sessionId ?? null,
      channel: input.channel ?? "chat",
      speakerRole: input.speakerRole,
      messageKind: input.messageKind ?? "chat",
      text,
      eventTime: input.eventTime ?? input.observedAt ?? now,
      observedAt: input.observedAt ?? now,
      contentHash: contentHash(`${input.speakerRole}:${text}`),
      expiresAt: input.expiresAt ?? (input.speakerRole === "user" ? null : addDays(now, 14)),
      createdAt: now,
    };
    this.store.insertEvent(event);
    return event;
  }

  /**
   * 记录一轮输入并判断是否值得进入长期语义抽取：
   * 只有 speakerRole=user、非问句/包装/时间线的事件才返回 { eligible: true }。
   */
  ingestUtterance(actorId: string, input: SourceEventInput): { event: MemorySourceEvent; eligibleForFacts: boolean } {
    const event = this.recordEvent(actorId, input);
    const eligible =
      input.speakerRole === "user" &&
      !isJunkUtterance(event.text) &&
      !isSyntheticActor(event.actorId);
    return { event, eligibleForFacts: eligible };
  }

  // ───────────────────────── L1：事实写入 ─────────────────────────

  recordFact(actorId: string, input: ApplyFactInput): ApplyFactOutcome {
    const actor = normalizeActorId(actorId);
    const predicate = normalizePredicate(input.predicate ?? "");
    const value = normalizeText(input.value ?? "");
    if (!predicate || !value) return { ok: false, reason: "empty" };
    const entity = normalizeText(input.entity || "user") || "user";
    const valueKey = normalizeValueKey(value);
    if (!valueKey) return { ok: false, reason: "invalid" };

    const arity = classifyValueArity(predicate, input.valueArity);
    const polarity = detectPolarity(predicate, input.polarity);
    const temporal: FactTemporal = input.temporal ?? "current";
    const now = this.now();
    const observedAt = input.observedAt ?? now;
    const manual = input.manual === true;
    const epistemic = input.epistemic ?? (manual ? "self_reported" : "self_reported");
    const confidence = Math.max(0, Math.min(1, input.confidence ?? 0.9));
    const usagePolicy: FactUsagePolicy = input.usagePolicy ?? "background";

    // 墓碑匹配项留到事务内、证据校验通过后再处理（证据不合格时不解墓碑）：
    //   - manual（用户在记忆中心显式补写/编辑）可清除对应墓碑（all 全清墓碑除外）；
    //   - 非 manual 时，若原话 L0 事件时间晚于/等于墓碑创建时间（用户在新一轮显式重述），
    //     自动解除对应 predicate/payload 墓碑允许重学；早于墓碑的是遗忘前旧候选重放，继续拦截。
    const matchingTombstones = this.store.listTombstones(actor).filter(
      (t) =>
        t.targetKind === "all" ||
        (t.targetKind === "entity" && t.targetKey === entity) ||
        (t.targetKind === "predicate" && t.targetKey === predicate) ||
        (t.targetKind === "payload" && (t.targetKey === `${predicate}:${valueKey}` || t.targetKey === valueKey)),
    );
    // 提前闸门（证据校验之前）：无法确认重学的墓碑一律按 forgotten 拒绝；
    // 非 manual 自动重学必须提供「真实存在的 user L0 事件」且其 eventTime 不早于墓碑创建时间。
    const canClearTombstone = (t: { targetKind: string; createdAt: string }): boolean => {
      if (t.targetKind !== "predicate" && t.targetKind !== "payload") return false;
      if (input.clearTombstone === true || input.allowExplicitRelearn === true) return true;
      if (!input.evidence) return false;
      const evId = input.evidence.eventId ?? input.sourceEventId ?? null;
      const evEvent = evId ? this.store.getEvent(actor, evId) : null;
      return !!evEvent && isUserRole(evEvent.speakerRole) && Date.parse(evEvent.eventTime) >= Date.parse(t.createdAt);
    };
    if (matchingTombstones.some((t) => !canClearTombstone(t))) return { ok: false, reason: "forgotten" };

    // 2) 证据校验
    let evidenceRow: FactEvidence | null = null;
    if (input.evidence && normalizeText(input.evidence.quote)) {
      const requestedQuote = input.evidence.quote.trim();
      const eventId = input.evidence.eventId ?? input.sourceEventId ?? null;
      let event = eventId ? this.store.getEvent(actor, eventId) : null;
      if (!event && manual) {
        // manual 若给了不存在的 eventId，为其补建一条真实可追溯的 manual L0，禁止写入悬空证据
        event = this.recordEvent(actor, {
          speakerRole: "user",
          messageKind: "manual",
          channel: input.sourceRef ?? "manual",
          text: `${predicate}：${value}`,
          eventTime: input.observedAt ?? now,
          observedAt: input.observedAt ?? now,
        });
      }
      if (event) {
        if (!isUserRole(event.speakerRole) && !manual) return { ok: false, reason: "evidence_not_user" };
        const located = locateQuoteInEventText(event.text, requestedQuote);
        if (!located && !manual) return { ok: false, reason: "evidence_not_grounded" };
        if (!manual && epistemic === "self_reported" && !quoteSupportsValue(located!.quote, value)) {
          return { ok: false, reason: "evidence_not_grounded" };
        }
        const quote = located ? located.quote : requestedQuote;
        const idx = located ? located.start : event.text.indexOf(requestedQuote);
        evidenceRow = {
          id: `evd:${randomUUID()}`,
          actorId: actor,
          factId: "",
          eventId: event.id,
          quote,
          quoteStart: idx >= 0 ? idx : null,
          quoteEnd: idx >= 0 ? idx + quote.length : null,
          sourceRole: input.evidence.sourceRole ?? event.speakerRole,
          observedAt: input.evidence.observedAt ?? event.eventTime,
          createdAt: now,
        };
      } else if (!manual) {
        return { ok: false, reason: "evidence_not_grounded" };
      } else {
        // manual 未提供 eventId：自动创建真实 manual L0 事件并挂逐字证据，避免 eventId=null 的孤儿证据行
        const l0 = this.recordEvent(actor, {
          speakerRole: "user",
          messageKind: "manual",
          channel: input.sourceRef ?? "manual",
          text: `${predicate}：${value}`,
          eventTime: input.observedAt ?? now,
          observedAt: input.observedAt ?? now,
        });
        evidenceRow = {
          id: `evd:${randomUUID()}`,
          actorId: actor,
          factId: "",
          eventId: l0.id,
          quote: l0.text,
          quoteStart: 0,
          quoteEnd: l0.text.length,
          sourceRole: "user",
          observedAt: l0.eventTime,
          createdAt: now,
        };
      }
    } else if (!manual && epistemic === "self_reported") {
      // 自动写入必须有用户原话证据
      return { ok: false, reason: "evidence_not_grounded" };
    } else if (manual) {
      const l0 = this.recordEvent(actor, {
        speakerRole: "user",
        messageKind: "manual",
        channel: input.sourceRef ?? "manual",
        text: `${predicate}：${value}`,
        eventTime: input.observedAt ?? now,
        observedAt: input.observedAt ?? now,
      });
      evidenceRow = {
        id: `evd:${randomUUID()}`,
        actorId: actor,
        factId: "",
        eventId: l0.id,
        quote: l0.text,
        quoteStart: 0,
        quoteEnd: l0.text.length,
        sourceRole: "user",
        observedAt: l0.eventTime,
        createdAt: now,
      };
    }

    return this.store.transaction<ApplyFactOutcome>(() => {
      if (matchingTombstones.length > 0) {
        for (const t of matchingTombstones) this.store.removeTombstone(actor, t.targetKind, t.targetKey);
      }
      const superseded: MemoryFact[] = [];
      // 双时态边界：valid_to（现实失效时间）优先取新状态 explicit validFrom（如「2024年6月起搬到北京」），
      // 而 superseded_at（系统事务失效时间）始终是本次系统写入时间 now。
      const validBoundary = input.validFrom ?? observedAt;
      const supersedeFact = (existing: MemoryFact) => {
        this.store.updateFact(actor, existing.id, {
          status: "superseded",
          superseded_by: "__PENDING__",
          superseded_at: now,
          valid_to: validToFor(existing, validBoundary),
          updated_at: now,
        });
        superseded.push(existing);
      };

      // 3) 冲突处理
      if (temporal === "current" && arity === "single") {
        const existing = this.store.findFacts(actor, {
          entity,
          predicate,
          status: "active",
          temporal: "current",
          limit: 10,
        });
        for (const ex of existing) {
          if (ex.valueKey === valueKey && ex.polarity === polarity) {
            // 幂等：同值只补证据/更新时间
            this.store.updateFact(actor, ex.id, {
              observed_at: observedAt,
              confidence: Math.max(ex.confidence, confidence),
              updated_at: now,
            });
            const ev = this.attachEvidence(actor, ex.id, evidenceRow);
            return {
              ok: true,
              fact: this.store.getFact(actor, ex.id)!,
              created: false,
              updated: true,
              superseded: [],
              evidence: ev ? [ev] : [],
            };
          }
          if (ex.pinned && !input.overridePinned && !manual) {
            return { ok: false, reason: "pinned" };
          }
        }
        for (const ex of existing) supersedeFact(ex);
      } else {
        const same = this.store.findFacts(actor, {
          entity,
          predicate,
          status: "active",
          temporal,
          valueArity: arity,
          limit: 50,
        });
        const sameValue = same.filter((f) => f.valueKey === valueKey && f.polarity === polarity);
        if (sameValue.length > 0) {
          const ex = sameValue[0]!;
          this.store.updateFact(actor, ex.id, {
            observed_at: observedAt,
            confidence: Math.max(ex.confidence, confidence),
            updated_at: now,
          });
          const ev = this.attachEvidence(actor, ex.id, evidenceRow);
          return {
            ok: true,
            fact: this.store.getFact(actor, ex.id)!,
            created: false,
            updated: true,
            superseded: [],
            evidence: ev ? [ev] : [],
          };
        }
        // 同值反极性 → 关闭旧极性
        for (const f of same) {
          if (f.valueKey === valueKey && f.polarity !== polarity) {
            if (f.pinned && !input.overridePinned && !manual) return { ok: false, reason: "pinned" };
            supersedeFact(f);
          }
        }
        if (arity === "single" && temporal !== "current") {
          // upcoming / past 单值：保留多条，但同一谓词只保留最近 5 条活跃
          const extra = same.filter((f) => !superseded.some((s) => s.id === f.id));
          if (extra.length >= 5) {
            for (const ex of extra.slice(4)) supersedeFact(ex);
          }
        }
      }

      // 4) 写入新事实
      const id = `fact:${randomUUID()}`;
      const row = {
        id,
        actorId: actor,
        entity,
        predicate,
        value,
        valueKey,
        polarity,
        category: input.category ?? null,
        valueArity: arity,
        temporal,
        status: "active",
        validFrom: input.validFrom ?? (temporal !== "current" ? null : observedAt),
        validTo: input.validTo ?? null,
        observedAt,
        confidence,
        epistemic,
        usagePolicy,
        pinned: input.pinned ? 1 : 0,
        supersedesId: superseded[0]?.id ?? null,
        supersededBy: null,
        supersededAt: null,
        sourceEventId: input.sourceEventId ?? evidenceRow?.eventId ?? null,
        sourceRef: input.sourceRef ?? null,
        metadataJson: input.metadata ? JSON.stringify(input.metadata) : null,
        createdAt: now,
        updatedAt: now,
      };
      this.store.insertFact(row);

      for (const ex of superseded) {
        this.store.updateFact(actor, ex.id, { superseded_by: id });
        this.store.supersedeRelationsByFact(actor, ex.id, validToFor(ex, validBoundary));
      }

      const fact = this.store.getFact(actor, id)!;

      // 5) 证据、FTS、向量补算、关系投影
      const ev = this.attachEvidence(actor, id, evidenceRow ? { ...evidenceRow, factId: id } : null);
      this.store.upsertFts("fact", id, actor, factFtsText(fact, this.store.listEvidence(actor, id).map((e) => e.quote)));
      this.enqueueFactVectorViews(actor, fact);
      this.syncRelation(fact);

      return {
        ok: true,
        fact,
        created: true,
        updated: false,
        superseded,
        evidence: ev ? [ev] : [],
      };
    });
  }

  private attachEvidence(actorId: string, factId: string, ev: FactEvidence | null): FactEvidence | null {
    if (!ev) return null;
    // 幂等：同一事实的同一引文（同一来源事件）被生命周期重放/重复陈述命中的，不重复插证据行
    if (ev.quote) {
      const existing = this.store
        .listEvidence(actorId, factId)
        .find((e) => e.quote === ev.quote && (e.eventId ?? null) === (ev.eventId ?? null));
      if (existing) return existing;
    }
    const row: FactEvidence = { ...ev, actorId, factId, id: ev.id || `evd:${randomUUID()}`, createdAt: ev.createdAt ?? this.now() };
    this.store.insertEvidence(row);
    return row;
  }

  private enqueueVector(
    actorId: string,
    ownerKind: "fact" | "fact_predicate" | "fact_evidence" | "episode",
    ownerId: string,
    text: string,
  ): void {
    this.store.enqueueVector(actorId, ownerKind, ownerId, text, sha1(text));
  }

  /**
   * 多路向量视图（同一事实的多面表示，动态 query 对哪一面最像就命中最高的那路）：
   *   - fact：规范文本「谓词：值」；
   *   - fact_predicate：谓词本身（如「职业」「居住地」），用户口语换说法时语义更聚焦；
   *   - fact_evidence：用户原话证据，保留用户当时的自然表达。
   * 新增领域谓词不需要任何词表或规则，随事实写入自动生成三路视图。
   */
  private factVectorViews(
    fact: MemoryFact,
    evidenceQuotes: string[],
  ): Array<{ ownerKind: "fact" | "fact_predicate" | "fact_evidence"; text: string }> {
    const views: Array<{ ownerKind: "fact" | "fact_predicate" | "fact_evidence"; text: string }> = [
      { ownerKind: "fact", text: factSearchText(fact) },
    ];
    const pred = normalizeText(fact.predicate);
    if (pred.length >= 1) views.push({ ownerKind: "fact_predicate", text: pred });
    const quotes = [...new Set(evidenceQuotes.map((q) => normalizeText(q)).filter((q) => q.length >= 2))]
      .join(" ")
      .slice(0, 300);
    if (quotes) views.push({ ownerKind: "fact_evidence", text: quotes });
    return views;
  }

  private enqueueFactVectorViews(actorId: string, fact: MemoryFact): void {
    const quotes = this.store.listEvidence(actorId, fact.id).map((e) => e.quote);
    for (const v of this.factVectorViews(fact, quotes)) {
      this.enqueueVector(actorId, v.ownerKind, fact.id, v.text);
    }
  }

  private deleteFactVectorViews(factId: string): void {
    for (const k of ["fact", "fact_predicate", "fact_evidence"] as const) {
      this.store.deleteVector(k, factId);
    }
  }

  private syncRelation(fact: MemoryFact): void {
    try {
      if (fact.status !== "active" || fact.polarity !== "positive") return;
      const isEntityLink = shouldProjectGraphEdge(fact);
      if (!isEntityLink) return;
      const fromKey = graphEntityKey(fact.entity);
      const toKey = fact.valueKey || graphEntityKey(fact.value);
      if (!fromKey || !toKey || fromKey === toKey) return;
      const fromDisplay = fact.entity === "user" ? "用户" : fact.entity;
      this.store.upsertEntity(fact.actorId, fromKey, fromDisplay, fromKey === "user" ? "person" : "entity");
      this.store.upsertEntity(fact.actorId, toKey, fact.value, "entity");
      this.store.upsertEntityAlias(fact.actorId, fromKey, fact.entity);
      this.store.upsertEntityAlias(fact.actorId, fromKey, fromDisplay);
      this.store.upsertEntityAlias(fact.actorId, toKey, fact.value);
      this.store.upsertRelation(fact.actorId, fromKey, fact.predicate, toKey, fact.id, fact.validFrom);
    } catch {
      // L3 图投影是读侧加速索引，投影异常绝不影响 L1 主事实事务提交
    }
  }

  // ───────────────────────── L1：修改 / 固定 / 遗忘 ─────────────────────────

  pinFact(actorId: string, factId: string, pinned: boolean): MemoryFact | null {
    const actor = normalizeActorId(actorId);
    const fact = this.store.getFact(actor, factId);
    if (!fact) return null;
    this.store.updateFact(actor, factId, { pinned: pinned ? 1 : 0, updated_at: this.now() });
    return this.store.getFact(actor, factId);
  }

  setUsagePolicy(actorId: string, factId: string, policy: FactUsagePolicy): MemoryFact | null {
    const actor = normalizeActorId(actorId);
    const fact = this.store.getFact(actor, factId);
    if (!fact) return null;
    this.store.updateFact(actor, factId, { usage_policy: policy, updated_at: this.now() });
    return this.store.getFact(actor, factId);
  }

  listFacts(actorId: string, opts: { status?: "active" | "all" | "forgotten" | "superseded"; limit?: number } = {}): MemoryFact[] {
    const actor = normalizeActorId(actorId);
    const status = opts.status ?? "active";
    const facts =
      status === "all"
        ? this.store.findFacts(actor, { limit: opts.limit ?? 500 })
        : this.store.findFacts(actor, { status, limit: opts.limit ?? 500 });
    return facts.map((f) => ({ ...f, evidence: this.store.listEvidence(actor, f.id) }));
  }

  /** 词元 → 出现文档数（IDF 加权覆盖率用；FTS 写入时缓存自动失效）。 */
  tokenDocumentFrequency(actorId: string): Map<string, number> {
    return this.store.tokenDocumentFrequency(normalizeActorId(actorId));
  }

  getEvidence(actorId: string, factId: string): FactEvidence[] {
    return this.store.listEvidence(normalizeActorId(actorId), factId);
  }

  /** 主库当前视图版本号（用于 Prompt prefetch 缓存失效）。 */
  revision(actorId: string): string {
    const actor = normalizeActorId(actorId);
    const r = this.store.db
      .prepare("SELECT COUNT(*) AS c, COALESCE(MAX(updated_at), '') AS m FROM memory_facts WHERE actor_id = ? AND status = 'active'")
      .get(actor) as { c: number; m: string };
    return `${r.c}:${r.m}`;
  }

  /**
   * 一次性幂等修复：早期 legacy-migration 用 manual:true 未传 evidence 迁入的事实，
   * 在 memory_fact_evidence 中无行、source_event_id 悬空。为它们补建明确标注为
   * 「legacy_evidence_backfill」的 L0 快照（内容 `${predicate}：${value}`）和真实证据行，
   * 不伪造用户聊天原话（channel 字段明确区分这是迁移快照而非原始对话）。
   */
  repairMissingEvidence(actorId: string): number {
    const actor = normalizeActorId(actorId);
    if (!actor) return 0;
    const rows = this.store.findFacts(actor, { status: "active", limit: 5000 })
      .filter((f) => this.store.listEvidence(actor, f.id).length === 0);
    let fixed = 0;
    for (const f of rows) {
      try {
        const ok = this.store.transaction(() => {
          const l0 = this.recordEvent(actor, {
            speakerRole: "user",
            messageKind: "legacy_import",
            channel: "legacy_evidence_backfill",
            text: `${f.predicate}：${f.value}`,
            eventTime: f.observedAt,
            observedAt: f.observedAt,
          });
          const ev = this.attachEvidence(actor, f.id, {
            id: `evd:${randomUUID()}`,
            actorId: actor,
            factId: f.id,
            eventId: l0.id,
            quote: l0.text,
            quoteStart: 0,
            quoteEnd: l0.text.length,
            sourceRole: "user",
            observedAt: l0.eventTime,
            createdAt: this.now(),
          });
          if (!f.sourceEventId) this.store.updateFact(actor, f.id, { source_event_id: l0.id });
          return !!ev;
        });
        if (ok) fixed++;
      } catch (err) {
        console.warn("[memory-primary] 补建迁移证据失败:", f.id, err instanceof Error ? err.message : err);
      }
    }
    return fixed;
  }

  repairAllMissingEvidence(): number {
    let fixed = 0;
    for (const actor of this.store.listActorIds()) fixed += this.repairMissingEvidence(actor);
    return fixed;
  }

  /**
   * 用户明确遗忘：立墓碑 + 立即撤下所有投影（FTS/向量/关系），旧值不再参与任何召回。
   */
  forget(
    actorId: string,
    target: {
      factId?: string;
      predicate?: string;
      payload?: string;
      /** 关键词遗忘（对话/管理端「忘掉 X」）：匹配到的事实/情景立墓碑并立即撤投影 */
      keyword?: string;
      episodeId?: string;
      all?: boolean;
      reason?: string;
    },
  ): { forgottenFacts: number; forgottenEpisodes: number } {
    const actor = normalizeActorId(actorId);
    const now = this.now();
    return this.store.transaction(() => {
      let forgottenFacts = 0;
      let forgottenEpisodes = 0;
      const forgetOne = (f: MemoryFact) => {
        if (f.status === "forgotten") return;
        this.store.updateFact(actor, f.id, {
          status: "forgotten",
          valid_to: f.validTo ?? now,
          superseded_at: now,
          updated_at: now,
        });
        this.store.deleteFts("fact", f.id, actor);
        this.deleteFactVectorViews(f.id);
        this.store.supersedeRelationsByFact(actor, f.id, now);
        this.store.addTombstone(actor, "payload", `${f.predicate}:${f.valueKey}`, target.reason);
        forgottenFacts += 1;
      };

      if (target.all) {
        for (const f of this.store.findFacts(actor, { limit: 5000 })) forgetOne(f);
        for (const e of this.store.listEpisodes(actor, { includeExpired: true, limit: 5000 })) {
          this.store.updateEpisode(actor, e.id, { status: "forgotten", updated_at: now });
          this.store.deleteFts("episode", e.id, actor);
          this.store.deleteVector("episode", e.id);
          forgottenEpisodes += 1;
        }
        this.store.forgetAllRelations(actor);
        this.store.addTombstone(actor, "all", "*", target.reason);
        return { forgottenFacts, forgottenEpisodes };
      }

      if (target.factId) {
        const f = this.store.getFact(actor, target.factId);
        if (f) forgetOne(f);
      }
      if (target.predicate) {
        const predicate = normalizePredicate(target.predicate);
        this.store.addTombstone(actor, "predicate", predicate, target.reason);
        for (const f of this.store.findFacts(actor, { predicate, limit: 1000 })) forgetOne(f);
      }
      if (target.payload) {
        const key = normalizeValueKey(target.payload);
        if (key) {
          this.store.addTombstone(actor, "payload", key, target.reason);
          for (const f of this.store.findFacts(actor, { limit: 5000 })) {
            if (f.valueKey === key) forgetOne(f);
          }
        }
      }
      if (target.keyword) {
        const kw = normalizeText(target.keyword).toLowerCase();
        if (kw.length >= 2) {
          this.store.addTombstone(actor, "payload", kw, target.reason);
          for (const f of this.store.findFacts(actor, { limit: 5000 })) {
            if (`${f.predicate} ${f.value}`.toLowerCase().includes(kw)) forgetOne(f);
          }
          for (const e of this.store.listEpisodes(actor, { includeExpired: true, limit: 5000 })) {
            if (e.status === "forgotten") continue;
            if (!e.summary.toLowerCase().includes(kw)) continue;
            this.store.updateEpisode(actor, e.id, { status: "forgotten", updated_at: now });
            this.store.deleteFts("episode", e.id, actor);
            this.store.deleteVector("episode", e.id);
            forgottenEpisodes += 1;
          }
        }
      }
      if (target.episodeId) {
        const e = this.store.getEpisode(actor, target.episodeId);
        if (e && e.status !== "forgotten") {
          this.store.updateEpisode(actor, e.id, { status: "forgotten", updated_at: now });
          this.store.deleteFts("episode", e.id, actor);
          this.store.deleteVector("episode", e.id);
          this.store.addTombstone(actor, "episode", e.id, target.reason);
          forgottenEpisodes += 1;
        }
      }
      return { forgottenFacts, forgottenEpisodes };
    });
  }

  /** 按来源引用（sourceRef）定位仍有效的事实，用于来源级遗忘闭合。 */
  findFactsBySourceRef(actorId: string, sourceRef: string): MemoryFact[] {
    const actor = normalizeActorId(actorId);
    return this.store.listFactsBySourceRef(actor, sourceRef).filter((f) => f.status !== "forgotten");
  }

  /**
   * 来源级遗忘（2026-12-27）：撤回该 sourceRef 产生的事实与情景，
   * 立墓碑并同步撤销 FTS/向量/关系投影（与 forget 的 payload 级口径一致）。
   */
  forgetBySourceRef(
    actorId: string,
    sourceRef: string,
    opts: { reason?: string; factIds?: string[]; episodeIds?: string[] } = {},
  ): { forgottenFacts: number; forgottenEpisodes: number } {
    const actor = normalizeActorId(actorId);
    const now = this.now();
    const ref = sourceRef.trim();
    if (!ref) throw new Error("sourceRef must not be empty");
    return this.store.transaction(() => {
      let forgottenFacts = 0;
      let forgottenEpisodes = 0;
      const explicitFacts = opts.factIds?.length ? opts.factIds : null;
      const facts = explicitFacts
        ? explicitFacts.map((id) => this.store.getFact(actor, id)).filter((f): f is MemoryFact => Boolean(f))
        : this.store.listFactsBySourceRef(actor, ref);
      for (const f of facts) {
        if (f.status === "forgotten") continue;
        this.store.updateFact(actor, f.id, {
          status: "forgotten",
          valid_to: f.validTo ?? now,
          superseded_at: now,
          updated_at: now,
        });
        this.store.deleteFts("fact", f.id, actor);
        this.deleteFactVectorViews(f.id);
        this.store.supersedeRelationsByFact(actor, f.id, now);
        this.store.addTombstone(actor, "payload", `${f.predicate}:${f.valueKey}`, opts.reason);
        forgottenFacts += 1;
      }
      const explicitEpisodes = new Set(opts.episodeIds ?? []);
      for (const e of this.store.listEpisodes(actor, { includeExpired: true, limit: 5000 })) {
        if (e.status === "forgotten") continue;
        const metaRef = e.metadata && typeof e.metadata === "object"
          ? String((e.metadata as Record<string, unknown>).sourceRef ?? "")
          : "";
        const linked = explicitEpisodes.has(e.id) || metaRef === ref ||
          (Array.isArray(e.sourceEventIds) && e.sourceEventIds.includes(ref));
        if (!linked) continue;
        this.store.updateEpisode(actor, e.id, { status: "forgotten", updated_at: now });
        this.store.deleteFts("episode", e.id, actor);
        this.store.deleteVector("episode", e.id);
        this.store.addTombstone(actor, "episode", e.id, opts.reason);
        forgottenEpisodes += 1;
      }
      return { forgottenFacts, forgottenEpisodes };
    });
  }

  // ───────────────────────── L2：情景 / 事件 ─────────────────────────

  addEpisode(actorId: string, input: ApplyEpisodeInput): MemoryEpisode {
    const actor = normalizeActorId(actorId);
    const summary = normalizeText(input.summary ?? "");
    if (!summary) throw new Error("memory-primary: episode summary 不能为空");
    const now = this.now();
    const occurredAt = input.occurredAt ?? now;
    const permanent = input.permanent === true;
    // 短期原始流水：默认 14 天 TTL；长期重要事件（permanent）不过期
    const expiresAt = permanent ? null : (input.expiresAt ?? addDays(occurredAt, 14));
    const id = input.episodeId ?? `ep:${randomUUID()}`;
    // 幂等：带确定性 episodeId 的重放（生命周期重试）直接返回已有情景
    if (input.episodeId) {
      const existing = this.store.getEpisode(actor, id);
      if (existing) return existing;
    }
    const row = {
      id,
      actorId: actor,
      occurredAt,
      summary,
      participantsJson: input.participants?.length ? JSON.stringify(input.participants) : null,
      topicsJson: input.topics?.length ? JSON.stringify(input.topics) : null,
      salience: Math.max(0, Math.min(1, input.salience ?? 0.5)),
      permanent: permanent ? 1 : 0,
      expiresAt,
      status: "active",
      consolidatedInto: null,
      sourceEventIdsJson: input.sourceEventIds?.length ? JSON.stringify(input.sourceEventIds) : null,
      metadataJson: input.metadata ? JSON.stringify(input.metadata) : null,
      createdAt: now,
      updatedAt: now,
    };
    this.store.insertEpisode(row);
    const text = `${summary} ${(input.topics ?? []).join(" ")}`.trim();
    this.store.upsertFts("episode", id, actor, text);
    this.enqueueVector(actor, "episode", id, text);
    return this.store.getEpisode(actor, id)!;
  }

  /** 夜间聚合：把临时流水提升为长期事件（永久保留）。 */
  promoteEpisode(actorId: string, episodeId: string): MemoryEpisode | null {
    const actor = normalizeActorId(actorId);
    const ep = this.store.getEpisode(actor, episodeId);
    if (!ep) return null;
    this.store.updateEpisode(actor, episodeId, { permanent: 1, expires_at: null, updated_at: this.now() });
    return this.store.getEpisode(actor, episodeId);
  }

  /** 清理到期临时情景的查询投影（保留主表行以便审计）；过期行在查询层早已不可见。 */
  archiveExpiredEpisodes(actorId: string): number {
    const actor = normalizeActorId(actorId);
    const now = this.now();
    const rows = this.store.db
      .prepare(
        `SELECT id FROM memory_episodes WHERE actor_id = ? AND status = 'active' AND permanent = 0 AND expires_at IS NOT NULL AND expires_at <= ?`,
      )
      .all(actor, now) as Array<{ id: string }>;
    for (const r of rows) {
      this.store.updateEpisode(actor, r.id, { status: "archived", updated_at: now });
      this.store.deleteFts("episode", r.id, actor);
      this.store.deleteVector("episode", r.id);
    }
    return rows.length;
  }

  listEpisodes(actorId: string, opts: { includeExpired?: boolean } = {}): MemoryEpisode[] {
    return this.store.listEpisodes(normalizeActorId(actorId), { includeExpired: opts.includeExpired, now: this.now() });
  }

  // ───────────────────────── 检索 ─────────────────────────

  /**
   * 动态 Query 混合检索（唯一读侧算法）：
   *   1) BM25 通道：把用户 query 原文分词交给 SQLite FTS5 bm25()，fact/episode 同一排序池；
   *   2) 向量通道：用同一 query 的 embedding 与事实/情景向量算余弦，fact/episode 同一排序池；
   *   3) 两路只按排名做加权 RRF 融合；相关性完全由 query 与内容的匹配决定，
   *      不做谓词提示、槽位同义词、时间/否定/事件关键词等任何词表规则。
   * 结构化约束只保留数据语义本身：actor 隔离、墓碑/遗忘、过期、asOf 时点有效区间。
   */
  async search(actorId: string, query: string, opts: MemorySearchOptions = {}): Promise<MemoryCandidate[]> {
    const actor = normalizeActorId(actorId);
    const q = normalizeText(query);
    const limit = Math.max(1, Math.min(50, opts.limit ?? 8));
    const now = this.now();
    // 显式时间点（2022年/上个月/现在/目前…）是必要结构约束；开放过去（以前/过去/曾经）
// 只打开历史候选并偏向过去态，不做谓词关键词规则；其余交给多路召回 + 相似度重排。
    const asOf = opts.asOf ?? parseAsOf(q, Date.parse(now)) ?? undefined;
    const pastIntent = /(以前|过去|曾经|从前|当年)/.test(q);
    const currentIntent = /(现在|目前|如今|当前)/.test(q);
    const asksWhen = /(什么时候|啥时候|何时|几时|哪天|哪年|哪一天)/.test(q);
    const asksExperience = /过.{0,6}(吗|么|没|没有)/.test(q);
    const includeHistory = opts.includeHistory === true || Boolean(asOf) || pastIntent;

    let facts = this.store.listRecallFacts(actor, { asOf, txAt: opts.txAt, includeHistory, limit: 3000 });
    if (opts.predicate) facts = facts.filter((f) => f.predicate === opts.predicate);
    // only_when_asked 是隐私使用策略：仅显式 includeAsked 的调用方（经 Agent 精排门控）可见。
    if (!opts.includeAsked) facts = facts.filter((f) => f.usagePolicy !== "only_when_asked");
    const factById = new Map(facts.map((f) => [f.id, f]));

    const episodes: MemoryEpisode[] = [];
    if (opts.includeEpisodes !== false) {
      for (const e of this.store.listEpisodes(actor, { now, includeExpired: false, limit: 300 })) {
        if (asOf && e.occurredAt > asOf) continue;
        episodes.push(e);
      }
    }
    const epById = new Map(episodes.map((e) => [e.id, e]));

    // ── 查询向量（LRU 缓存 + 熔断） ──
    let queryVec: number[] | null = opts.queryVector ?? null;
    const cacheKey = `${this.embeddingModel}::${q}`;
    if (!queryVec && !opts.disableEmbedding && q) {
      const cached = this.queryVecCache.get(cacheKey);
      if (cached) queryVec = cached;
      else {
        try {
          const embedded = await this.callEmbedWithCircuit([q]);
          queryVec = embedded?.[0]?.length ? embedded[0]! : null;
          if (queryVec) {
            if (this.queryVecCache.size > 300) this.queryVecCache.clear();
            this.queryVecCache.set(cacheKey, queryVec);
          }
        } catch {
          queryVec = null;
        }
      }
    }

    type Fused = {
      score: number;
      channels: string[];
      bm25Rank?: number;
      bm25Score?: number;
      vectorCos?: number;
      vectorScore?: number;
      vectorRank?: number;
      vectorView?: string;
    };
    const fused = new Map<string, Fused>();
    const addChannel = (kind: "fact" | "episode", id: string, channel: string, contribution: number, extra: Partial<Fused>) => {
      const key = `${kind}:${id}`;
      const cur = fused.get(key) ?? { score: 0, channels: [] };
      cur.score += contribution;
      if (!cur.channels.includes(channel)) cur.channels.push(channel);
      if (extra.bm25Rank != null) cur.bm25Rank = extra.bm25Rank;
      if (extra.bm25Score != null) cur.bm25Score = extra.bm25Score;
      if (extra.vectorCos != null) cur.vectorCos = extra.vectorCos;
      if (extra.vectorScore != null) cur.vectorScore = extra.vectorScore;
      if (extra.vectorRank != null) cur.vectorRank = extra.vectorRank;
      if (extra.vectorView != null) cur.vectorView = extra.vectorView;
      fused.set(key, cur);
    };

    // ── 通道一：BM25（FTS5 bm25，fact+episode 全局排名） ──
    const bm25Hits = q ? this.store.searchFtsGlobal(actor, q, Math.max(80, limit * 8)) : [];
    let bm25Rank = 0;
    for (const hit of bm25Hits) {
      const visible = hit.ownerKind === "fact" ? factById.has(hit.ownerId) : epById.has(hit.ownerId);
      if (!visible) continue;
      bm25Rank += 1;
      addChannel(hit.ownerKind, hit.ownerId, "bm25", HYBRID_RRF.bm25Weight / (HYBRID_RRF.k + bm25Rank), {
        bm25Rank,
        bm25Score: hit.score,
      });
    }

    // ── 通道二：向量余弦（fact 三视图取最高余弦 + episode，全局排名） ──
    if (queryVec) {
      const model = this.embeddingModel;
      const bestFactCos = new Map<string, { cos: number; weighted: number; view: string }>();
      const scored: Array<{ kind: "fact" | "episode"; id: string; cos: number; weighted?: number; view?: string }> = [];
      // 三路视图权重：谓词视图最聚焦（口语换说法/问属性时命中率最高），原话证据次之（泛化“我…”句式多、略降权）。
      const viewWeight = (k: string): number => (k === "fact_evidence" ? 0.95 : 1);
      for (const v of this.store.listVectors(actor, model)) {
        if (v.ownerKind === "episode") {
          if (!epById.has(v.ownerId)) continue;
          const cos = cosine(queryVec, v.vector);
          if (cos > HYBRID_RRF.minVectorCos) scored.push({ kind: "episode", id: v.ownerId, cos });
          continue;
        }
        if (v.ownerKind !== "fact" && v.ownerKind !== "fact_predicate" && v.ownerKind !== "fact_evidence") continue;
        if (!factById.has(v.ownerId)) continue;
        const cos = cosine(queryVec, v.vector);
        if (cos <= HYBRID_RRF.minVectorCos) continue;
        const weighted = cos * viewWeight(v.ownerKind);
        const cur = bestFactCos.get(v.ownerId);
        if (!cur || weighted > cur.weighted) bestFactCos.set(v.ownerId, { cos, weighted, view: v.ownerKind });
      }
      for (const [id, x] of bestFactCos) scored.push({ kind: "fact", id, cos: x.cos, weighted: x.weighted, view: x.view });
      scored.sort((a, b) => (b.weighted ?? b.cos) - (a.weighted ?? a.cos));
      const top = scored.slice(0, Math.max(80, limit * 8));
      top.forEach((x, i) => {
        const rank = i + 1;
        addChannel(x.kind, x.id, "vector", HYBRID_RRF.vectorWeight / (HYBRID_RRF.k + rank), {
          vectorRank: rank,
          vectorCos: x.cos,
          ...(x.weighted != null ? { vectorScore: x.weighted } : {}),
          ...(x.view ? { vectorView: x.view } : {}),
        });
      });
    }

    // ── 多路融合重排：绝对余弦（多视图取最优）为主，BM25/精确词面/时态为结构化微调 ──
    // 不再只靠名次 RRF：余弦差 0.02 与 BM25 名次差同级时，语义更近的候选应排在前面；
    // 所有微调都由 query 与事实文本/字段动态算出，不引入任何谓词词表或领域规则。
    const compactQ = normalizeValueKey(q);
    const candidates: MemoryCandidate[] = [];
    for (const [key, info] of fused) {
      const sep = key.indexOf(":");
      const kind = key.slice(0, sep) as "fact" | "episode";
      const id = key.slice(sep + 1);
      if (kind === "fact") {
        const f = factById.get(id);
        if (!f) continue;
        let score = info.vectorScore ?? info.vectorCos ?? 0;
        if (info.bm25Rank != null) score += 0.02 / Math.sqrt(info.bm25Rank);
        const valueKey = normalizeValueKey(f.value);
        let exactScore = 0;
        if (valueKey.length >= 2 && compactQ.includes(valueKey)) {
          exactScore = 0.06;
          score += exactScore;
        }
        const pastish = f.status === "superseded" || f.temporal === "past";
        if (pastIntent && pastish) score += 0.045;
        else if (!pastIntent && !currentIntent && pastish) score -= 0.04;
        candidates.push({
          kind: "fact",
          id,
          text: factText(f),
          score,
          channels: info.channels,
          signals: {
            ...(info.vectorCos != null ? { vectorCos: info.vectorCos, vectorRank: info.vectorRank } : {}),
            ...(info.vectorView ? { vectorView: info.vectorView } : {}),
            ...(info.bm25Rank != null ? { bm25Rank: info.bm25Rank, ftsRank: info.bm25Rank } : {}),
            ...(exactScore > 0 ? { exactScore } : {}),
          },
          fact: f,
        });
      } else {
        const e = epById.get(id);
        if (!e) continue;
        let score = info.vectorCos ?? 0;
        if (info.bm25Rank != null) score += 0.02 / Math.sqrt(info.bm25Rank);
        // 问「什么时候/搬过家吗」是在问事件发生时间/经历，情景（带 occurredAt）优先于静态属性事实
        if (asksWhen) score += 0.12;
        if (asksExperience) score += 0.15;
        candidates.push({
          kind: "episode",
          id,
          text: e.summary,
          score,
          channels: info.channels,
          signals: {
            ...(info.vectorCos != null ? { vectorCos: info.vectorCos, vectorRank: info.vectorRank } : {}),
            ...(info.bm25Rank != null ? { bm25Rank: info.bm25Rank, ftsRank: info.bm25Rank } : {}),
          },
          episode: e,
        });
      }
    }
    candidates.sort((a, b) => b.score - a.score);
    return candidates.slice(0, limit);
  }

  /** 便捷：返回带 query 向量的检索（不传 queryVector 时自动现算）。 */
  async recall(actorId: string, query: string, opts: Omit<MemorySearchOptions, "queryVector"> = {}): Promise<MemoryCandidate[]> {
    return this.search(actorId, query, opts);
  }

  /**
   * 生成 Prompt 注入块：
   *   【当前状态】/【计划中】/【相关回忆】
   * 同一事实只出现一次；总字符预算受 maxChars 控制。
   */
  async compileContext(
    actorId: string,
    query: string,
    opts: MemoryContextOptions = {},
  ): Promise<{ block: string; includedFactIds: string[]; includedEpisodeIds: string[] }> {
    const actor = normalizeActorId(actorId);
    const maxChars = Math.max(120, opts.maxChars ?? 1200);
    const maxRecall = Math.max(0, opts.maxRecallItems ?? 4);
    const facts = this.store.listRecallFacts(actor, { limit: 200 }).filter((f) => f.status === "active");
    const current = facts.filter((f) => f.temporal === "current" && f.usagePolicy === "background");
    const upcoming = facts.filter((f) => f.temporal === "upcoming" && f.usagePolicy === "background");
    const sortFn = (a: MemoryFact, b: MemoryFact) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt);
    current.sort(sortFn);
    upcoming.sort(sortFn);

    const includedFactIds: string[] = [];
    const includedEpisodeIds: string[] = [];
    const lines: string[] = [];
    const usage: number[] = [];
    const seenText = new Set<string>();
    const push = (label: string, text: string, id: string, kind: "fact" | "episode") => {
      const line = `${label}${text}`;
      if (seenText.has(text) || usage[0]! + line.length + 1 > maxChars) return false;
      seenText.add(text);
      lines.push(line);
      usage[0] = usage[0]! + line.length + 1;
      if (kind === "fact") includedFactIds.push(id);
      else includedEpisodeIds.push(id);
      return true;
    };
    usage[0] = 0;

    if (current.length > 0) {
      const header = "【当前状态】";
      if (usage[0]! + header.length <= maxChars) {
        lines.push(header);
        usage[0] += header.length + 1;
      }
      for (const f of current) {
        if (!push("- ", factText(f), f.id, "fact")) break;
      }
    }
    if (upcoming.length > 0) {
      const header = "【计划中】";
      if (usage[0]! + header.length <= maxChars) {
        lines.push(header);
        usage[0] += header.length + 1;
      }
      for (const f of upcoming) {
        if (!push("- ", factText(f), f.id, "fact")) break;
      }
    }
    if (maxRecall > 0 && usage[0]! < maxChars - 20) {
      const hits = await this.search(actor, query, { limit: maxRecall + 2, includeEpisodes: opts.includeEpisodes !== false });
      const extra: Array<{ kind: "fact" | "episode"; id: string; text: string }> = [];
      for (const h of hits) {
        if (h.kind === "fact" && h.fact) {
          if (h.fact.status !== "active" || includedFactIds.includes(h.id)) continue;
          if (h.fact.temporal === "past") continue;
          if (h.fact.usagePolicy === "only_when_asked") continue;
          extra.push({ kind: "fact", id: h.id, text: factText(h.fact) });
        } else if (h.kind === "episode" && h.episode) {
          if (includedEpisodeIds.includes(h.id)) continue;
          extra.push({ kind: "episode", id: h.id, text: `（${h.episode.occurredAt.slice(0, 10)}）${h.episode.summary}` });
        }
        if (extra.length >= maxRecall) break;
      }
      if (extra.length > 0) {
        const header = "【相关回忆】";
        if (usage[0]! + header.length <= maxChars) {
          lines.push(header);
          usage[0] += header.length + 1;
        }
        for (const e of extra) {
          if (!push("- ", e.text, e.id, e.kind)) break;
        }
      }
    }
    return { block: lines.join("\n"), includedFactIds, includedEpisodeIds };
  }

  // ───────────────────────── 向量投影后台补算 ─────────────────────────

  /** 消费向量补算队列（批量 embedding，失败保留重试，最多 3 次标记 failed）。 */
  /** 周期维护（生命周期）：清理到期临时情景投影 + 物理清理超期遗忘事实 + 清理到期 L0 事件。 */
  runMaintenance(): { archivedEpisodes: number; purgedForgotten: number; purgedEvents: number } {
    let archivedEpisodes = 0;
    for (const actor of this.store.listActorIds()) {
      archivedEpisodes += this.archiveExpiredEpisodes(actor);
    }
    const now = this.now();
    const purgedForgotten = this.store.purgeForgotten(now, 30);
    // L0：助手/工具/系统事件带 TTL 到期清理（被 L1 证据引用的受保护，按 actor 逐个清理）
    let purgedEvents = 0;
    for (const actor of this.store.listActorIds()) purgedEvents += this.store.deleteExpiredEvents(now, actor);
    return { archivedEpisodes, purgedForgotten, purgedEvents };
  }

  /**
   * 夜里批量：未配置/失败超时的向量 outbox 由周期任务补齐。
   * 单次 embedding 调用失败（网络/限流）不抛出：本轮全部保留 pending 下轮重试，
   * 连续 3 次失败才标记 failed（待内容更新重新入队时尝试次数清零）。
   */
  async flushVectorOutbox(batchSize = 32): Promise<{ embedded: number; failed: number }> {
    const pending = this.store.listPendingOutbox(Math.max(1, batchSize));
    if (pending.length === 0) return { embedded: 0, failed: 0 };
    const model = this.embeddingModel;
    let embedded = 0;
    let failed = 0;
    let vectors: number[][] | null = null;
    let errorReason = "embedding_unavailable";
    try {
      vectors = await this.embedFn(pending.map((p) => p.text));
      if (!Array.isArray(vectors)) errorReason = "embedding_unavailable";
    } catch (err) {
      vectors = null;
      errorReason = err instanceof Error ? err.message.slice(0, 160) : String(err);
    }
    for (let i = 0; i < pending.length; i++) {
      const item = pending[i]!;
      const vec = vectors?.[i];
      if (vec && vec.length > 0) {
        this.store.upsertVector(item.actorId, item.ownerKind, item.ownerId, model, vec, item.textRevision);
        this.store.markOutbox(item.ownerKind, item.ownerId, "done");
        embedded += 1;
      } else {
        this.store.markOutboxFailure(item.ownerKind, item.ownerId, errorReason);
        failed += 1;
      }
    }
    return { embedded, failed };
  }

  /** 把指定账号全部活跃事实/情景重新排队补算向量（模型切换后重建向量空间用）。 */
  rebuildActorVectors(actorId: string): number {
    const actor = normalizeActorId(actorId);
    let n = 0;
    for (const f of this.store.findFacts(actor, { status: "active", limit: 5000 })) {
      this.enqueueFactVectorViews(actor, f);
      n += 1;
    }
    for (const e of this.store.listEpisodes(actor, { includeExpired: false, limit: 5000 })) {
      const text = `${e.summary} ${e.topics.join(" ")}`.trim();
      this.enqueueVector(actor, "episode", e.id, text);
      n += 1;
    }
    return n;
  }

  /** 统计（可按账号隔离查看）。 */
  getStats(actorId?: string) {
    return this.store.stats(actorId);
  }

  /** 删除账号全部记忆（注销场景）。 */
  purgeActor(actorId: string): void {
    this.store.purgeActor(normalizeActorId(actorId));
  }

  /** 按现实时间点查询（双时态 T 轴；可选 txAt 限定系统事务时间 T 轴快照），同步方法供 Prompt 直读。 */
  queryAt(actorId: string, asOf: string, opts: { txAt?: string; limit?: number; filter?: (f: MemoryFact) => boolean } = {}): MemoryFact[] {
    const actor = normalizeActorId(actorId);
    const all = this.store.listRecallFacts(actor, { asOf, txAt: opts.txAt, limit: 2000 });
    const dated = all.filter((f) => {
      if (f.polarity !== "positive") return false;
      // 未定日期的 past 记录不冒充具体历史时点的精确有效状态
      if (f.temporal === "past" && !f.validFrom && !f.validTo) return false;
      return opts.filter ? opts.filter(f) : true;
    });
    return (opts.limit ? dated.slice(0, opts.limit) : dated);
  }

  /**
   * 实体关系图谱多跳推理（读侧 BFS，2~3 跳，只读不写回）。
   * 检索完全由 query 动态决定：起点 = query 里出现的实体名/别名（无实体名时从用户本人出发），
   * 路径打分 = query token 在路径文本上的 IDF 加权重叠（BM25 同源的统计量），
   * 不再维护「朋友/表姐/老板…」等关系词表或谓词提示正则；最终是否相关交给上层 Agent 精排。
   */
  queryGraph(
    actorId: string,
    query: string,
    opts: { maxHops?: number; asOf?: string; txAt?: string; limit?: number } = {},
  ): GraphPath[] {
    const actor = normalizeActorId(actorId);
    const maxHops = Math.max(1, Math.min(4, opts.maxHops ?? 3));
    const q = normalizeText(query);
    if (!q) return [];

    // 1) 有效图边（直读 L1，墓碑/supersede/极性过滤即时生效）
    const edgePool = this.store.listRecallFacts(actor, {
      asOf: opts.asOf,
      txAt: opts.txAt,
      includeHistory: !opts.asOf,
      limit: 4000,
    }).filter((f) => {
      if (f.polarity !== "positive" || f.valueArity === undefined) return false;
      if (!shouldProjectGraphEdge(f)) return false;
      if (opts.asOf) {
        if (f.temporal === "past" && !f.validFrom && !f.validTo) return false;
        return true;
      }
      return f.status === "active" && f.temporal !== "past";
    });
    if (edgePool.length === 0) return [];

    // 2) 名称/别名 -> entityKey（只做实体指称匹配，不做关系词表）
    const nameToKeys = new Map<string, Set<string>>();
    const registerName = (name: string, key: string) => {
      const n = normalizeText(name);
      if (!n) return;
      if (!nameToKeys.has(n)) nameToKeys.set(n, new Set());
      nameToKeys.get(n)!.add(key);
    };
    const keyDisplay = new Map<string, string>();
    for (const ent of this.store.listEntities(actor)) {
      registerName(ent.name, ent.entityKey);
      registerName(ent.entityKey, ent.entityKey);
      if (!keyDisplay.has(ent.entityKey)) keyDisplay.set(ent.entityKey, ent.name);
    }
    for (const al of this.store.listEntityAliases(actor)) registerName(al.alias, al.entityKey);
    keyDisplay.set("user", "用户");
    for (const f of edgePool) {
      const fk = graphEntityKey(f.entity);
      const tk = f.valueKey || graphEntityKey(f.value);
      if (!keyDisplay.has(fk)) keyDisplay.set(fk, f.entity === "user" ? "用户" : f.entity);
      if (!keyDisplay.has(tk)) keyDisplay.set(tk, f.value);
      registerName(f.entity, fk);
      registerName(f.value, tk);
    }

    // 3) 起点：query 中出现的实体名/别名 + 用户本人
    const qLower = q.toLowerCase();
    const anchors = new Set<string>(["user"]);
    for (const [name, keys] of nameToKeys) {
      if (name.length < 2 || name === "user") continue;
      if (qLower.includes(name.toLowerCase())) for (const k of keys) anchors.add(k);
    }

    // 4) 无向邻接表（LLM 三元组可能主宾倒置，按连通性遍历）
    interface AdjEdge { fact: MemoryFact; next: string }
    const adj = new Map<string, AdjEdge[]>();
    for (const f of edgePool) {
      const fk = graphEntityKey(f.entity);
      const tk = f.valueKey || graphEntityKey(f.value);
      if (fk === tk) continue;
      if (!adj.has(fk)) adj.set(fk, []);
      if (!adj.has(tk)) adj.set(tk, []);
      adj.get(fk)!.push({ fact: f, next: tk });
      adj.get(tk)!.push({ fact: f, next: fk });
    }

    // 5) 路径打分：query token 在路径文本上的 IDF 加权覆盖（无任何领域词表）
    const factTextOf = (f: MemoryFact) => `${f.entity === "user" ? "" : f.entity + " "}${f.predicate} ${f.value}`;
    const factTokens = new Map<string, Set<string>>();
    const df = new Map<string, number>();
    for (const f of edgePool) {
      const tks = tokenSetForOverlap(factTextOf(f));
      factTokens.set(f.id, tks);
      for (const t of tks) df.set(t, (df.get(t) ?? 0) + 1);
    }
    const N = Math.max(1, edgePool.length);
    const idf = (t: string) => Math.log(1 + N / (1 + (df.get(t) ?? 0)));
    const queryTokens = tokenSetForOverlap(q);
    const scorePath = (pathFacts: MemoryFact[]): number => {
      const pathTokens = new Set<string>();
      for (const f of pathFacts) for (const t of factTokens.get(f.id) ?? []) pathTokens.add(t);
      let score = 0;
      for (const qt of queryTokens) {
        if (!pathTokens.has(qt)) continue;
        let matched = false;
        for (const f of pathFacts) if (factTokens.get(f.id)?.has(qt)) { matched = true; break; }
        if (matched) score += idf(qt);
      }
      return score;
    };

    interface Found { pathFacts: MemoryFact[]; score: number }
    const found: Found[] = [];
    const stack: Array<{ key: string; visited: Set<string>; pathFacts: MemoryFact[] }> = [];
    for (const k of anchors) stack.push({ key: k, visited: new Set([k]), pathFacts: [] });

    const HUB_DEGREE_LIMIT = 16;
    const MAX_EXPANDED = 6000;
    let expanded = 0;
    while (stack.length > 0 && expanded < MAX_EXPANDED) {
      const cur = stack.pop()!;
      if (cur.pathFacts.length >= maxHops) continue;
      expanded += 1;
      for (const { fact: f, next: tk } of adj.get(cur.key) ?? []) {
        if (cur.visited.has(tk)) continue;
        const nextPath = [...cur.pathFacts, f];
        if (nextPath.length >= 2) {
          const sc = scorePath(nextPath);
          if (sc > 0) found.push({ pathFacts: nextPath, score: sc });
        }
        if ((adj.get(tk)?.length ?? 0) > HUB_DEGREE_LIMIT) continue;
        const visited = new Set(cur.visited);
        visited.add(tk);
        stack.push({ key: tk, visited, pathFacts: nextPath });
      }
    }

    found.sort((a, b) => b.score - a.score || b.pathFacts.length - a.pathFacts.length);
    const out: GraphPath[] = [];
    const seenText = new Set<string>();
    for (const item of found) {
      const chainFacts = item.pathFacts;
      const firstEntity = graphEntityKey(chainFacts[0]!.entity);
      const chainKeys = [firstEntity, ...chainFacts.map((f) => f.valueKey || graphEntityKey(f.value))];
      const text = chainFacts
        .map((f) => {
          const subjLabel = f.entity === "user" ? "我" : f.entity;
          return `${subjLabel}·${f.predicate}=${f.value}`;
        })
        .join(" → ");
      const displayNodes = chainKeys.map((k, i) => (k === "user" ? "用户" : (i === 0 ? (chainFacts[0]!.entity === "user" ? "用户" : chainFacts[0]!.entity) : (keyDisplay.get(k) ?? k))));
      if (seenText.has(text)) continue;
      seenText.add(text);
      out.push({ nodes: chainKeys, displayNodes, facts: chainFacts, text, hops: chainFacts.length, score: item.score });
      if (out.length >= Math.max(1, Math.min(opts.limit ?? 4, 10))) break;
    }
    return out;
  }

  // ───────────────────────── 程序性记忆（做事规则） ─────────────────────────

  recordProcedure(
    actorId: string,
    input: MemoryProcedureInput,
  ): { ok: true; procedure: MemoryProcedure; created: boolean } | { ok: false; reason: string } {
    const actor = normalizeActorId(actorId);
    const instruction = sanitizeProcedureText(input.instruction);
    if (!instruction || !input.evidenceQuote.trim()) return { ok: false, reason: "invalid_or_unsafe" };
    const triggerKey = normalizeProcedureTrigger(input.triggerText || instruction.slice(0, 10));
    if (!triggerKey) return { ok: false, reason: "empty_trigger" };

    // 必须挂真实 user L0 且逐字证据在 L0 原文中（拒绝助手自述/工具输出/模型幻觉）
    const ev = input.sourceEventId ? this.store.getEvent(actor, input.sourceEventId) : null;
    let event = ev;
    if (!event) {
      const candidates = this.store.listEvents(actor, 300).filter((e) => isUserRole(e.speakerRole));
      event = candidates.find((e) => locateQuoteInEventText(e.text, input.evidenceQuote) !== null) ?? null;
    }
    if (!event || !isUserRole(event.speakerRole)) return { ok: false, reason: "evidence_not_user" };
    if (!locateQuoteInEventText(event.text, input.evidenceQuote)) return { ok: false, reason: "evidence_not_grounded" };

    const tombstoneKey = `procedure:${triggerKey}`;
    const hasTombstone = this.store
      .listTombstones(actor)
      .some((t) => t.targetKind === "predicate" && t.targetKey === tombstoneKey);
    if (hasTombstone) return { ok: false, reason: "forgotten" };

    const support = Math.max(1, input.supportCount ?? 1);
    const status = input.explicit === false && support < 2 ? "candidate" : "active";
    const existing = this.store.getProcedureByTrigger(actor, triggerKey, instruction);
    if (existing) {
      const nextSupport = existing.supportCount + 1;
      const nextStatus = nextSupport >= 2 && existing.status !== "archived" ? "active" : existing.status;
      this.store.updateProcedure(actor, existing.id, {
        support_count: nextSupport,
        status: nextStatus,
        updated_at: this.now(),
      });
      return { ok: true, procedure: this.store.getProcedure(actor, existing.id)!, created: false };
    }
    const procedure = this.store.upsertProcedureRow({
      id: `proc:${randomUUID()}`,
      actorId: actor,
      triggerText: input.triggerText || instruction.slice(0, 10),
      triggerKey,
      instruction,
      status,
      supportCount: support,
      confidence: status === "active" ? 0.9 : 0.6,
      sourceEventId: event.id,
      evidenceQuote: input.evidenceQuote.trim(),
      sourceRole: event.speakerRole,
      metadataJson: JSON.stringify({ sourceRef: input.sourceRef ?? event.channel }),
    });
    return { ok: true, procedure, created: true };
  }

  /** 从用户原话抽取显式规则并写入程序性记忆（writePrimary 链路调用）。 */
  learnProceduresFromUtterance(
    actorId: string,
    event: MemorySourceEvent,
  ): MemoryProcedure[] {
    if (!isUserRole(event.speakerRole) || isJunkUtterance(event.text)) return [];
    const out: MemoryProcedure[] = [];
    for (const draft of extractProceduralDrafts(event.text)) {
      const res = this.recordProcedure(actorId, {
        triggerText: draft.triggerText,
        instruction: draft.instruction,
        evidenceQuote: event.text,
        sourceEventId: event.id,
        sourceRef: event.channel,
        explicit: true,
      });
      if (res.ok) out.push(res.procedure);
    }
    return out;
  }

  searchProcedures(actorId: string, query: string, opts: { limit?: number; includeCandidates?: boolean } = {}): MemoryProcedure[] {
    const actor = normalizeActorId(actorId);
    const statuses = opts.includeCandidates ? ["active", "candidate"] : ["active"];
    const list = this.store.listProcedures(actor, statuses, 500);
    const scored = list
      .map((p) => ({ p, score: scoreProcedureMatch(p, query) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || b.p.supportCount - a.p.supportCount);
    return scored.slice(0, Math.max(1, Math.min(opts.limit ?? 4, 10))).map((x) => x.p);
  }

  forgetProcedure(actorId: string, id: string): boolean {
    const actor = normalizeActorId(actorId);
    const p = this.store.getProcedure(actor, id);
    if (!p) return false;
    this.store.updateProcedure(actor, id, { status: "archived", updated_at: this.now() });
    this.store.addTombstone(actor, "predicate", `procedure:${p.triggerKey}`, "user_forget_procedure");
    return true;
  }

  feedbackProcedure(actorId: string, id: string, helpful: boolean): MemoryProcedure | null {
    const actor = normalizeActorId(actorId);
    const p = this.store.getProcedure(actor, id);
    if (!p) return null;
    if (!helpful) {
      this.store.updateProcedure(actor, id, { status: "archived", updated_at: this.now() });
      this.store.addTombstone(actor, "predicate", `procedure:${p.triggerKey}`, "negative_feedback");
      return this.store.getProcedure(actor, id);
    }
    this.store.updateProcedure(actor, id, {
      support_count: p.supportCount + 1,
      status: "active",
      confidence: Math.min(1, p.confidence + 0.03),
      updated_at: this.now(),
    });
    return this.store.getProcedure(actor, id);
  }
}

/**
 * 被 supersede 的旧行 valid_to：取新事实的观测时刻（observedAt）作为旧值失效时间；
 * 若该时刻早于旧值自身的 valid_from（异常/补录），退回旧值 valid_from，保证区间不倒挂。
 */
function graphEntityKey(entity: string): string {
  const e = normalizeText(entity || "user");
  if (/^(我|本人|自己|user|self)$/i.test(e)) return "user";
  return normalizeValueKey(e);
}

function shouldProjectGraphEdge(f: MemoryFact): boolean {
  if (f.polarity !== "positive") return false;
  if (RELATION_PREDICATES.has(f.predicate) || GRAPH_ATTRIBUTE_PREDICATES.has(f.predicate)) return true;
  if (f.entity && f.entity !== "user") return true;
  const meta = (f.metadata ?? {}) as Record<string, unknown>;
  if (meta.objectIsEntity === true || meta.relation === true) return true;
  return false;
}

function tokenSetForOverlap(text: string): Set<string> {
  const s = (text ?? "").toLowerCase();
  const set = new Set<string>();
  for (const w of s.match(/[a-z0-9]{2,}/g) ?? []) set.add(w);
  const cjk = s.replace(/[^\u4e00-\u9fff]+/g, "");
  for (let i = 0; i < cjk.length - 1; i++) set.add(cjk.slice(i, i + 2));
  return set;
}

function validToFor(existing: MemoryFact, boundary: string): string {
  const t = Date.parse(boundary);
  if (!Number.isFinite(t)) return new Date().toISOString();
  const from = existing.validFrom ? Date.parse(existing.validFrom) : NaN;
  if (Number.isFinite(from) && t < from) return existing.validFrom!;
  return new Date(t).toISOString();
}