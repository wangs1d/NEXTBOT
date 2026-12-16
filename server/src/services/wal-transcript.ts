import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { resolveDataPath } from "../config/data-dir.js";
import { getShortTermMemoryConfig } from "./short-term-memory-config.js";
import { walActorDirOf } from "./turn-wal-service.js";

/**
 * turn WAL → 全量聊天转史（2026-10-12 P1 根修）：
 *
 * 病根：聊天记录 UI 一直拿「LLM 上下文线程」当转史——线程是滑动窗口 + 摘要，
 * 窗口外原文被折叠后从线程移除，换设备/清数据后 /api/chat-data/history 最多回填
 * 窗口内那十几条。全量轮次原文其实每天都在落盘（turn WAL，JSONL，含 userText/
 * assistantText/messageId/ts），只是从未暴露给客户端。
 *
 * 本模块把 WAL 反解为按时间升序的对话转史（user/assistant 成对），供
 * /api/chat-data/history?full=1 下发。与线程彻底分离：LLM 记忆归线程管，
 * 聊天记录归 WAL 管——ChatGPT/Coze 同构。
 */

type WalRawEntry = {
  ts?: string;
  actorId?: string;
  /** 对话线程键（2026-12-14 统一消息日志）：主会话=裸 actorId，旁聊=side:…，笔记=notes:…；旧行缺省=主会话。 */
  threadId?: string;
  userText?: string;
  assistantText?: string;
  messageId?: string;
  /** 服务端分配的到达序号（2026-12-13）；升级前的旧行缺省 */
  seq?: number;
  /** 最近一次回填/定稿的版本序号（2026-12-14）；未回填过缺省 */
  updatedSeq?: number;
  /** 助手正文首次上屏/定稿时刻（epoch ms，2026-12-16）；旧行缺省 */
  replyTs?: number;
  /** 行级统一时间线排序键（epoch ms，2026-12-16 顺序统一）；旧行缺省。 */
  order?: number;
  /** 助手回复/分泡统一时间线排序键（epoch ms）；旧行缺省。 */
  replyOrder?: number;
  context?: string;
  /** 出口补写的本轮媒体卡（2026-11-09）；旧行/无媒体轮缺省。 */
  mediaCards?: unknown[];
  /** 明日预览结构化卡片（2026-11-27）；旧行/非预览轮缺省。 */
  eveningDigest?: unknown;
  /** 出口补写的真·分绿泡对账数组（2026-11-13）；旧行/非分泡轮缺省。 */
  bubbles?: Array<{ id?: unknown; text?: unknown; order?: unknown }>;
  /** 出口补写的用户照片 URL（2026-11-18）；旧行/无图轮缺省。 */
  userImageUrls?: string[];
  /** 出口定稿的摘要卡（2026-12-11）；旧行/无摘要轮缺省。 */
  summaryCard?: Record<string, unknown>;
  /** 出口中途推送的结构化卡（2026-12-11）；旧行缺省。 */
  pushedCards?: unknown[];
  /** Agent 语音条（2026-12-16 语音条持久化）；旧行/非语音轮缺省。 */
  voiceMessage?: {
    messageId?: unknown;
    mediaUrl?: unknown;
    durationMs?: unknown;
    transcript?: unknown;
    provider?: unknown;
  };
};

export type WalTranscriptTurn = {
  /** 轮次时刻（ms）；WAL 条目缺 ts 时 null（客户端按顺序兜底）。 */
  ts: number | null;
  /** 助手正文首次上屏/定稿时刻（ms，2026-12-16）；旧行缺省。 */
  replyTs?: number;
  /** 行级统一时间线排序键（epoch ms，2026-12-16 顺序统一）；旧行缺省。 */
  order?: number;
  /** 助手回复/分泡统一排序键（epoch ms）；旧行缺省。 */
  replyOrder?: number;
  /**
   * 服务端分配的到达序号（2026-12-13，对齐主流 IM「按序号增量同步」）：
   * 消息落库时分配、每个账号内严格递增。客户端游标 = 已同步的最大序号，
   * 增量只拉「序号更大」的轮次。升级前的旧行没有序号。
   */
  seq?: number;
  /**
   * 最近一次回填/定稿的版本序号（2026-12-14）：入口行先落（seq），收尾回填
   * 正文时 seq 不变、updatedSeq 推进。增量同步按 max(seq, updatedSeq) 过滤，
   * 否则「游标已推过入口行、之后才回填的回复」永远拉不到。
   */
  updatedSeq?: number;
  userText: string;
  assistantText: string;
  clientMessageId?: string;
  /** 本轮媒体卡（照片/视频卡原样透传，供历史回填重建图片气泡）。 */
  mediaCards?: unknown[];
  /** 明日预览结构化卡片，供超长 push / 换设备历史还原。 */
  eveningDigest?: Record<string, unknown>;
  /** 用户随消息发出的照片 URL（2026-11-18），供历史回填真实缩略图。 */
  userImageUrls?: string[];
  /**
   * 本轮分泡对账数组（2026-11-13）：真实分泡轮逐泡透传，客户端回填按泡
   * 重建多条消息；旧行/塌缩/单泡轮缺省 → 客户端降级单泡（现状行为）。
   */
  bubbles?: Array<{ id: string; text: string; order?: number }>;
  /** 出口定稿的摘要卡（2026-12-11），供历史回填重建。 */
  summaryCard?: Record<string, unknown>;
  /** 出口中途推送的结构化卡（2026-12-11），供历史回填重建。 */
  pushedCards?: unknown[];
  /** Agent 语音条（2026-12-16）：原样透传，客户端按语音气泡重建。 */
  voiceMessage?: {
    messageId: string;
    mediaUrl: string;
    durationMs: number;
    transcript?: string;
    provider?: string;
  };
};

/**
 * 助手气泡在历史回放里的时间戳（2026-12-16 语音条顺序根修）。
 *
 * 同轮里 Agent 可能先发语音条（独立 WAL 行，seq 落在入口行之后），再把正文
 * 回填进入口行（入口行 ts 仍是用户提问时刻）。这里用正文首次上屏/定稿时刻
 * replyTs 作为正文气泡的 ts；没有 replyTs 的存量行按「入口行 seq 到回填版本
 * updatedSeq 之间穿插的行」的 ts 兜底推到它们之后，保证客户端按 ts 排序时
 * 「先语音、后文字」不被翻回「文字在前、语音条在最后」。
 */
export function resolveAssistantHistoryTs(
  turn: {
    ts: number | null;
    seq?: number;
    updatedSeq?: number;
    replyTs?: number;
    voiceMessage?: unknown;
  },
  allTurns: ReadonlyArray<{ ts: number | null; seq?: number }>,
): number | null {
  if (turn.ts == null) return null;
  // 语音条行自身的 ts 就是落账时刻，沿用 +1ms 的稳定口径即可。
  if (turn.voiceMessage) return turn.ts + 1;
  if (typeof turn.replyTs === "number" && turn.replyTs > 0) {
    return turn.replyTs;
  }
  let out = turn.ts + 1;
  if (
    typeof turn.seq === "number" &&
    typeof turn.updatedSeq === "number" &&
    turn.updatedSeq > turn.seq
  ) {
    for (const other of allTurns) {
      if (other === turn) continue;
      const os = other.seq;
      if (
        typeof os === "number" &&
        os > turn.seq &&
        os < turn.updatedSeq &&
        typeof other.ts === "number"
      ) {
        out = Math.max(out, other.ts + 1);
      }
    }
  }
  return out;
}

/** 文件名即日期（YYYY-MM-DD.jsonl），字典序=时间序，倒序读最近的先。 */
function isWalDayFile(name: string): boolean {
  return /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(name);
}

/**
 * 服务端 WAL 转史回溯天数（2026-11-22 恢复为 90 天）。
 *
 * 全量聊天文本保存在手机/电脑本地；服务端只回溯最近 90 天，与回放上限
 * 200 条一起控制 ECS 在 12 并发下的读盘与内存开销。换设备时云端只回填
 * 最近一段，更早历史仍在本机本地库。保留上限防止误配成无限读爆目录。
 */
const DEFAULT_WAL_MAX_DAYS = 90;

/**
 * 「清空对话」可见性标记（2026-10-16）：WAL 是 append-only 审计日志，清空
 * 不删行，改记 per-actor 的 cleared-at（ms），转史读取时过滤清空点之前的轮次。
 * 否则换设备拉取 ?full=1 会复活用户已明确清掉的对话（手机端既有缺口，
 * 桌面端接入跨端回填前必须先堵上）。文件存在 WAL 目录内，日期文件过滤
 * 不会把它误读成 WAL 数据。
 */
const CLEARED_AT_FILE = "cleared-at.json";

type ClearedAtMap = Record<string, number>;

async function readClearedAtMap(dir: string): Promise<ClearedAtMap> {
  try {
    const parsed = JSON.parse(await readFile(join(dir, CLEARED_AT_FILE), "utf8")) as ClearedAtMap;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** 记录某 actor 的清空时刻（幂等：只前进不回退；重复清空取更大值）。 */
export async function setActorTranscriptClearedAt(
  dir: string,
  actorId: string,
  atMs = Date.now(),
): Promise<void> {
  const map = await readClearedAtMap(dir);
  if (atMs <= (map[actorId] ?? 0)) return;
  map[actorId] = atMs;
  try {
    await writeFile(join(dir, CLEARED_AT_FILE), JSON.stringify(map), "utf8");
  } catch {
    // 落盘失败 = 清空不生效（下次拉取仍见旧历史），静默不影响主流程
  }
}

/**
 * 单轮删除墓碑（2026-11-22）：WAL 是 append-only，删一条只改 chat thread
 * 不碰 WAL，导致换设备/重连拉 ?full=1 时已删轮次复活。每条删除记一个
 * messageId 墓碑（per-actor Set），转史读取时按 clientMessageId 过滤。
 * 与 cleared-at（全清时间点）互补：一个管单轮，一个管全量。
 */
const DELETED_TURNS_FILE = "deleted-turns.json";

type DeletedTurnsMap = Record<string, string[]>;

async function readDeletedTurnsMap(dir: string): Promise<DeletedTurnsMap> {
  try {
    const parsed = JSON.parse(await readFile(join(dir, DELETED_TURNS_FILE), "utf8")) as DeletedTurnsMap;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** 记录一批已删轮次 messageId（幂等：Set 去重；只增不减）。 */
export async function tombstoneActorTurns(
  dir: string,
  actorId: string,
  messageIds: string[],
): Promise<void> {
  const clean = messageIds.map((id) => id?.trim()).filter((id): id is string => !!id);
  if (clean.length === 0) return;
  const map = await readDeletedTurnsMap(dir);
  const set = new Set(map[actorId] ?? []);
  let changed = false;
  for (const id of clean) {
    if (!set.has(id)) {
      set.add(id);
      changed = true;
    }
  }
  if (!changed) return;
  map[actorId] = [...set];
  try {
    await writeFile(join(dir, DELETED_TURNS_FILE), JSON.stringify(map), "utf8");
  } catch {
    // 落盘失败 = 墓碑不生效（下次拉取可能复活已删轮次），静默不影响删除主流程
  }
}

/** 生产路径：给某 actor 的单轮删除记墓碑。 */
export function deleteActorTranscriptTurns(
  actorId: string,
  messageIds: string[],
): Promise<void> {
  const dir = resolveDataPath(getShortTermMemoryConfig().walDir);
  return tombstoneActorTurns(dir, actorId, messageIds);
}

/** 生产路径：清空某 actor 的聊天记录可见性（clear-all 接线用）。 */
export function clearActorTranscript(actorId: string, atMs = Date.now()): Promise<void> {
  const dir = resolveDataPath(getShortTermMemoryConfig().walDir);
  return setActorTranscriptClearedAt(dir, actorId, atMs);
}

function entryTsMs(entry: WalRawEntry): number | null {
  const raw = entry.ts;
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * 线程归属判定（2026-12-14 统一消息日志）。
 *
 * - 主会话（threadId 缺省）：新行 threadId=裸 actorId、旧行无 threadId；
 *   旁聊 / 笔记 / 隐身等独立线程的行不进主转史。
 * - 指定线程：精确匹配 threadId；旧行无 threadId 时仅有笔记线程可按
 *   历史 context 兼容（升级前的笔记行没写过 threadId）。
 */
function matchesThread(entry: WalRawEntry, actorId: string, threadId?: string): boolean {
  const entryThread = entry.threadId?.trim();
  if (!threadId) {
    if (!entryThread) return entry.context !== "notes";
    return entryThread === actorId;
  }
  if (entryThread) return entryThread === threadId;
  return threadId.startsWith("notes:") && entry.context === "notes";
}

/**
 * 从 WAL 目录反解某 actor 的全量转史。dir 由调用方注入（生产取
 * getShortTermMemoryConfig().walDir；测试传临时目录）。
 * - 只取指定线程的轮次（threadId 缺省=主会话；笔记/旁聊按线程键精确取）；
 * - 同 messageId / 同 ts+userText 去重（重试/幂等补写会产生重复行）；
 * - 按 ts 升序返回；空轮（user+assistant 全空）跳过。
 */
export async function readActorTranscriptFromWal(
  dir: string,
  actorId: string,
  maxDays = DEFAULT_WAL_MAX_DAYS,
  threadId?: string,
): Promise<WalTranscriptTurn[]> {
  // 账号隔离（2026-12-13）：新数据落 <walDir>/actors/<actor>/<day>.jsonl；
  // 根目录旧文件仍作只读兼容（部署前的历史），读取时照旧按 actorId 过滤。
  const actorDir = walActorDirOf(dir, actorId);
  const names = new Set<string>();
  for (const base of [actorDir, dir]) {
    try {
      for (const name of (await readdir(base)).filter(isWalDayFile)) names.add(name);
    } catch {
      /* 目录不存在 = 该来源没有历史 */
    }
  }
  let ordered = [...names].sort();
  if (ordered.length > maxDays) ordered = ordered.slice(-maxDays);
  const clearedAt = (await readClearedAtMap(dir))[actorId] ?? 0;
  const deletedIds = new Set((await readDeletedTurnsMap(dir))[actorId] ?? []);

  const byKey = new Map<string, WalTranscriptTurn>();
  for (const name of ordered) {
    for (const base of [actorDir, dir]) {
      let raw: string;
      try {
        raw = await readFile(join(base, name), "utf8");
      } catch {
        continue; // 该来源这一天没有文件
      }
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let entry: WalRawEntry;
      try {
        entry = JSON.parse(trimmed) as WalRawEntry;
      } catch {
        continue; // 半截行（进程被杀）跳过，不影响其余
      }
      if (entry.actorId !== actorId) continue;
      if (!matchesThread(entry, actorId, threadId)) continue;
      const userText = (entry.userText ?? "").trim();
      const assistantText = (entry.assistantText ?? "").trim();
      // 纯媒体卡轮 / 明日预览轮没有正文，但整轮内容全在 mediaCards /
      // eveningDigest / bubbles 里。只按正文判空会把它们当脏行丢掉——
      // 下游 chat-data 已支持下发无正文的卡轮，这里必须先保留。
      const hasStructuredPayload =
        (Array.isArray(entry.mediaCards) && entry.mediaCards.length > 0) ||
        (Array.isArray(entry.userImageUrls) &&
          entry.userImageUrls.length > 0) ||
        (entry.eveningDigest !== undefined &&
          entry.eveningDigest !== null &&
          typeof entry.eveningDigest === "object") ||
        (Array.isArray(entry.bubbles) &&
          entry.bubbles.some(
            (b) =>
              !!b &&
              typeof b === "object" &&
              typeof b.id === "string" &&
              typeof b.text === "string" &&
              b.text.trim().length > 0,
          )) ||
        (entry.summaryCard !== undefined &&
          entry.summaryCard !== null &&
          typeof entry.summaryCard === "object") ||
        (Array.isArray(entry.pushedCards) && entry.pushedCards.length > 0) ||
        (!!entry.voiceMessage &&
          typeof entry.voiceMessage === "object" &&
          typeof entry.voiceMessage.mediaUrl === "string" &&
          entry.voiceMessage.mediaUrl.trim().length > 0);
      if (!userText && !assistantText && !hasStructuredPayload) continue;
      const ts = entryTsMs(entry);
      const key = entry.messageId?.trim() || `${ts ?? name}:${userText.slice(0, 80)}`;
      // 单轮删除墓碑：已删轮次不下发（按 messageId 精确匹配；旧行无 id 时墓碑
      // 亦按 ts+userText 合成的 key 写入，两端一致）。放在去重之前，确保被删的
      // 轮次即使有重复行也不会漏过。
      if (deletedIds.has(key)) continue;
      const turn: WalTranscriptTurn = { ts, userText, assistantText };
      if (typeof entry.seq === "number" && entry.seq > 0) turn.seq = entry.seq;
      if (typeof entry.updatedSeq === "number" && entry.updatedSeq > 0) {
        turn.updatedSeq = entry.updatedSeq;
      }
      if (typeof entry.replyTs === "number" && entry.replyTs > 0) {
        turn.replyTs = entry.replyTs;
      }
      if (typeof entry.order === "number" && entry.order > 0) {
        turn.order = entry.order;
      }
      if (typeof entry.replyOrder === "number" && entry.replyOrder > 0) {
        turn.replyOrder = entry.replyOrder;
      }
      if (entry.messageId?.trim()) turn.clientMessageId = entry.messageId.trim();
      if (Array.isArray(entry.mediaCards) && entry.mediaCards.length > 0) {
        turn.mediaCards = entry.mediaCards;
      }
      if (
        entry.eveningDigest &&
        typeof entry.eveningDigest === "object" &&
        !Array.isArray(entry.eveningDigest)
      ) {
        turn.eveningDigest = entry.eveningDigest as Record<string, unknown>;
      }
      if (Array.isArray(entry.userImageUrls) && entry.userImageUrls.length > 0) {
        turn.userImageUrls = entry.userImageUrls.filter(
          (u): u is string => typeof u === "string" && u.startsWith("/agent/images/"),
        );
      }
      // 分泡对账数组透传（2026-11-13）：只收 id+text 均非空串的泡，且整轮
      // 至少一泡才挂字段——单泡塌缩轮（bubbles 长度 1）也透传，客户端按泡
      // 重建后形态与当轮一致；空/脏结构静默忽略（旧行兼容）。
      if (Array.isArray(entry.bubbles)) {
        const cleanBubbles = entry.bubbles
          .filter(
            (b): b is { id: string; text: string; order?: number } =>
              !!b &&
              typeof b === "object" &&
              typeof b.id === "string" &&
              typeof b.text === "string" &&
              b.text.trim().length > 0,
          )
          .map((b) => ({
            id: b.id,
            text: b.text,
            ...(typeof b.order === "number" && b.order > 0 ? { order: b.order } : {}),
          }));
        if (cleanBubbles.length > 0) turn.bubbles = cleanBubbles;
      }
      if (
        entry.summaryCard &&
        typeof entry.summaryCard === "object" &&
        !Array.isArray(entry.summaryCard)
      ) {
        turn.summaryCard = entry.summaryCard;
      }
      if (Array.isArray(entry.pushedCards) && entry.pushedCards.length > 0) {
        turn.pushedCards = entry.pushedCards;
      }
      if (entry.voiceMessage && typeof entry.voiceMessage === "object") {
        const vm = entry.voiceMessage;
        const vmMediaUrl = typeof vm.mediaUrl === "string" ? vm.mediaUrl.trim() : "";
        if (vmMediaUrl) {
          const durationRaw = vm.durationMs;
          turn.voiceMessage = {
            messageId:
              typeof vm.messageId === "string" && vm.messageId.trim()
                ? vm.messageId.trim()
                : (entry.messageId?.trim() ?? ""),
            mediaUrl: vmMediaUrl,
            durationMs:
              typeof durationRaw === "number" && Number.isFinite(durationRaw) ? durationRaw : 0,
            ...(typeof vm.transcript === "string" && vm.transcript.trim()
              ? { transcript: vm.transcript.trim() }
              : {}),
            ...(typeof vm.provider === "string" && vm.provider.trim()
              ? { provider: vm.provider.trim() }
              : {}),
          };
        }
      }
      const prev = byKey.get(key);
      if (!prev) {
        byKey.set(key, turn);
        continue;
      }
      // 同 messageId 的重复行（入口行 + 升级前追加的定稿行）：按「先到者」
      // 丢弃会把整句回复吞掉。保留先到的到达序号，内容取带助手回复的一侧，
      // 版本号取两行最大值——增量同步据此把补全后的这一轮重拉下来。
      const assistantPayloadOf = (t: WalTranscriptTurn): boolean =>
        Boolean(t.assistantText) ||
        (t.mediaCards?.length ?? 0) > 0 ||
        (t.bubbles?.length ?? 0) > 0 ||
        t.eveningDigest != null ||
        t.summaryCard != null ||
        (t.pushedCards?.length ?? 0) > 0 ||
        t.voiceMessage != null;
      const keep =
        assistantPayloadOf(turn) && !assistantPayloadOf(prev) ? turn : prev;
      const other = keep === turn ? prev : turn;
      const merged: WalTranscriptTurn = {
        ...keep,
        ts: prev.ts ?? turn.ts,
        seq: prev.seq,
        userText: prev.userText || turn.userText,
      };
      if (!merged.assistantText) merged.assistantText = other.assistantText;
      if (!merged.mediaCards) merged.mediaCards = other.mediaCards;
      if (!merged.bubbles) merged.bubbles = other.bubbles;
      if (!merged.eveningDigest) merged.eveningDigest = other.eveningDigest;
      if (!merged.userImageUrls) merged.userImageUrls = other.userImageUrls;
      if (!merged.summaryCard) merged.summaryCard = other.summaryCard;
      if (!merged.pushedCards) merged.pushedCards = other.pushedCards;
      if (!merged.voiceMessage) merged.voiceMessage = other.voiceMessage;
      if (!merged.clientMessageId) merged.clientMessageId = other.clientMessageId;
      const updatedSeq = Math.max(prev.updatedSeq ?? 0, turn.updatedSeq ?? 0);
      if (updatedSeq > 0) merged.updatedSeq = updatedSeq;
      const replyTs = Math.max(prev.replyTs ?? 0, turn.replyTs ?? 0);
      if (replyTs > 0) merged.replyTs = replyTs;
      if (typeof prev.order === "number" || typeof turn.order === "number") {
        merged.order = prev.order ?? turn.order;
      }
      const replyOrder = Math.max(prev.replyOrder ?? 0, turn.replyOrder ?? 0);
      if (replyOrder > 0) merged.replyOrder = replyOrder;
      byKey.set(key, merged);
      }
    }
  }

  return [...byKey.values()]
    // 清空点之前的轮次不下发（ts 缺省的兜底行保留，避免误删仅存的记录）
    .filter((t) => t.ts == null || t.ts > clearedAt)
    // 主流 IM 的排序口径：按服务端序号（到达顺序），不信任内容时间戳——
    // 提醒按触发时刻回填、乱序追加时，时间戳顺序不等于到达顺序。升级前
    // 没有序号的旧行按时间排，并视为早于所有带序号的新行。
    .sort((a, b) => {
      if (a.seq != null && b.seq != null) return a.seq - b.seq;
      if (a.seq != null) return 1;
      if (b.seq != null) return -1;
      return (a.ts ?? 0) - (b.ts ?? 0);
    });
}

/** 某账号的删除标记（2026-12-13，随增量同步下发）：单轮删除墓碑 + 清空时刻。 */
export type ActorTranscriptMarks = {
  deletedMessageIds: string[];
  /** 清空时刻（ms）；从未清空为 0 */
  clearedAt: number;
};

async function readActorTranscriptMarksFromWal(dir: string, actorId: string): Promise<ActorTranscriptMarks> {
  const deleted = (await readDeletedTurnsMap(dir))[actorId] ?? [];
  // 墓碑只增不减；增量同步每次全量下发，限制条数避免清单无限增长
  return {
    deletedMessageIds: deleted.slice(-500),
    clearedAt: (await readClearedAtMap(dir))[actorId] ?? 0,
  };
}

/** 生产路径：默认 WAL 目录下读某 actor 的转史（近 90 天回溯，见 DEFAULT_WAL_MAX_DAYS）。 */
export function readActorTranscript(
  actorId: string,
  maxDays = DEFAULT_WAL_MAX_DAYS,
  threadId?: string,
): Promise<WalTranscriptTurn[]> {
  const dir = resolveDataPath(getShortTermMemoryConfig().walDir);
  return readActorTranscriptFromWal(dir, actorId, maxDays, threadId);
}

/** 生产路径：某账号的删除标记（单轮墓碑 + 清空时刻），随历史接口下发。 */
export function readActorTranscriptMarks(actorId: string): Promise<ActorTranscriptMarks> {
  const dir = resolveDataPath(getShortTermMemoryConfig().walDir);
  return readActorTranscriptMarksFromWal(dir, actorId);
}
