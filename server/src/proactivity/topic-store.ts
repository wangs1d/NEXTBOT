// 事由账本（TopicStore，2026-12-03 对齐 Muse「Goals / 一件事只有一条线」）。
//
// 解决的问题（用户实拍）：
//   云端决策日志里「打车去梦乐城」两天说了 5 次、「阿里云备案」9 分钟说 2 次。
//   每次都是新文本、新 dedupKey——系统里根本没有「这件事」这个对象，只有一串事件，
//   所以「同一件事只提一次」在结构上无法判定。
//
// 这一层把「事由」变成一等公民：一条提案归属一个 topic，topic 记住
//   上次开口是什么时候、说到哪一步、冷静期到哪天、冷却期间攒了几条没说。
// 于是：
//   - 「同 topic 7 天内只提一次」是确定性判定，不靠文本相似度猜；
//   - 冷静期内的新进展不丢弃，转成「想法」留在动态里；
//   - 「上次说到哪」可回答（lastReportedSummary），这是关系感的基础。
//
// 归并策略（零 LLM，宁可粗不可细——粗了最多少说一句，细了会说两遍）：
//   1. 提案显式带 topicId（goalId / watchTaskId / 事件 id）→ 直接用；
//   2. 带 subject（共享发现层的共同键）→ 按 subject 合并；
//   3. 否则按正文的汉字二元组 + 英文词的集合重合度匹配近 7 天已有 topic
//      （重合 ≥ 0.5 且交集 ≥ 5 个 token）。中文不需要分词也能抓住「去梦乐城这趟车」
//      与「打车去梦乐城」的共同部分。
import { createHash } from "node:crypto";
import { readJson, writeJson } from "./persist-file.js";
import { longestCommonCjkRun } from "./text-duplicate.js";

export type TopicState = {
  topicId: string;
  actorId: string;
  /** 人可读的事由标签（取首次命中的短实体/摘要，供诊断与想法面板展示） */
  label: string;
  /** 归并用的 token 集（汉字二元组 + 英文词，最多 60 个） */
  tokens: string[];
  createdAt: number;
  lastFindingAt: number;
  /** 上次真正说出口的时刻 */
  lastSpokenAt?: number;
  /** 冷静期截止时刻：此前不再主动开口（用户追问可强制） */
  coolingUntil?: number;
  /** 上次说出去的那条消息 id（客户端据此定位气泡） */
  lastMessageId?: string;
  /** 上次汇报到哪一步（下次开口可接着说，而不是从头讲） */
  lastReportedSummary?: string;
  /** 冷静期内攒下的进展条数（>0 表示「有话没说」） */
  unspoken: number;
  spokenCount: number;
  ideaCount: number;
  /** 连续忽略的次数（负反馈回灌：每次 ×2 冷静期，被回应则清零） */
  ignoredStreak: number;
};

type Shape = { topics: TopicState[] };

/** 默认冷静期：同一件事 7 天内只主动提一次（用户追问不受限） */
const DEFAULT_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;
/** 归并只看近 7 天的事由：更早的事由即使措辞相同也不该吞掉新消息 */
const MATCH_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MATCH_MIN_OVERLAP = 4;
const MATCH_MIN_COEFF = 0.4;
/**
 * 实体级兜底：两句话共享一段 ≥3 字的原文（如「梦乐城」「阿里云备案」），
 * 且共同 token ≥3，就算同一件事。中文专有名词常常不在分词词典里，
 * 只靠 token 重合会漏（实测「去梦乐城这趟车」「打车去梦乐城」只共享 3 个二元组）。
 */
const MATCH_MIN_COMMON_RUN = 3;
const MAX_TOPICS_PER_ACTOR = 200;

const STOPWORDS = new Set([
  "大哥", "兄弟", "好的", "好吧", "已经", "现在", "刚才", "今天", "明天", "昨天",
  "这个", "那个", "这样", "那样", "什么", "怎么", "就是", "还是", "然后", "所以",
  "但是", "不过", "因为", "如果", "的话", "一个", "一下", "咱们", "咱俩", "我们",
  "你们", "他们", "自己", "这边", "那边", "这里", "那里", "不用", "不要", "不是",
  "没有", "还有", "另外", "其实", "应该", "需要", "直接", "要不", "是不是",
]);

const ZH_WORD_SEGMENTER =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("zh", { granularity: "word" })
    : undefined;

/**
 * 归并 token：汉字二元组（跨标点按连续段切）+ 英文/数字词。
 * 用二元组而不是分词：专有名词（梦乐城、阿里云）不在词典里，分词会切碎；
 * 二元组对「换一种说法说同一件事」更稳。
 */
export function topicTokensOf(text: string): Set<string> {
  const out = new Set<string>();
  const raw = String(text ?? "").toLowerCase().replace(/https?:\/\/\S+/g, " ");
  for (const word of raw.match(/[a-z0-9]{2,}/g) ?? []) {
    if (!STOPWORDS.has(word)) out.add(word);
  }
  for (const run of raw.match(/[\u4e00-\u9fff]+/g) ?? []) {
    for (let i = 0; i + 1 < run.length; i++) {
      const bg = run.slice(i, i + 2);
      if (STOPWORDS.has(bg)) continue;
      out.add(bg);
    }
  }
  // 也把词典词加进来：英文夹杂/短词（Visa、备案）命中率更高
  if (ZH_WORD_SEGMENTER) {
    for (const seg of ZH_WORD_SEGMENTER.segment(raw)) {
      if (!seg.isWordLike) continue;
      const w = seg.segment.trim();
      if (w.length < 2 || STOPWORDS.has(w)) continue;
      out.add(w);
    }
  }
  return out;
}

function overlapCoeff(a: Set<string>, b: Set<string>): { inter: number; coeff: number } {
  if (a.size === 0 || b.size === 0) return { inter: 0, coeff: 0 };
  let inter = 0;
  for (const t of a) if (b.has(t)) inter += 1;
  return { inter, coeff: inter / Math.min(a.size, b.size) };
}

function hashId(input: string, len = 8): string {
  return createHash("sha1").update(input).digest("hex").slice(0, len);
}

/** 事由标签：取正文里最靠前的 8–16 字，去掉称呼与标点 */
function labelOf(text: string): string {
  const flat = String(text ?? "").replace(/\s+/g, "").replace(/^[，,。.、]+/, "");
  return flat.slice(0, 16) || "这件事";
}

export class TopicStore {
  private topics: TopicState[] = [];
  private dirty = false;
  private readonly cooldownMs: number;

  constructor(private readonly path?: string, opts?: { cooldownMs?: number }) {
    const envDays = Number.parseInt(process.env.PROACTIVITY_TOPIC_COOLDOWN_DAYS ?? "", 10);
    this.cooldownMs =
      opts?.cooldownMs ??
      (Number.isFinite(envDays) && envDays > 0 ? envDays * 24 * 60 * 60 * 1000 : DEFAULT_COOLDOWN_MS);
    if (!path) return;
    const raw = readJson<Shape>(path, { topics: [] });
    this.topics = Array.isArray(raw.topics) ? raw.topics : [];
  }

  /**
   * 给一条提案落事由。显式 id / subject 优先；否则按 token 重合匹配，匹配不到就新建。
   * 返回 topicId（写回提案，诊断与去重都看它）。
   */
  resolve(input: {
    actorId: string;
    text: string;
    explicitTopicId?: string;
    subject?: string;
    at: number;
  }): TopicState {
    const explicit = input.explicitTopicId?.trim() || input.subject?.trim();
    if (explicit) {
      // 已经是本账本里的 topic id（管道解析后回写到提案上的那种）→ 原样用，
      // 不能再拿它去 hash 一遍——否则每次出口判定都会新建一个「显式事由」，
      // 冷静期永远打不中（实测：同一句话第二次被判成新事由）。
      if (explicit.startsWith("t_")) {
        const known = this.topics.find((t) => t.topicId === explicit && t.actorId === input.actorId);
        if (known) {
          known.lastFindingAt = Math.max(known.lastFindingAt, input.at);
          this.touchTokens(known, input.text);
          this.dirty = true;
          return known;
        }
      }
      const legacyId = explicit.startsWith("t_") ? explicit : `t_${hashId(`explicit|${explicit}`)}`;
      const id = `t_${hashId(`explicit|${input.actorId}|${explicit}`)}`;
      const hit = this.topics.find((t) => (t.topicId === id || t.topicId === legacyId) && t.actorId === input.actorId);
      if (hit) {
        hit.lastFindingAt = Math.max(hit.lastFindingAt, input.at);
        this.touchTokens(hit, input.text);
        this.dirty = true;
        return hit;
      }
      return this.create(id, input);
    }

    const tokens = topicTokensOf(input.text);
    let best: TopicState | null = null;
    let bestScore = 0;
    for (const t of this.topics) {
      if (t.actorId !== input.actorId) continue;
      if (input.at - t.lastFindingAt > MATCH_WINDOW_MS) continue;
      const { inter, coeff } = overlapCoeff(tokens, new Set(t.tokens));
      if (inter < 3) continue;
      const byTokens = inter >= MATCH_MIN_OVERLAP && coeff >= MATCH_MIN_COEFF;
      const byEntity =
        inter >= 3 &&
        longestCommonCjkRun(input.text, `${t.label}${t.lastReportedSummary ?? ""}`) >= MATCH_MIN_COMMON_RUN;
      if (!byTokens && !byEntity) continue;
      const score = coeff * 0.7 + Math.min(inter / 20, 1) * 0.3;
      if (score > bestScore) {
        best = t;
        bestScore = score;
      }
    }
    if (best) {
      best.lastFindingAt = Math.max(best.lastFindingAt, input.at);
      this.touchTokens(best, input.text);
      this.dirty = true;
      return best;
    }
    const sorted = [...tokens].sort().slice(0, 12).join("|");
    return this.create(`t_${hashId(`${input.actorId}|${sorted}`)}`, input);
  }

  private create(id: string, input: { actorId: string; text: string; at: number }): TopicState {
    const state: TopicState = {
      topicId: id,
      actorId: input.actorId,
      label: labelOf(input.text),
      tokens: [...topicTokensOf(input.text)].slice(0, 60),
      createdAt: input.at,
      lastFindingAt: input.at,
      unspoken: 0,
      spokenCount: 0,
      ideaCount: 0,
      ignoredStreak: 0,
    };
    this.topics.push(state);
    this.prune(input.at);
    this.dirty = true;
    return state;
  }

  private touchTokens(topic: TopicState, text: string): void {
    const merged = new Set(topic.tokens);
    for (const t of topicTokensOf(text)) merged.add(t);
    topic.tokens = [...merged].slice(0, 60);
  }

  get(topicId: string): TopicState | undefined {
    return this.topics.find((t) => t.topicId === topicId);
  }

  /** 冷静期还剩多久（2026-12-05 硬闸拆除后恒为 0；保留签名给诊断/解释调用点） */
  coolingRemaining(_topicId: string, _now: number): number {
    return 0;
  }

  /** 说出口：记时刻、消息 id、摘要，并重新计算冷静期（连续忽略会放大） */
  recordSpoken(input: {
    topicId: string;
    messageId: string;
    text: string;
    at: number;
  }): void {
    const t = this.get(input.topicId);
    if (!t) return;
    t.lastSpokenAt = input.at;
    t.lastMessageId = input.messageId;
    t.lastReportedSummary = String(input.text ?? "").slice(0, 120);
    t.spokenCount += 1;
    t.unspoken = 0;
    t.coolingUntil = input.at + this.effectiveCooldown(t);
    this.dirty = true;
  }

  /** 冷静期内又有了新进展：攒着，转「想法」，不丢 */
  noteUnspoken(topicId: string, at: number): void {
    const t = this.get(topicId);
    if (!t) return;
    t.unspoken += 1;
    t.ideaCount += 1;
    t.lastFindingAt = Math.max(t.lastFindingAt, at);
    this.dirty = true;
  }

  /**
   * 负反馈回灌（§3.10 降频）：同一件事连着两次被忽略 → 冷静期翻倍（封顶 30 天）；
   * 被回应一次 → 连击清零、冷静期回到默认。
   */
  noteOutcome(topicId: string, positive: boolean, at: number): void {
    const t = this.get(topicId);
    if (!t) return;
    if (positive) {
      t.ignoredStreak = 0;
      if (t.lastSpokenAt) t.coolingUntil = t.lastSpokenAt + this.cooldownMs;
      this.dirty = true;
      return;
    }
    t.ignoredStreak += 1;
    if (t.ignoredStreak >= 2 && t.lastSpokenAt) {
      t.coolingUntil = Math.min(
        t.lastSpokenAt + this.cooldownMs * 2 ** Math.min(t.ignoredStreak - 1, 4),
        t.lastSpokenAt + MAX_COOLDOWN_MS,
      );
      this.dirty = true;
    }
  }

  private effectiveCooldown(t: TopicState): number {
    if (t.ignoredStreak < 2) return this.cooldownMs;
    return Math.min(this.cooldownMs * 2 ** Math.min(t.ignoredStreak - 1, 4), MAX_COOLDOWN_MS);
  }

  /** 诊断：最近活动的事由 */
  recent(actorId: string, limit = 20): TopicState[] {
    return this.topics
      .filter((t) => t.actorId === actorId)
      .sort((a, b) => b.lastFindingAt - a.lastFindingAt)
      .slice(0, limit);
  }

  snapshot(): TopicState[] {
    return this.topics;
  }

  /** 只保留近 30 天有动静的、每 actor 最多 200 条 */
  private prune(now: number): void {
    this.topics = this.topics.filter((t) => now - t.lastFindingAt <= 30 * 24 * 60 * 60 * 1000);
    const byActor = new Map<string, TopicState[]>();
    for (const t of this.topics) {
      const list = byActor.get(t.actorId) ?? [];
      list.push(t);
      byActor.set(t.actorId, list);
    }
    const keep = new Set<TopicState>();
    for (const list of byActor.values()) {
      list.sort((a, b) => a.lastFindingAt - b.lastFindingAt);
      for (const t of list.slice(-MAX_TOPICS_PER_ACTOR)) keep.add(t);
    }
    this.topics = this.topics.filter((t) => keep.has(t));
  }

  flush(): void {
    if (!this.path || !this.dirty) return;
    writeJson(this.path, { topics: this.topics });
    this.dirty = false;
  }
}
