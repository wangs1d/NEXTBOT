/**
 * 当日对话日志（Daily Journal）—— 记忆架构重构写入层
 *
 * 统一真相源（2026-11-11）：
 * - 每轮对话先 append-only 写入同库 `hm_turns`（L0 原始文本，不因固化删除），
 *   并在同一事务登记 `hm_memory_jobs` 抽取任务（outbox）；
 * - data/journal/{actorId}/journal-YYYYMMDD.md 只是 turns 的人类可读派生视图，
 *   用于当天检索 / 今日回顾；它可随时由 turns 重建，不是权威数据。
 *
 * 为什么改：旧实现只把「首句 + 窄正则命中」写进 md，且夜间固化后删除 md，
 * 一旦固化链路漏掉一行，原文就永久消失。现在原文先落库，任何下游失败都
 * 只是 pending job，次日继续重试。
 */

import { getDataDir } from "../config/data-dir.js";
import { mkdir, readFile, writeFile, appendFile, readdir, unlink } from "node:fs/promises";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { sanitizeActorKey } from "../agentic-memory/actor-key.js";
import { stripRenderDeclarationsInline } from "../utils/render-declaration.js";
import { stripDisplayProtocol } from "../utils/stream-marker-guard.js";
import {
  TurnLedgerStore,
  type MemoryTurnRecord,
} from "./graph-sqlite-store.js";
import { classifyMemorySentence } from "./memory-signal-rules.js";

/** 派生视图单行内容上限（turns 里保留全文，md 只做展示/检索） */
const JOURNAL_MAX_LINE_CHARS = 2000;
/** 当日检索命中行上限（直接对应注入 prompt 的 token 费用） */
const JOURNAL_SEARCH_K = 6;
/** 检索命中总字符预算 */
const JOURNAL_SEARCH_CHAR_BUDGET = 700;
/** 保留最近 N 天日志文件（磁盘有界；turns 原文不受此限制） */
const JOURNAL_RETENTION_DAYS = 45;
/** appendTurn 幂等防抖窗口：同一 actor+session+同一全文在窗口内重复写入视为同一轮（防多路径双写） */
const APPEND_DEDUP_WINDOW_MS = 30_000;
/** 同日同轮指纹保留天数（只防重投递，不防用户隔天真重复） */
const TURN_FINGERPRINT_RETENTION_KEYS = 14;

/**
 * 渲染协议 / 卡片 JSON 残留（2026-11-12 journal 卫生）：
 * 卡片是给 UI 的，不是给人说的话；写进 journal 会被夜间固化当成"用户记忆"。
 */
const CARD_BLOCK_RE = /\[AGENT_RESULT_CARD_START\][\s\S]*?\[AGENT_RESULT_CARD_END\]/g;
/** 系统侧英文滚动摘要（曾整段被当作助手发言入档） */
const SESSION_RECAP_LINE_RE = /^\s*(?:\[session-recap\]|Earlier conversation recap)/i;

/**
 * journal 文本净化：只保留"人说的话"。
 * 处理三类实测残留：卡片 JSON、RENDER_HINT 标记、英文 session-recap 行。
 */
export function sanitizeJournalText(text: string): string {
  if (!text) return "";
  // 形态声明统一由 utils/render-declaration 剥离（含写歪变体）
  const withoutCards = stripRenderDeclarationsInline(text.replace(CARD_BLOCK_RE, " "));
  return withoutCards
    .split("\n")
    .filter((line) => !SESSION_RECAP_LINE_RE.test(line))
    .join("\n")
    .replace(/\s+/g, " ")
    .trim();
}


export type JournalHit = {
  /** YYYY-MM-DD（对应 journal 文件名日期） */
  dateKey: string;
  /** HH:mm 时间戳 */
  time: string;
  role: "user" | "assistant" | "fact";
  text: string;
  /** 来源标记：event = 工具结果事件行（只进 LTM，不进 KV 增量摘要） */
  source?: "event";
};

function nowShanghai(): Date {
  return new Date();
}

/** YYYY-MM-DD（Asia/Shanghai） */
function toDateKey(d: Date): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

/** HH:mm（Asia/Shanghai） */
function toTimeLabel(d: Date): string {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);
}

function normalizeLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** 全文归一 + 上限保护（turns 保留原始全文，md 视图按此上限展示） */
function journalText(text: string): string {
  const normalized = sanitizeJournalText(normalizeLine(text));
  return normalized.length > JOURNAL_MAX_LINE_CHARS
    ? `${normalized.slice(0, JOURNAL_MAX_LINE_CHARS - 3).trimEnd()}...`
    : normalized;
}

function splitSentences(text: string): string[] {
  return normalizeLine(text)
    .split(/(?<=[。！？!?])|[\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 把一轮原始文本渲染成 journal 行（事实/偏好/承诺仍在派生视图层零模型抽取）。
 * 与旧实现的区别：U/A 行写全文而非首句；原文权威副本在 turns 表里。
 */
function journalLinesFromText(
  time: string,
  sessionId: string,
  userText: string,
  assistantText: string,
): string[] {
  const lines: string[] = [];
  const sess = sessionId.slice(0, 8);
  const user = journalText(userText);
  const assistant = journalText(assistantText);
  if (user) lines.push(`- [${time}] ${sess} U: ${user}`);
  if (assistant) lines.push(`- [${time}] ${sess} A: ${assistant}`);
  for (const s of splitSentences(userText)) {
    const role = classifyMemorySentence(s, "user");
    if (!role) continue;
    lines.push(`- [${time}] ${role}: ${journalText(s)}`);
  }
  for (const s of splitSentences(assistantText)) {
    if (classifyMemorySentence(s, "assistant") === "commit") {
      lines.push(`- [${time}] commit: ${journalText(s)}`);
    }
  }
  return lines;
}

/** 把 turns 记录还原成夜间固化认识的 journal 行格式（含事实/偏好/承诺派生行）。 */
function journalLinesFromTurn(turn: MemoryTurnRecord): string[] {
  const sess = turn.sessionId.slice(0, 8);
  const prefix = `- [${turn.timeLabel}] ${sess} `;
  if (turn.kind === "event") {
    const body = journalText(turn.eventText);
    if (!body) return [];
    const token = turn.token && /^e-[\w-]+$/.test(turn.token) ? `${turn.token} ` : "";
    return [`${prefix}${token}fact: ${body}`];
  }
  return journalLinesFromText(turn.timeLabel, turn.sessionId, turn.userText, turn.assistantText);
}

/**
 * 简单分词：英文按分隔符切 token；中文连续段生成 2-gram
 * （与 STM gateway 零-embedding 词法检索同策略，中文无分词器时整句会成单 token 导致匹配失败）。
 */
function tokenize(text: string): string[] {
  const normalized = normalizeLine(text).toLowerCase();
  const tokens: string[] = [];
  for (const raw of normalized.split(/[\s,.;:!?，。；：！？、/\\|()[\]{}<>]+/)) {
    const token = raw.trim();
    if (!token) continue;
    if (/[\u4e00-\u9fff]/.test(token)) {
      // 中文段：2-gram
      for (let i = 0; i < token.length - 1; i += 1) {
        tokens.push(token.slice(i, i + 2));
      }
      if (token.length === 1) tokens.push(token);
    } else if (token.length >= 2) {
      tokens.push(token);
    }
  }
  return tokens;
}

function overlapScore(left: string, right: string): number {
  const a = new Set(tokenize(left));
  const b = new Set(tokenize(right));
  if (a.size === 0 || b.size === 0) return 0;
  let hits = 0;
  for (const t of a) {
    if (b.has(t)) hits += 1;
  }
  return hits / Math.max(Math.min(a.size, b.size), 1);
}

export class DailyJournalService {
  private readonly rootDir: string;
  /** L0 原始轮次 + 抽取 outbox（唯一真相源；md 是派生视图） */
  private readonly ledger: TurnLedgerStore;
  /** 写入串行链（保证 append 顺序） */
  private writeChain: Promise<void> = Promise.resolve();
  /** 已固化日期索引缓存：actorId → Set<dateKey> */
  private consolidatedCache = new Map<string, Set<string>>();
  /** 幂等防抖：actorId → 最近一次写入指纹（防同一轮被多条调用路径重复落盘） */
  private lastAppendGuard = new Map<
    string,
    { session: string; user: string; assistant: string; ts: number }
  >();
  /**
   * 同日同轮指纹（2026-11-12 journal 去重）：`actor|dateKey` → Set<userText\0assistantText>。
   * 30s 防抖只能拦"紧接着重复"，拦不住隔几分钟/重启后的重投递——实测同一句加班吃饭
   * 在 00:10/00:11/00:13 落了三次，进夜间固化后被当三条事实。
   */
  private seenTurnFingerprints = new Map<string, Set<string>>();
  /** 历史 md 一次性迁入 turns（只跑一次） */
  private legacyMigration: Promise<void> | null = null;

  constructor(rootDir?: string, ledger?: TurnLedgerStore) {
    this.rootDir =
      rootDir ?? process.env.AGENT_JOURNAL_DIR?.trim() ?? join(getDataDir(), "journal");
    // 显式传入 rootDir（测试/独立实例）时账本跟随该目录，避免污染全局记忆库；
    // 生产默认与 hm_nodes 共用 data/human-memory.sqlite（同库才是一套真相）。
    this.ledger = ledger ?? new TurnLedgerStore(rootDir ? join(rootDir, "memory-turns.sqlite") : undefined);
  }

  private actorDir(actorId: string): string {
    // 保留 @：目录名必须能从原始 actorId 无损往返（2026-10-04 根修）——
    // 此前 @ 被净化成 _，夜间固化拿目录名当 actorId，把下划线形式写穿记忆全家。
    return join(this.rootDir, sanitizeActorKey(actorId));
  }

  private journalFile(actorId: string, dateKey: string): string {
    return join(this.actorDir(actorId), `journal-${dateKey}.md`);
  }

  private consolidatedFile(actorId: string): string {
    return join(this.actorDir(actorId), "consolidated.json");
  }

  /**
   * 每轮对话结束调用：先 append-only 落 turns（真相），再写 md（派生视图）。
   * 幂等：同一 actor+session+同一全文在 APPEND_DEDUP_WINDOW_MS 内重复调用视为同一轮，
   * 直接跳过（标准主答 / complex 后台 / parallel 续接等路径都调这里，防双写）。
   */
  appendTurn(actorId: string, sessionId: string, userText: string, assistantText: string): void {
    if (!actorId) return;
    const now = nowShanghai();
    const dateKey = toDateKey(now);
    const time = toTimeLabel(now);
    const userFull = normalizeLine(userText);
    // L0 真相源落库前统一清协议残渣：原文进 hm_turns/夜间固化后会被注入 prompt，
    // 残留 [RENDER_HINT:chat] 等会让模型持续模仿出新的方括号协议标签。
    const assistantFull = normalizeLine(stripDisplayProtocol(assistantText));
    if (!userFull && !assistantFull) return;

    // 幂等防抖：同轮（同 session + 同全文）在窗口内重复出现 → 跳过，避免重复轮次污染
    const guard = this.lastAppendGuard.get(actorId);
    if (
      guard &&
      guard.session === sessionId &&
      guard.user === userFull &&
      guard.assistant === assistantFull &&
      Date.now() - guard.ts < APPEND_DEDUP_WINDOW_MS
    ) {
      return;
    }
    this.lastAppendGuard.set(actorId, {
      session: sessionId,
      user: userFull,
      assistant: assistantFull,
      ts: Date.now(),
    });

    // 同日同轮去重：完全相同的一问一答在一天内只落一次（重投递 / 多路径 / 客户端重发）。
    // 阈值是"整轮完全一致"，不是相似——用户隔天重复说同一句话仍会被记录。
    const fingerprintKey = `${actorId}|${dateKey}`;
    let seen = this.seenTurnFingerprints.get(fingerprintKey);
    if (!seen) {
      seen = new Set<string>();
      this.seenTurnFingerprints.set(fingerprintKey, seen);
      if (this.seenTurnFingerprints.size > TURN_FINGERPRINT_RETENTION_KEYS) {
        const oldest = this.seenTurnFingerprints.keys().next().value;
        if (oldest !== undefined) this.seenTurnFingerprints.delete(oldest);
      }
    }
    const turnFp = `${userFull}\u0000${assistantFull}`;
    if (seen.has(turnFp)) {
      console.log(`[DailyJournal] 跳过同日重复轮次: actor=${actorId} date=${dateKey}`);
      return;
    }
    seen.add(turnFp);

    // 真相源先落库：同步写（better-sqlite3），失败会抛出而不是静默丢轮
    this.ledger.appendTurn({
      actorId,
      sessionId,
      kind: "dialogue",
      userText: userFull,
      assistantText: assistantFull,
      createdAt: now.toISOString(),
      dateKey,
      timeLabel: time,
    });

    const lines = journalLinesFromText(time, sessionId, userFull, assistantFull);
    if (lines.length === 0) return;
    this.writeChain = this.writeChain
      .then(async () => {
        await mkdir(this.actorDir(actorId), { recursive: true });
        await this.reopenIfConsolidated(actorId, dateKey);
        await appendFile(this.journalFile(actorId, dateKey), `${lines.join("\n")}\n`, "utf8");
        await this.cleanupOldJournals(actorId).catch(() => {});
      })
      .catch((err) => {
        console.error(`[DailyJournal] 派生视图写入失败（turns 已落库，不影响记忆）: ${err}`);
      });
  }

  /**
   * 实质事件行（工具结果等）：先落 turns（kind=event），再写当日派生文件。
   * 事件时间决定落在哪一天（跨零点不会记错日期）。
   * token 仅用于固化时回溯来源事件 id，固化正文不含它。
   */
  appendEventLine(
    actorId: string,
    eventTime: string,
    entry: { token?: string; content: string },
  ): void {
    if (!actorId) return;
    const at = new Date(eventTime);
    if (Number.isNaN(at.getTime())) return;
    const body = journalText(entry.content);
    if (!body) return;
    const token = entry.token && /^[\w-]{1,10}$/.test(entry.token) ? entry.token : null;
    const dateKey = toDateKey(at);
    const timeLabel = toTimeLabel(at);

    this.ledger.appendTurn({
      actorId,
      sessionId: "event",
      kind: "event",
      eventText: body,
      token,
      createdAt: at.toISOString(),
      dateKey,
      timeLabel,
    });

    const line = `- [${timeLabel}] ${token ? `${token} ` : ""}fact: ${body}\n`;
    this.writeChain = this.writeChain
      .then(async () => {
        await mkdir(this.actorDir(actorId), { recursive: true });
        await this.reopenIfConsolidated(actorId, dateKey);
        await appendFile(this.journalFile(actorId, dateKey), line, "utf8");
        await this.cleanupOldJournals(actorId).catch(() => {});
      })
      .catch((err) => {
        console.error(`[DailyJournal] 事件派生视图写入失败（turns 已落库）: ${err}`);
      });
  }

  /**
   * 已固化日期又被追加（固化后用户仍在活动）：把该日期重新置为未固化。
   * 固化时原文件已删除，重建文件里只有固化后的新行，不会把旧内容再固化一遍。
   */
  private async reopenIfConsolidated(actorId: string, dateKey: string): Promise<void> {
    const set = await this.loadConsolidated(actorId);
    if (!set.has(dateKey)) return;
    set.delete(dateKey);
    this.consolidatedCache.set(actorId, set);
    await writeFile(this.consolidatedFile(actorId), `${JSON.stringify([...set], null, 2)}\n`, "utf8");
  }

  /**
   * 当日词法检索（历史接口）：只扫今天的 journal 文件，返回与 query 相关度最高的行。
   * 零 embedding、零 LLM；命中即收费，未命中零开销。
   */
  async searchToday(actorId: string, query: string, k = JOURNAL_SEARCH_K): Promise<JournalHit[]> {
    return this.searchRange(actorId, query, 1, k);
  }

  /**
   * 列出有 journal 目录的 actorId（目录名经 sanitizeActorKey 净化但保留 @，
   * 邮箱 actor 可无损往返；仅作夜间固化的 actor 兜底来源，
   * 精确名单以 AgentMemorySync.listSessionIds 为准）。
   */
  listActorIds(): string[] {
    try {
      return readdirSync(this.rootDir, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name);
    } catch {
      return [];
    }
  }

  /**
   * 读取当日 journal 的全部记录行（按时间顺序解析；Task 15 晚间 digest
   * "今日回顾"数据源）。零检索打分：晚间回顾要的是当天全貌而非相关性。
   * 今天一定未固化（固化发生在深夜/次日），无需检查 consolidated。
   */
  async readTodayLines(actorId: string): Promise<JournalHit[]> {
    if (!actorId) return [];
    const dateKey = toDateKey(new Date());
    let raw: string;
    try {
      raw = await readFile(this.journalFile(actorId, dateKey), "utf8");
    } catch {
      return [];
    }
    const hits: JournalHit[] = [];
    for (const line of raw.split("\n")) {
      const t = line.trim();
      if (!t.startsWith("- [")) continue;
      const m = t.match(/^- \[(\d{2}:\d{2})\]\s+(?:([\w-]{0,10})\s+)?(U|A|fact|prefer|commit):\s*(.+)$/);
      if (!m) continue;
      const role = m[3] === "U" ? "user" : m[3] === "A" ? "assistant" : "fact";
      hits.push({
        dateKey,
        time: m[1]!,
        role: role as JournalHit["role"],
        text: m[4]!,
        ...(m[2]?.startsWith("e-") ? { source: "event" as const } : {}),
      });
    }
    return hits;
  }

  /**
   * 近 N 天词法检索：扫最近 days 天的 journal 文件（从今天向前数），按相关度返回命中行。
   * 短期/长期隔离：已固化的日期跳过（改由长期记忆图/图谱-KV 召回兜底），只扫尚未固化的
   * 日期（今天一定未固化；跨天仅在服务器隔夜未开机、固化追不上时回退读文件）。
   * 命中行带 dateKey，调用方可按今天/昨天/日期打标签。
   */
  async searchRange(actorId: string, query: string, days = 1, k = JOURNAL_SEARCH_K): Promise<JournalHit[]> {
    const q = normalizeLine(query);
    if (!q || !actorId || days < 1) return [];

    // 短期/长期隔离（扣子式）：当天记忆由 md 文件承担，一旦被夜晚固化进长期记忆图，
    // 该日期就不再由文件层召回（改由图谱/KV 长期召回兜底）。
    // 只有「未固化」的日期才允许回退读文件——覆盖服务器隔夜未开机导致固化追不上的场景。
    const consolidated = await this.loadConsolidated(actorId);

    const dateKeys: string[] = [];
    for (let i = 0; i < days; i += 1) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const key = toDateKey(d);
      if (consolidated.has(key)) continue; // 已固化：跳过文件扫描，交由长期召回
      dateKeys.push(key);
    }

    const scored: Array<{ hit: JournalHit; score: number }> = [];
    for (const dateKey of dateKeys) {
      let raw: string;
      try {
        raw = await readFile(this.journalFile(actorId, dateKey), "utf8");
      } catch {
        continue; // 该天还没有日志
      }
      for (const line of raw.split("\n")) {
        const t = line.trim();
        if (!t.startsWith("- [")) continue;
        const m = t.match(/^- \[(\d{2}:\d{2})\]\s+(?:([\w-]{0,10})\s+)?(U|A|fact|prefer|commit):\s*(.+)$/);
        if (!m) continue;
        const role = m[3] === "U" ? "user" : m[3] === "A" ? "assistant" : "fact";
        const score = overlapScore(m[4]!, q);
        if (score > 0) {
          scored.push({
            hit: {
              dateKey,
              time: m[1]!,
              role: role as JournalHit["role"],
              text: m[4]!,
              ...(m[2]?.startsWith("e-") ? { source: "event" as const } : {}),
            },
            score,
          });
        }
      }
    }

    scored.sort((a, b) => {
      // 相关度优先；同分时越近（今天）越靠前
      if (b.score !== a.score) return b.score - a.score;
      return a.hit.dateKey.localeCompare(b.hit.dateKey);
    });

    const out: JournalHit[] = [];
    const seen = new Set<string>();
    let total = 0;
    for (const { hit } of scored) {
      const key = `${hit.role}|${hit.text}`;
      if (seen.has(key)) continue; // 跨天重复内容只保留一次
      if (out.length >= k || total + hit.text.length > JOURNAL_SEARCH_CHAR_BUDGET) break;
      seen.add(key);
      out.push(hit);
      total += hit.text.length;
    }
    return out;
  }

  /** 读取 actor 的已固化日期集合（懒加载缓存） */
  private async loadConsolidated(actorId: string): Promise<Set<string>> {
    const cached = this.consolidatedCache.get(actorId);
    if (cached) return cached;
    let set = new Set<string>();
    try {
      const raw = await readFile(this.consolidatedFile(actorId), "utf8");
      const parsed = JSON.parse(raw) as string[];
      if (Array.isArray(parsed)) set = new Set(parsed);
    } catch {
      /* 首次运行无文件 */
    }
    this.consolidatedCache.set(actorId, set);
    return set;
  }

  /**
   * 夜晚固化消费接口：以 turns 的 pending job 为准（不再读 md）。
   * 返回按日期分组的 journal 行，跨天未处理（服务器隔夜未开机等）一并返回。
   * 首次调用前会把历史 md 一次性迁入 turns（迁移后 md 彻底降级为派生视图）。
   */
  async getUnconsolidatedLines(
    actorId: string,
  ): Promise<Array<{ dateKey: string; lines: string[]; turnIds: string[] }>> {
    await this.ensureLegacyMigrated();
    const turns = this.ledger.listPendingTurns(actorId);
    if (turns.length === 0) return [];

    const byDate = new Map<string, { lines: string[]; turnIds: string[] }>();
    for (const turn of turns) {
      const lines = journalLinesFromTurn(turn);
      const bucket = byDate.get(turn.dateKey) ?? { lines: [], turnIds: [] };
      bucket.lines.push(...lines);
      bucket.turnIds.push(turn.id);
      byDate.set(turn.dateKey, bucket);
    }
    return [...byDate.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([dateKey, value]) => ({ dateKey, lines: value.lines, turnIds: value.turnIds }));
  }

  /**
   * 标记已固化：先关闭 turns/jobs（真相层），再删 md 派生视图。
   *
   * 传入 turnIds 时按 id 精确关闭，且只有该日期已无 pending 轮次才删 md——
   * 避免「固化快照之后新写入的轮次」被误标已处理或丢派生行。
   * 不传 turnIds 时按日期整体关闭（历史调用 / 测试兼容）。
   */
  async markConsolidated(actorId: string, dateKeys: string[], turnIds?: string[]): Promise<void> {
    if (dateKeys.length === 0) return;
    let deletableDates = dateKeys;
    if (turnIds && turnIds.length > 0) {
      this.ledger.markConsolidatedByTurnIds(actorId, turnIds);
      deletableDates = dateKeys.filter((key) => this.ledger.countPendingForDate(actorId, key) === 0);
    } else {
      this.ledger.markConsolidatedByDate(actorId, dateKeys);
    }
    if (deletableDates.length === 0) return;

    const set = await this.loadConsolidated(actorId);
    for (const key of deletableDates) set.add(key);
    this.consolidatedCache.set(actorId, set);
    try {
      await mkdir(this.actorDir(actorId), { recursive: true });
      await writeFile(this.consolidatedFile(actorId), `${JSON.stringify([...set], null, 2)}\n`, "utf8");
      // 真相层已提交后再删派生文件
      for (const key of deletableDates) {
        await unlink(this.journalFile(actorId, key)).catch(() => {});
      }
    } catch (err) {
      console.log(`[DailyJournal] markConsolidated 失败: ${err}`);
    }
  }

  /** 固化失败：job 保持 pending，累加 attempts/lastError，次日重试。 */
  recordConsolidationFailure(actorId: string, dateKeys: string[], error: string): void {
    this.ledger.recordFailureByDate(actorId, dateKeys, error);
  }

  /**
   * 历史 md 一次性迁入 turns：旧版本只把首句写进 md，且固化后删除文件。
   * 这里把「未固化日期的 md 行」原样补写为 turns 行，让旧数据也进入统一真相源；
   * 之后夜间固化统一从 turns 消费。每个日期只迁一次（以 turns 是否已存在判定）。
   */
  private ensureLegacyMigrated(): Promise<void> {
    this.legacyMigration ??= this.migrateLegacyJournals();
    return this.legacyMigration;
  }

  private async migrateLegacyJournals(): Promise<void> {
    let actorDirs: string[] = [];
    try {
      actorDirs = (await readdir(this.rootDir)).filter(Boolean);
    } catch {
      return;
    }
    for (const dir of actorDirs) {
      const actorId = dir;
      const consolidated = await this.loadConsolidated(actorId);
      let files: string[] = [];
      try {
        files = await readdir(join(this.rootDir, dir));
      } catch {
        continue;
      }
      for (const file of files) {
        const m = file.match(/^journal-(\d{4}-\d{2}-\d{2})\.md$/);
        if (!m) continue;
        const dateKey = m[1]!;
        if (consolidated.has(dateKey)) continue;
        if (this.ledger.hasTurnsForDate(actorId, dateKey)) continue;
        let raw: string;
        try {
          raw = await readFile(join(this.rootDir, dir, file), "utf8");
        } catch {
          continue;
        }
        for (const line of raw.split("\n")) {
          const t = line.trim();
          if (!t.startsWith("- [")) continue;
          const parsed = t.match(/^- \[(\d{2}:\d{2})\]\s+(?:([\w-]{1,10})\s+)?(U|A|fact|prefer|commit):\s*(.+)$/);
          if (!parsed) continue;
          const timeLabel = parsed[1]!;
          const token = parsed[2] ?? null;
          const role = parsed[3]!;
          const content = parsed[4]!;
          const createdAt = `${dateKey}T${timeLabel}:00+08:00`;
          if (role === "U" || role === "A") {
            this.ledger.appendTurn({
              actorId,
              sessionId: "legacy",
              kind: "dialogue",
              userText: role === "U" ? content : "",
              assistantText: role === "A" ? content : "",
              createdAt,
              dateKey,
              timeLabel,
            });
          } else {
            this.ledger.appendTurn({
              actorId,
              sessionId: "legacy",
              kind: "event",
              eventText: content,
              token: role === "fact" ? token : null,
              createdAt,
              dateKey,
              timeLabel,
            });
          }
        }
      }
    }
  }

  /** 读取该 actor 的原始轮次（时间升序；只读，给记忆页「第一次」里程碑派生用）。 */
  listTurns(actorId: string, limit = 5000): MemoryTurnRecord[] {
    return this.ledger.listTurns(actorId, limit);
  }

  /** 关闭真相层连接（测试清理 / 进程退出；md 派生视图无需关闭）。 */
  close(): void {
    this.ledger.close();
  }

  /** 磁盘有界：删除超出保留期的 journal 文件（consolidated.json 同步收缩） */
  private async cleanupOldJournals(actorId: string): Promise<void> {
    const files = await readdir(this.actorDir(actorId));
    const journalFiles = files.filter((f) => /^journal-\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort();
    if (journalFiles.length <= JOURNAL_RETENTION_DAYS) return;

    const { unlink } = await import("node:fs/promises");
    const toRemove = journalFiles.slice(0, journalFiles.length - JOURNAL_RETENTION_DAYS);
    for (const f of toRemove) {
      await unlink(join(this.actorDir(actorId), f)).catch(() => {});
      const m = f.match(/^journal-(\d{4}-\d{2}-\d{2})\.md$/);
      if (m) {
        const set = this.consolidatedCache.get(actorId);
        set?.delete(m[1]!);
      }
    }
  }
}

let singleton: DailyJournalService | null = null;

export function getDailyJournalService(): DailyJournalService | null {
  return singleton;
}

export function initDailyJournalService(rootDir?: string): DailyJournalService {
  if (singleton) return singleton;
  singleton = new DailyJournalService(rootDir);
  return singleton;
}
