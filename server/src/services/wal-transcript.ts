import { readFile, readdir, rename, writeFile } from "node:fs/promises";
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
  /** 所属轮次锚点（2026-12-19）：语音条等独立行记产生它的用户消息 id，删轮时一并过滤。 */
  turnId?: string;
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
  /** 事件类型（2026-12-19 追加式日志）：`patch` = 对同 messageId 已有行的增量补写，
   *  读取侧按行序折叠，后写覆盖；旧行/入口行缺省为整行写入。 */
  walOp?: "patch";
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
  /**
   * 未识别的消息载荷字段（2026-12-19 结构性保证）：WAL 行里除信封字段与
   * 已知载荷外的一切非空字段都原样收进这里透传，以后新增图片/文件/卡片等
   * 新消息类型不需要改读取侧也不会被静默吞掉。
   */
  extra?: Record<string, unknown>;
};

import {
  assistantBaseIdFromAny,
  canonicalizeAssistantBubbles,
} from "./assistant-message-id.js";

/** WAL 行信封字段：描述「这条消息是谁的、什么时候到的、版本几号」，不是内容。 */
const WAL_ENVELOPE_KEYS = new Set([
  "ts",
  "actorId",
  "threadId",
  "context",
  "seq",
  "updatedSeq",
  "replyTs",
  "order",
  "replyOrder",
  "highSignal",
  "messageId",
  "planExecuteUsed",
  "profileCandidate",
  "userText",
  "assistantText",
  "clientMessageId",
  "walOp",
  "turnId",
]);

/** 读取侧已有专门处理/校验的载荷字段；其余未知字段统一走 extra 透传。 */
const WAL_TYPED_PAYLOAD_KEYS = new Set([
  "mediaCards",
  "eveningDigest",
  "userImageUrls",
  "bubbles",
  "summaryCard",
  "pushedCards",
  "voiceMessage",
]);

/** 字段是否带真实内容：空串、空数组、空对象、false、null 一律视为「没有」。 */
export function isMeaningfulField(key: string, value: unknown): boolean {
  if (value == null) return false;
  if (key === "voiceMessage") {
    if (typeof value !== "object" || Array.isArray(value)) return false;
    const vm = value as { mediaUrl?: unknown; transcript?: unknown };
    return (
      (typeof vm.mediaUrl === "string" && vm.mediaUrl.trim().length > 0) ||
      (typeof vm.transcript === "string" && vm.transcript.trim().length > 0)
    );
  }
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "boolean") return value === true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value as object).length > 0;
  return false;
}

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
 * 服务端 WAL 转史回溯天数（2026-12-21 与保留窗口对齐，90 → 30 天）。
 *
 * 全量聊天文本保存在手机/电脑本地；服务端 WAL 只保留 30 天
 * （media-retention-service 每日裁剪），回溯窗口必须同窗口——
 * 写更长只会在缺日期的文件上白读。与回放上限 200 条一起控制
 * ECS 在 12 并发下的读盘与内存开销。换设备时云端只回填最近一段，
 * 更早历史仍在本机本地库。保留上限防止误配成无限读爆目录。
 */
const DEFAULT_WAL_MAX_DAYS = 30;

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

/** 标记文件（cleared-at / deleted-turns）串行化写入：读改写不再互相覆盖。 */
let markerWriteChain: Promise<unknown> = Promise.resolve();
function enqueueMarkerWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = markerWriteChain.then(task, task);
  markerWriteChain = run.catch(() => undefined);
  return run;
}

async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  await writeFile(tmp, JSON.stringify(value), "utf8");
  await rename(tmp, file);
}

/** 记录某 actor 的清空时刻（幂等：只前进不回退；重复清空取更大值）。 */
export function setActorTranscriptClearedAt(
  dir: string,
  actorId: string,
  atMs = Date.now(),
): Promise<void> {
  return enqueueMarkerWrite(async () => {
    const map = await readClearedAtMap(dir);
    if (atMs <= (map[actorId] ?? 0)) return;
    map[actorId] = atMs;
    try {
      await writeJsonAtomic(join(dir, CLEARED_AT_FILE), map);
    } catch {
      // 落盘失败 = 清空不生效（下次拉取仍见旧历史），静默不影响主流程
    }
  });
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
export function tombstoneActorTurns(
  dir: string,
  actorId: string,
  messageIds: string[],
): Promise<void> {
  const clean = messageIds.map((id) => id?.trim()).filter((id): id is string => !!id);
  if (clean.length === 0) return Promise.resolve();
  return enqueueMarkerWrite(async () => {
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
      await writeJsonAtomic(join(dir, DELETED_TURNS_FILE), map);
    } catch {
      // 落盘失败 = 墓碑不生效（下次拉取可能复活已删轮次），静默不影响删除主流程
    }
  });
}

/**
 * 删除一轮时，除了锚 id 本身，还要把「挂在它下面的独立成行消息」（语音条等，
 * 通过 turnId 关联）一并记墓碑——否则删了用户提问，语音条/旁生气泡在别的
 * 设备回填历史时还会复活（2026-12-19）。
 */
async function expandDerivedTurnIds(dir: string, actorId: string, ids: string[]): Promise<string[]> {
  const wanted = new Set(ids);
  const extra = new Set<string>();
  let names: string[] = [];
  try {
    names = (await readdir(dir)).filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n));
  } catch {
    return ids;
  }
  for (const name of names) {
    let raw: string;
    try {
      raw = await readFile(join(dir, name), "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const row = JSON.parse(trimmed) as WalRawEntry;
        if (row.actorId !== actorId) continue;
        const turnId = row.turnId?.trim();
        if (turnId && wanted.has(turnId)) {
          const mid = row.messageId?.trim();
          if (mid && !wanted.has(mid)) extra.add(mid);
        }
      } catch {
        /* 半截行跳过 */
      }
    }
  }
  return [...ids, ...extra];
}

/** 生产路径：给某 actor 的单轮删除记墓碑（含挂在该轮下的语音条等派生行）。 */
export async function deleteActorTranscriptTurns(
  actorId: string,
  messageIds: string[],
): Promise<void> {
  const dir = resolveDataPath(getShortTermMemoryConfig().walDir);
  const clean = messageIds.map((id) => id?.trim()).filter((id): id is string => !!id);
  if (clean.length === 0) return;
  const expanded = await expandDerivedTurnIds(dir, actorId, clean);
  return tombstoneActorTurns(dir, actorId, expanded);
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

/** WAL 行是否带任何非正文内容（已知结构化载荷或未知扩展字段）。 */
function rowHasPayload(entry: WalRawEntry): boolean {
  if (Array.isArray(entry.mediaCards) && entry.mediaCards.length > 0) return true;
  if (Array.isArray(entry.userImageUrls) && entry.userImageUrls.length > 0) return true;
  if (entry.eveningDigest != null) return true;
  if (Array.isArray(entry.bubbles) && entry.bubbles.length > 0) return true;
  if (entry.summaryCard != null) return true;
  if (Array.isArray(entry.pushedCards) && entry.pushedCards.length > 0) return true;
  if (isMeaningfulField("voiceMessage", entry.voiceMessage)) return true;
  for (const [k, v] of Object.entries(entry)) {
    if (WAL_ENVELOPE_KEYS.has(k) || WAL_TYPED_PAYLOAD_KEYS.has(k)) continue;
    if (isMeaningfulField(k, v)) return true;
  }
  return false;
}

/**
 * 把一行里已知的载荷字段按「有值即覆盖」写进折叠后的轮次（后写行为准）；
 * 同时把未识别的字段原样收进 extra——以后新增的消息类型不需要改这里。
 */
function applyTypedPayload(turn: WalTranscriptTurn, entry: WalRawEntry): void {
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
  // 图片 URL 不限定固定前缀：只挡非法/空值，本地相对路径与 http(s) 均保留。
  if (Array.isArray(entry.userImageUrls) && entry.userImageUrls.length > 0) {
    const urls = entry.userImageUrls.filter(
      (u): u is string =>
        typeof u === "string" &&
        (u.startsWith("/") || u.startsWith("http://") || u.startsWith("https://")),
    );
    if (urls.length > 0) turn.userImageUrls = urls;
  }
  // 分泡对账数组：只收 id+text 均非空串的泡，整轮至少一泡才挂字段。
  // ID 统一（2026-12-20）：无论存量 WAL 写的是旧 -b1/-bf 还是新规范 id，
  // 读取侧一律按顺序折叠为「首泡=assistant-<uid>，后续=-b2/-b3…」。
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
    if (cleanBubbles.length > 0) {
      const anchor =
        turn.clientMessageId?.trim() ||
        entry.messageId?.trim() ||
        "";
      const base = anchor
        ? (anchor.startsWith("assistant-") ? anchor : `assistant-${anchor}`)
        : assistantBaseIdFromAny(cleanBubbles[0]!.id);
      turn.bubbles = base
        ? canonicalizeAssistantBubbles(base, cleanBubbles)
        : cleanBubbles;
    }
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
    const vmTranscript = typeof vm.transcript === "string" ? vm.transcript.trim() : "";
    // 有 mediaUrl 才是可重播语音条；没有 mediaUrl 只有转写时保留转写
    // （fold 里兜底成正文），不静默丢。
    if (vmMediaUrl || vmTranscript) {
      const durationRaw = vm.durationMs;
      turn.voiceMessage = {
        messageId:
          typeof vm.messageId === "string" && vm.messageId.trim()
            ? vm.messageId.trim()
            : (entry.messageId?.trim() ?? ""),
        mediaUrl: vmMediaUrl,
        durationMs:
          typeof durationRaw === "number" && Number.isFinite(durationRaw) ? durationRaw : 0,
        ...(vmTranscript ? { transcript: vmTranscript } : {}),
        ...(typeof vm.provider === "string" && vm.provider.trim()
          ? { provider: vm.provider.trim() }
          : {}),
      };
    }
  }
  for (const [k, v] of Object.entries(entry)) {
    if (WAL_ENVELOPE_KEYS.has(k) || WAL_TYPED_PAYLOAD_KEYS.has(k)) continue;
    if (!isMeaningfulField(k, v)) continue;
    (turn.extra ??= {})[k] = v;
  }
}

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

// 结构化折叠（2026-12-19 重构）：WAL 是「按行追加的事件日志」，同 messageId
  // 可能出现多行——入口行、收尾 patch 行（walOp:"patch"）、旧版全文重写留下的
  // 重复行。读取侧不再按字段逐个打补丁式合并，而是统一折叠：
  //   1) 到达序号 seq = 各行最小值（首次到达号，回填/补写不改变它）；
  //   2) 版本号 updatedSeq = 各行最大值（增量同步据此重拉被补全的轮次）；
  //   3) 内容载荷按行序「后写覆盖」，任一载荷字段有值即保留，空值不覆盖旧值；
  //   4) 未识别的键（以后新增的图片/文件/卡片/语音等）原样收进 extra 透传。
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
        if (!userText && !assistantText && !rowHasPayload(entry)) continue;
        const ts = entryTsMs(entry);
        const key = entry.messageId?.trim() || `${ts ?? name}:${userText.slice(0, 80)}`;
        // 单轮删除墓碑：已删轮次不下发（按 messageId 精确匹配；旧行无 id 时墓碑
        // 亦按 ts+userText 合成的 key 写入，两端一致）。放在折叠之前，确保被删的
        // 轮次即使有重复行也不会漏过。
        if (deletedIds.has(key)) continue;
        // 独立成行的消息（语音条等）带 turnId：所属轮次被删时一并过滤。
        const rowTurnId = entry.turnId?.trim();
        if (rowTurnId && deletedIds.has(rowTurnId)) continue;

        const prev = byKey.get(key);
        const turn: WalTranscriptTurn = prev ?? { ts, userText: "", assistantText: "" };
        // 正文：用户原文只补空不覆盖（patch 行通常不带 userText）；助手正文
        // 后写覆盖（patch/定稿行就是最新版本），空串不覆盖已有正文。
        if (!prev) turn.userText = userText;
        else if (!turn.userText && userText) turn.userText = userText;
        if (assistantText) turn.assistantText = assistantText;
        // 到达序号取最小（首次落账的号），回填/补写不改变到达顺序。
        const rowSeq =
          typeof entry.seq === "number" && entry.seq > 0 ? entry.seq : undefined;
        if (rowSeq != null) {
          turn.seq = typeof turn.seq === "number" ? Math.min(turn.seq, rowSeq) : rowSeq;
        }
        const rowUpdated =
          typeof entry.updatedSeq === "number" && entry.updatedSeq > 0
            ? entry.updatedSeq
            : undefined;
        if (rowUpdated != null) {
          turn.updatedSeq = Math.max(turn.updatedSeq ?? 0, rowUpdated);
        }
        if (typeof entry.replyTs === "number" && entry.replyTs > 0) {
          turn.replyTs =
            typeof turn.replyTs === "number"
              ? Math.min(turn.replyTs, entry.replyTs)
              : entry.replyTs;
        }
        // 首次分配的时间线排序键优先，后写行不重排已上屏的轮次。
        if (turn.order == null && typeof entry.order === "number" && entry.order > 0) {
          turn.order = entry.order;
        }
        if (typeof entry.replyOrder === "number" && entry.replyOrder > 0) {
          turn.replyOrder =
            typeof turn.replyOrder === "number"
              ? Math.min(turn.replyOrder, entry.replyOrder)
              : entry.replyOrder;
        }
        if (!turn.clientMessageId && entry.messageId?.trim()) {
          turn.clientMessageId = entry.messageId.trim();
        }
        applyTypedPayload(turn, entry);
        // 语音条没有可播地址、只有转写时，把转写兜底成正文，避免整轮变空。
        const vm = turn.voiceMessage;
        if (vm && !turn.assistantText && !vm.mediaUrl && vm.transcript) {
          turn.assistantText = vm.transcript;
        }
        byKey.set(key, turn);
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

/** 生产路径：默认 WAL 目录下读某 actor 的转史（近 30 天回溯，见 DEFAULT_WAL_MAX_DAYS）。 */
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
