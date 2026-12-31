import type { ChatCompletionContentPart, ChatCompletionMessageParam } from "openai/resources/chat/completions";
import { hasRenderDeclaration, stripRenderDeclarations } from "../utils/render-declaration.js";
import { canonicalizeDisplayMarkers, stripUnknownProtocolTags } from "../utils/protocol-markers.js";
import { stripBubbleSplitMarkers } from "../agent/delivery-form.js";

import { adoptLegacyMasterDelegateThread, adoptPrimaryThreadFromMasterThread } from "./chat-thread-adopt.js";
import { masterChatSessionId } from "../agent/master-chat-session.js";
import { markTurnScaffold } from "./turn-scaffold.js";
import { AGENT_COMMITMENT_RE, MEMORY_EXPLICIT_RE } from "../agent/memory-signal.js";
import type { ChatThreadPersistence } from "./chat-thread-persist.js";
import { getChatThreadPersistence } from "./chat-thread-persist.js";
import type { ChatUserTurn } from "./types.js";
import { openAiUserContentFromTurn } from "./build-user-message-content.js";
import {
  readMessageTimestampMeta,
  stripPersistedTsField,
  tagMessageTimestampMeta,
} from "./chat-thread-ts-meta.js";
import {
  absorbPersistedClientIds,
  copyUserMessageClientId,
  PERSISTED_CLIENT_ID_FIELD,
  readPersistedClientIdField,
  readUserMessageClientId,
  tagUserMessageClientId,
} from "./chat-thread-client-id.js";
import {
  attachPresentationToThreadTurn,
  stripPersistedPresentationField,
  type ThreadPresentationSnapshot,
} from "./chat-thread-presentation.js";
import {
  compactValidChatMessages,
  repairKimiAssistantToolCallReasoning,
  sanitizeToolCallMessageChain,
} from "./chat-thread-sanitize.js";
import { stripLeadingTimestampFrames } from "../utils/timestamp-frame.js";
import { recordContextTrace } from "../agent/context-trace.js";
import { shortTermConfig } from "../agent/short-term-config.js";
import {
  isInternalFrameText,
  stripInternalFrameMarkup,
  stripSystemReminderBlocks,
} from "./internal-frames.js";

/**
 * clientMessageId 的绑定/落盘字段实现已抽到 {@link ./chat-thread-client-id.js}
 * （避免 store ↔ persist 循环依赖）。这里重新导出，保持既有调用方
 * （abstract-chat-provider、测试）的导入路径不变。
 */
import { collapseExtraBlankLinesOutsideFences } from "../utils/text.js";

export { PERSISTED_CLIENT_ID_FIELD, tagUserMessageClientId };

/**
 * 落库协议标记剥离（2026-09-25）：线程是 LLM 上下文的唯一事实源，模型按
 * render 协议写的 [NEXT_UP_START] 块（含漏发 END 的残块）与 RENDER_HINT/RENDER_AS
 * 声明属「展示时机性内容」，落库即成上下文噪音并会被后续轮模仿（此前对话面
 * done 载荷已剥但线程未剥，残块实测进历史）。卡片标记（AGENT_RESULT_CARD）不剥
 * ——历史渲染依赖正文标记还原行程卡。
 */
// 2026-11-02 根修：模型会自造前缀（`[NOEXTUP_END]`）或改用全角括号；不再枚举
// 字面写法，按「方括号 token 内同时含 UP 与 START/END」统一剥除。
const THREAD_NEXT_UP_BLOCK_RE =
  /[\[【][^\]】\n]*UP[^\]】\n]*START[^\]】\n]*[\]】][\s\S]*?(?:[\[【][^\]】\n]*UP[^\]】\n]*END[^\]】\n]*[\]】]|$)/gi;
const THREAD_NEXT_UP_ORPHAN_RE =
  /[\[【][^\]】\n]*UP[^\]】\n]*(?:START|END)[^\]】\n]*[\]】]/gi;
// 形态声明剥离统一走 utils/render-declaration（本文件只保留 NEXT_UP 块剥离）
const THREAD_PROTOCOL_ANY_RE =
  /[\[【][^\]】\n]*UP[^\]】\n]*(?:START|END)[^\]】\n]*[\]】]|<\s*\/?\s*system-reminder/i;

function stripProtocolMarkersForThread(text: string): string {
  const original = text;
  // <system-reminder>（2026-10-08 事故根源）：上游 harness 注入块被模型复读后
  // 落库即成永久上下文污染——下一轮模型看到「自己说过」，再复读，自我维持。
  // 线程是 LLM 上下文的唯一事实源，必须在写入前剥干净。
  let out = stripSystemReminderBlocks(text);
  // 跨模型变体归一：全角/小写/隔写的展示标记统一成规范形再落上下文
  out = canonicalizeDisplayMarkers(out);
  out = out.replace(THREAD_NEXT_UP_BLOCK_RE, "");
  out = out.replace(THREAD_NEXT_UP_ORPHAN_RE, "");
  // 分泡分隔符是流式切条信号，不是模型该在历史里复读的内容
  out = stripBubbleSplitMarkers(out);
  out = stripRenderDeclarations(out, ["HINT", "AS"]);
  // 模型自造协议标签（[REMEDY] 等）也不能写进线程历史，否则下一轮继续被模仿
  out = stripUnknownProtocolTags(out);
  // 没有协议标记时逐字节保留正文（不压代码块空行、不 trim 尾空白）
  if (out === original) return original;
  return collapseExtraBlankLinesOutsideFences(out).trim();
}

function findUserMessageByClientId(
  thread: ChatCompletionMessageParam[],
  clientMessageId: string,
): { index: number; msg: ChatCompletionMessageParam } | null {
  if (!clientMessageId) return null;
  for (let i = 0; i < thread.length; i++) {
    const msg = thread[i];
    if (msg && msg.role === "user" && readUserMessageClientId(msg) === clientMessageId) {
      return { index: i, msg };
    }
  }
  return null;
}

/** user 消息的纯文本（剥掉时间戳帧前缀 / 取文本分段），非 user 或取不到文本时 null。 */
function readUserMessagePlainText(msg: ChatCompletionMessageParam): string | null {
  if (msg.role !== "user") return null;
  if (typeof msg.content === "string") {
    return stripLeadingTimestampFrames(msg.content).trim();
  }
  if (Array.isArray(msg.content)) {
    const first = msg.content[0];
    if (first && typeof first === "object" && (first as { type?: string }).type === "text") {
      const text = (first as { text?: string }).text ?? "";
      return stripLeadingTimestampFrames(text).trim();
    }
  }
  return null;
}

/**
 * 按纯文本查找 user 消息（迁移兜底，2026-10-04）。
 *
 * 用途：本功能上线前落盘的线程没有 `__clientMessageId` 字段，重启后按 id 定位不到；
 * 客户端同时带上被删消息的原文，就能把这段存量历史也删掉。
 *
 * 返回**全部**命中：由调用方判断是否唯一——同一句话发过两次时宁可不动，也不能删错轮次。
 */
function findUserMessagesByPlainText(
  thread: ChatCompletionMessageParam[],
  text: string,
): Array<{ index: number; msg: ChatCompletionMessageParam }> {
  const target = text.trim();
  if (!target) return [];
  const out: Array<{ index: number; msg: ChatCompletionMessageParam }> = [];
  for (let i = 0; i < thread.length; i++) {
    const msg = thread[i];
    if (!msg) continue;
    if (readUserMessagePlainText(msg) === target) out.push({ index: i, msg });
  }
  return out;
}

const DEFAULT_SMART_TRIM_CONFIG = {
  maxMessages: 24,
  maxTokens: 6000,
  preserveRecentTurns: 3,
};

/**
 * 短期上下文策略（2026-12-30 用户拍板，2026-12-31 彻底移除增量摘要）：
 * 按条数硬截断，只保留最近 maxMessages 条原文；滑出窗口的旧内容仍完整留在
 * turn WAL / daily journal / memory-primary，需要时由 memory.recall_episodic /
 * memory.recall_history / brain.recall 按需回忆。
 */

/** 存量遗留的旧摘要消息前缀（仅用于清理，不再生成/注入）。 */
const LEGACY_RECAP_PREFIX = "[session-recap]";
const LEGACY_RECAP_TITLE = "Earlier conversation recap:";
const LEGACY_RECAP_ECHO_SIGNATURE = "（本块为历史摘要";

/** 识别存量线程里遗留的旧摘要/回显消息（只做数据净化，不是上下文机制）。 */
function isLegacyRecapArtifact(msg: ChatCompletionMessageParam): boolean {
  if (!msg || typeof msg.content !== "string") return false;
  if (msg.role !== "assistant" && msg.role !== "system") return false;
  const text = stripTimestampText(msg.content);
  return (
    text.startsWith(LEGACY_RECAP_PREFIX) ||
    text.includes(LEGACY_RECAP_ECHO_SIGNATURE) ||
    text.startsWith(LEGACY_RECAP_TITLE)
  );
}

/** 原地/返回剔除遗留摘要消息（幂等；无遗留时原样返回）。 */
function dropLegacyRecapMessages(msgs: ChatCompletionMessageParam[]): ChatCompletionMessageParam[] {
  if (!msgs.some(isLegacyRecapArtifact)) return msgs;
  return msgs.filter((m) => !isLegacyRecapArtifact(m));
}

// 条内压缩配置：对「非最近 N 轮」的超长 assistant 消息做无损级压缩，
// 让同一 token 预算保留更多轮次，减少整条 drop 造成的信息断层。
const CHAT_LONG_ASSISTANT_MAX_CHARS = parseInt(
  process.env.CHAT_LONG_ASSISTANT_MAX_CHARS ?? "800",
  10,
);
const CHAT_COMPRESS_PRESERVE_RECENT_TURNS = 2;

const TIME_FRAME_PREFIX = "[timeframe:";

/**
 * 单条消息时间戳前缀：固定在消息首行，供 LLM 精确关联时间维度。
 * 格式：`[ts:ISO_LOCAL|WEEKDAY|RELATIVE]`，例：`[ts:2026-06-10 14:35:22|周二|3m ago]`。
 * 兼容历史 `[timeframe:...]` 前缀（旧数据 strip 掉即可，新写入统一用 `ts:`）。
 */
const TS_FRAME_PREFIX = "[ts:";
const TS_FRAME_REGEX = /^\[ts:[^\]]+\]\n?/;

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/**
 * 时区视角下的墙钟分量（2026-11-05 时间感知统一）。
 *
 * 为什么需要它：`[ts:]` 帧与【对话时间轴】此前全部用 `date.getHours()` 等
 * **服务器进程时区**渲染，而 system 的【当前时间】块用的是用户时区。用户
 * 在纽约时同一份 prompt 里两个钟差 12 小时，模型算「昨天/刚才」「你昨晚说的」
 * 必然出错。
 *
 * `timezone` 缺省时走本地 Date getter：零 Intl 开销，且与旧实现**逐字节一致**
 * ——保护既有线程的历史渲染与 prefix cache。传了才走 IANA 规则（DST 由 Intl
 * 处理，绝不手算偏移）。
 */
export type WallClock = {
  year: number;
  /** 1-12（与 getMonth()+1 对齐，避免调用方混淆两套月份口径） */
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** 0=周日 .. 6=周六 */
  weekday: number;
};

const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const WALL_CLOCK_FMT = new Map<string, Intl.DateTimeFormat>();

function wallClockFormatter(timezone: string): Intl.DateTimeFormat {
  let fmt = WALL_CLOCK_FMT.get(timezone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      weekday: "short",
    });
    if (WALL_CLOCK_FMT.size > 32) WALL_CLOCK_FMT.clear();
    WALL_CLOCK_FMT.set(timezone, fmt);
  }
  return fmt;
}

export function wallClock(date: Date, timezone?: string): WallClock {
  const local: WallClock = {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
    hour: date.getHours(),
    minute: date.getMinutes(),
    second: date.getSeconds(),
    weekday: date.getDay(),
  };
  const tz = timezone?.trim();
  if (!tz) return local;
  try {
    const parts = wallClockFormatter(tz).formatToParts(date);
    const num = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? 0);
    const weekdayRaw = (parts.find((p) => p.type === "weekday")?.value ?? "").slice(0, 3);
    const weekday = WEEKDAY_SHORT.indexOf(weekdayRaw as (typeof WEEKDAY_SHORT)[number]);
    return {
      year: num("year"),
      month: num("month"),
      day: num("day"),
      hour: num("hour") % 24,
      minute: num("minute"),
      second: num("second"),
      weekday: weekday >= 0 ? weekday : local.weekday,
    };
  } catch {
    // 非法时区（历史脏值）不得让 prompt 装配崩：退回本地口径
    return local;
  }
}

function formatLocalDateTime(date: Date, timezone?: string): string {
  const w = wallClock(date, timezone);
  return `${w.year}-${pad2(w.month)}-${pad2(w.day)} ${pad2(w.hour)}:${pad2(w.minute)}:${pad2(w.second)}`;
}

const WEEKDAY_CN = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"] as const;

function weekdayCn(date: Date, timezone?: string): string {
  return WEEKDAY_CN[wallClock(date, timezone).weekday] ?? "";
}

/**
 * 线程预算用的 token 粗估（**双重偏差修正**，2026-10-22）。
 *
 * 旧口径 `中文字数*1.5 + 英文词数*0.25` 在两个方向同时失真，而这两个失真叠加的
 * 后果极恶性：
 *  - 中文 1.5/字 ≈ 实测的 1.5-2 倍（审计校准值 K≈0.385 token/字符，中文段落
 *    约 0.6-0.9）→ 一段 6,042 字符的身份 system 被估成 5,234，**单条就吃掉
 *    MAX_CONTEXT_TOKENS=6000 的 87%**；
 *  - 英文按「词」×0.25 估 ≈ 实测的 0.4 倍（8,266 字符的域卡只估 1,580，
 *    真实 ≈3,200）→ 大块英文注入被当成便宜货放行。
 * 于是每轮都判超预算 → `smartTrimByTokens` 每轮折历史 → 线程永远在缩（SHRINK），
 * 前缀缓存从 message #2 起整段作废。改成按字符计、中文 0.9 / 非中文 0.3
 * （都略高于实测，留 15-25% 安全余量）。
 */
function estimateTokens(text: string | null | undefined): number {
  if (!text) return 0;
  const chineseChars = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
  const otherChars = text.length - chineseChars;
  return Math.ceil(chineseChars * 0.9 + otherChars * 0.3);
}

function estimateMessageTokens(msg: ChatCompletionMessageParam | null | undefined): number {
  if (!msg || typeof msg.role !== "string") return 0;
  let tokens = 2;
  if (typeof msg.content === "string") {
    tokens += estimateTokens(msg.content);
  } else if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (part.type === "text") {
        tokens += estimateTokens((part as { text?: string }).text);
      } else if (part.type === "image_url") {
        tokens += 500;
      }
    }
  }
  if ("tool_calls" in msg && Array.isArray((msg as { tool_calls?: unknown[] }).tool_calls)) {
    tokens += 50 * ((msg as { tool_calls: unknown[] }).tool_calls?.length ?? 0);
  }
  if (msg.role === "tool" && typeof msg.content === "string") {
    // 不设低封顶：压缩后的工具消息可达 4-7k 字符（≈3-5k token），按 1000 封顶会
    // 低估占用、让 MAX_CONTEXT_TOKENS 预算判断偏松而放行超限内容。
    tokens += estimateTokens(msg.content);
  }
  return tokens;
}

function timeOfDayLabel(date: Date, timezone?: string): string {
  const hour = wallClock(date, timezone).hour;
  if (hour < 5) return "deep night";
  if (hour < 8) return "early morning";
  if (hour < 12) return "morning";
  if (hour < 14) return "noon";
  if (hour < 18) return "afternoon";
  if (hour < 22) return "evening";
  return "late night";
}

function sameLocalDay(left: Date, right: Date, timezone?: string): boolean {
  const a = wallClock(left, timezone);
  const b = wallClock(right, timezone);
  return a.year === b.year && a.month === b.month && a.day === b.day;
}

function dayDiff(from: Date, to: Date, timezone?: string): number {
  const a = wallClock(from, timezone);
  const b = wallClock(to, timezone);
  const fromDay = Date.UTC(a.year, a.month - 1, a.day);
  const toDay = Date.UTC(b.year, b.month - 1, b.day);
  return Math.round((toDay - fromDay) / 86_400_000);
}

function describeRelativeTime(at: Date, now = new Date(), timezone?: string): string {
  const diffMs = now.getTime() - at.getTime();
  if (diffMs < 0) return "in the future";

  const diffMinutes = Math.floor(diffMs / 60_000);
  const diffHours = Math.floor(diffMs / 3_600_000);
  const diffDays = dayDiff(at, now, timezone);

  if (diffMinutes <= 1) return "just now";
  if (diffMinutes < 60) return `${diffMinutes}m ago`;
  if (sameLocalDay(at, now, timezone)) return `${diffHours}h ago`;
  if (diffDays === 1) return `yesterday ${timeOfDayLabel(at, timezone)}`;
  if (diffDays < 7) return `${diffDays}d ago`;
  if (diffDays < 14) return "last week";
  if (diffDays < 31) return `${Math.floor(diffDays / 7)}w ago`;
  if (diffDays < 62) return "last month";
  return `${Math.floor(diffDays / 30)}mo ago`;
}

/** 构造 LLM 可见的时间戳前缀：`[ts:YYYY-MM-DD HH:MM:SS|周X|relative]`。 */
export function buildMessageTimestampPrefix(
  at: Date,
  now: Date = new Date(),
  timezone?: string,
): string {
  return `${TS_FRAME_PREFIX}${formatLocalDateTime(at, timezone)}|${weekdayCn(at, timezone)}|${describeRelativeTime(at, now, timezone)}]`;
}

/** 提取消息首行的时间戳前缀；返回 null 表示无前缀。 */
export function readMessageTimestampPrefix(line: string): { prefix: string; rest: string } | null {
  const trimmed = line.trimStart();
  const tsMatch = trimmed.match(TS_FRAME_REGEX);
  if (tsMatch) {
    return { prefix: tsMatch[0].replace(/\n$/, ""), rest: trimmed.slice(tsMatch[0].length) };
  }
  if (trimmed.startsWith(TIME_FRAME_PREFIX)) {
    const newlineIdx = trimmed.indexOf("\n");
    const prefix = newlineIdx >= 0 ? trimmed.slice(0, newlineIdx) : trimmed;
    const rest = newlineIdx >= 0 ? trimmed.slice(newlineIdx + 1).trim() : "";
    return { prefix, rest };
  }
  return null;
}

/** 从 `[ts:YYYY-MM-DD HH:MM:SS|周X|relative]` 解析出原始 Date，便于持久化/排序。 */
export function parseMessageTimestamp(line: string): Date | null {
  const prefix = readMessageTimestampPrefix(line);
  if (!prefix) return null;
  const m = prefix.prefix.match(/\[ts:(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})\|/);
  if (!m?.[1]) return null;
  const normalized = m[1].replace(" ", "T");
  const ts = Date.parse(normalized);
  return Number.isNaN(ts) ? null : new Date(ts);
}

/** 从消息对象中尝试读取已注入的时间戳；用于恢复历史时保持原时间，避免重新打标后顺序乱跳。 */
function extractMessageTimestamp(msg: ChatCompletionMessageParam): Date | null {
  if (msg.role !== "user" && msg.role !== "assistant") return null;
  // P1（2026-10-11 通道分离）：新写入走 metadata；旧线程的内联帧走正文解析（读取兼容）。
  const fromMeta = readMessageTimestampMeta(msg);
  if (fromMeta) return fromMeta;
  if (typeof msg.content === "string") return parseMessageTimestamp(msg.content);
  if (Array.isArray(msg.content)) {
    for (const part of msg.content) {
      if (part && typeof part === "object" && (part as { type?: string }).type === "text") {
        const text = (part as { text?: string }).text ?? "";
        const ts = parseMessageTimestamp(text);
        if (ts) return ts;
      }
    }
  }
  return null;
}

// （2026-10-11 P1 通道分离）旧 annotateUserContentForLlm 已删除：Provider 不再给
// user 消息正文打时间帧，改为在构造消息对象时调 annotateMessageTimeMeta 写 metadata。

/** 容错解析时间帧文本里的本地时间（兼容残缺/变体帧，如模型复述出的 `[ts:...]周四[now]`）。 */
function parseFrameDateLoose(text: string): Date | null {
  const head = text.slice(0, 240);
  const m = head.match(/(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/);
  if (!m) return null;
  const ts = Date.parse(`${m[1]}T${m[2]}`);
  return Number.isNaN(ts) ? null : new Date(ts);
}

/** 时间轴单行条目。 */
type TimelineEntry = { date: Date; roleLabel: string };

// 2026-09-05 时间轴瘦身：线程裁剪后消息 ≤24 条 + recap，80 上限形同虚设；
// 收紧到 24 与线程上限对齐，并去掉相对时间段（「3m ago」每轮重算 → 该块字节
// 每轮全变、永远全价计费）。绝对时间 + system 当前时间已足够推算相对时间。
const TIMELINE_MAX_ENTRIES = 24;
const TIMELINE_HEADER =
  "【对话时间轴｜系统元数据】以下是此前各条消息的发生时间（本地时间，按自然日分组；" +
  "`- —— 日期 周X（今天/昨天/前天/N天前）——` 是分日行）。「现在」以 system 提示中的当前时间为准。" +
  "跨天的内容必须按日期或「昨天/前天」叙述，禁止说成「刚才/刚刚/今天」；" +
  "本块是系统注入的元数据，不是对话内容，严禁复述或引用本块格式。";
/** 分日行前缀：`- —— 2026-10-22 周四（昨天）——`（2026-10-23 时间锚修复）。 */
const TIMELINE_DAY_HEADER = "- —— ";

/** 自然日键（用户时区，YYYY-MM-DD）：分组用。 */
function dayKeyOf(date: Date, timezone?: string): string {
  const w = wallClock(date, timezone);
  return `${w.year}-${pad2(w.month)}-${pad2(w.day)}`;
}

/**
 * 相对日标签（2026-10-23「真实时间观」）：`（今天）/（昨天）/（前天）/（N天前）`。
 *
 * 绝对日期负责"可定位"，相对日负责"可叙述"——模型不必每轮自己做减法就能
 * 说出"昨天你说的"而不是"刚才你说"。跨天不变、同一天内字节恒定（护 prefix cache）。
 */
function relativeDayLabel(date: Date, now: Date, timezone?: string): string {
  const a = wallClock(date, timezone);
  const b = wallClock(now, timezone);
  const aDay = Date.UTC(a.year, a.month - 1, a.day);
  const bDay = Date.UTC(b.year, b.month - 1, b.day);
  const diffDays = Math.round((bDay - aDay) / 86_400_000);
  if (diffDays <= 0) return "（今天）";
  if (diffDays === 1) return "（昨天）";
  if (diffDays === 2) return "（前天）";
  return `（${diffDays}天前）`;
}

/**
 * 时间轴窗口选择（2026-10-23）：原实现硬 `slice(-24)`，跨天会话里窗口起点
 * 常常落在「今天」中间，昨天/前天的消息被整段切掉，注释里那句「会话跨度」
 * 也只剩最近几小时。改为**按天扩展**：先取最近 N 条，再把起点前移到该自然日
 * 的第一条（最多再向前扩 N 条做上界保护），让最后两个自然日至少各有一天完整锚点。
 */
function selectTimelineWindow(timeline: TimelineEntry[], timezone?: string): TimelineEntry[] {
  if (timeline.length <= TIMELINE_MAX_ENTRIES) return timeline;
  const hardStart = Math.max(0, timeline.length - TIMELINE_MAX_ENTRIES * 2);
  let from = timeline.length - TIMELINE_MAX_ENTRIES;
  const edgeDay = dayKeyOf(timeline[from]!.date, timezone);
  while (from > hardStart && dayKeyOf(timeline[from - 1]!.date, timezone) === edgeDay) from--;
  return timeline.slice(from);
}


export type TimestampFreeLlmView = {
  /** 供本次 LLM 请求使用的消息视图：历史正文已去 `[ts:]` 前缀，末尾前注入时间轴 system 消息。 */
  messages: ChatCompletionMessageParam[];
};

/**
 * 构造「无时间戳前缀」的 LLM 请求视图（根治时间戳帧复述泄漏）。
 *
 * 设计（2026-09-03）：
 * - 存储层不动：`[ts:...]` 前缀仍是线程消息的元数据载体（按天裁剪 / recap / 恢复 / 编辑
 *   都依赖解析它），绝不就地剥离调用方持有的线程消息。
 * - 视图层剥离：发往 LLM 的每条 user/assistant 正文剥掉首行前缀——模型上下文里不再有
 *   「每条消息都以 [ts: 开头」的强模仿模式，从根源消除复述诱因（system prompt 禁令
 *   打不过几百条 in-context 示范）。
 * - 时间轴补位：在最后一条 user 消息（本轮输入）之前插入一个 system 块，按发生顺序
 *   一次性给出全部时间（绝对时间 + 请求时现算的相对时间），时间关联能力不回退。
 *   块位于上下文尾部，每轮只有它之后的字节变化（本来也只有本轮新消息），prefix cache
 *   命中率与旧方案持平。
 * - 克隆式：只克隆被剥离的消息对象，其余消息与输入共享同一对象引用（调用方可据此
 *   用对象身份区分「视图新增」与「线程原有」，做工具循环后的回写）。
 */
/** 克隆消息对象并透传 clientMessageId 反向索引（编辑/删除按它定位线程消息）。 */
function cloneMessageWithClientId(
  msg: ChatCompletionMessageParam,
  content: ChatCompletionMessageParam["content"],
): ChatCompletionMessageParam {
  const cloned = { ...msg, content } as ChatCompletionMessageParam;
  copyUserMessageClientId(msg, cloned);
  return cloned;
}

/**
 * 视图层剥离线程内部元数据（`__clientMessageId`，仅落盘定位用）。
 * 只在真的带该字段时才克隆（沿用「绝不就地改线程对象」的原则），并把反向索引透传给克隆。
 * 正常路径上恢复线程时已吸收并剥掉，这里是不让字段漏进 LLM 请求体的兜底。
 */
function stripPersistedClientIdField(
  msg: ChatCompletionMessageParam,
): ChatCompletionMessageParam {
  const clientId = readPersistedClientIdField(msg);
  if (!clientId) return msg;
  const cloned = { ...(msg as unknown as Record<string, unknown>) };
  delete cloned[PERSISTED_CLIENT_ID_FIELD];
  const out = cloned as unknown as ChatCompletionMessageParam;
  copyUserMessageClientId(msg, out);
  return out;
}

export type TimestampFreeLlmViewOptions = {
  /**
   * 注入层时间锚基准时刻（2026-10-09）：给 recap 行算「距今多久」、给时间轴算
   * 「今天/昨天」用。默认取当前时间；测试可注入固定时刻。仅影响视图克隆，存储不动。
   */
  now?: Date;
  /**
   * 用户 IANA 时区（2026-11-05）：时间轴与 `[ts:]` 帧必须与【当前时间】块同源。
   * 缺省＝服务器进程时区（旧行为，逐字节兼容）；非法值自动退回本地口径。
   */
  timezone?: string;
};

/** 对话消息纯文本（字符串 / 多模态 text part 拼接），用于结构去重比较。 */
function plainDialogText(msg: ChatCompletionMessageParam | undefined): string {
  if (!msg) return "";
  const c = (msg as { content?: unknown }).content;
  if (typeof c === "string") return c;
  if (Array.isArray(c)) {
    return c
      .map((p) =>
        p && typeof p === "object" && (p as { type?: string }).type === "text"
          ? String((p as { text?: string }).text ?? "")
          : "",
      )
      .join("");
  }
  return "";
}

/** 去重比较口径：剥掉时间戳帧前缀、折叠空白（只做确定性结构比较，不做语义“复读判定”）。 */
function normalizeDialogTextForDedupe(text: string): string {
  return text
    .replace(/^\[ts:[^\]]+\]\s*/i, "")
    .replace(/^\[timeframe:[^\]]+\]\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * 相邻同文 assistant 折叠（结构不变量，2026-12-29）。
 *
 * 只认「紧邻 + 规范化后完全相同」的 assistant——同一轮里被回写 + 兜底双写出来的
 * 重复记录；不做任何相似度/语义判定（正常跨轮相近措辞不受影响：跨轮之间必有
 * user 消息隔开，不是紧邻）。返回被折叠的条数。
 */
function collapseAdjacentDuplicateAssistantMessages(
  msgs: ChatCompletionMessageParam[],
): number {
  let removed = 0;
  for (let i = 1; i < msgs.length; ) {
    const prev = msgs[i - 1];
    const cur = msgs[i];
    if (prev?.role === "assistant" && cur?.role === "assistant") {
      const a = normalizeDialogTextForDedupe(plainDialogText(prev));
      const b = normalizeDialogTextForDedupe(plainDialogText(cur));
      if (a && a === b) {
        // 保留带展示快照（__presentation）或先入的那条，元数据不丢
        const prevHasPres =
          (prev as { __presentation?: unknown }).__presentation != null;
        const curHasPres =
          (cur as { __presentation?: unknown }).__presentation != null;
        if (!prevHasPres && curHasPres) msgs[i - 1] = cur;
        msgs.splice(i, 1);
        removed++;
        continue;
      }
    }
    i++;
  }
  return removed;
}

/**
 * 模型可见视图的对话级规范折叠（2026-12-29）：相邻同角色同文的 user/assistant
 * 只留一条（只作用于视图副本，不改存储/UI）。旧线程里的双写脏数据即使没被
 * 存量治愈清掉，也不会以「同一句说两遍」的形态回灌给 LLM。
 */
function foldAdjacentIdenticalDialogMessages(
  msgs: ChatCompletionMessageParam[],
): ChatCompletionMessageParam[] {
  const out: ChatCompletionMessageParam[] = [];
  let changed = false;
  for (const m of msgs) {
    const prev = out[out.length - 1];
    if (
      prev &&
      m &&
      (m.role === "assistant" || m.role === "user") &&
      prev.role === m.role
    ) {
      const a = normalizeDialogTextForDedupe(plainDialogText(prev));
      const b = normalizeDialogTextForDedupe(plainDialogText(m));
      if (a && a === b) {
        changed = true;
        continue;
      }
    }
    out.push(m);
  }
  return changed ? out : msgs;
}

export function buildTimestampFreeLlmView(
  msgs: ChatCompletionMessageParam[],
  options: TimestampFreeLlmViewOptions = {},
): TimestampFreeLlmView {
  const now = options.now ?? new Date();
  const tz = options.timezone?.trim() || undefined;
  const timeline: TimelineEntry[] = [];
  const view = dropLegacyRecapMessages(msgs).map((raw) => {
    // 内部元数据先剥掉：它既不参与时间轴，也不该出现在发往 LLM 的正文里。
    // P1：时间戳 metadata（__ts）同样只属于线程内部——但时间轴要用它，先取再剥。
    const metaDate = readMessageTimestampMeta(raw);
    const msg = stripPersistedPresentationField(
      stripPersistedTsField(stripPersistedClientIdField(raw)),
    );
    if (msg.role === "system") return msg;
    if (msg.role !== "user" && msg.role !== "assistant") return msg;
    const roleLabel = msg.role === "user" ? "用户" : "助手";

    if (Array.isArray(msg.content)) {
      const parts = msg.content;
      const textIdx = parts.findIndex(
        (part) => part && typeof part === "object" && (part as { type?: string }).type === "text",
      );
      if (textIdx < 0) return msg;
      const part = parts[textIdx] as { type: "text"; text: string };
      const original = part.text ?? "";
      const date = metaDate ?? extractMessageTimestamp(msg) ?? parseFrameDateLoose(original);
      const stripped = stripLeadingTimestampFrames(original);
      if (date) {
        timeline.push({ date, roleLabel });
      }
      if (stripped === original) return msg;
      const clonedParts = parts.slice();
      clonedParts[textIdx] = { ...part, text: stripped };
      return cloneMessageWithClientId(msg, clonedParts);
    }

    if (typeof msg.content !== "string") return msg;
    const original = msg.content;
    const date = metaDate ?? extractMessageTimestamp(msg) ?? parseFrameDateLoose(original);
    const stripped = stripLeadingTimestampFrames(original);
    if (date) {
      timeline.push({ date, roleLabel });
    }
    if (stripped === original) return msg;
    return cloneMessageWithClientId(msg, stripped);
  });

  // 时间锚注入点：**最后一条 user 消息之后（视图末尾）**。
  //
  // 2026-10-23（用户拍板）：**删除按需闸**。旧实现只在"本轮出现时间词"时才放行
  // 【对话时间轴】，普通续聊轮历史消息零时间信息——模型只能把昨天当今天。
  // 现在只要有 ≥2 条带时间的消息就**每轮注入完整时间轴**（按自然日分组 +
  // 相对日标签）。模型可见性不变，仍覆盖全部历史消息时间。
  //
  // 2026-12-24（第四轮跨轮缓存修复）：从「u_last 之前」移到「u_last 之后」。
  // 时间轴每轮新增行、总数也变化；放在 u_last 前会把历史区切成两段，上一轮请求
  // 与下一轮请求只能命中到时间轴之前。移到末尾后，历史 u1→a1→…→u_last 逐字节
  // 连续，时间轴/tail/工具守则统一属于「最新 user 之后的本轮动态区」。
  // 该块有 markTurnScaffold 标记，轮末不会落库，因此不会污染持久历史。
  if (timeline.length >= 2) {
    let lastUserIdx = -1;
    for (let i = view.length - 1; i >= 0; i--) {
      if (view[i]?.role === "user") {
        lastUserIdx = i;
        break;
      }
    }
    const first = timeline[0]!;
    const last = timeline[timeline.length - 1]!;
    const rows: string[] = [];
    let currentDay = "";
    for (const entry of selectTimelineWindow(timeline, tz)) {
      // 分日行：硬 slice 的窗口里「今天 14:30 / 今天 09:10 / 昨天 23:40」混排时，
      // 模型只能逐行比较绝对时间；插一条 `—— 2026-10-22 周四（昨天）——` 把
      // 「哪几条属于同一天、距现在几天」变成结构而非推理。
      const dayKey = dayKeyOf(entry.date, tz);
      if (dayKey !== currentDay) {
        currentDay = dayKey;
        rows.push(
          `${TIMELINE_DAY_HEADER}${dayKey} ${weekdayCn(entry.date, tz)}${relativeDayLabel(entry.date, now, tz)} ——`,
        );
      }
      // 不再拼相对时间段（「3m ago」每轮重算会让整个块字节每轮变化）：
      // 绝对时间 + 分日相对标签 + system 当前时间，已足够精确到分钟。
      rows.push(`- ${formatLocalDateTime(entry.date, tz)} ${weekdayCn(entry.date, tz)} ${entry.roleLabel}`);
    }
    // 会话跨度：时间轴会被窗口截断，截断后模型只看得到最近若干条，容易把
    // "这段对话就是今天开始的"当成事实。首行给出完整跨度（含窗口外的首条）。
    rows.unshift(
      `- 本段对话跨度：${formatLocalDateTime(first.date, tz)} → ${formatLocalDateTime(last.date, tz)}` +
        `（共 ${timeline.length} 条有时间的消息）`,
    );
    const timelineMsg: ChatCompletionMessageParam = markTurnScaffold({
      role: "system",
      content: `${TIMELINE_HEADER}\n${rows.join("\n")}`,
    });
    view.push(timelineMsg);
  }

  // 视图规范化（2026-12-29）：相邻同文 user/assistant 折叠——旧线程双写脏数据
  // 不以「同一句在上下文里出现两遍」回灌给模型（只动视图副本，不改存储）。
  return { messages: foldAdjacentIdenticalDialogMessages(view) };
}

/** 比较一条 user 消息的纯文本是否等于 `incoming`（去时间戳前缀后比较，避免重复追加）。 */
function userMessageTextMatches(msg: ChatCompletionMessageParam, incoming: string): boolean {
  if (msg.role !== "user") return false;
  if (typeof msg.content === "string") {
    const parsed = readMessageTimestampPrefix(msg.content);
    return (parsed?.rest ?? msg.content).trim() === incoming.trim();
  }
  if (Array.isArray(msg.content)) {
    const first = msg.content[0];
    if (first && typeof first === "object" && (first as { type?: string }).type === "text") {
      const text = (first as { text?: string }).text ?? "";
      const parsed = readMessageTimestampPrefix(text);
      return (parsed?.rest ?? text).trim() === incoming.trim();
    }
  }
  return false;
}

/**
 * 时间戳标注（P1 通道分离版，2026-10-11）：正文不写任何帧文本，时刻存消息 metadata
 * （`__ts`，随线程落盘）。语义与旧 annotateTimeframe 对齐：
 * - 已有 metadata → 冻结不刷新（P0-1 字节级稳定语义）；
 * - 旧线程的内联 `[ts:]/[timeframe:]` 帧 → 顺手迁移出正文（metadata 接管原时刻）；
 * - 都没有 → 打上 `at`。
 * LLM 的【对话时间轴】由 buildTimestampFreeLlmView 从 metadata 构造，正文即「人说的话」。
 */
function annotateMessageTimeMeta(
  msg: ChatCompletionMessageParam,
  at: Date,
): ChatCompletionMessageParam {
  if (msg.role !== "user" && msg.role !== "assistant") return msg;
  if (readMessageTimestampMeta(msg)) return msg; // 已有 → 冻结
  if (typeof msg.content === "string") {
    const parsed = readMessageTimestampPrefix(msg.content);
    if (parsed) {
      // 旧线程内联帧迁移：正文剥帧、metadata 接管原时刻（随下一轮落盘固化）
      tagMessageTimestampMeta(msg, parseMessageTimestamp(msg.content) ?? at);
      const cleaned = parsed.rest.trim();
      return cleaned === msg.content.trim() && cleaned === msg.content
        ? msg
        : { ...msg, content: cleaned };
    }
  }
  tagMessageTimestampMeta(msg, at);
  return msg;
}

function stripTimestampText(content: string): string {
  const parsed = readMessageTimestampPrefix(content);
  return (parsed?.rest ?? content).trim();
}

function annotateMessageIfNeeded(
  msg: ChatCompletionMessageParam,
  at: Date,
  now: Date = new Date(),
): ChatCompletionMessageParam {
  return annotateMessageTimeMeta(msg, at);
}

/**
 * 恢复/落盘补帧专用：只用消息自身携带的时间戳刷新 ts 帧。
 *
 * 没有时间戳的历史消息（客户端桥灌入的存量、极旧数据）宁可不打帧，也**不能**
 * 兜底打 `now`——打上 now 等于把历史伪装成「刚刚」，模型会把旧对话当现事承接：
 * 实测（2026-09-13）昨天的错误回答被整体盖成 just now 后，模型把「刘浩存在成都」
 * 当成当前对话已确立的事实复读，连 search_web 都不调。与 recap 块的修法同哲学：
 * 未知时间 ≠ 当前时间。
 */
function annotateMessageWithOwnTimeOrKeep(
  msg: ChatCompletionMessageParam,
  now: Date = new Date(),
): ChatCompletionMessageParam {
  const at = extractMessageTimestamp(msg);
  if (!at) return msg;
  return annotateMessageIfNeeded(msg, at, now);
}

/**
 * 存量迁移（2026-10-13 根修，assistant 通道清零）：旧版线程里以 assistant 角色
 * 落库的内部帧（[上一轮回复中断…] / [上一轮工具调用…] / [后台任务记录]）一次性
 * 迁为 system——恢复路径 + 轮次收口双入口触发，旧线程立即脱离「assistant 复读
 * 诱导」结构，与 recap 的 P0-B 迁移（2026-10-12）同款。只迁角色不动内容，
 * 事实语义（工具名/结果摘要）原样保留。
 */
function migrateLegacyAssistantInternalFrame(
  msg: ChatCompletionMessageParam,
): ChatCompletionMessageParam {
  if (msg.role !== "assistant") return msg;
  const content = typeof msg.content === "string" ? msg.content : "";
  if (!content || !isInternalFrameText(content)) return msg;
  return { ...msg, role: "system", content };
}

/**
 * 从根源折叠「已完成的 tool_call 链」，防止串台。
 *
 * 根源问题：OpenAI 协议里 tool 消息没有「轮次边界」。一轮工具调用完成后，thread 里留下
 *   assistant(tool_calls) → tool → tool → assistant(content)
 * 下一轮 LLM 看到这些 raw tool 结果，会把它们当成「刚发生的事」去承接，导致回复开头出现
 * 「哈哈被你看穿了，我刚查 XX 没查到」之类的串台。
 *
 * 旧方案（已废弃）：closeIncompleteToolTurns 在下一轮 user 消息 push 后才插入 system 分隔提示，
 * 靠 prompt「恳求」LLM 别串台——治标不治本，raw tool 结果仍在 thread 里。
 *
 * 新方案（根源）：在轮次完成的瞬间（afterTurnCompleted），把已完成的 tool_call 链折叠成
 * 单条干净的 assistant 消息，彻底移除 tool 角色消息。LLM 下一轮根本看不到 raw tool 结果，
 * 无法串台。折叠时保留最终 assistant 回复的正文与时间戳，不丢失语义。
 *
 * 折叠规则：
 *   assistant(tool_calls, 无content) → tool* → assistant(content)
 *   压缩为：
 *   assistant(content)
 *
 * 未完成的 tool_call 链（无后续 assistant(content)，如被新消息打断）：折叠为单条
 * system 角色动作台账（2026-10-13 根修，原为 assistant 占位帧——assistant 角色
 * 是复读诱导的结构根源，见 buildActionLedgerContent 注释），明确标注已调用的
 * 工具与结果，避免 LLM 把孤立的 tool_calls 当成当前轮语境。
 *
 * 幂等：已是普通 assistant（无 tool_calls）的消息不会被重复处理。
 */
function hasToolCalls(msg: ChatCompletionMessageParam): boolean {
  const toolCalls = (msg as { tool_calls?: unknown }).tool_calls;
  return Array.isArray(toolCalls) && toolCalls.length > 0;
}

/**
 * 中断/空回复工具链的事实化记录（2026-10-13 根修：assistant 通道清零）。
 *
 * 事实抽取逻辑与旧 buildInterruptedToolChainNotice 完全一致（工具名 + 展平结果摘录），
 * 唯一变化是**出口换通道**：旧版把这段文本以 assistant 角色写进线程——assistant 在
 * 模型视角里是「我上一轮说过的话」，对它复读/续写是 LLM 原生行为，出口净化叠几层
 * 都是在对抗生成倾向（2026-10-13 手机端气泡复读事故的结构根源）。新版作为 system
 * 角色「动作台账」下发——system 是「给模型看的上下文」，与 session-recap 的 P0-B
 * 迁移（2026-10-12）同哲学。
 *
 * 单行契约不变：模型若复读台账文本，出口剥离器（stripInternalFrames 整行删除）
 * 需要整行命中 `[动作台账…]` 才拦得住，多行会让帧剥离器只删首行（2026-10-11 实测）。
 */
function buildActionLedgerContent(
  msgs: ChatCompletionMessageParam[],
  start: number,
  end: number,
  completed: boolean,
): string {
  const toolNames: string[] = [];
  const resultSnippets: string[] = [];
  for (let k = start; k < end && k < msgs.length; k++) {
    const m = msgs[k];
    if (!m) continue;
    if (m.role === "assistant" && hasToolCalls(m)) {
      for (const tc of (m as { tool_calls?: Array<{ function?: { name?: string } }> }).tool_calls ?? []) {
        const name = tc?.function?.name?.trim();
        if (name) toolNames.push(name);
      }
    } else if (m.role === "tool") {
      const raw = typeof m.content === "string" ? m.content.trim() : "";
      if (raw) {
        // 2026-10-08 根源修复：tool 消息首行恒为 `[不可信内容围栏 source=tool:x]`
        // （untrusted-content.ts），此前直接摘录，把围栏头抄进了占位文本——
        // 这就是「[上一轮回复中断…[不可信内容围栏…]」黏在同一条气泡里的成因。
        // 摘录前先剥掉围栏标签外壳（保留块内真实数据——那是「已办了什么」的事实），
        // 只留真正的工具数据。
        // 2026-10-11：摘录必须「无围栏标签、无括号、单行」——① 行内出现的围栏标签
        // （stripInternalFrameMarkup 只剥独立标签行）要按 token 剥；② 帧里的原始 JSON
        // 含 `]`，会让 stripInternalFrames 的整行删除正则（`\[[^\]]*\]`）在 JSON 数组
        // 括号处提前截断，模型复读该帧时只有首行被剥、JSON 续行原样漏进气泡（实盘探针
        // 实证）。摘录只承担「办了什么」的事实语义，括号/花括号一律展平。
        const cleaned = stripInternalFrameMarkup(raw)
          .replace(/\[\/?(?:不可信内容围栏|session-recap)[^\]]*\]/g, "")
          .replace(/\s+/g, " ")
          .trim();
        const firstLine = cleaned.split("\n")[0]?.trim() ?? "";
        if (!firstLine || isInternalFrameText(firstLine)) continue;
        const flat = firstLine.replace(/[\[\]{}]/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
        if (flat) {
          resultSnippets.push(flat);
        }
      }
    }
  }
  const parts: string[] = ["[动作台账]"];
  if (toolNames.length > 0) {
    parts.push(`期间已调用工具 ${toolNames.join("、")}（共 ${toolNames.length} 次）`);
    if (resultSnippets.length > 0) {
      parts.push(`，收到结果：${resultSnippets.join("；")}。`);
    } else {
      parts.push("（结果未回传）。");
    }
    if (completed) {
      parts.push("工具已执行完成但未生成可见回复——引用本事项前先查证实际状态。");
    } else {
      parts.push(
        "这些动作可能已实际生效——引用本事项前先查证实际状态，",
        "不要把它当作用户重复请求或未处理的悬空事项重新提起。本轮未生成可见回复。",
      );
    }
  } else {
    parts.push(
      completed
        ? "工具已执行完成但未生成可见回复。"
        : "未产生任何工具动作，本轮未生成可见回复。",
    );
  }
  return parts.join("");
}

/**
 * 移除会话中间（index > 0）的 transient system 消息，只保留 msgs[0] 的主 system prompt。
 * tool loop 会把「工具调用原则」等临时指令 push 进 messages（即 thread 数组），
 * 若不清理会逐轮累积，污染后续轮次的对话历史，导致 LLM 丢失对前文的感知。
 */
function removeTransientSystemMessages(msgs: ChatCompletionMessageParam[]): void {
  if (msgs.length <= 1) return;
  let write = 1;
  for (let read = 1; read < msgs.length; read++) {
    const msg = msgs[read];
    if (msg.role === "system") {
      // 动作台账（[动作台账]…）等以内部帧标签起头的 system 上下文豁免清理。
      const content = typeof msg.content === "string" ? msg.content : "";
      if (isInternalFrameText(content)) msgs[write++] = msg;
      continue;
    }
    msgs[write++] = msg;
  }
  msgs.length = write;
}

export function foldCompletedToolChains(
  msgs: ChatCompletionMessageParam[],
  now: Date = new Date(),
): boolean {
  if (msgs.length < 2) return false;
  const result: ChatCompletionMessageParam[] = [];
  let i = 0;
  let changed = false;

  while (i < msgs.length) {
    const msg = msgs[i];

    // 检测 assistant(tool_calls) 起始，折叠整条工具链（含多轮）为单条最终 assistant(content)
    if (msg && msg.role === "assistant" && hasToolCalls(msg)) {
      let j = i;
      let finalAssistant: ChatCompletionMessageParam | null = null;

      // 向前扫描：跳过连续的 assistant(tool_calls) → tool* 段，直到最终 assistant(content) 或链被打断
      while (j < msgs.length) {
        const m = msgs[j];
        if (m.role === "assistant") {
          if (hasToolCalls(m)) {
            j++;
            while (j < msgs.length && msgs[j].role === "tool") {
              j++;
            }
            continue;
          }
          finalAssistant = m;
          j++;
          break;
        }
        break; // 遇到非 assistant 消息（如新的 user）→ 链被打断
      }

      if (finalAssistant) {
        const content =
          typeof finalAssistant.content === "string" ? finalAssistant.content.trim() : "";
        if (content) {
          result.push(finalAssistant);
        } else {
          // 2026-10-13 根修（assistant 通道清零）：空回复占位帧
          // `[上一轮工具调用已完成但未生成可见回复]` 不再以 assistant 角色落线程
          // （assistant 角色是复读诱导的结构根源，见 P0-B 注释），改为 system
          // 角色动作台账，事实语义不丢。
          const ledger: ChatCompletionMessageParam = {
            role: "system",
            content: buildActionLedgerContent(msgs, i, j, true),
          };
          result.push(annotateMessageTimeMeta(ledger, now));
        }
        changed = true;
        i = j;
        continue;
      }

      // 未完成的 tool_call 链：assistant(tool_calls) → tool*（无后续 assistant content）
      // 2026-09-08：记录必须携带已执行的工具事实——空话式「未生成完整回复」会被
      // recap 记成「用户重复请求…未完成」，诱导 agent 反复重问已办成的事
      // （实测：两条提醒已创建成功，agent 却在后续轮次反复追问「要提前多久叫你」）。
      // 2026-10-13 根修：事实记录从 assistant 占位帧改道 system 角色动作台账——
      // assistant 通道只允许出现模型真实输出的用户可见回复。
      const ledger: ChatCompletionMessageParam = {
        role: "system",
        content: buildActionLedgerContent(msgs, i, j, false),
      };
      result.push(annotateMessageTimeMeta(ledger, now));
      changed = true;
      i = j;
      continue;
    }

    result.push(msg);
    i++;
  }

  if (changed) {
    msgs.length = 0;
    msgs.push(...result);
  }
  return changed;
}

/** P1（2026-10-11 通道分离）：旧 annotateUserContentIfString 已废——正文不再打时间帧，
 *  时刻统一走 annotateMessageTimeMeta 写消息 metadata。本函数仅保留多模态内容透传。 */
function passthroughUserContent(
  content: ChatCompletionMessageParam["content"],
): ChatCompletionMessageParam["content"] {
  return content;
}

export class ChatThreadStore {
  private readonly history = new Map<string, ChatCompletionMessageParam[]>();

  /**
   * 可选的「会话首条 system」提供者。
   *
   * 设计目的：让 RuntimeKernel minimal 模式下，sessionSys（薄身份 system）由 thread-store
   * 在会话首次创建时一次性写入 msgs[0]，provider 后续轮次不再覆盖——
   * 真正实现"首轮注入一次"，而不是"每轮重发但靠 prefix cache"。
   *
   * 协议：回调返回非空字符串时，thread-store 在新建会话时用它作为 msgs[0]；
   * 返回 null/undefined 时回退 defaultSystemPrompt（旧行为）。
   *
   * 模型无关性：该机制只影响 msgs[0] 内容，与具体 provider 模型解耦——
   * OpenAI / Kimi / DeepSeek / Claude 等所有 OpenAI-compatible provider 都遵循
   * "msgs[0] = system message" 的统一协议。
   */
  private sessionSystemProvider: (() => string | null | undefined) | null = null;

  constructor(private readonly persistence: ChatThreadPersistence | null) {}

  /**
   * 注入会话首条 system 提供者（通常由 bootstrap 调用，传入 RuntimeKernel.buildSessionSystem）。
   * 传 null 解除注入，回退 defaultSystemPrompt 行为。
   */
  setSessionSystemProvider(provider: (() => string | null | undefined) | null): void {
    this.sessionSystemProvider = provider;
  }

  clearSession(sessionId: string): void {
    this.history.delete(sessionId);
    this.persistence?.deleteSession(sessionId);
  }

  thread(sessionId: string, defaultSystemPrompt: string): ChatCompletionMessageParam[] {
    const sessionSys = this.sessionSystemProvider?.() ?? null;
    let t = this.history.get(sessionId);
    if (!t) {
      t = adoptLegacyMasterDelegateThread(this.history, sessionId);
    }
    if (!t) {
      // master 委派层删除后的所有权迁移：裸 actorId 主线程缺失时从 master: 收养
      t = adoptPrimaryThreadFromMasterThread(this.history, sessionId);
    }
    if (!t && this.persistence) {
      t = this.restoreThreadFromPersistence(
        sessionId,
        sessionSys ?? defaultSystemPrompt,
      ) ?? undefined;
    }
    if (!t && this.persistence && !sessionId.includes(":")) {
      // 持久层同规则收养：裸会话无落盘数据但存量 master:{actorId} 有 → 复制恢复
      t = this.restoreThreadFromPersistence(
        masterChatSessionId(sessionId),
        sessionSys ?? defaultSystemPrompt,
      ) ?? undefined;
      if (t) this.history.set(sessionId, t);
    }
    if (!t) {
      t = [{ role: "system", content: sessionSys ?? defaultSystemPrompt }];
      this.history.set(sessionId, t);
    }
    // 防串台已根源解决：afterTurnCompleted 在轮次完成时调用 foldCompletedToolChains
    // 移除 raw tool 结果。这里无需再做事后隔断。
    return t;
  }

  /**
   * 只读窥线程（GET /api/chat-data/history 用）：内存 → 收养 → 持久层恢复，
   * 全部未命中返回 null，**不创建空线程**（GET 必须无副作用，避免凭空建上下文）。
   * 恢复路径与 thread() 同源（restoreThreadFromPersistence 内部会缓存进内存，
   * 与下一次真实对话的恢复行为一致）。
   */
  peekThread(sessionId: string): ChatCompletionMessageParam[] | null {
    let t = this.history.get(sessionId);
    if (!t) {
      t = adoptLegacyMasterDelegateThread(this.history, sessionId);
    }
    if (!t) {
      t = adoptPrimaryThreadFromMasterThread(this.history, sessionId);
    }
    if (!t && this.persistence) {
      t = this.restoreThreadFromPersistence(sessionId, this.sessionSystemProvider?.() ?? "") ?? undefined;
    }
    return t ?? null;
  }

  /**
   * 按持久层数据恢复一个会话线程（system 头 + 时间戳补帧 + 落盘 clientMessageId 回灌）。
   * @returns 恢复出的线程（已存入内存），持久层没数据时 null
   */
  private restoreThreadFromPersistence(
    sessionId: string,
    systemPrompt: string,
  ): ChatCompletionMessageParam[] | null {
    const restored = this.persistence?.loadRestoredMessages(sessionId);
    if (!restored?.length) return null;
    const now = new Date();
    const t: ChatCompletionMessageParam[] = [
      { role: "system", content: systemPrompt },
      ...repairKimiAssistantToolCallReasoning(
        compactValidChatMessages(
          restored.map((msg) =>
            annotateMessageWithOwnTimeOrKeep(migrateLegacyAssistantInternalFrame(msg), now),
          ),
        ),
      ),
    ];
    // 存量净化：旧增量摘要遗留的 [session-recap]/回显消息在恢复路径一次性剔除。
    const purged = dropLegacyRecapMessages(t);
    if (purged.length !== t.length) {
      t.length = 0;
      t.push(...purged);
    }
    // 顺序不能反：先把落盘字段重新灌回反向索引，再剥掉字段。两者都必须在**最终**线程
    // 对象上做（索引按对象身份索引，灌到克隆前的中间产物等于没灌）。
    absorbPersistedClientIds(t);
    this.history.set(sessionId, t);
    return t;
  }

  /**
   * 变更类操作（按 clientMessageId 删除/编辑/定位）前取线程。
   *
   * 为什么需要它：{@link thread} 的惰性恢复只在「读线程」时发生，而删除/编辑入口
   * 直接读 `this.history`——进程刚重启（或该会话本进程还没聊过）时线程不在内存，
   * 这些操作会一律以 `session_not_found` 静默失败，用户侧表现为「点了删除没反应」。
   * 这里先按持久层恢复一次再操作。
   *
   * 与 {@link thread} 的区别：持久层也没数据时返回 null，**不**给未知会话凭空建
   * 一个空线程（一次删除请求不该产生上下文）。
   */
  private threadForClientIdOperation(
    sessionId: string,
  ): ChatCompletionMessageParam[] | null {
    const resident = this.history.get(sessionId);
    if (resident) return resident;
    const persistence = this.persistence;
    if (!persistence) return null;
    const hasPersisted =
      persistence.hasPersistedMessages(sessionId) ||
      (!sessionId.includes(":") &&
        persistence.hasPersistedMessages(masterChatSessionId(sessionId)));
    if (!hasPersisted) return null;
    // 恢复逻辑复用 thread()（含 master:{actorId} 存量收养 + clientMessageId 回灌），
    // 不另写一套，避免两处漂移。
    return this.thread(sessionId, this.sessionSystemProvider?.() ?? "");
  }

  /**
   * 裁剪预算口径（2026-10-22 修正）：`MAX_CONTEXT_TOKENS` 只约束**对话段**
   * （recap + 近期窗口），不再把 system 段算进去。
   *
   * 为什么：system 段是固定成本（身份 + 域卡 ≈ 12.8k 字符），且整段进前缀缓存，
   * 每轮近乎零成本；把它算进 6000 预算后，真实长度的对话每轮都判超限 →
   * 每轮走 smartTrimByTokens → 每轮重建 recap → recap 位于 messages 段最前面，
   * 每轮都在 index 1 砍断前缀，整个对话段每轮全价重付。
   * 实测（`PREFIX_DEBUG=1`，700 字符/轮的探针）：旧口径 `diffAt=1` 每轮必现、
   * 命中率 69~74%、窗口被压到 10 条；只算对话段后窗口恢复 12 条、折叠回到约 4 轮一批。
   *
   * 回滚：`AGENT_TRIM_INCLUDE_SYSTEM=1` 恢复「system 计入预算」的旧口径。
   */
  private systemTokensInBudget(sys: ChatCompletionMessageParam | undefined): number {
    if (process.env.AGENT_TRIM_INCLUDE_SYSTEM !== "1") return 0;
    return sys ? estimateMessageTokens(sys) : 0;
  }

  /** 对话段（第 0 条 system 之外的全部消息）估算 token。 */
  private historyTokensOf(msgs: ChatCompletionMessageParam[]): number {
    let sum = 0;
    for (let i = 1; i < msgs.length; i++) sum += estimateMessageTokens(msgs[i]);
    return sum;
  }

  trimThread(msgs: ChatCompletionMessageParam[], maxMessages?: number, sessionId?: string): void {
    const compacted = sanitizeToolCallMessageChain(compactValidChatMessages(msgs), "[chat-thread-store]");
    msgs.length = 0;
    msgs.push(...repairKimiAssistantToolCallReasoning(compacted));

    const shortTerm = shortTermConfig();
    const config = {
      ...DEFAULT_SMART_TRIM_CONFIG,
      maxMessages: maxMessages ?? shortTerm.maxMessages,
      maxTokens: shortTerm.maxTokens,
    };

    if (process.env.PREFIX_DEBUG === "1") {
      console.log(
        `[trim-entry] n=${msgs.length} sid=${sessionId ?? "-"} ` +
          msgs
            .map((m, i) => {
              const raw = typeof m.content === "string" ? m.content : "[arr]";
              return `#${i}:${m.role}:${raw.slice(0, 18).replace(/\s+/g, " ")}`;
            })
            .join(" | "),
      );
    }

    // 短期上下文唯一策略：按条数硬截断 + token 兜底（增量摘要已下线）。
    this.trimByTruncation(msgs, config, sessionId);
  }

  /**
   * 硬截断模式（2026-12-31 终稿）：以 turn 组为最小单位整组保留/丢弃，
   * token 预算为主、条数硬顶兜底，窗口恒为连续尾巴（不按显著性跳条挖洞）。
   * 滑出窗口的旧消息仍完整留在 WAL / episodic / 长期记忆，需要时由程序侧
   * 召回控制器按线索注入原文证据。
   */
  private trimByTruncation(
    msgs: ChatCompletionMessageParam[],
    config: typeof DEFAULT_SMART_TRIM_CONFIG,
    sessionId?: string,
  ): void {
    if (msgs.length <= 1) return;
    const sys = msgs[0];
    // 清掉旧线程遗留的 [session-recap] 摘要消息（机制已下线）。
    let body = dropLegacyRecapMessages(msgs.slice(1));
    // 条内确定性压缩（非最近 2 轮的超长 assistant 压到阈值），尽量多留 turn。
    const compressCarrier = [sys, ...body];
    this.compressOversizedAssistantMessages(compressCarrier, CHAT_LONG_ASSISTANT_MAX_CHARS);
    body = compressCarrier.slice(1);
    const bodyBudget = Math.max(500, config.maxTokens - this.systemTokensInBudget(sys));
    const result = trimByTurnGroups(body, {
      maxMessages: config.maxMessages,
      maxTokens: bodyBudget,
    });
    msgs.length = 0;
    msgs.push(sys);
    msgs.push(...sanitizeToolCallMessageChain(result.kept, "[chat-thread-store-truncate]"));
    try {
      recordContextTrace({
        window: {
          sessionId,
          keptMessages: msgs.length - 1,
          keptTurns: result.keptTurns,
          droppedTurns: Math.max(0, result.totalTurns - result.keptTurns),
          bodyTokens: result.keptTokens,
          tokenBudget: bodyBudget,
          cursor: result.cursor,
        },
      });
    } catch {
      // 观测失败不影响裁剪
    }
  }

  /**
   * 条内压缩：把「非最近 preserveRecentTurns 轮」的超长 assistant 消息压到 maxChars。
   *
   * 背景：历史窗口 token 预算固定（MAX_CONTEXT_TOKENS），超预算时旧逻辑只会
   * 「整条 drop 进 recap」——长 assistant 回复（LLM 已消费过的输出）占预算越多，
   * 被 drop 的轮次越多，信息断层越严重，还白触发一次 LLM 滚动摘要（输出也耗 token）。
   *
   * 本函数在 drop 之前先压缩超长 assistant 消息（保留头尾、标记已压缩），
   * 让同一预算保留约 2 倍轮次；仍超预算才走整条 drop。
   * 安全约束：
   * - 只动 assistant 纯文本；user / tool / 多模态 content 一律不碰；
   * - 最近 preserveRecentTurns 轮全量保留（LLM 追赶问需要完整衔接，防幻觉）；
   * - 已压缩（带 [已压缩 前缀）与 recap 消息跳过；
   * - 防过度压缩守卫（2026-08）：承诺/结论轮不压缩（与窗口 pin 同一保护类，
   *   "答应过的事"被腰斩比占 token 危害大）；含代码围栏的消息不压缩
   *   （代码被头尾截断后完全不可用，用户"再发一下那段代码"时模型只能看到残骸）；
   * - 切点对齐句子边界（见 compressAssistantTextForWindow），压缩无收益则保持原文。
   */
  private compressOversizedAssistantMessages(
    msgs: ChatCompletionMessageParam[],
    maxChars: number,
    preserveRecentTurns: number = CHAT_COMPRESS_PRESERVE_RECENT_TURNS,
  ): void {
    if (!Number.isFinite(maxChars) || maxChars < 200 || msgs.length <= 4) return;
    const recentStart = Math.max(1, msgs.length - preserveRecentTurns * 2);
    for (let i = 1; i < recentStart; i++) {
      const msg = msgs[i];
      if (msg.role !== "assistant" || typeof msg.content !== "string") continue;
      const text = msg.content;
      if (text.length <= maxChars) continue;
      if (/^\[已压缩/.test(text)) continue; // 已压缩过（幂等）
      if (AGENT_COMMITMENT_RE.test(text)) continue; // 承诺/结论轮不压缩
      if (text.includes("```")) continue; // 含代码块的消息不压缩
      const compressed = compressAssistantTextForWindow(text, maxChars);
      if (!compressed) continue;
      msg.content = compressed;
    }
  }

  private smartTrimByTokens(
    msgs: ChatCompletionMessageParam[],
    config: typeof DEFAULT_SMART_TRIM_CONFIG,
    sessionId?: string,
  ): void {
    if (msgs.length <= 2) return;
    // 先做条内压缩（非最近 2 轮的超长 assistant 消息压到阈值），释放预算后再决定丢哪些组。
    // 纯规则、同步、零 LLM 调用；压缩后总 token 仍超才走整条 drop + recap。
    this.compressOversizedAssistantMessages(msgs, CHAT_LONG_ASSISTANT_MAX_CHARS);
    const sys = msgs[0];
    const rest = dropLegacyRecapMessages(msgs.slice(1));
    const recentMessages = rest.slice(-config.preserveRecentTurns * 2);
    const olderMessages = rest.slice(0, -config.preserveRecentTurns * 2);
    let currentTokens =
      this.systemTokensInBudget(sys) + recentMessages.reduce((sum, msg) => sum + estimateMessageTokens(msg), 0);

    const olderGroups = groupMessagesPreservingToolPairs(olderMessages);
    const preservedOlder: ChatCompletionMessageParam[] = [];
    for (let g = olderGroups.length - 1; g >= 0 && currentTokens < config.maxTokens; g--) {
      const group = olderGroups[g];
      const groupTokens = group.reduce((sum, msg) => sum + estimateMessageTokens(msg), 0);
      if (currentTokens + groupTokens > config.maxTokens) continue;
      preservedOlder.unshift(...group);
      currentTokens += groupTokens;
    }

    msgs.length = 0;
    msgs.push(sys);
    msgs.push(
      ...sanitizeToolCallMessageChain([...preservedOlder, ...recentMessages], "[chat-thread-store-trim]"),
    );
  }

  appendTurn(
    sessionId: string,
    defaultSystemPrompt: string,
    userTurn: ChatUserTurn,
    assistantText: string,
    maxThreadMessages?: number,
    now: Date = new Date(),
    clientMessageId?: string,
    model?: string,
  ): void {
    const trimmed = stripProtocolMarkersForThread(assistantText.trim());
    // 空正文不再整轮丢弃（2026-12-20 根修）：plan-execute 分支（如纯语音条回复）
    // 的 finalText 为空时，这里若直接 return，user 轮次也不会落线程，旁聊
    // threadSummary 恒为 0 条 → 点「新建旁聊」永远复用到同一条旧会话。
    // 无正文时只落 user 消息（不追加空 assistant，避免污染模型上下文）。
    const msgs = this.thread(sessionId, defaultSystemPrompt);
    // turn 级幂等（2026-10-09 发言模型 I5）：同一 clientMessageId 的轮次已经落库
    // （user 消息带该 id，且其后已有 assistant 回复）→ 不再重复追加。
    // 落库层是最后一道闸：即使入口幂等漏网（老客户端无 id、进程重启丢内存态），
    // 上下文里也不会出现同一句话的两轮，杜绝"重复回复"污染后续对话与记忆。
    if (this.isTurnAlreadyPersisted(msgs, clientMessageId)) return;
    const userAt = new Date(now.getTime());
    const assistantAt = new Date(now.getTime() + 1); // 1ms 偏移，避免同毫秒时排序并列
    const incomingUserText = userTurn.text;
    // 兼容两种调用姿势：
    // 1. Provider 已在 streamCompletion 里把 user 消息 push 进 msgs（此时最后一条就是 user）→ 只刷新时间戳
    // 2. Plan-Execute 等场景下没有 push → 新增一条带时间戳的 user 消息
    const last = msgs[msgs.length - 1];
    if (last && last.role === "user" && userMessageTextMatches(last, incomingUserText)) {
      const next = {
        ...last,
        content: passthroughUserContent(last.content),
      } as ChatCompletionMessageParam;
      annotateMessageTimeMeta(next, userAt);
      tagUserMessageClientId(next, clientMessageId ?? readUserMessageClientId(last));
      msgs[msgs.length - 1] = next;
    } else {
      const userMsg = {
        role: "user",
        content: passthroughUserContent(openAiUserContentFromTurn(userTurn, { model })),
      } as ChatCompletionMessageParam;
      annotateMessageTimeMeta(userMsg, userAt);
      tagUserMessageClientId(userMsg, clientMessageId);
      msgs.push(userMsg);
    }
    if (trimmed) {
      const assistantMsg: ChatCompletionMessageParam = { role: "assistant", content: trimmed };
      msgs.push(annotateMessageTimeMeta(assistantMsg, assistantAt));
    }
    this.trimThread(msgs, maxThreadMessages, sessionId);
    this.persistence?.scheduleSave(sessionId, msgs);
  }

  /**
   * turn 级幂等判定（2026-10-09 发言模型 I5）：该 clientMessageId 的轮次是否已落库。
   *
   * 判定口径 = 线程里存在一条带该 clientMessageId 的 user 消息，**且其后已经跟过
   * assistant 回复**（只有 user 没回复 = 上一轮中途失败，允许重试续写，不算重复）。
   */
  private isTurnAlreadyPersisted(
    msgs: ChatCompletionMessageParam[],
    clientMessageId?: string,
  ): boolean {
    const id = clientMessageId?.trim();
    if (!id) return false;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const msg = msgs[i];
      if (!msg || msg.role !== "user") continue;
      if (readUserMessageClientId(msg) !== id) continue;
      for (let j = i + 1; j < msgs.length; j++) {
        if (msgs[j]?.role === "assistant") return true;
      }
      return false;
    }
    return false;
  }

  /**
   * 后台任务的单条事实记录（2026-09-08 建立；2026-10-13 根修迁 system 角色）：
   * 任务结果与「已完成动作事实」是给模型看的上下文，不是模型说过的话——assistant
   * 角色会诱导模型把它当自己的输出复读给用户（与 session-recap P0-B、动作台账同根源）。
   * 单条消息而非 user/assistant 对——见 AbstractChatProvider.appendTaskRecord 注释。
   */
  appendTaskRecord(
    sessionId: string,
    defaultSystemPrompt: string,
    goal: string,
    resultText: string,
    maxThreadMessages?: number,
  ): void {
    const trimmedResult = resultText.trim();
    if (!trimmedResult && !goal.trim()) return;
    const msgs = this.thread(sessionId, defaultSystemPrompt);
    const now = new Date();
    const goalLine = goal.replace(/\s+/g, " ").trim().slice(0, 200);
    const content = `[后台任务记录] 目标：${goalLine || "未命名任务"}\n结果：${trimmedResult || "（无结果）"}`;
    const recordMsg: ChatCompletionMessageParam = { role: "system", content };
    msgs.push(annotateMessageTimeMeta(recordMsg, now));
    this.trimThread(msgs, maxThreadMessages, sessionId);
    this.persistence?.scheduleSave(sessionId, msgs);
  }

  appendAssistantContinuation(
    sessionId: string,
    clientMessageId: string | undefined,
    continuation: string,
    maxThreadMessages?: number,
  ): string | null {
    const trimmed = continuation.trim();
    if (!trimmed) return null;
    const msgs = this.history.get(sessionId);
    if (!msgs) return null;

    let assistantIndex = -1;
    if (clientMessageId) {
      const found = findUserMessageByClientId(msgs, clientMessageId);
      if (found) {
        for (let i = found.index + 1; i < msgs.length; i++) {
          const msg = msgs[i];
          if (!msg) continue;
          if (msg.role === "user") break;
          if (msg.role === "assistant" && typeof msg.content === "string") {
            assistantIndex = i;
            break;
          }
        }
      }
    }

    if (assistantIndex < 0) {
      for (let i = msgs.length - 1; i >= 0; i--) {
        const msg = msgs[i];
        if (msg?.role === "assistant" && typeof msg.content === "string") {
          assistantIndex = i;
          break;
        }
      }
    }

    if (assistantIndex < 0) return null;
    const msg = msgs[assistantIndex];
    if (!msg || msg.role !== "assistant" || typeof msg.content !== "string") return null;

    const parsed = readMessageTimestampPrefix(msg.content);
    const originalTs = parsed ? parseMessageTimestamp(msg.content) : readMessageTimestampMeta(msg);
    const body = (parsed?.rest ?? msg.content).trim();
    const mergedBody = body ? `${body}\n\n${trimmed}` : trimmed;
    // P1：正文净文本化——旧内联帧不回写正文，时刻进 metadata（保留原消息时刻）
    msg.content = mergedBody;
    tagMessageTimestampMeta(msg, originalTs ?? new Date());
    this.trimThread(msgs, maxThreadMessages);
    this.persistence?.scheduleSave(sessionId, msgs);
    return mergedBody;
  }

  /**
   * 本轮出口定稿的呈现快照挂到线程 assistant 消息（2026-12-11 卡片历史统一）。
   *
   * 线程正文是模型原文，确定性卡片/摘要卡/中途推卡都在出口才附加；侧聊历史
   * 与线程回放只读线程 → 这些卡片「当轮可见、重启即无」。快照作为线程内部
   * metadata 落盘（LLM 视图会剥掉），历史接口据此按原形态重建。
   */
  attachPresentation(
    sessionId: string,
    clientMessageId: string | undefined,
    snapshot: ThreadPresentationSnapshot,
  ): boolean {
    const msgs = this.history.get(sessionId);
    if (!msgs) return false;
    if (!attachPresentationToThreadTurn(msgs, clientMessageId, snapshot)) return false;
    this.persistence?.scheduleSave(sessionId, msgs);
    return true;
  }

  appendAssistantFollowup(
    sessionId: string,
    clientMessageId: string | undefined,
    text: string,
    maxThreadMessages?: number,
  ): string | null {    const trimmed = text.trim();
    if (!trimmed) return null;
    // 主动消息留痕（2026-12-03）：进程刚重启 / 该会话本进程还没聊过时，线程只在
    // 持久层——只查内存会让「Agent 说过什么」在重启后彻底消失（用户实感：追问它
    // 刚发的消息，它反问「要不要我现在去看看是什么内容」）。这里与 thread() 同源
    // 恢复，缺省不建脏内容（systemProvider 已注入则拿到正式会话头）。
    const msgs =
      this.history.get(sessionId) ??
      this.thread(sessionId, this.sessionSystemProvider?.() ?? "");
    if (!msgs) return null;
    // 同一句话不重复入线程：主动消息可能既走 WS 直投、又走系统推送（灰区补推 /
    // 客户端写穿），两条通道各调一次留痕会变成「自己说过两遍」。只在最近几条里
    // 找同文——跨天的同一句提醒仍应保留各自的出现记录。
    const recent = msgs.slice(-8);
    if (
      recent.some(
        (m) =>
          m.role === "assistant" &&
          typeof m.content === "string" &&
          m.content.trim() === trimmed,
      )
    ) {
      return null;
    }

    let insertAfter = msgs.length - 1;
    if (clientMessageId) {
      const found = findUserMessageByClientId(msgs, clientMessageId);
      if (found) {
        insertAfter = found.index;
        for (let i = found.index + 1; i < msgs.length; i++) {
          const msg = msgs[i];
          if (!msg) continue;
          if (msg.role === "user") break;
          insertAfter = i;
        }
      }
    }

    const assistantMsg = {
      role: "assistant",
      content: trimmed,
    } as ChatCompletionMessageParam;
    annotateMessageTimeMeta(assistantMsg, new Date());
    msgs.splice(Math.max(0, insertAfter + 1), 0, assistantMsg);
    this.trimThread(msgs, maxThreadMessages);
    this.persistence?.scheduleSave(sessionId, msgs);
    return trimmed;
  }

  afterTurnCompleted(sessionId: string, msgs: ChatCompletionMessageParam[]): void {
    const now = new Date();
    // P0-1 冻结历史消息时间戳：已有时间戳前缀的消息保持字节级原样（相对时间
    // 不再随轮次重写），保证 thread 前缀稳定，最大化 DeepSeek 等 provider 的
    // prompt prefix cache 命中率。仅对缺失时间戳的消息（极旧数据/纯 tool 消息）
    // 补一次原始时间戳，且补完后不再刷新。相对时间的语义在写入锚点时刻已固定，
    // 会话临近轮次的绝对时间足够 LLM 判断时序。
    const annotated = msgs.map((msg) => {
      // 存量迁移（2026-10-13 assistant 通道清零）：旧版 assistant 角色内部帧迁
      // system——与恢复路径同款，内存常驻线程不必等重启即脱离复读诱导结构。
      const migrated = migrateLegacyAssistantInternalFrame(msg);
      if (migrated !== msg) return migrated;
      if (msg.role === "user" || msg.role === "assistant") {
        const known = readMessageTimestampMeta(msg) ?? extractMessageTimestamp(msg);
        return known ? annotateMessageTimeMeta(msg, known) : msg;
      }
      return msg;
    });
    // 落库协议标记剥离（2026-09-25）：工具循环回写/非工具分支的 assistant 正文
    // 直 push 进线程，绕过 appendTurn——NEXT_UP 残块与 RENDER 声明在此统一收口。
    // 快测守卫避免对无标记消息做无谓重建。
    for (let i = 0; i < annotated.length; i++) {
      const m = annotated[i];
      if (
        m &&
        m.role === "assistant" &&
        typeof m.content === "string" &&
        (THREAD_PROTOCOL_ANY_RE.test(m.content) ||
          hasRenderDeclaration(m.content) ||
          /[<＜﹤《]{3}\s*SPLIT\s*[>＞﹥》]{3}/i.test(m.content))
      ) {
        annotated[i] = { ...m, content: stripProtocolMarkersForThread(m.content) };
      }
    }
    msgs.length = 0;
    msgs.push(...annotated);
    // 存量净化：剔除旧摘要/回显遗留消息。
    const purgedLegacy = dropLegacyRecapMessages(msgs);
    if (purgedLegacy.length !== msgs.length) {
      msgs.length = 0;
      msgs.push(...purgedLegacy);
    }
    // 根源防串台：轮次完成的瞬间折叠已完成的 tool_call 链，移除 raw tool 结果。
    // 下一轮 LLM 只看到干净的 assistant(content)，不会把上轮 tool 结果当成当前轮语境。
    foldCompletedToolChains(msgs, now);
    // 清理 tool loop 残留在会话中间的 transient system 消息（如「工具调用原则」），
    // 只保留 msgs[0] 的主 system prompt，避免污染后续轮次的对话历史。
    removeTransientSystemMessages(msgs);
    // 线程不变量（2026-12-29）：相邻同文 assistant 折叠。单写入口 + 正确轮次锚点
    // 已从源头杜绝双写；这里对存量/异常路径兜底保证「一轮一条 assistant」的存储形态。
    const collapsed = collapseAdjacentDuplicateAssistantMessages(msgs);
    if (collapsed > 0) {
      console.warn(
        `[chat-thread-store] collapsed ${collapsed} adjacent duplicate assistant message(s) on turn completion`,
      );
    }
    this.persistence?.scheduleSave(sessionId, msgs);
  }

  /**
   * 本轮助手回复唯一落线程入口（Turn Commit 协议，2026-12-29）。
   *
   * 所有分支（工具轮回写定稿 / 兜底补写 / 非工具轮 / 中断保留现场）都不再直接
   * `msgs.push({role:"assistant"})`，统一走这里：
   *   - 空正文不落；
   *   - 线程尾部已是同文 assistant（同轮重复提交）→ 幂等返回既有消息，不新增第二条。
   * 配合 AbstractChatProvider 的轮次锚点修复（trim 之后再取基界），从结构上
   * 消除「回写一条 + 兜底又一条」的相邻同文 assistant。
   */
  commitAssistantMessage(
    msgs: ChatCompletionMessageParam[],
    content: string,
  ): ChatCompletionMessageParam | null {
    const trimmed = String(content ?? "").trim();
    if (!trimmed) return null;
    const last = msgs[msgs.length - 1];
    if (last?.role === "assistant") {
      const a = normalizeDialogTextForDedupe(plainDialogText(last));
      const b = normalizeDialogTextForDedupe(trimmed);
      if (a && a === b) return last;
    }
    const msg = { role: "assistant", content: trimmed } as ChatCompletionMessageParam;
    msgs.push(msg);
    return msg;
  }

  /**
   * 删除指定 clientMessageId 的 user 消息及其后所有内容（assistant / tool 链）。
   * 供 provider 在 streamCompletion 写入新一轮（编辑后的）user 消息前调用：
   *   1. 先删掉旧 user 消息及之后内容
   *   2. 再 push 新 user 消息并跑 Agent
   * 这样编辑时不会留下「同 id 两条 user 消息」的脏数据。
   * @returns 是否命中并截断
   */
  removeUserMessageAndAfter(
    sessionId: string,
    clientMessageId: string | undefined,
  ): boolean {
    if (!clientMessageId) return false;
    const msgs = this.threadForClientIdOperation(sessionId);
    if (!msgs) return false;
    const found = findUserMessageByClientId(msgs, clientMessageId);
    if (!found) return false;
    if (found.index < msgs.length) {
      msgs.length = found.index;
      this.persistence?.scheduleSave(sessionId, msgs);
    }
    return true;
  }

  /**
   * 删除「一整轮问答对」：指定 clientMessageId 的 user 消息 + 其后的 assistant /
   * tool 链，直到（不含）下一条 user 消息。后续轮次与 Agent 记忆原样保留。
   *
   * 与 {@link removeUserMessageAndAfter} 的区别：后者把该 user 消息之后的**全部**
   * 内容截断（用于「编辑后重发」），本方法只摘掉这一轮——对应客户端「删除这一轮
   * 对话」按钮。此前该按钮走 `chat.clear_history`（clearAllMemoryForActor），
   * 删一条消息会把整个会话线程 + 全部 Agent 记忆一并清空，属误伤。
   *
   * 局限：命中依赖 clientMessageId。反向索引是进程内 WeakMap，进程重启后旧消息原本
   * 定位不到（返回 message_not_found）——现已把 id 随线程一起落盘、恢复时回灌
   * （见 {@link PERSISTED_CLIENT_ID_FIELD}），跨重启同样命中。
   *
   * 存量兜底：本功能上线**之前**落盘的线程没有该字段，重启后仍定位不到；此时若调用方
   * 带上 `fallbackText`（被删消息原文），按纯文本唯一命中定位（见
   * {@link findUserMessagesByPlainText}）。
   *
   * @returns 命中并删除时 `{ ok: true, removed: N }`；未命中带 reason
   *   （`ambiguous_text_match` = 原文命中多条，拒绝删以免删错轮次）
   */
  deleteTurn(
    sessionId: string,
    clientMessageId: string | undefined,
    fallbackText?: string,
  ): { ok: boolean; reason?: string; removed?: number } {
    if (!clientMessageId) return { ok: false, reason: "missing_message_id" };
    const msgs = this.threadForClientIdOperation(sessionId);
    if (!msgs) return { ok: false, reason: "session_not_found" };
    let found = findUserMessageByClientId(msgs, clientMessageId);
    if (!found && fallbackText?.trim()) {
      // 迁移兜底：本功能上线前落盘的线程没有 clientMessageId 字段（重启后按 id 定位不到），
      // 客户端同时带上原文 → 按纯文本定位。只在「唯一命中」时才用，同文本发过两次就放弃，
      // 宁可返回未命中，也不删错轮次。
      const byText = findUserMessagesByPlainText(msgs, fallbackText);
      if (byText.length > 1) return { ok: false, reason: "ambiguous_text_match" };
      found = byText[0] ?? null;
    }
    if (!found) return { ok: false, reason: "message_not_found" };

    // 轮次右边界：向后扫到下一条 user 消息（不含）；到末尾则截断到末尾。
    let end = found.index + 1;
    while (end < msgs.length && msgs[end]?.role !== "user") {
      end++;
    }

    const removed = end - found.index;
    msgs.splice(found.index, removed);
    this.persistence?.scheduleSave(sessionId, msgs);
    return { ok: true, removed };
  }

  /**
   * 读取 user 消息的纯文本（去时间戳前缀），用于客户端编辑回填 / 服务端校验。
   * @returns 命中则返回文本，未命中返回 null
   */
  readUserMessageText(
    sessionId: string,
    clientMessageId: string,
  ): string | null {
    if (!clientMessageId) return null;
    const msgs = this.threadForClientIdOperation(sessionId);
    if (!msgs) return null;
    const found = findUserMessageByClientId(msgs, clientMessageId);
    if (!found) return null;
    if (typeof found.msg.content === "string") {
      const parsed = readMessageTimestampPrefix(found.msg.content);
      return (parsed?.rest ?? found.msg.content).trim();
    }
    return null;
  }

  /**
   * 编辑一条 user 消息：替换内容，并截断到该消息之后的所有内容（assistant / tool 链）。
   * 通常编辑后服务端会再走一次 Agent 重答（参考 `agentCore.handleUserMessage`）。
   */
  editUserMessage(
    sessionId: string,
    defaultSystemPrompt: string,
    clientMessageId: string,
    newText: string,
    now: Date = new Date(),
  ): { ok: boolean; reason?: string; index?: number } {
    if (!clientMessageId) return { ok: false, reason: "missing_message_id" };
    const text = newText.trim();
    if (!text) return { ok: false, reason: "empty_text" };
    const msgs = this.threadForClientIdOperation(sessionId);
    if (!msgs) return { ok: false, reason: "session_not_found" };
    const found = findUserMessageByClientId(msgs, clientMessageId);
    if (!found) return { ok: false, reason: "message_not_found" };
    const { index, msg } = found;
    const replaced = {
      ...msg,
      content: passthroughUserContent(text),
    } as ChatCompletionMessageParam;
    annotateMessageTimeMeta(replaced, now);
    tagUserMessageClientId(replaced, clientMessageId);
    msgs[index] = replaced;
    if (index < msgs.length - 1) {
      msgs.length = index + 1;
    }
    this.persistence?.scheduleSave(sessionId, msgs);
    return { ok: true, index };
  }

  /**
   * 跨轮并行冲突检测辅助：返回「clientMessageId 之后、最新一条 user 纯文本」。
   *
   * 用途：后台复杂任务被某个 chatUserMessageId 触发；当它在后台执行期间，用户可能
   * 又发了新消息（新的 user turn）。续接迟到的后台结果前，需要知道这条中断后的
   * 最新用户话题是否已与原任务目标脱钩，据此决定续接还是丢弃。
   *
   * 仅在 clientMessageId 能定位到该消息、且其后存在新的 user 消息时返回其一；
   * 否则返回 undefined（表示用户没有在任务执行中插话，可安全续接，不触发额外分类）。
   */
  latestUserTextAfter(
    sessionId: string,
    defaultSystemPrompt: string,
    clientMessageId: string,
  ): string | undefined {
    if (!clientMessageId) return undefined;
    const msgs = this.thread(sessionId, defaultSystemPrompt);
    const found = findUserMessageByClientId(msgs, clientMessageId);
    if (!found) return undefined;
    // 自触发消息之后向后扫描，取最后一条带文本的 user 消息。
    for (let i = msgs.length - 1; i > found.index; i--) {
      const m = msgs[i];
      if (m && m.role === "user" && typeof m.content === "string") {
        const text = m.content.trim();
        if (text && text.length > 0) return text;
      }
    }
    return undefined;
  }
}

let sharedStore: ChatThreadStore | null = null;

export function getChatThreadStore(): ChatThreadStore {
  if (!sharedStore) {
    sharedStore = new ChatThreadStore(getChatThreadPersistence());
  }
  return sharedStore;
}

export function resetChatThreadStoreForTests(): void {
  sharedStore = null;
}

function groupMessagesPreservingToolPairs(
  messages: ChatCompletionMessageParam[],
): ChatCompletionMessageParam[][] {
  const groups: ChatCompletionMessageParam[][] = [];
  let i = 0;
  while (i < messages.length) {
    const msg = messages[i];
    if (!msg || typeof msg.role !== "string") {
      i++;
      continue;
    }
    if (msg.role === "assistant" && Array.isArray((msg as { tool_calls?: unknown }).tool_calls)) {
      const group: ChatCompletionMessageParam[] = [msg];
      i++;
      while (i < messages.length && messages[i]?.role === "tool") {
        group.push(messages[i]);
        i++;
      }
      groups.push(group);
      continue;
    }
    if (msg.role === "tool") {
      const orphanTools: ChatCompletionMessageParam[] = [];
      while (i < messages.length && messages[i]?.role === "tool") {
        orphanTools.push(messages[i]);
        i++;
      }
      if (orphanTools.length > 0) {
        console.warn(`[chat-thread-store] Skipping ${orphanTools.length} orphan tool message(s) during trim`);
      }
      continue;
    }
    groups.push([msg]);
    i++;
  }
  return groups;
}

/**
 * pin 判定（滑动窗口驱逐 → 优先级驱逐）：用户显式要求记住的轮次、agent 做出
 * 承诺/结论的轮次，不允许被更新的内容无声挤出窗口——被挤掉后"答应过的事"
 * 只能靠 recap 兜底重注入，保真度和时序都变差。
 */
function isPinnedGroup(group: ChatCompletionMessageParam[]): boolean {
  for (const msg of group) {
    const content = typeof msg.content === "string" ? msg.content : "";
    if (!content) continue;
    if (msg.role === "user" && MEMORY_EXPLICIT_RE.test(content)) return true;
    if (msg.role === "assistant" && AGENT_COMMITMENT_RE.test(content)) return true;
  }
  return false;
}

/**
 * 头尾保留 + 句子边界对齐的确定性压缩（零 LLM）。
 * 防过度压缩设计：
 * - 头尾切点优先对齐句末标点（。！？!?\n…），避免截出半句话污染上下文；
 *   但边界对齐最多只牺牲窗口的一半（保不住就退回原始切点），防止信息过度损失；
 * - 压缩无收益（边界回退后没有变短）返回 null，调用方保持原文。
 * 返回文本以 [已压缩 前缀标注（调用方的幂等检查依赖此前缀）。
 */
export function compressAssistantTextForWindow(text: string, maxChars: number): string | null {
  if (!Number.isFinite(maxChars) || maxChars < 200 || text.length <= maxChars) return null;
  const keep = Math.floor(maxChars / 2);
  if (keep <= 0) return null;

  const headRaw = text.slice(0, keep);
  const tailRaw = text.slice(-keep);

  // 头段：回退到最后一个句末标点（含标点本身）；回退超过窗口一半则放弃对齐
  const headBoundary = Math.max(
    headRaw.lastIndexOf("。"),
    headRaw.lastIndexOf("！"),
    headRaw.lastIndexOf("？"),
    headRaw.lastIndexOf("!"),
    headRaw.lastIndexOf("?"),
    headRaw.lastIndexOf("\n"),
    headRaw.lastIndexOf("…"),
  );
  const head =
    headBoundary >= Math.floor(headRaw.length / 2)
      ? headRaw.slice(0, headBoundary + 1)
      : headRaw;

  // 尾段：前进到第一个句末标点之后；前进超过窗口一半则放弃对齐
  const tailBoundaryMatch = tailRaw.match(/[。！？!?\n…]/);
  const tailBoundary = tailBoundaryMatch?.index ?? -1;
  const tail =
    tailBoundary >= 0 && tailBoundary <= Math.floor(tailRaw.length / 2)
      ? tailRaw.slice(tailBoundary + 1)
      : tailRaw;

  const headTrimmed = head.trimEnd();
  const tailTrimmed = tail.trimStart();
  if (!headTrimmed || !tailTrimmed) return null;

  const result = `[已压缩·${text.length}字符→${headTrimmed.length + tailTrimmed.length}] ${headTrimmed} … ${tailTrimmed}`;
  // 压缩无收益（标记+边界对齐反而变长/等长）就不压
  if (result.length >= text.length) return null;
  return result;
}

export function trimPreservingToolPairs(
  messages: ChatCompletionMessageParam[],
  maxMessages: number,
): { kept: ChatCompletionMessageParam[]; dropped: ChatCompletionMessageParam[] } {
  if (messages.length <= maxMessages) {
    return {
      kept: sanitizeToolCallMessageChain(messages, "[chat-thread-store-trim]"),
      dropped: [],
    };
  }
  const groups = groupMessagesPreservingToolPairs(messages);

  // 选择改为"预算内优先级"而非纯尾部截断：
  // 1) 从尾部向后贪心装填（原行为，近因优先）；
  // 2) pin 回填：被挤出的显式记忆/承诺组，预算不足时从保留窗口的**最旧端**
  //    驱逐非 pin 组腾位——早期"帮我记住 X / 我会帮你 Y"不再被新闲聊顶掉，
  //    同时保证最近的对话尾部完整无损。
  const selected = new Array<boolean>(groups.length).fill(false);
  let total = 0;
  for (let g = groups.length - 1; g >= 0; g--) {
    if (total + groups[g]!.length > maxMessages) continue;
    selected[g] = true;
    total += groups[g]!.length;
  }
  for (let g = 0; g < groups.length; g++) {
    if (selected[g] || !isPinnedGroup(groups[g]!)) continue;
    const need = groups[g]!.length;
    if (total + need > maxMessages) {
      let freed = 0;
      for (let s = 0; s < groups.length && freed < need; s++) {
        if (!selected[s] || s === g || isPinnedGroup(groups[s]!)) continue;
        selected[s] = false;
        freed += groups[s]!.length;
      }
      total -= freed;
    }
    if (total + need <= maxMessages) {
      selected[g] = true;
      total += need;
    }
  }

  const kept = sanitizeToolCallMessageChain(
    groups.filter((_, g) => selected[g]).flat(),
    "[chat-thread-store-trim]",
  );
  const keptSet = new Set(kept);
  const dropped = messages.filter((msg) => !keptSet.has(msg));
  return { kept, dropped };
}

/**
 * 按 turn 组切分（2026-12-31）：一条 user 消息开启一个新 turn，其后直到下一条
 * user 消息之前的全部 assistant/tool 消息都属于该 turn。首条 user 之前若存在
 * 孤立消息（历史脏数据），单独归为前置组，随最旧轮一起先出窗。
 * 组内保持原顺序，因此工具调用/结果天然不会被拆散。
 */
export function groupMessagesByTurn(
  messages: ChatCompletionMessageParam[],
): ChatCompletionMessageParam[][] {
  const groups: ChatCompletionMessageParam[][] = [];
  let current: ChatCompletionMessageParam[] | null = null;
  for (const msg of messages) {
    if (!msg || typeof msg.role !== "string") continue;
    if (msg.role === "user") {
      if (current && current.length > 0) groups.push(current);
      current = [msg];
    } else if (current === null) {
      current = [msg];
    } else {
      current.push(msg);
    }
  }
  if (current && current.length > 0) groups.push(current);
  return groups;
}

export type TurnGroupWindow = {
  kept: ChatCompletionMessageParam[];
  dropped: ChatCompletionMessageParam[];
  keptTurns: number;
  totalTurns: number;
  keptTokens: number;
  cursor?: string;
};

/**
 * turn 组连续窗口（2026-12-31 终稿 L1）：
 *  - 从最新 turn 组向旧整组装入，窗口恒为连续尾巴；
 *  - 任一上限（maxMessages / maxTokens）触发即停，绝不拆半轮；
 *  - 最新 turn 永远保留（当前轮必在；若当前轮自身超预算，交给插图/条内压缩与摄取层兜底）；
 *  - 不做显著性跳条/pin 回填（那会挖洞断连续性与前缀缓存），跨窗引用由召回控制器补；
 *  - 滞回（2026-12-31 前缀缓存加固）：一旦超限触发丢弃，就一次退到低水位（默认 70%
 *    预算），让接下来若干轮「只追加不裁剪」——窗口起点逐字节不变，隐式前缀缓存
 *    （DeepSeek/Kimi）能把整段历史都当命中前缀。没有滞回时每轮都刚好丢最老一组，
 *    窗口起点每轮都变，历史段缓存恒 0 命中、整段历史每轮全价重付。
 */
export function trimByTurnGroups(
  messages: ChatCompletionMessageParam[],
  opts: { maxMessages: number; maxTokens: number },
): TurnGroupWindow {
  const maxMessages = Number.isFinite(opts.maxMessages) && opts.maxMessages > 0 ? Math.floor(opts.maxMessages) : 24;
  const maxTokens = Number.isFinite(opts.maxTokens) && opts.maxTokens > 0 ? Math.floor(opts.maxTokens) : 6000;
  const groups = groupMessagesByTurn(messages);
  if (groups.length === 0) {
    return { kept: [], dropped: [], keptTurns: 0, totalTurns: 0, keptTokens: 0 };
  }

  const groupTokens = groups.map((g) => g.reduce((sum, m) => sum + estimateMessageTokens(m), 0));
  const selected = new Array<boolean>(groups.length).fill(false);
  let keptTurns = 0;
  let keptMsgs = 0;
  let keptTokens = 0;

  // 最新 turn 必在
  const newest = groups.length - 1;
  selected[newest] = true;
  keptTurns = 1;
  keptMsgs = groups[newest]!.length;
  keptTokens = groupTokens[newest]!;

  for (let g = newest - 1; g >= 0; g--) {
    const len = groups[g]!.length;
    const tok = groupTokens[g]!;
    if (keptMsgs + len > maxMessages) break;
    if (keptTokens + tok > maxTokens) break;
    selected[g] = true;
    keptTurns += 1;
    keptMsgs += len;
    keptTokens += tok;
  }

  // 滞回：本次确实丢了组（触发裁剪）才退到低水位，且至少保留当前轮
  if (keptTurns < groups.length) {
    const ratio = shortTermConfig().trimLowWaterRatio;
    if (ratio > 0 && ratio < 1) {
      const lowTokens = Math.max(1, Math.floor(maxTokens * ratio));
      const lowMsgs = Math.max(1, Math.floor(maxMessages * ratio));
      for (let g = 0; g < newest; g++) {
        if (keptTurns <= 1) break;
        if (keptTokens <= lowTokens && keptMsgs <= lowMsgs) break;
        if (!selected[g]) continue;
        selected[g] = false;
        keptTurns -= 1;
        keptMsgs -= groups[g]!.length;
        keptTokens -= groupTokens[g]!;
      }
    }
  }

  const keptFlat = groups.filter((_, i) => selected[i]).flat();
  const keptSet = new Set(keptFlat);
  const dropped = messages.filter((m) => !keptSet.has(m));
  const kept = sanitizeToolCallMessageChain(keptFlat, "[chat-thread-store-turn-window]");
  const firstTs = kept.length > 0 ? readMessageTimestampMeta(kept[0]!) : null;
  return {
    kept,
    dropped,
    keptTurns,
    totalTurns: groups.length,
    keptTokens,
    ...(firstTs ? { cursor: firstTs.toISOString() } : {}),
  };
}
