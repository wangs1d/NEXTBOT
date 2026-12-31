/**
 * 跨会话历史原文检索（2026-12-31 从 memory-recall-tools 抽出为单一权威实现）。
 *
 * 两个消费方共用同一份检索与打分口径：
 *  - memory.recall_history 工具（模型按需调用，返回多段原文）；
 *  - 召回控制器（显式回忆线索 + 本会话无命中时自动回退，带阈值/预算，作为统一
 *    回忆证据 pipeline 的一个候选来源）。
 * 以前只存在于工具层，自动召回拿不到；抽成独立服务后不再复制第二份实现。
 *
 * 2026-12-31 夜：原文提取（listActorHistoryDocs）同时供统一检索索引（recall-index）
 * 做写入投影，检索侧只在索引不可用时才走这里的全量扫描词法打分（回退路径）。
 */
import type { ChatThreadPersistence } from "../external-model/chat-thread-persist.js";
import {
  parseMessageTimestamp,
  readMessageTimestampPrefix,
} from "../external-model/chat-thread-store.js";
import {
  expandRecallQuery,
  tokenizeRecallText,
} from "../agent/recall-query-expansion.js";

// ── 跨会话检索实现（纯函数，便于单测） ─────────────────────────────

export type HistoryHit = {
  sessionId: string;
  sessionKind: "主会话" | "主动会话" | "笔记" | "其他";
  /** 发生时间（消息自带时间戳优先，缺省回退会话 updatedAt 并加「约」前缀） */
  time: string;
  /** 时间来源：message=消息自带 [ts:] 前缀（精确到分）；session=线程 updatedAt（粗粒度） */
  timeSource: "message" | "session";
  role: "用户" | "助手";
  text: string;
  score: number;
};

/** 一条可检索的历史原文文档（索引投影/回退检索共用的提取结果）。 */
export type HistoryDoc = Omit<HistoryHit, "score"> & {
  /** 会话内消息序号（与线程消息数组下标一致，索引 doc_id 用） */
  messageIndex: number;
  /** 消息时间戳（毫秒；缺省 undefined，显示用 time 字符串） */
  ts?: number;
};

const HIT_TEXT_MAX_CHARS = 260;

/** 从 session key 归类会话形态（用于结果标注）。 */
export function sessionKindOf(sessionId: string): HistoryHit["sessionKind"] {
  if (sessionId.startsWith("proactive:")) return "主动会话";
  if (sessionId.startsWith("notes:")) return "笔记";
  if (sessionId.startsWith("master:")) return "主会话";
  if (sessionId.includes(":")) return "其他";
  return "主会话";
}

/** 朴素相关度：query 词元在候选文本中的命中数（去重词元计权重）。 */
function scoreText(queryTokens: string[], text: string): number {
  if (queryTokens.length === 0 || !text) return 0;
  const lower = text.toLowerCase();
  let score = 0;
  for (const t of new Set(queryTokens)) {
    if (!t) continue;
    let idx = lower.indexOf(t);
    let hits = 0;
    while (idx >= 0 && hits < 3) {
      hits++;
      idx = lower.indexOf(t, idx + t.length);
    }
    score += hits;
  }
  return score;
}

export function extractThreadTextContent(msg: { role: string; content?: unknown }): string | null {
  if (msg.role !== "user" && msg.role !== "assistant") return null;
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    const texts = msg.content
      .filter((p) => p && typeof p === "object" && (p as { type?: string }).type === "text")
      .map((p) => String((p as { text?: string }).text ?? ""));
    return texts.length > 0 ? texts.join("\n") : null;
  }
  return null;
}

export function formatHistoryTime(at: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ` +
    `${pad(at.getHours())}:${pad(at.getMinutes())}`
  );
}

/**
 * 提取某 actor 名下全部持久化线程（含当前会话，调用方按需过滤）的可检索原文文档。
 * recap/系统注入块不算原文，跳过；时间戳前缀剥离后保留正文。
 */
export function listActorHistoryDocs(
  persistence: ChatThreadPersistence,
  actorId: string,
): HistoryDoc[] {
  const actor = actorId?.trim();
  if (!actor) return [];
  const out: HistoryDoc[] = [];
  let threads: ReturnType<ChatThreadPersistence["getActorThreads"]>;
  try {
    threads = persistence.getActorThreads(actor);
  } catch {
    return [];
  }
  for (const thread of threads ?? []) {
    const kind = sessionKindOf(thread.sessionId);
    const sessionFallbackTime = formatHistoryTime(new Date(thread.updatedAt || Date.now()));
    const messages = thread.messages ?? [];
    for (let msgIndex = 0; msgIndex < messages.length; msgIndex++) {
      const msg = messages[msgIndex]!;
      const raw = extractThreadTextContent(msg);
      if (!raw) continue;
      // 摘要区/关键钉区是常驻注入的索引，不是"历史原文"——跳过防自引用
      if (raw.includes("[session-recap]")) continue;
      if (raw.includes("<system-reminder")) continue;
      const prefixed = readMessageTimestampPrefix(raw);
      const body = (prefixed ? prefixed.rest : raw).trim();
      if (!body) continue;
      const tsDate = parseMessageTimestamp(raw);
      const ts = tsDate ? tsDate.getTime() : undefined;
      out.push({
        sessionId: thread.sessionId,
        sessionKind: kind,
        // 线程 updatedAt 是"最后活跃时间"，把它渲染成精确时刻会把旧消息
        // 显示成"刚刚"（2026-10-10 真实探针复现：10-09 的原话显示成 02:21，
        // 恰好诱导「刚才你说」式错位）——必须加「约」并标注粗粒度来源。
        time: ts ? formatHistoryTime(new Date(ts)) : `约 ${sessionFallbackTime}`,
        timeSource: ts ? "message" : "session",
        role: msg.role === "user" ? "用户" : "助手",
        text: body.length > HIT_TEXT_MAX_CHARS ? `${body.slice(0, HIT_TEXT_MAX_CHARS)}…` : body,
        messageIndex: msgIndex,
        ...(ts != null ? { ts } : {}),
      });
    }
  }
  return out;
}

/**
 * 跨会话历史检索：在该 actor 名下的全部持久化线程（排除当前会话）里做
 * 关键词相关度检索，返回带时间的原文片段。recap/系统注入块不算原文，跳过。
 *
 * 2026-12-31 夜起这是**回退路径**：生产默认由统一检索索引（recall-index）一次查询
 * 提供候选；本函数保留用于索引关闭/不可用/无索引测试替身。
 */
export function searchCrossSessionHistory(
  persistence: ChatThreadPersistence,
  opts: { actorId: string; excludeSessionId?: string; query: string; k?: number },
): HistoryHit[] {
  const actorId = opts.actorId?.trim();
  const query = opts.query?.trim();
  if (!actorId || !query) return [];
  const k = Number.isFinite(opts.k) && (opts.k as number) > 0 ? Math.min(20, Math.floor(opts.k as number)) : 6;
  // 查询扩展（2026-12-31）：用户原词权重 2，概念近义词（酒店→饭店/宾馆…）权重 1。
  // 只作为检索提示，避免「酒店」问不到「和平饭店」这类原话；排序仍按加权命中数。
  const expansion = expandRecallQuery(query);
  const queryTokens = tokenizeRecallText(expansion.original);
  const addedTokens = tokenizeRecallText(expansion.addedTerms.join(" "));
  if (queryTokens.length === 0 && addedTokens.length === 0) return [];

  // exclude 语义（2026-10-10 真实数据探针校准）：运行时裸 actorId=当前活跃
  // 线程（每轮落盘），master:{actorId}=boot 时 migrate 合并出的历史线程——
  // 后者正是跨会话回查的正当目标，不得排除。只对称处理「传入 key 带
  // master:/notes: 前缀」时连带排除其裸形式。
  const excludeId = opts.excludeSessionId?.trim() || null;
  const excludeKeys = new Set<string>();
  if (excludeId) {
    excludeKeys.add(excludeId);
    if (excludeId.startsWith("master:")) excludeKeys.add(excludeId.slice("master:".length));
    if (excludeId.startsWith("notes:")) excludeKeys.add(excludeId.slice("notes:".length));
  }

  const hits: HistoryHit[] = [];
  for (const doc of listActorHistoryDocs(persistence, actorId)) {
    if (excludeKeys.has(doc.sessionId)) continue;
    const score =
      scoreText(queryTokens, doc.text) * 2 + (addedTokens.length ? scoreText(addedTokens, doc.text) : 0);
    if (score <= 0) continue;
    hits.push({
      sessionId: doc.sessionId,
      sessionKind: doc.sessionKind,
      time: doc.time,
      timeSource: doc.timeSource,
      role: doc.role,
      text: doc.text,
      score,
    });
  }

  hits.sort((a, b) => b.score - a.score || b.time.localeCompare(a.time));
  return hits.slice(0, k);
}
