// 想法建议（IdeasService）—— 把后台扫描到的信息源 + 最近跟用户的对话 + 长期记忆，
// 熬成给用户的「关心建议」。
//
// 口径（2026-12-20 用户定稿 + 同日改道；2026-12-21 收紧为周级）：
//   · 想法只是建议（如身体状态 → 健身/复查建议），不是待办、不是目标、不是提醒；
//   · 输入三路：同样的后台扫描信息源（mail/sms/shopping/call_log/device…）、
//     Agent 最近和用户的对话（turn-wal）、以及长期记忆（画像事实 + 理解笔记）；
//   · **不和其他页面内容重合**：日程 / 目标 / 动态页卡片（邮件、短信、快递、
//     账单、订阅、价格监控）/ 已经主动说过的话 / 已有想法，都作为「禁止重复」
//     清单喂给模型，输出落地前再过一遍确定性文本重合闸；
//   · **回到动态页顶部卡片槽**（2026-12-21 用户改回）：新想法生成后经 onCreated
//     回调只推一条 DynamicsUpdated，由 /api/dynamics 的 ideas 区块下发；
//     手机端动态页把它放在最顶部的卡片槽里（卡面不写「想法」文案）；
//   · **一星期为单位**：同一 actor 两次生成间隔固定 7 天，每次最多 1 条建议；
//     回看窗口同步放到一周（扫描条目与最近对话）；输入指纹不变时不重复调 LLM；
//     tick 只是到期检查心跳（5~15 分钟随机探一次是否到期）。
//
// 存储：<dataPath>/ideas.json（按 actor 隔离）；对外 list() 给出按时间新→旧的
// 有效建议，被「让它去办」用掉的（actedAt）与过期的不再返回。
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ExternalChatProvider } from "../../external-model/types.js";

export type IdeaSuggestion = {
  id: string;
  text: string;
  topic: string;
  basis?: string;
  createdAt: number;
  actedAt?: number;
};

export type IdeasScanItem = { source: string; at: number; text: string };
export type IdeasTurn = { ts: string; userText: string; assistantText: string };
export type IdeasBlockedSurface = {
  schedule: string[];
  goals: string[];
  dynamics: string[];
  spoken: string[];
};

export type IdeasInput = {
  now: number;
  persona?: string | null;
  memories?: string[];
  scan: IdeasScanItem[];
  turns: IdeasTurn[];
  blocked: IdeasBlockedSurface;
  existingIdeas: string[];
};

export type IdeasRunResult = {
  ran: boolean;
  added: number;
  dropped?: number;
  reason?: string;
};

export type IdeasServiceDeps = {
  /** proactivity 数据目录（建议文件落 <dataPath>/ideas.json） */
  dataPath: string;
  /** chat provider（晚绑定：按 actorId 取，BYOK 优先、无绑定回落平台） */
  chat: (actorId: string) => ExternalChatProvider | null;
  /** 需要跑建议的 actor 列表（通常是最近有交互的账号） */
  actors: () => string[];
  /** 后台扫描信息源最近条目（按时间倒序，越新越靠前） */
  collectScan: (actorId: string, sinceMs: number) => IdeasScanItem[];
  /** 最近对话轮次（turn-wal 读出来的 userText / assistantText） */
  collectTurns: (actorId: string, sinceIso: string) => Promise<IdeasTurn[]>;
  /** 长期记忆（画像事实 + 理解笔记；只读，已过主动准入闸） */
  collectMemories?: (actorId: string) => string[];
  /** 其他页面已有内容（禁止重复清单） */
  blockedSurfaces: (actorId: string) => IdeasBlockedSurface;
  /**
   * 新想法落地后回调：装配层把它包成 ProactiveProposal（带 idea_suggestion 卡片）
   * 以主动消息形式发到主界面。回调抛错不影响已入库的想法。
   */
  onCreated?: (actorId: string, ideas: IdeaSuggestion[]) => void;
  persona?: (actorId: string) => string | null;
  now?: () => number;
  /** 兼容旧的固定 tick：等价于 minTickMs = maxTickMs = tickMs */
  tickMs?: number;
  /** 调度 tick 的随机间隔下限 / 上限（到期后检查各 actor 是否该生成） */
  minTickMs?: number;
  maxTickMs?: number;
  initialDelayMs?: number;
  /** 同一 actor 两次生成之间的最小间隔（旧参数：传了就固定为该值；默认 7 天） */
  minRunIntervalMs?: number;
  /** 同一 actor 两次生成之间的随机间隔上限（默认固定在 7 天，即一星期一条） */
  maxRunIntervalMs?: number;
  /** 随机数源（返回 [0,1)；测试可注入） */
  random?: () => number;
  /** 输入回看窗口（扫描条目与最近对话的时间范围） */
  windowMs?: number;
  /** 单次最多采纳几条 */
  maxPerRun?: number;
  /** 每 actor 最多保留几条 */
  maxStore?: number;
  /** 建议有效期（过期自动不再返回） */
  ttlMs?: number;
  /** 每 actor 每日最多调用几次模型 */
  dailyRunCap?: number;
  timeoutMs?: number;
  enabled?: boolean;
  log?: (message: string) => void;
};

type ActorIdeasState = {
  ideas: IdeaSuggestion[];
  lastRunAt: number;
  /** 下一次允许生成的时刻（默认 = 上次运行 + 7 天；测试可注入其它区间） */
  nextRunAt?: number;
  lastFingerprint: string;
  runDay: string;
  runCount: number;
};

type IdeasFile = {
  version: 1;
  actors: Record<string, ActorIdeasState>;
};

const DAY_MS = 24 * 60 * 60_000;
const WEEK_MS = 7 * DAY_MS;
/** tick 只是"到期检查"心跳，真正的生成时机由每 actor 的 nextRunAt 决定 */
const DEFAULT_MIN_TICK_MS = 5 * 60_000;
const DEFAULT_MAX_TICK_MS = 15 * 60_000;
/** 回看窗口 = 一周：每周一次生成时能看到整周的扫描与对话 */
const DEFAULT_WINDOW_MS = WEEK_MS;
/** 一星期为单位：两次生成间隔固定一周（上一次生成后满 7 天才允许下一次） */
const DEFAULT_MIN_RUN_INTERVAL_MS = WEEK_MS;
const DEFAULT_MAX_RUN_INTERVAL_MS = WEEK_MS;
const DEFAULT_DAILY_RUN_CAP = 8;
/** 每周只推一条建议 */
const DEFAULT_MAX_PER_RUN = 1;
const DEFAULT_MAX_STORE = 30;
const DEFAULT_TTL_MS = 30 * DAY_MS;
const DEFAULT_TIMEOUT_MS = 30_000;
/** 单次喂给模型的条数上限（一周窗口内多取一点） */
const MAX_SCAN_ITEMS = 18;
const MAX_TURNS_ITEMS = 14;

/** 系统规则：逐字节稳定，前缀缓存可复用；语气靠用户消息与人格卡。 */
export const IDEAS_SYSTEM_RULES = [
  "你是用户的私人管家，负责从后台扫到的信息来源、最近跟用户的聊天、以及你对他的长期记忆里，提炼「关心建议」发一张想法卡片给用户。",
  "关心建议不是复述消息、不是提醒、不是待办或目标，而是用户自己可能没留意、但对他有好处的一句关照。",
  `只输出 JSON，不要解释：{"ideas":[{"text":"给用户的一句建议","topic":"健康|作息|饮食|运动|情绪|财务|人际|习惯|其他","basis":"依据的输入要点"}]}`,
  "",
  "规则：",
  "- 一周只给用户一条想法，每次最多 1 条；没有真正值得说的就输出 {\"ideas\":[]}。宁缺毋滥，不要凑数。",
  "- 每条 14~48 个字，像熟悉的朋友或管家顺口关心一句；用「你」，不用「您」；不要「温馨提示」「系统检测到」「建议您」这类套话，不要编号和表情。",
  "- 必须能从输入里找到依据，不编造没出现过的事实、数字、疾病或承诺；拿不准就不写。",
  "- 【分清用户本人的事和用户让你处理的素材】用户让你朗读、配音、翻译、改写、转发、引用、续写的话，是他在处理的文稿/素材，不代表他本人的经历或心情；绝不能根据这种文稿推断他的情绪、关系或处境。",
  "- 【重复请求 ≠ 执着】同一个请求出现多次（改措辞、调语气、重试、换一种说法）只说明他在反复调整，不要写成「你连着…」「你还没…」「心里大概…」，也不要据此下情绪判断。",
  "- 【情绪/人际类只认用户本人的明确表达】只有用户明确说出自己难受、难过、放不下、压力大或跟谁闹矛盾，才可以提安慰/倾诉类建议；只是引用了一段伤感文字或让你读一段话，不要提，宁可输出 {\"ideas\":[]}。",
  "- 【时间以输入标注为准】输入写「昨天 12:14」就只说昨天中午，不要脑补成「昨天晚上」「深夜」「最近一直」等输入里没有的时间或场景。",
  "- 【不要和其他页面重合】日程、目标、动态页卡片、已经主动说过的话、已有想法里出现过的内容，绝不复述、不换个说法重提、不针对它再提建议；只补充这些内容之外的新观察。",
  "- 例：日程里已经有「周三体检」，就不要再提醒体检；动态页短信已经展示了快递到件，就不要再提「快递到了记得取」。",
  "- 优先关注用户本人明确说出或信源里能直接看出的状态：身体与作息（睡眠、饮食、久坐、运动、体检复查）、花钱习惯、长期习惯、饮食与运动安排；避免「多喝水」「注意休息」这类空泛的老生常谈。",
  "- 不涉及诊断、用药、投资等高风险指令；健康类只提生活方式和就医/复查建议。",
].join("\n");

function localDayKey(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * 在 [minMs, maxMs] 内按 random()（[0,1)）取一个整数毫秒延迟。
 * 区间退化（min>=max）时直接返回该值；random 非法也安全回落中点。
 */
export function pickRandomDelayMs(random: () => number, minMs: number, maxMs: number): number {
  const lo = Math.max(0, Math.min(minMs, maxMs));
  const hi = Math.max(lo, Math.max(minMs, maxMs));
  if (hi <= lo) return lo;
  let r = 0.5;
  try {
    const v = Number(random());
    if (Number.isFinite(v)) r = Math.min(1, Math.max(0, v));
  } catch {
    /* 随机源抛错按中点处理 */
  }
  return Math.round(lo + r * (hi - lo));
}

function formatClock(ms: number, now: number): string {
  const d = new Date(ms);
  const n = new Date(now);
  const pad = (v: number) => String(v).padStart(2, "0");
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const dayDiff = Math.round(
    (new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime() -
      new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()) /
      DAY_MS,
  );
  if (dayDiff === 0) return `今天 ${hm}`;
  if (dayDiff === 1) return `昨天 ${hm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hm}`;
}

function formatIsoLocal(ms: number): string {
  const d = new Date(ms);
  const pad = (v: number) => String(v).padStart(2, "0");
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}（周${"日一二三四五六"[d.getDay()]}）`
  );
}

/** 归一：去空白、标点、符号，英文小写 */
export function normalizeIdeaText(s: string): string {
  return String(s ?? "")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

function bigrams(s: string): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + 1 < s.length; i++) out.add(s.slice(i, i + 2));
  return out;
}

/**
 * 建议文本与某条既有内容是否算「同一件事」（重合法）。
 * 归一后：相等 / 互相包含（≥4 字）/ 至少 2 个双字重合且重合占比 ≥ 0.2
 * （例：快递到驿站的两句话共享「顺丰 / 快递 / 驿站」三个双字词，不算新观察）。
 */
export function overlapsBlockedText(candidate: string, blocked: string): boolean {
  const a = normalizeIdeaText(candidate);
  const b = normalizeIdeaText(blocked);
  if (a.length < 2 || b.length < 2) return false;
  if (a === b) return true;
  if (a.length >= 4 && b.includes(a)) return true;
  if (b.length >= 4 && a.includes(b)) return true;
  const ga = bigrams(a);
  const gb = bigrams(b);
  let shared = 0;
  for (const g of ga) if (gb.has(g)) shared += 1;
  if (shared < 2) return false;
  return shared / Math.max(1, Math.min(ga.size, gb.size)) >= 0.2;
}

function blockedList(blocked: IdeasBlockedSurface): string[] {
  return [
    ...(blocked.schedule ?? []),
    ...(blocked.goals ?? []),
    ...(blocked.dynamics ?? []),
    ...(blocked.spoken ?? []),
  ].filter((t) => typeof t === "string" && t.trim().length > 0);
}

function overlapsAny(candidate: string, others: readonly string[]): boolean {
  for (const other of others) {
    if (overlapsBlockedText(candidate, other)) return true;
  }
  return false;
}

function cleanIdeaText(raw: string): string {
  return String(raw ?? "")
    .replace(/^[\s\-*•·\d.、)）]+/, "")
    .replace(/^[「『"'“”‘’]+|[」』"'“”‘’]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export type RawIdea = { text: string; topic: string; basis?: string };

/** 解析模型输出：容忍代码围栏、数组或 {ideas:[...]} 包装；不合法条目直接丢弃。 */
export function parseIdeasOutput(raw: string): RawIdea[] {
  const text = String(raw ?? "")
    .replace(/```(?:json)?/gi, "")
    .trim();
  if (!text) return [];
  let data: unknown = null;
  try {
    data = JSON.parse(text);
  } catch {
    const start = text.indexOf("{");
    const startArr = text.indexOf("[");
    const from = start < 0 ? startArr : startArr < 0 ? start : Math.min(start, startArr);
    const end = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
    if (from >= 0 && end > from) {
      try {
        data = JSON.parse(text.slice(from, end + 1));
      } catch {
        return [];
      }
    } else {
      return [];
    }
  }
  const arr: unknown[] = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as { ideas?: unknown[] }).ideas)
      ? ((data as { ideas: unknown[] }).ideas)
      : [];
  const out: RawIdea[] = [];
  const seen = new Set<string>();
  for (const item of arr) {
    const rec =
      typeof item === "string"
        ? { text: item }
        : item && typeof item === "object"
          ? (item as Record<string, unknown>)
          : null;
    if (!rec) continue;
    const ideaText = cleanIdeaText(String(rec.text ?? rec.title ?? ""));
    if (ideaText.length < 6 || ideaText.length > 80) continue;
    const key = normalizeIdeaText(ideaText);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const topicRaw = String(rec.topic ?? "").trim();
    const topic = topicRaw.slice(0, 8) || "其他";
    const basis = String(rec.basis ?? "").trim();
    out.push({ text: ideaText, topic, ...(basis ? { basis: basis.slice(0, 160) } : {}) });
  }
  return out;
}

export function buildIdeasUserPrompt(input: IdeasInput): string {
  const lines: string[] = [];
  lines.push(`现在：${formatIsoLocal(input.now)}`);
  const persona = (input.persona ?? "").trim();
  if (persona) lines.push(`用户画像：${persona.replace(/\s+/g, " ").slice(0, 400)}`);
  lines.push("");

  const memories = (input.memories ?? []).map((m) => String(m ?? "").trim()).filter(Boolean);
  if (memories.length > 0) {
    lines.push(`你对用户的长期记忆（${memories.length} 条，只作背景参考，不要逐条复述）：`);
    for (const m of memories.slice(0, 8)) lines.push(`- ${m.replace(/\s+/g, " ").slice(0, 160)}`);
    lines.push("");
  }

  const turns = input.turns.filter((t) => t.userText.trim().length > 0).slice(-MAX_TURNS_ITEMS);
  lines.push(`最近对话（${turns.length} 轮，旧→新）：`);
  if (turns.length === 0) {
    lines.push("无");
  } else {
    for (const t of turns) {
      const at = Date.parse(t.ts);
      const when = Number.isFinite(at) ? formatClock(at, input.now) : t.ts;
      const user = t.userText.replace(/\s+/g, " ").slice(0, 260);
      const assistant = t.assistantText.replace(/\s+/g, " ").slice(0, 180);
      lines.push(`- ${when}｜用户：${user}${assistant ? `｜助手：${assistant}` : ""}`);
    }
  }
  lines.push("");

  const scan = input.scan.slice(0, MAX_SCAN_ITEMS);
  lines.push(`后台扫描到的信息（${scan.length} 条，新→旧）：`);
  if (scan.length === 0) {
    lines.push("无");
  } else {
    for (const item of scan) {
      lines.push(
        `- ${formatClock(item.at, input.now)}｜${item.source}｜${item.text.replace(/\s+/g, " ").slice(0, 160)}`,
      );
    }
  }
  lines.push("");

  lines.push("不要重复的其他页面已有内容：");
  const section = (label: string, items: string[]) => {
    const clean = items.filter((s) => s && s.trim()).slice(0, 10);
    lines.push(`【${label}】${clean.length ? clean.map((s) => s.replace(/\s+/g, " ").slice(0, 80)).join("；") : "无"}`);
  };
  section("日程", input.blocked.schedule ?? []);
  section("目标", input.blocked.goals ?? []);
  section("动态页卡片", input.blocked.dynamics ?? []);
  section("已主动说过", input.blocked.spoken ?? []);
  section("已有想法", input.existingIdeas ?? []);
  lines.push("");
  lines.push("请只输出 JSON；没有值得说的就输出 {\"ideas\":[]}。");
  return lines.join("\n");
}

function inputFingerprint(scan: IdeasScanItem[], turns: IdeasTurn[], memories: string[] = []): string {
  const h = createHash("sha1");
  for (const s of scan.slice(0, 20)) h.update(`${s.source}|${s.at}|${s.text}\n`);
  for (const t of turns) {
    h.update(`${t.ts}|${t.userText}|${t.assistantText}\n`);
    h.update("--\n");
  }
  for (const m of memories) h.update(`mem:${m}\n`);
  return h.digest("hex").slice(0, 16);
}

export class IdeasService {
  private readonly file: string;
  private readonly nowFn: () => number;
  private readonly minTickMs: number;
  private readonly maxTickMs: number;
  private readonly initialDelayMs: number;
  private readonly minRunIntervalMs: number;
  private readonly maxRunIntervalMs: number;
  private readonly random: () => number;
  private readonly windowMs: number;
  private readonly maxPerRun: number;
  private readonly maxStore: number;
  private readonly ttlMs: number;
  private readonly dailyRunCap: number;
  private readonly timeoutMs: number;
  private readonly enabled: boolean;
  private readonly log: (message: string) => void;
  private state: IdeasFile = { version: 1, actors: {} };
  private timer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private readonly running = new Set<string>();
  private readonly blockedCache = new Map<string, { at: number; value: IdeasBlockedSurface }>();

  constructor(private readonly deps: IdeasServiceDeps) {
    this.file = join(deps.dataPath, "ideas.json");
    this.nowFn = deps.now ?? (() => Date.now());
    // 兼容旧固定 tick：传了 tickMs 就退化成等间隔；否则在 [minTickMs, maxTickMs] 随机。
    this.minTickMs = Math.max(1_000, deps.tickMs ?? deps.minTickMs ?? DEFAULT_MIN_TICK_MS);
    this.maxTickMs = Math.max(this.minTickMs, deps.tickMs ?? deps.maxTickMs ?? DEFAULT_MAX_TICK_MS);
    this.initialDelayMs = deps.initialDelayMs ?? 30_000;
    // 传了 minRunIntervalMs 表示要固定冷却（旧调用方/测试）；默认下限=上限=7 天（一星期一条）。
    this.minRunIntervalMs = Math.max(0, deps.minRunIntervalMs ?? DEFAULT_MIN_RUN_INTERVAL_MS);
    this.maxRunIntervalMs = Math.max(
      this.minRunIntervalMs,
      deps.minRunIntervalMs !== undefined
        ? deps.maxRunIntervalMs ?? this.minRunIntervalMs
        : deps.maxRunIntervalMs ?? DEFAULT_MAX_RUN_INTERVAL_MS,
    );
    this.random = deps.random ?? Math.random;
    this.windowMs = deps.windowMs ?? DEFAULT_WINDOW_MS;
    this.maxPerRun = Math.max(1, deps.maxPerRun ?? DEFAULT_MAX_PER_RUN);
    this.maxStore = Math.max(1, deps.maxStore ?? DEFAULT_MAX_STORE);
    this.ttlMs = deps.ttlMs ?? DEFAULT_TTL_MS;
    this.dailyRunCap = Math.max(1, deps.dailyRunCap ?? DEFAULT_DAILY_RUN_CAP);
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.enabled = deps.enabled ?? true;
    this.log = deps.log ?? ((m) => console.log(m));
    this.load();
  }

  start(): void {
    if (!this.enabled || this.started) return;
    this.started = true;
    this.scheduleNext(Math.max(0, this.initialDelayMs));
  }

  stop(): void {
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.persist();
  }

  /** 下一次 tick 的延迟（区间内随机；不定时检查一遍各 actor 是否到期）。 */
  private nextTickDelayMs(): number {
    return pickRandomDelayMs(this.random, this.minTickMs, this.maxTickMs);
  }

  /** 排一次 tick；每轮结束后按新的随机间隔再排下一轮（不是固定 setInterval）。 */
  private scheduleNext(delayMs: number): void {
    if (!this.started) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick()
        .catch(() => {})
        .finally(() => {
          if (this.started) this.scheduleNext(this.nextTickDelayMs());
        });
    }, delayMs);
    this.timer.unref?.();
  }

  /** 给某 actor 排下一次允许生成的时刻（默认固定 +7 天；测试可注入区间）。 */
  private rollNextRunAt(now: number): number {
    return now + pickRandomDelayMs(this.random, this.minRunIntervalMs, this.maxRunIntervalMs);
  }

  /** 对外：有效建议（按时间新→旧；已采用、已过期的不返回）。 */
  list(actorId: string, limit = 20): IdeaSuggestion[] {
    const st = this.state.actors[actorId];
    if (!st) return [];
    const now = this.nowFn();
    const out = st.ideas
      .filter((i) => i.actedAt == null && (this.ttlMs <= 0 || now - i.createdAt <= this.ttlMs))
      .sort((a, b) => b.createdAt - a.createdAt);
    return out.slice(0, Math.max(1, limit));
  }

  /** 用户在某条想法上点了「让它去办」→ 标记已采用，不再返回/不再重复生成。 */
  markTargeted(actorId: string, text: string): boolean {
    const st = this.state.actors[actorId];
    if (!st) return false;
    const key = normalizeIdeaText(text);
    if (!key) return false;
    let changed = false;
    for (const idea of st.ideas) {
      if (idea.actedAt != null) continue;
      const ik = normalizeIdeaText(idea.text);
      if (ik === key || (key.length >= 6 && (ik.includes(key) || key.includes(ik)))) {
        idea.actedAt = this.nowFn();
        changed = true;
        break;
      }
    }
    if (changed) this.persist();
    return changed;
  }

  /** 某段文字（如旧「冷静期想法」）是否已和其他页面/建议重合 → 读接口过滤用。 */
  isCoveredElsewhere(actorId: string, text: string): boolean {
    const blocked = this.blockedOf(actorId);
    const others = [...blockedList(blocked), ...this.list(actorId, this.maxStore).map((i) => i.text)];
    return overlapsAny(text, others);
  }

  /** 生成一次（ticker 或测试/手动调用）。 */
  async runForActor(actorId: string, opts: { force?: boolean } = {}): Promise<IdeasRunResult> {
    if (!actorId || !actorId.trim()) return { ran: false, added: 0, reason: "no_actor" };
    if (this.running.has(actorId)) return { ran: false, added: 0, reason: "running" };
    this.running.add(actorId);
    try {
      const now = this.nowFn();
      const st = this.ensureActor(actorId);
      let dueAt =
        typeof st.nextRunAt === "number"
          ? st.nextRunAt
          : st.lastRunAt > 0
            ? st.lastRunAt + this.minRunIntervalMs
            : 0;
      // 旧版排期迁移（含 2026-12-20 的 4~10 天随机、更早的分钟级）：已存的下次时刻
      // 比当前下限（默认 7 天）还短，说明是旧节奏，按当前周级节奏重排。
      if (
        typeof st.nextRunAt === "number" &&
        st.lastRunAt > 0 &&
        st.nextRunAt - st.lastRunAt < this.minRunIntervalMs
      ) {
        st.nextRunAt = this.rollNextRunAt(st.lastRunAt);
        dueAt = st.nextRunAt;
        this.persist();
      }
      if (!opts.force && now < dueAt) {
        return { ran: false, added: 0, reason: "cooldown" };
      }
      const day = localDayKey(now);
      const runCount = st.runDay === day ? st.runCount : 0;
      if (!opts.force && runCount >= this.dailyRunCap) {
        return { ran: false, added: 0, reason: "daily_cap" };
      }

      const sinceMs = now - this.windowMs;
      const scan = this.safeCollectScan(actorId, sinceMs);
      const turns = await this.safeCollectTurns(actorId, new Date(sinceMs).toISOString());
      const memories = this.safeCollectMemories(actorId);
      const convo = turns.filter((t) => t.userText.trim().length > 0).slice(-MAX_TURNS_ITEMS);
      if (scan.length === 0 && convo.length === 0) {
        return { ran: false, added: 0, reason: "no_input" };
      }
      const fingerprint = inputFingerprint(scan, convo, memories);
      if (!opts.force && fingerprint === st.lastFingerprint) {
        // 输入没变：不耗模型、也不改排期；等输入变了再由下一个 tick 拉到。
        return { ran: false, added: 0, reason: "unchanged" };
      }

      const chat = this.deps.chat(actorId);
      if (!chat || chat.isEnabled?.() === false) {
        st.lastRunAt = now;
        st.nextRunAt = this.rollNextRunAt(now);
        this.persist();
        return { ran: false, added: 0, reason: "model_unavailable" };
      }

      const blocked = this.blockedOf(actorId);
      const existing = this.list(actorId, this.maxStore).map((i) => i.text);
      const input: IdeasInput = {
        now,
        persona: (() => {
          try {
            return this.deps.persona?.(actorId) ?? null;
          } catch {
            return null;
          }
        })(),
        memories,
        scan,
        turns: convo,
        blocked,
        existingIdeas: existing,
      };
      const prompt = buildIdeasUserPrompt(input);

      let full = "";
      const call = chat.streamCompletion(
        `ideas:${actorId}:${now.toString(36)}`,
        { text: prompt },
        (delta: string) => {
          full += delta;
        },
        undefined,
        {
          ephemeralTurn: true,
          disableThinking: true,
          maxThreadMessages: 0,
          systemPromptOverride: IDEAS_SYSTEM_RULES,
          auditStage: "ideas_generate",
        },
      );
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`想生成超时（${this.timeoutMs}ms）`)), this.timeoutMs).unref?.(),
      );
      const raw = await Promise.race([call, timeout]);
      const parsed = parseIdeasOutput(raw || full);

      const blockedTexts = [...existing, ...blockedList(blocked)];
      const accepted: RawIdea[] = [];
      for (const item of parsed) {
        if (accepted.length >= this.maxPerRun) break;
        if (overlapsAny(item.text, blockedTexts)) continue;
        if (accepted.some((a) => overlapsBlockedText(a.text, item.text))) continue;
        accepted.push(item);
      }

      st.lastRunAt = now;
      st.nextRunAt = this.rollNextRunAt(now);
      st.lastFingerprint = fingerprint;
      st.runDay = day;
      st.runCount = runCount + 1;
      let created: IdeaSuggestion[] = [];
      if (accepted.length > 0) {
        created = accepted.map((c, i) => ({
          id: `idea_${now.toString(36)}_${i}_${randomBytes(3).toString("hex")}`,
          text: c.text,
          topic: c.topic,
          ...(c.basis ? { basis: c.basis } : {}),
          createdAt: now,
        }));
        st.ideas = [...created, ...st.ideas].slice(0, this.maxStore);
      }
      this.purgeActor(st, now);
      this.persist();
      if (accepted.length > 0) {
        this.log(`[Ideas] ${actorId} 新增 ${accepted.length} 条建议（模型给出 ${parsed.length} 条，重合/去重丢弃 ${parsed.length - accepted.length} 条）`);
        // 新想法 → 装配层以「主动消息 + 卡片」直接发到主界面（不再进动态页）。
        try {
          this.deps.onCreated?.(actorId, created);
        } catch (e) {
          this.log(`[Ideas] ${actorId} onCreated 回调失败（忽略）：${e instanceof Error ? e.message : String(e)}`);
        }
      }
      return { ran: true, added: accepted.length, dropped: parsed.length - accepted.length };
    } catch (e) {
      try {
        const st = this.ensureActor(actorId);
        const at = this.nowFn();
        st.lastRunAt = at;
        st.nextRunAt = this.rollNextRunAt(at);
        this.persist();
      } catch {
        /* 记录失败不影响后续 */
      }
      this.log(`[Ideas] ${actorId} 生成失败：${e instanceof Error ? e.message : String(e)}`);
      return { ran: false, added: 0, reason: "error" };
    } finally {
      this.running.delete(actorId);
    }
  }

  async tick(): Promise<void> {
    if (!this.enabled) return;
    let actors: string[] = [];
    try {
      actors = this.deps.actors() ?? [];
    } catch {
      return;
    }
    for (const actorId of actors) {
      if (!actorId) continue;
      try {
        await this.runForActor(actorId);
      } catch {
        /* 单个 actor 失败不影响其余 */
      }
    }
  }

  /** 诊断用：当前状态快照（不含正文亦可）。 */
  status(): { actors: number; ideas: Record<string, number> } {
    const ideas: Record<string, number> = {};
    for (const [actorId, st] of Object.entries(this.state.actors)) {
      ideas[actorId] = this.list(actorId, this.maxStore).length;
    }
    return { actors: Object.keys(this.state.actors).length, ideas };
  }

  private ensureActor(actorId: string): ActorIdeasState {
    let st = this.state.actors[actorId];
    if (!st) {
      st = { ideas: [], lastRunAt: 0, lastFingerprint: "", runDay: "", runCount: 0 };
      this.state.actors[actorId] = st;
    }
    if (!Array.isArray(st.ideas)) st.ideas = [];
    return st;
  }

  private purgeActor(st: ActorIdeasState, now: number): void {
    if (this.ttlMs > 0) {
      st.ideas = st.ideas.filter((i) => now - i.createdAt <= this.ttlMs);
    }
    if (st.ideas.length > this.maxStore) st.ideas = st.ideas.slice(0, this.maxStore);
  }

  private blockedOf(actorId: string): IdeasBlockedSurface {
    const now = this.nowFn();
    const cached = this.blockedCache.get(actorId);
    if (cached && now - cached.at < 60_000) return cached.value;
    let value: IdeasBlockedSurface = { schedule: [], goals: [], dynamics: [], spoken: [] };
    try {
      const v = this.deps.blockedSurfaces(actorId);
      if (v) value = v;
    } catch {
      /* 取不到就不加禁止项（少拦胜过崩溃） */
    }
    this.blockedCache.set(actorId, { at: now, value });
    return value;
  }

  private safeCollectScan(actorId: string, sinceMs: number): IdeasScanItem[] {
    try {
      const list = this.deps.collectScan(actorId, sinceMs) ?? [];
      return list.filter((i) => i && typeof i.text === "string" && i.text.trim().length > 0).slice(0, MAX_SCAN_ITEMS);
    } catch {
      return [];
    }
  }

  private safeCollectMemories(actorId: string): string[] {
    try {
      const list = this.deps.collectMemories?.(actorId) ?? [];
      return list
        .map((m) => String(m ?? "").trim())
        .filter(Boolean)
        .slice(0, 8);
    } catch {
      return [];
    }
  }

  private async safeCollectTurns(actorId: string, sinceIso: string): Promise<IdeasTurn[]> {
    try {
      const turns = (await this.deps.collectTurns(actorId, sinceIso)) ?? [];
      return turns.filter((t) => t && (t.userText || t.assistantText));
    } catch {
      return [];
    }
  }

  private load(): void {
    try {
      if (!existsSync(this.file)) return;
      const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Partial<IdeasFile>;
      if (parsed && typeof parsed === "object" && parsed.actors && typeof parsed.actors === "object") {
        this.state = {
          version: 1,
          actors: Object.fromEntries(
            Object.entries(parsed.actors).map(([actorId, raw]) => {
              const st = (raw ?? {}) as Partial<ActorIdeasState>;
              return [
                actorId,
                {
                  ideas: Array.isArray(st.ideas) ? st.ideas.filter((i) => i && typeof i.text === "string") : [],
                  lastRunAt: Number(st.lastRunAt) || 0,
                  ...(Number.isFinite(Number(st.nextRunAt)) && Number(st.nextRunAt) > 0
                    ? { nextRunAt: Number(st.nextRunAt) }
                    : {}),
                  lastFingerprint: String(st.lastFingerprint ?? ""),
                  runDay: String(st.runDay ?? ""),
                  runCount: Number(st.runCount) || 0,
                },
              ];
            }),
          ),
        };
      }
    } catch {
      this.state = { version: 1, actors: {} };
    }
  }

  private persist(): void {
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.state), "utf8");
      renameSync(tmp, this.file);
    } catch (e) {
      this.log(`[Ideas] 落盘失败（忽略）：${e instanceof Error ? e.message : String(e)}`);
    }
  }
}