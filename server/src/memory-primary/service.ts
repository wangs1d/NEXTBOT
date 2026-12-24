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
 *   5. 读侧先精确寻址（单值/时态/predicate），再 FTS + 向量 RRF 融合；投影候选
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
  "朋友", "常去地点", "常用工具", "编程语言",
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

export function isNegativeQuery(query: string): boolean {
  return /不喜欢|不吃|不喝|不爱|讨厌|忌口|过敏|禁忌|忌讳|反感/.test(query);
}

export function isPastQuery(query: string): boolean {
  return /以前|曾经|之前|原来|过去|从前|小时候|当年|当时|去年|前年|上个月|上月|先前|早年|那时候|曾住|住过/.test(query);
}

export function isUpcomingQuery(query: string): boolean {
  return /计划|打算|准备|要去|将去|即将|下一步|过几天|下个月|明年|接下来|未来|目标/.test(query);
}

export function isCurrentQuery(query: string): boolean {
  return /现在|目前|当前|如今|现居|现阶段|眼下/.test(query);
}

/**
 * 情景回忆问法（「什么时候/第一次/国庆去哪儿了/今天买了什么」）：
 * 命中时检索偏向长期/临时情景，而不是把事件问句当事实槽位来答。
 * 计划类（upcoming）、as-of、现况类问句不算情景问法。
 */
export function isEpisodicQuery(query: string): boolean {
  if (isUpcomingQuery(query) || isCurrentQuery(query) || parseAsOf(query)) return false;
  // 状态/婚姻/持有类是非问句问的是事实槽位（已婚/未婚/养了猫），不是事件回忆
  if (/结婚|婚姻|离婚|离异|单身|有孩子|养了(?:什么|哪)/.test(query)) return false;
  if (/什么时候|哪天|哪一天|哪次|那次|第一次|那天|当时|昨天|前天|今天|前几天|上周|上个月|去年|国庆|春节/.test(query)) return true;
  if (/搬过|去过|参加过|做过|干过|吃过|玩过/.test(query)) return true;
  if (/了[吗呢]$/.test(query)) return true;
  if (/什么了$/.test(query)) return true;
  return /(?:去了?|买了|吃了|做了|干了|带了|看了|逛了)(?:什么|哪些|哪里|哪儿|啥)/.test(query);
}

/**
 * 自然语言问法 → 谓词精确寻址提示（纯词表，不调 LLM）。
 * 精确寻址优先于向量：问「我住哪 / 我叫什么」时直接 SQL 命中对应谓词，
 * 避免只靠向量相似度把"以前住杭州"和"现在住兴义"混在一起。
 */
const QUERY_PREDICATE_HINTS: Array<{ re: RegExp; predicates: string[] }> = [
  { re: /住在?哪?|住址|现居|住的|家在|老家|家乡|籍贯|哪个城市/, predicates: ["居住地", "现居地", "所在城市", "家乡", "老家", "籍贯"] },
  { re: /叫什么|名字|姓名|称呼|怎么称呼/, predicates: ["姓名", "称呼"] },
  { re: /多大|几岁|年龄|岁数/, predicates: ["年龄"] },
  { re: /生日|出生/, predicates: ["生日"] },
  { re: /工作|职业|职位|干什么|做什么的|靠什么吃饭|谋生/, predicates: ["职业", "职位"] },
  { re: /公司|单位|上班|工作地|在哪工作/, predicates: ["公司", "工作地"] },
  { re: /学历|毕业|大学|学校|专业|文凭/, predicates: ["学历", "毕业院校", "专业", "毕业学校"] },
  { re: /吃什么|爱吃|喜欢吃|口味|饮食|喝什么|饮品|咖啡|奶茶|饮料/, predicates: ["喜欢", "不喜欢", "饮食偏好", "饮品偏好", "饮食口味", "饮食禁忌"] },
  { re: /忌口|过敏|不能吃|不能喝|不吃|不喝|讨厌吃/, predicates: ["不喜欢", "忌口", "过敏", "饮食禁忌", "饮食偏好"] },
  { re: /爱好|兴趣|喜欢干|平时喜欢|喜欢做|喜欢什么/, predicates: ["爱好", "兴趣", "喜欢"] },
  { re: /运动|锻炼|健身|跑步/, predicates: ["运动", "喜欢", "爱好"] },
  { re: /宠物|猫|狗|养的|养了|小动物/, predicates: ["宠物"] },
  { re: /老婆|妻子|爱人|媳妇|老公|丈夫|伴侣/, predicates: ["妻子", "丈夫", "配偶", "伴侣"] },
  { re: /女儿|儿子|孩子|子女|小孩/, predicates: ["女儿", "儿子", "子女"] },
  { re: /技术栈|会什么技术|写什么代码|编程语言|用什么语言|技术/, predicates: ["技术栈", "编程语言", "技能"] },
  { re: /作息|几点睡|睡眠|熬夜|休息日/, predicates: ["作息", "睡眠习惯", "休息日"] },
  { re: /计划|打算|目标|准备去|要去|将要|将来|未来|接下来|下一步/, predicates: ["计划", "目标"] },
  { re: /老家|家乡|哪里人|哪儿人/, predicates: ["家乡", "籍贯", "老家"] },
];

export function inferPredicateHints(query: string): string[] {
  const out = new Set<string>();
  for (const h of QUERY_PREDICATE_HINTS) {
    if (h.re.test(query)) for (const p of h.predicates) out.add(p);
  }
  return [...out];
}

/** 关系词精确指向：问「我女儿叫什么」时优先「女儿」谓词而不是「姓名」。 */
export function inferRelationFocus(query: string): string | null {
  const m = query.match(/女儿|儿子|妻子|老婆|丈夫|老公|配偶|伴侣|宠物|父亲|母亲/);
  if (!m) return null;
  return m[0] === "老婆" ? "妻子" : m[0] === "老公" ? "丈夫" : m[0] === "爱人" ? "配偶" : m[0];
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
  if (/\blast year\b/i.test(query)) {
    return new Date(Date.UTC(now.getUTCFullYear() - 1, 5, 15)).toISOString();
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
    fact.temporal === "past" ? "（以前）" : fact.temporal === "upcoming" ? "（计划）" : "";
  const neg = fact.polarity === "negative" && !NEGATIVE_PREDICATE_RE.test(fact.predicate) ? "（否定）" : "";
  const entity = fact.entity && fact.entity !== "user" ? `${fact.entity}·` : "";
  return `${prefix}${entity}${fact.predicate}${neg}：${fact.value}`;
}

function factSearchText(fact: MemoryFact): string {
  const neg = fact.polarity === "negative" ? " 不喜欢 否定 忌口 禁忌 " : " ";
  const ent = fact.entity && fact.entity !== "user" ? ` ${fact.entity} ` : "";
  return `${ent}${fact.predicate}：${fact.value}${neg}${fact.category ?? ""}`;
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

/** 证据引文必须真的包含所声称的值（支持去掉标点后包含，或逗号/顿号分隔的多部分值全部出现）。 */
function quoteContainsValue(quote: string, value: string): boolean {
  const compact = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const cq = compact(quote);
  const cv = compact(value);
  if (cv && cq.includes(cv)) return true;
  const parts = String(value).split(/[、，,。；;（）()\/\s|·]+/).map((p) => compact(p)).filter((p) => p.length >= 2);
  return parts.length >= 2 && parts.every((p) => cq.includes(p));
}

export class MemoryPrimaryService {
  readonly store: MemoryPrimaryStore;
  private readonly embedFn: EmbedFn;
  private readonly now: () => string;

  private readonly queryVecCache = new Map<string, number[]>();

  constructor(store: MemoryPrimaryStore, opts: { embed?: EmbedFn; now?: () => string } = {}) {
    this.store = store;
    this.embedFn = opts.embed ?? defaultEmbedFn;
    this.now = opts.now ?? (() => new Date().toISOString());
  }

  get embeddingModel(): string {
    return resolveEmbeddingModel();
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
        if (!manual && epistemic === "self_reported" && !quoteContainsValue(located!.quote, value)) {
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
      this.store.upsertFts("fact", id, actor, factSearchText(fact));
      this.enqueueVector(actor, "fact", id, factSearchText(fact));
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

  private enqueueVector(actorId: string, ownerKind: "fact" | "episode", ownerId: string, text: string): void {
    this.store.enqueueVector(actorId, ownerKind, ownerId, text, sha1(text));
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
        this.store.deleteVector("fact", f.id);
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
   * 混合检索：精确寻址（谓词/单值/as-of） + FTS BM25 + 向量余弦 → RRF。
   * 候选先按 actor_id / status / 时态 / 过期 / 使用策略过滤，再做排序。
   */
  async search(actorId: string, query: string, opts: MemorySearchOptions = {}): Promise<MemoryCandidate[]> {
    const actor = normalizeActorId(actorId);
    const q = normalizeText(query);
    const limit = Math.max(1, Math.min(50, opts.limit ?? 8));
    const now = this.now();
    const asOf = opts.asOf ?? parseAsOf(q, Date.parse(now)) ?? undefined;
    const pastQ = isPastQuery(q);
    const upcomingQ = isUpcomingQuery(q);
    const currentQ = isCurrentQuery(q);
    const negQ = isNegativeQuery(q);
    const includeHistory = opts.includeHistory === true || pastQ || Boolean(asOf);

    // ── 事实池（SQL 层已按 actor 过滤；asOf 走双时态区间，txAt 单独指定时加事务时间约束） ──
    let facts = this.store.listRecallFacts(actor, { asOf, txAt: opts.txAt, includeHistory, limit: 2000 });

    // 使用策略：only_when_asked 仅在 query 命中该谓词/值时放行
    if (!opts.includeAsked) {
      facts = facts.filter((f) => {
        if (f.usagePolicy !== "only_when_asked") return true;
        const hay = `${f.predicate}${f.value}`;
        return charBigrams(q).some((bg) => hay.includes(bg));
      });
    }

    // 时态过滤
    if (!asOf) {
      if (pastQ && !currentQ) {
        facts = facts.filter((f) => f.temporal === "past" || f.status === "superseded");
      } else if (upcomingQ) {
        facts = facts.filter((f) => f.temporal === "upcoming");
      } else if (currentQ) {
        facts = facts.filter((f) => f.temporal === "current" && f.status === "active");
      } else if (!opts.includeHistory) {
        // 默认（当前态问句）：只把当前 active 的 current/upcoming 事实放进候选；
        // 历史值（temporal=past 或 superseded）只在「以前/as-of/显式 includeHistory」时出现，避免旧城市/旧公司竞争当前答案。
        facts = facts.filter((f) => f.status === "active" && f.temporal !== "past");
      }
    }
    // 若问题含否定（不吃/过敏/忌口）→ 优先 negative 极性
    if (negQ) {
      const neg = facts.filter((f) => f.polarity === "negative");
      if (neg.length > 0) facts = neg;
    }

    // 精确 predicate 命中（直接问“生日/职业…”，含自然语言问法→谓词提示）
    const hintPredicates = new Set(inferPredicateHints(q));
    const relationFocus = inferRelationFocus(q);
    const exactPredicateHits = new Set<string>();
    for (const f of facts) {
      if (q.includes(f.predicate) || hintPredicates.has(f.predicate)) exactPredicateHits.add(f.id);
      if (relationFocus && f.predicate === relationFocus) exactPredicateHits.add(f.id);
    }
    const episodicQ = opts.includeEpisodes !== false && !opts.predicate && isEpisodicQuery(q);

    // ── 查询向量 ──
    let queryVec: number[] | null = opts.queryVector ?? null;
    const cacheKey = `${this.embeddingModel}::${q}`;
    if (!queryVec && !opts.disableEmbedding && q) {
      const cached = this.queryVecCache.get(cacheKey);
      if (cached) {
        queryVec = cached;
      } else {
        try {
          const embedded = await this.embedFn([q]);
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

    // ── 通道路由 ──
    // 注意：exact / fts / vector 必须处在同一分值量纲（RRF 约 0.005~0.025），
    // 否则 1.6*s 的精确通道会把向量语义通道完全淹没（换说法类查询只剩字面重叠在排序）。
    const qTokens = tokenSetForOverlap(q);
    const exactScores = new Map<string, number>();
    for (const f of facts) {
      const hay = `${f.entity !== "user" ? f.entity : ""}${f.predicate}${f.value}${f.category ?? ""}`.toLowerCase();
      const factTokens = tokenSetForOverlap(hay);
      let overlap = 0;
      for (const tk of qTokens) if (factTokens.has(tk)) overlap += 1;
      const ratio = qTokens.size > 0 ? overlap / qTokens.size : 0;
      let score = 0.06 * ratio;
      if (q.includes(f.predicate)) score += 0.05; // 查询里直接出现谓词名
      if (hintPredicates.has(f.predicate)) score += 0.025; // 自然语言问法命中谓词提示
      if (relationFocus && f.predicate === relationFocus) score += 0.06;
      if (f.pinned) score += 0.002;
      if (f.status === "active" && f.temporal === "current") score += 0.001;
      if (score > 0) exactScores.set(f.id, score);
    }

    const ftsRanks = new Map<string, number>();
    for (const hit of this.store.searchFts(actor, q, "fact", 40)) {
      ftsRanks.set(hit.ownerId, ftsRanks.size + 1);
    }

    const vectorScores = new Map<string, number>();
    if (queryVec) {
      const model = this.embeddingModel;
      const vecs = this.store.listVectors(actor, model, "fact");
      const factIds = new Set(facts.map((f) => f.id));
      const list: Array<{ id: string; score: number }> = [];
      for (const v of vecs) {
        if (!factIds.has(v.ownerId)) continue;
        const cos = cosine(queryVec, v.vector);
        if (cos > 0.28) list.push({ id: v.ownerId, score: cos });
      }
      list.sort((a, b) => b.score - a.score);
      list.slice(0, 30).forEach((x, i) => vectorScores.set(x.id, i + 1));
    }

    const factById = new Map(facts.map((f) => [f.id, f]));
    const fused = new Map<string, { score: number; channels: string[] }>();
    const add = (id: string, channel: string, contribution: number) => {
      const cur = fused.get(id) ?? { score: 0, channels: [] };
      cur.score += contribution;
      if (!cur.channels.includes(channel)) cur.channels.push(channel);
      fused.set(id, cur);
    };
    for (const [id, s] of exactScores) add(id, "exact", s);
    for (const [id, rank] of ftsRanks) if (factById.has(id)) add(id, "fts", 1.0 / (60 + rank));
    for (const [id, rank] of vectorScores) if (factById.has(id)) add(id, "vector", 1.6 / (60 + rank));

    // 精确 predicate 命中保底：即使字面重叠少也进入候选
    for (const id of exactPredicateHits) if (!fused.has(id)) add(id, "exact_predicate", 0.02);

    const candidates: MemoryCandidate[] = [];
    for (const [id, info] of fused) {
      const f = factById.get(id);
      if (!f) continue;
      candidates.push({ kind: "fact", id, text: factText(f), score: info.score, channels: info.channels, fact: f });
    }
    candidates.sort((a, b) => b.score - a.score);

    // ── 情景候选（查询层 TTL 强制过滤） ──
    if (opts.includeEpisodes !== false) {
      const episodes = this.store
        .listEpisodes(actor, { now, includeExpired: false, limit: 80 })
        .filter((e) => !asOf || e.occurredAt <= asOf);
      const epById = new Map(episodes.map((e) => [e.id, e]));
      const epScores = new Map<string, { score: number; channels: string[] }>();
      const addEp = (id: string, channel: string, v: number) => {
        if (!epById.has(id)) return;
        const cur = epScores.get(id) ?? { score: 0, channels: [] };
        cur.score += v;
        if (!cur.channels.includes(channel)) cur.channels.push(channel);
        epScores.set(id, cur);
      };
      let epRank = 0;
      for (const hit of this.store.searchFts(actor, q, "episode", 20)) addEp(hit.ownerId, "fts", 1.0 / (60 + ++epRank));
      if (queryVec) {
        const vecs = this.store.listVectors(actor, this.embeddingModel, "episode");
        const scored: Array<{ id: string; cos: number }> = [];
        for (const v of vecs) {
          if (!epById.has(v.ownerId)) continue;
          const cos = cosine(queryVec, v.vector);
          if (cos > 0.34) scored.push({ id: v.ownerId, cos });
        }
        scored.sort((a, b) => b.cos - a.cos);
        scored.slice(0, 10).forEach((x, i) => addEp(x.id, "vector", 1.1 / (60 + i + 1)));
      }
      const epCandidates = [...epScores.entries()]
        .map(([id, info]) => {
          const e = epById.get(id)!;
          // 回忆类问句（「什么时候/第一次/国庆去哪儿了」）给情景通道同量纲加成，确保事件问句由情景作答。
          const boost = episodicQ ? 0.06 : 0;
          return { kind: "episode" as const, id, text: e.summary, score: info.score * 0.85 + boost, channels: info.channels, episode: e };
        })
        .filter((c) => c.score > 0.005);
      // 事实优先：一般查询只插入高分情景；回忆/事件类问句放宽情景门槛，避免摘要细节缺失时情景被事实淹没
      const topFactScore = candidates[0]?.score ?? 0;
      for (const ep of epCandidates) {
        const keep = episodicQ ? ep.score > 0.0035 : (ep.score > 0.012 || ep.score > topFactScore * 0.75);
        if (keep) candidates.push(ep);
      }
      candidates.sort((a, b) => b.score - a.score);
    }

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
          if (h.fact.usagePolicy === "only_when_asked" && !h.channels.includes("exact_predicate")) continue;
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
      const text = factSearchText(f);
      this.enqueueVector(actor, "fact", f.id, text);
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
   * 实体关系图谱多跳推理（读侧 BFS，2~3 跳，绝不把推导路径写回事实库）。
   * 每条边都来自真实 L1 事实（带逐字 user L0 证据），按 validAt/asOf 过滤边有效性。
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

    // 1) 收集有效图边（直读 L1，保证墓碑/supersede/极性过滤即时生效）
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
      return f.status === "active" && f.temporal === "current";
    });
    if (edgePool.length === 0) return [];

    // 2) 名称/别名 -> entityKey 解析（含别名表与实体表，避免硬编码昵称映射）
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
    for (const al of this.store.listEntityAliases(actor)) {
      registerName(al.alias, al.entityKey);
    }
    keyDisplay.set("user", "用户");
    for (const f of edgePool) {
      const fk = graphEntityKey(f.entity);
      const tk = f.valueKey || graphEntityKey(f.value);
      if (!keyDisplay.has(fk)) keyDisplay.set(fk, f.entity === "user" ? "用户" : f.entity);
      if (!keyDisplay.has(tk)) keyDisplay.set(tk, f.value);
      registerName(f.entity, fk);
      registerName(f.value, tk);
    }

    const qLower = q.toLowerCase();
    const nameSeeds = new Set<string>();
    for (const [name, keys] of nameToKeys) {
      if (name.length < 2 || name === "user") continue;
      if (qLower.includes(name.toLowerCase())) for (const k of keys) nameSeeds.add(k);
    }

    // 第一跳关系锚点：「我朋友…/我表姐…/我同事…」把 BFS 起点锚定在关系对象（林晓/苏晴/周凯），
    // 避免从「我」出发遍历无关分支，也避免把「我→朋友」占用多跳预算。
    const relationSeeds = new Map<string, MemoryFact>();
    const seedRelSpecs: Array<{ re: RegExp; match: (pred: string) => boolean }> = [
      { re: /朋友|好友|\bfriend/i, match: (p) => /^(朋友|好友)$/.test(p) || /friend/i.test(p) },
      { re: /表姐|表哥|表妹|表弟|堂姐|堂哥/, match: (p) => /表姐|表哥|表妹|表弟|堂姐|堂哥/.test(p) },
      { re: /同事|同僚|\bcolleague|\bcoworker/i, match: (p) => /^(同事|同僚)$/.test(p) || /colleague|coworker/i.test(p) },
      { re: /老婆|妻子|媳妇|\bwife/i, match: (p) => /^(老婆|妻子|媳妇)$/.test(p) },
      { re: /老公|丈夫|\bhusband/i, match: (p) => /^(老公|丈夫)$/.test(p) },
      { re: /女朋友|\bgirlfriend/i, match: (p) => /女朋友|对象/.test(p) },
      { re: /男朋友|\bboyfriend/i, match: (p) => /男朋友|对象/.test(p) },
      { re: /同学|室友|\bclassmate|\broommate/i, match: (p) => /^(同学|室友)$/.test(p) || /classmate|roommate/i.test(p) },
      { re: /邻居|\bneighbor/i, match: (p) => /^邻居$/.test(p) },
    ];
    for (const spec of seedRelSpecs) {
      if (!spec.re.test(q)) continue;
      for (const f of edgePool) {
        if (graphEntityKey(f.entity) !== "user") continue;
        if (!spec.match(f.predicate) && !(f.value.length >= 2 && f.value.length <= 12 && q.includes(f.value) && spec.re.test(f.predicate))) continue;
        const tk = f.valueKey || graphEntityKey(f.value);
        if (!relationSeeds.has(tk)) relationSeeds.set(tk, f);
      }
    }
    const explicitEntitySeeds = new Set<string>();
    for (const k of nameSeeds) {
      if (!relationSeeds.has(k)) explicitEntitySeeds.add(k);
    }
    const anchors = new Map<string, MemoryFact | undefined>();
    for (const [k, link] of relationSeeds) anchors.set(k, link);
    for (const k of explicitEntitySeeds) {
      if (!anchors.has(k)) anchors.set(k, undefined);
    }
    if (anchors.size === 0 && (/我|自己|本人/.test(q) || nameSeeds.has("user"))) anchors.set("user", undefined);
    if (anchors.size === 0) return [];

    // 3) 无向邻接表：LLM 三元组偶有主宾倒置，检索按图连通性遍历、展示保留原始三元组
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

    const queryTokens = tokenSetForOverlap(q);
    // 仅排除首尾实体锚点名的关系内容词重叠：避免“问 Caroline 的教育背景”仅靠人名重叠命中 Painting/LGBTQ 链
    const relTokensOf = (pathFacts: MemoryFact[]) => {
      const text = pathFacts.map((f) => `${f.predicate} ${f.value}`).join(" ");
      return tokenSetForOverlap(text);
    };
    const scorePath = (pathFacts: MemoryFact[], linkFact?: MemoryFact): number => {
      const last = pathFacts[pathFacts.length - 1]!;
      const relTokens = relTokensOf(pathFacts);
      let relOverlap = 0;
      for (const t of queryTokens) if (relTokens.has(t)) relOverlap += 1;
      const lastPredHit = queryMentionsPredicate(q, last.predicate);
      let anyPredHit = false;
      for (const f of pathFacts) if (queryMentionsPredicate(q, f.predicate)) anyPredHit = true;
      // 多跳路径必须命中关系谓词/宾语内容或关系提示；仅靠实体人名重合的路径直接丢弃
      if (relOverlap === 0 && !lastPredHit && !anyPredHit) return 0;
      const allText = pathFacts.map((f) => `${f.entity !== "user" ? f.entity : ""}${f.predicate}${f.value}`).join(" ");
      const allTokens = tokenSetForOverlap(allText);
      let overlap = 0;
      for (const t of queryTokens) if (allTokens.has(t)) overlap += 1;
      let s = relOverlap * 3 + overlap * 1 + pathFacts.length * 0.5;
      if (lastPredHit) s += 7;
      if (anyPredHit) s += 3;
      return s;
    };

    interface Found { pathFacts: MemoryFact[]; displayFacts: MemoryFact[]; score: number }
    const found: Found[] = [];
    const stack: Array<{ key: string; visited: Set<string>; pathFacts: MemoryFact[]; linkFact?: MemoryFact }> = [];
    for (const [k, link] of anchors) {
      stack.push({ key: k, visited: link ? new Set([k, "user"]) : new Set([k]), pathFacts: [], ...(link ? { linkFact: link } : {}) });
    }

    const HUB_DEGREE_LIMIT = 16;
    const MAX_EXPANDED = 6000;
    let expanded = 0;
    while (stack.length > 0 && expanded < MAX_EXPANDED) {
      const cur = stack.pop()!;
      const budget = cur.linkFact ? Math.max(1, maxHops - 1) : maxHops;
      if (cur.pathFacts.length >= budget) continue;
      expanded += 1;
      const nextEdges = adj.get(cur.key) ?? [];
      for (const { fact: f, next: tk } of nextEdges) {
        if (cur.visited.has(tk)) continue;
        const nextPath = [...cur.pathFacts, f];
        const isMultiHop = nextPath.length >= 2;
        const directPredicateHit = queryMentionsPredicate(q, f.predicate);
        if (isMultiHop || directPredicateHit) {
          const sc = scorePath(nextPath, cur.linkFact);
          if (sc > 0) {
            const displayFacts = cur.linkFact && nextPath[0]?.id !== cur.linkFact.id ? [cur.linkFact, ...nextPath] : nextPath;
            found.push({ pathFacts: nextPath, displayFacts, score: sc });
          }
        }
        // 高度节点（如“喜欢/某通用爱好”交汇出的超级枢纽）可作为终点返回，但不继续作为中间桥扩散
        if ((adj.get(tk)?.length ?? 0) > HUB_DEGREE_LIMIT) continue;
        const visited = new Set(cur.visited);
        visited.add(tk);
        stack.push({ key: tk, visited, pathFacts: nextPath, ...(cur.linkFact ? { linkFact: cur.linkFact } : {}) });
      }
    }

    found.sort((a, b) => b.score - a.score || b.pathFacts.length - a.pathFacts.length);
    const out: GraphPath[] = [];
    const seenText = new Set<string>();
    for (const item of found) {
      const chainFacts = item.displayFacts;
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

function queryMentionsPredicate(query: string, predicate: string): boolean {
  if (query.includes(predicate)) return true;
  const hints: Record<string, RegExp> = {
    朋友: /朋友|friend/i,
    同事: /同事|coworker|colleague/i,
    表姐: /表姐|表哥|cousin/i,
    老板: /老板|boss/i,
    总经理: /总经理|老板|总裁/i,
    副总经理: /副总经理|副总|负责人|管理层/i,
    妻子: /妻子|老婆|wife/i,
    丈夫: /丈夫|老公|husband/i,
    女儿: /女儿|daughter/i,
    儿子: /儿子|son/i,
    职业: /职业|工作|做什么|job|occupation|career/i,
    工作地点: /在哪工作|哪里工作|工作地点|work/i,
    居住地: /住哪|住在哪|居住地|live/i,
    喜欢: /喜欢|爱好|爱干什么|like|love|hobby/i,
    爱好: /爱好|喜欢|兴趣|hobby|like/i,
    公司: /公司|company|work/i,
    宠物: /宠物|猫|狗|叫什么|名字|pet|cat|dog/i,
    开在: /哪条路|哪里|在哪|位置|地址|开在哪|where|location/i,
    位于: /哪条路|哪里|在哪|位置|地址|位于|在哪条路|where|location/i,
    名字: /名字|叫什么|叫啥|名称|name/i,
    经营: /开.*店|经营|做什么生意/,
    参加: /参加|加入|去|attend|join|go/i,
  };
  return hints[predicate]?.test(query) ?? false;
}

function tokenSetForOverlap(text: string): Set<string> {
  const s = (text ?? "").toLowerCase();
  const set = new Set<string>();
  for (const w of s.match(/[a-z0-9]{2,}/g) ?? []) set.add(w);
  const cjk = s.replace(/[a-z0-9\W_]+/g, "");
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