import type { FastifyInstance } from "fastify";

import { requireActor } from "../../http/request-actor.js";
import {
  isNotesChatSessionId,
  isSideChatSessionId,
  isSideChatSessionIdForActor,
  notesChatSessionId,
  resolvePrimaryChatSessionId,
} from "../../agent/master-chat-session.js";
import {
  getChatThreadStore,
  parseMessageTimestamp,
  readMessageTimestampPrefix,
} from "../../external-model/chat-thread-store.js";
import { readUserMessageClientId } from "../../external-model/chat-thread-client-id.js";
import { readMessageTimestampMeta } from "../../external-model/chat-thread-ts-meta.js";
import { readThreadPresentation } from "../../external-model/chat-thread-presentation.js";
import { isRecapEchoText } from "../../external-model/chat-thread-store.js";
import { readActorTranscript, readActorTranscriptMarks, resolveAssistantHistoryTs } from "../../services/wal-transcript.js";
import { getTurnWalService } from "../../services/turn-wal-service.js";
import type { ExternalChatProvider } from "../../external-model/types.js";
import { getAgentRuntimeConfig } from "../../agent/agent-runtime-config.js";
import type { AgentMemorySyncService } from "../../services/agent-memory-sync-service.js";
import { clearAllMemoryForActor } from "../../services/memory-clear-service.js";
import { deleteActorTranscriptTurns } from "../../services/wal-transcript.js";
import {
  assistantBaseIdFromAny,
  canonicalizeAssistantBubbles,
} from "../../services/assistant-message-id.js";

/** 轮次是否带未识别的扩展载荷（新消息类型透传，不因白名单被吞）。 */
function hasUnknownPayload(extra: Record<string, unknown> | undefined): boolean {
  return extra != null && Object.keys(extra).length > 0;
}

/**
 * 历史回放按「整轮」截断（2026-12-13，对齐主流 IM「按序号增量同步」）。
 *
 * - 增量（带 afterSeq）：从最早的未同步轮次开始按序号取，装不下就停，
 *   hasMore=true 时客户端用新的游标再拉一次即可连续追平，中间不漏轮次；
 * - 全量（不带 afterSeq）：取最近的一段（与升级前行为一致）。
 *
 * 截断永远按整轮截：游标只推进到「整轮都已回传」的序号。
 */
export function selectHistoryGroups<T>(
  groups: Array<{ seq: number | null; items: T[] }>,
  opts: { afterSeq: number | null; sinceMs: number | null; limit: number },
): { selected: Array<{ seq: number | null; items: T[] }>; hasMore: boolean } {
  const { afterSeq, limit } = opts;
  void opts.sinceMs;
  if (afterSeq !== null) {
    // 从头扫（afterSeq=0）时把「无到达序号」的存量轮次一并纳入（2026-12-21）：
    // 序号机制 2026-12-13 才上线，之前的行没有 seq，纯 `seq > afterSeq` 会把
    // 它们永久跳过——线上主账号 722 轮里有 572 轮属于这一类（79%），只有恰好
    // 落在最近 200 条窗口里的那几轮能拿到，其余重启/换设备后再也拉不回。
    // 冷启动全量对账走的就是 afterSeq=0，所以「写入了就必须能拉回」在这里兜底：
    // 存量轮次不占 limit 配额，一次对账全量补齐（它们只在这第一次生效，游标
    // 推进后不会再重复下发）。
    const legacy = afterSeq === 0 ? groups.filter((group) => group.seq == null) : [];
    // 只取序号大于游标的轮次
    const rest = groups.filter((group) => group.seq != null && group.seq > afterSeq);
    const selected: Array<{ seq: number | null; items: T[] }> = [...legacy];
    let count = legacy.reduce((sum, group) => sum + group.items.length, 0);
    for (const group of rest) {
      // 至少纳入一个带序号的轮次，保证 nextAfterSeq 一定能推进（否则
      // 存量轮次挤满配额时游标停在 0，客户端会原地重拉同一页）。
      if (count + group.items.length > limit && selected.length > legacy.length) break;
      selected.push(group);
      count += group.items.length;
    }
    return { selected, hasMore: selected.length < legacy.length + rest.length };
  }
  let count = 0;
  let start = groups.length;
  for (let i = groups.length - 1; i >= 0; i--) {
    const size = groups[i]!.items.length;
    if (count + size > limit && start < groups.length) break;
    start = i;
    count += size;
  }
  // 全量只回最近一段，start>0 说明还有更早的历史——客户端据此转向
  // afterSeq=0 从头扫（2026-12-21）。此前恒为 false，客户端无从得知
  // 「窗口外还有」，只能靠「本页装满脸 200 条」猜，短历史账号永远不补。
  return { selected: groups.slice(start), hasMore: start > 0 };
}

/** 更早一页的边界游标（2026-12-21，对齐主流 IM 的「上滑加载历史」）。 */
export type HistoryOlderCursor = { order: number; seq: number; index: number };

/** 轮次组的排序键：行 order 优先，旧行退回 ts。 */
function groupSortKey<T>(group: { key?: number; items: T[] }): number {
  return typeof group.key === "number" ? group.key : 0;
}

/**
 * 取「比游标更早」的一页（2026-12-21，对齐主流 IM 的历史分页）。
 *
 * 主流做法：首次只给固定条数的最近消息，用户上滑再按游标向前翻页——
 * 不在登录时把整段历史一次性拉回（那是导出，不是聊天）。游标必须是
 * **键值（keyset）** 而不是 offset：新消息只追加在尾部，翻旧页期间不断
 * 有新消息落库也不会让已翻过的页错位。
 *
 * 游标 = 上一页最老一组的 (key, seq, index)：
 * - index 是同口径列表里的下标，命中即 O(1)，且能区分 key/seq 完全相同的
 *   旧行（存量无 order 行可能同 ts）；
 * - WAL 被裁剪/重置导致下标漂移时退回按 (key, seq) 定位，宁可多回一条
 *   （客户端按 messageId 幂等去重）也不跳过。
 *
 * `cursor === null` 表示「最近一页」（首屏）。
 */
export function selectOlderHistoryPage<T>(
  groups: Array<{ seq: number | null; items: T[]; key?: number }>,
  cursor: HistoryOlderCursor | null,
  limit: number,
): {
  selected: Array<{ seq: number | null; items: T[]; key?: number }>;
  hasMoreOlder: boolean;
  oldestCursor: HistoryOlderCursor | null;
} {
  // 空组（入口行写了但还没回填内容）不占分页位置，否则会出现「翻一页全空」。
  const page = groups.filter((group) => group.items.length > 0);
  let end = page.length;
  if (cursor) {
    const at = cursor.index;
    const indexed =
      Number.isInteger(at) && at >= 0 && at < page.length &&
      groupSortKey(page[at]!) === cursor.order &&
      (page[at]!.seq ?? 0) === cursor.seq;
    if (indexed) {
      end = at;
    } else {
      // 游标键失效：找第一个「不早于游标」的组，它之前的就是更早的一页。
      const found = page.findIndex(
        (group) =>
          groupSortKey(group) > cursor.order ||
          (groupSortKey(group) === cursor.order && (group.seq ?? 0) >= cursor.seq),
      );
      if (found >= 0) {
        end = found;
      } else {
        // 没找到「不早于游标」的组，只有两种可能：
        // - 游标比最老一组还老（本地缓存比服务端保留期更久）→ 没有更早的了，
        //   必须回空页 + hasMoreOlder=false；退回去把最新一页当「更早」发会让
        //   客户端原地打转；
        // - 游标比最新一组还新（陈旧游标，服务端数据被重置过）→ 全部组都算更早，
        //   按最新一页返回，让客户端从那里继续往前翻。
        const oldestKey = page.length > 0 ? groupSortKey(page[0]!) : 0;
        end = page.length === 0 || cursor.order < oldestKey ? 0 : page.length;
      }
    }
  }
  let count = 0;
  let start = end;
  for (let i = end - 1; i >= 0; i--) {
    const size = page[i]!.items.length;
    // 至少给一组，避免单组超过 limit 时永远空页（死循环）。
    if (count + size > limit && start < end) break;
    start = i;
    count += size;
  }
  const selected = page.slice(start, end);
  const oldestCursor =
    selected.length > 0
      ? { order: groupSortKey(page[start]!), seq: page[start]!.seq ?? 0, index: start }
      : null;
  return { selected, hasMoreOlder: start > 0, oldestCursor };
}

/**
 * 回放文本的长度上限（2026-10-24）。
 *
 * 普通回复按 8000 字截断即可；但含行程卡的回复里，卡片 JSON 有几十 KB
 * （3 天约 27KB），按 8000 硬截会把 [AGENT_RESULT_CARD_START] 切成半截，
 * 客户端解析失败 → 回放时卡片整张消失（真机：行程卡只在当轮可见，重启即无）。
 * 有卡片块时截到最后一个卡片结束标记，正文部分仍按 8000 控制。
 */
export function capAssistantTextForHistory(text: string): string {
  const PROSE_CAP = 8000;
  if (text.length <= PROSE_CAP) return text;
  const endMarker = "[AGENT_RESULT_CARD_END]";
  const lastEnd = text.lastIndexOf(endMarker);
  if (lastEnd < 0) return text.slice(0, PROSE_CAP);
  return text.slice(0, lastEnd + endMarker.length);
}

/** 历史接口下发的单条气泡（WAL 与线程存储两条来源共用同一形态）。 */
type ThreadHistoryItem = {
  role: "user" | "assistant";
  text: string;
  ts: number | null;
  /** 统一时间线排序键（epoch ms，2026-12-16 顺序统一）：实时 WS 与历史回填同一值。 */
  order?: number;
  clientMessageId?: string;
  messageId?: string;
  userImageUrls?: string[];
  mediaCards?: unknown[];
  eveningDigest?: Record<string, unknown>;
  bubbles?: Array<{ id: string; text: string; order?: number }>;
  summaryCard?: Record<string, unknown>;
  pushedCards?: unknown[];
  /** 未识别的扩展载荷（新消息类型：文件/贴纸/位置等），原样透传给客户端。 */
  extra?: Record<string, unknown>;
  /** Agent 语音条（2026-12-16）：历史回填按同一 messageId 重建可重播语音气泡。 */
  voiceMessage?: {
    messageId: string;
    mediaUrl: string;
    durationMs: number;
    transcript?: string;
    provider?: string;
  };
  blocks?: unknown[];
};

/**
 * 线程存储（chat thread store）反解为气泡列表：升级前旁聊/笔记的历史只存在
 * 这里（统一消息日志上线前这些线程不落 WAL）。WAL 有记录时用它做并集补旧，
 * WAL 为空时就是唯一来源。
 */
function collectThreadStoreHistoryItems(threadKey: string): ThreadHistoryItem[] {
  const msgs = getChatThreadStore().peekThread(threadKey) ?? [];
  const items: ThreadHistoryItem[] = [];
  for (const msg of msgs) {
    if (!msg || (msg.role !== "user" && msg.role !== "assistant")) continue;
    const content =
      typeof msg.content === "string"
        ? msg.content
        : Array.isArray(msg.content)
          ? msg.content
              .filter(
                (p): p is { type: "text"; text: string } =>
                  !!p &&
                  typeof p === "object" &&
                  (p as { type?: string }).type === "text" &&
                  typeof (p as { text?: unknown }).text === "string",
              )
              .map((p) => p.text)
              .join("\n")
          : "";
    const parsed = readMessageTimestampPrefix(content);
    const threadText = (parsed?.rest ?? content).trim();
    // 卡片/媒体/摘要卡只存在于出口附着的呈现快照里。只读正文会让线程里
    // 本已渲染的卡片在重启后整张消失（2026-12-11）。
    const presentation = msg.role === "assistant" ? readThreadPresentation(msg) : null;
    const text =
      msg.role === "assistant" && (presentation?.text ?? "").trim()
        ? (presentation?.text ?? "").trim()
        : threadText;
    if (!text || text.startsWith("[session-recap]")) continue;
    // recap 回显（无标签的摘要复述残体）不是对话气泡，不下发（2026-10-12）。
    if (isRecapEchoText(text)) continue;
    // P1 通道分离配套（2026-10-12 回归修复）：新消息的时刻在 metadata `__ts`，
    // 正文已无 [ts:] 帧——只解析正文会让 2026-10-11 之后的所有消息 ts=null，
    // 客户端漫游回填全部按「现在」落位，时间排序/去重全乱。
    const ts = readMessageTimestampMeta(msg) ?? parseMessageTimestamp(content);
    const item: ThreadHistoryItem = {
      role: msg.role,
      // 正文同样要按卡片边界截断：行程卡 JSON 几十 KB，硬切 8000
      // 会切出半截卡片标记，客户端解析失败 → 回放整张卡消失。
      text:
        msg.role === "assistant" ? capAssistantTextForHistory(text) : text.slice(0, 8000),
      ts: ts ? ts.getTime() : null,
    };
    if (msg.role === "user") {
      const clientId = readUserMessageClientId(msg);
      if (clientId) item.clientMessageId = clientId;
    } else if (presentation) {
      if (Array.isArray(presentation.mediaCards) && presentation.mediaCards.length > 0) {
        item.mediaCards = presentation.mediaCards;
      }
      if (Array.isArray(presentation.bubbles) && presentation.bubbles.length > 0) {
        const base = assistantBaseIdFromAny(presentation.bubbles[0]?.id ?? "");
        item.bubbles = base
          ? canonicalizeAssistantBubbles(base, presentation.bubbles)
          : presentation.bubbles;
      }
      if (presentation.summaryCard) item.summaryCard = presentation.summaryCard;
      if (Array.isArray(presentation.pushedCards) && presentation.pushedCards.length > 0) {
        item.pushedCards = presentation.pushedCards;
      }
      if (Array.isArray(presentation.blocks) && presentation.blocks.length > 0) {
        item.blocks = presentation.blocks;
      }
    }
    items.push(item);
  }
  return items;
}

/**
 * 用户数据管理路由：删除全部聊天记录 + 清空 Agent 记忆 / 删除单轮对话。
 * 供客户端“删除全部聊天”与“删除这一轮”按钮调用。
 */
export function registerChatDataRoutes(
  app: FastifyInstance,
  deps: { externalChat?: ExternalChatProvider | null; agentMemorySyncService: AgentMemorySyncService },
): void {
  app.post<{ Body: { userId?: string; sessionId?: string } }>(
    "/api/chat-data/clear-all",
    async (request, reply) => {
      // 身份（2026-12-12）：从请求凭据裁决，不再读 body 自报值——
      // clear-all 会清空整份长期记忆，冒充别人的后果不可逆。
      const actorId = requireActor(request, reply, { mode: "account" });
      if (!actorId) return;

      const cleared = await clearAllMemoryForActor(actorId, deps);

      return {
        ok: true,
        cleared,
      };
    },
  );

  /**
   * 删除「一整轮对话」（用户提问 + Agent 该轮的全部回复）。
   *
   * 只从对话线程里摘掉这一轮，其余历史上下文与 Agent 记忆全部保留——与
   * clear-all 的全量清空是两条完全不同的路径。客户端「删除」按钮此前只能发
   * `chat.clear_history`（= clearAllMemoryForActor），删一条即忘掉全部历史，
   * 本接口是那条误伤路径的精准替代。
   */
  app.post<{
    Body: {
      userId?: string;
      sessionId?: string;
      messageId?: string;
      /** 同一轮的全部消息 id（用户锚 + 该轮所有回复/语音泡），一并记墓碑（2026-12-19）。 */
      messageIds?: string[];
      text?: string;
    };
  }>(
    "/api/chat-data/delete-turn",
    async (request, reply) => {
      const body = request.body ?? {};
      // 身份（2026-12-12）：从请求凭据裁决，不再读 body 自报值。
      const actorId = requireActor(request, reply, { mode: "account" });
      if (!actorId) return;
      const messageId = body.messageId?.trim();
      if (!messageId) {
        return reply.code(400).send({ ok: false, message: "missing messageId" });
      }

      // text 可选：被删消息的原文。仅用于本功能上线前落盘的旧线程（没有 clientMessageId
      // 字段，重启后按 id 定位不到）——服务端只在唯一命中时才按文本兜底定位。
      const fallbackText = typeof body.text === "string" ? body.text.slice(0, 4000) : undefined;

      // 线程归属（2026-12-19）：旁聊/笔记里删一轮必须删对应线程，不能一律删主会话。
      const masterOn = getAgentRuntimeConfig().masterDelegation.enabled;
      const primaryThread = resolvePrimaryChatSessionId(actorId, masterOn);
      const requestedSessionId = String(body.sessionId ?? "").trim();
      let threadKey = primaryThread;
      if (requestedSessionId && requestedSessionId !== primaryThread) {
        if (isSideChatSessionId(requestedSessionId)) {
          if (!isSideChatSessionIdForActor(requestedSessionId, actorId)) {
            return reply.code(403).send({ ok: false, message: "side chat session mismatch" });
          }
          threadKey = requestedSessionId;
        } else if (isNotesChatSessionId(requestedSessionId)) {
          if (requestedSessionId !== notesChatSessionId(actorId)) {
            return reply.code(403).send({ ok: false, message: "notes session mismatch" });
          }
          threadKey = requestedSessionId;
        } else if (requestedSessionId.startsWith(`${actorId}@`)) {
          threadKey = requestedSessionId;
        } else {
          return reply.code(403).send({ ok: false, message: "unknown session" });
        }
      }

      const result = getChatThreadStore().deleteTurn(
        threadKey,
        messageId,
        fallbackText,
      );

      // WAL 墓碑（2026-11-22）：chat thread 摘除只管模型上下文，WAL 才是聊天
      // 记录权威源。不在 WAL 记墓碑，这轮会在换设备/重连拉 ?full=1 时复活。
      // result.ok 或「线程里已没有」（被窗口裁掉）都要记——用户明确删了就不回来；
      // 仅 ambiguous_text_match 不动（没删成功，避免误伤同文本的其他轮）。
      // turn 内所有消息 id（含语音条等派生行）一并记墓碑（2026-12-19）。
      if (result.ok || result.reason === "message_not_found") {
        const extraIds = Array.isArray(body.messageIds)
          ? body.messageIds.map((id) => String(id ?? "").trim()).filter(Boolean).slice(0, 64)
          : [];
        await deleteActorTranscriptTurns(actorId, [messageId, ...extraIds]);
      }

      return {
        ok: result.ok,
        reason: result.reason,
        removed: result.removed ?? 0,
      };
    },
  );

  /**
   * 最近对话线程历史（跨端漫游用，2026-10-08）：手机端等第二设备连接后拉取
   * 共享线程的最近一段（模型上下文同源），把本机缺失的对话轮回填本地。
   *
   * - 只读：peekThread 不创建空线程；线程消息剥掉 [ts:] 帧还原纯正文 + 真实时间戳。
   * - user 消息附带 clientMessageId（客户端 messageId），供客户端按 id 精确去重。
   * - [session-recap] 摘要块与 tool/system 消息不下发（均为模型内部素材，不是气泡）。
   * - `full=1`（2026-10-12 P1）：改从 turn WAL（全量轮次原文日志）反解完整聊天
   *   转史下发——线程是滑动窗口 + 摘要，只适合喂模型；聊天记录的权威源是 WAL，
   *   换设备/清数据后也能回全量。客户端按 clientMessageId + 用户原文锚去重，
   *   与线程口径的回填走同一套合并逻辑。
   */
  app.get<{ Querystring: { userId?: string; sessionId?: string; limit?: string; full?: string; since?: string; afterSeq?: string; beforeOrder?: string; beforeSeq?: string; beforeIndex?: string } }>(
    "/api/chat-data/history",
    async (request, reply) => {
      const query = request.query ?? {};
      // 身份（2026-12-12）：从请求凭据裁决，不再读 query 自报值——
      // 回放别人邮箱等于把别人的聊天记录整段读走。
      const actorId = requireActor(request, reply, { mode: "device" });
      if (!actorId) return;
      // 回放上限 200 条（2026-11-22 恢复）：全量文本历史保留在手机/电脑本地，
      // 服务端只回放最近 200 条（约 100 轮）+ WAL 30 天，控制 ECS 内存与读盘。
      // 换设备时云端只回填最近一段，更早历史仍在本机本地库。
      const limitRaw = Number.parseInt(query.limit ?? "", 10);
      const limit =
        Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 200;
      // 增量游标（2026-12-09 write-ahead 归链配套）：since=epoch ms，
      // 只回传 ts 严格大于它的轮次。客户端回前台/点通知走增量，冷启动或
      // 换设备（本地无游标）才不带 since 全量。客户端自带少量重叠窗口去重。
      const sinceRaw = Number.parseInt(query.since ?? "", 10);
      const sinceMs = Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : null;

      // 线程归属（2026-12-14 统一消息日志）：sessionId 缺省/等于主会话 = 主对话；
      // 旁聊 / 笔记 / 渠道隔离线程按归属校验后放行——所有线程共用同一份 WAL，
      // 入口写入即可回放，不再有「旁聊不落 WAL」的旁路。隐身会话不参与跨端回放。
      const requestedSessionId = String(query.sessionId ?? "").trim();
      const masterOn = getAgentRuntimeConfig().masterDelegation.enabled;
      const primaryThread = resolvePrimaryChatSessionId(actorId, masterOn);
      let threadKey: string;
      if (!requestedSessionId || requestedSessionId === primaryThread) {
        threadKey = primaryThread;
      } else if (isSideChatSessionId(requestedSessionId)) {
        if (!isSideChatSessionIdForActor(requestedSessionId, actorId)) {
          return reply.code(403).send({ ok: false, message: "side chat session mismatch" });
        }
        threadKey = requestedSessionId;
      } else if (isNotesChatSessionId(requestedSessionId)) {
        if (requestedSessionId !== notesChatSessionId(actorId)) {
          return reply.code(403).send({ ok: false, message: "notes session mismatch" });
        }
        threadKey = requestedSessionId;
      } else if (requestedSessionId.startsWith(`${actorId}@`)) {
        // 渠道隔离线程（actorId@channel）：同一账号的其他对话线程同样可回放
        threadKey = requestedSessionId;
      } else {
        return reply.code(403).send({ ok: false, message: "unknown session" });
      }
      const isMainThread = threadKey === primaryThread;
      // 上滑加载更早（2026-12-21，对齐主流 IM 的历史分页）：before* 是上一页
      // 最老一组的游标。带它就只回「这段之前」的固定条数；不带则是首屏
      // （最近一页）或 afterSeq 增量。
      const beforeOrderRaw = Number.parseInt(query.beforeOrder ?? "", 10);
      const beforeSeqRaw = Number.parseInt(query.beforeSeq ?? "", 10);
      const beforeIndexRaw = Number.parseInt(query.beforeIndex ?? "", 10);
      const olderCursor: HistoryOlderCursor | null =
        Number.isFinite(beforeOrderRaw) && beforeOrderRaw > 0
          ? {
              order: beforeOrderRaw,
              seq:
                Number.isFinite(beforeSeqRaw) && beforeSeqRaw > 0
                  ? beforeSeqRaw
                  : 0,
              index:
                Number.isFinite(beforeIndexRaw) && beforeIndexRaw >= 0
                  ? beforeIndexRaw
                  : -1,
            }
          : null;

      // 所有线程统一走 WAL：主对话 full=1 全量回放；旁聊/笔记等显式线程一律
      // 按线程键读取（旧客户端不带 full 也读 WAL）。WAL 无记录时才回退线程存储
      // （旁聊/笔记的存量历史只有线程存储里才有）。
      if (query.full === "1" || !isMainThread) {
        const turns = await readActorTranscript(
          actorId,
          undefined,
          isMainThread ? undefined : threadKey,
        );
        // WAL 无记录的旁聊/笔记（升级前的老线程）走下面的线程存储分支。
        if (isMainThread || turns.length > 0) {
        // 按序号增量同步（2026-12-13，对齐主流 IM）：afterSeq=N 只回传序号大于 N 的
        // 轮次。序号在消息落库时由服务端分配、严格递增，所以增量不依赖内容时间戳，
        // 也不需要重叠窗口。没有序号的旧行只在全量（不带 afterSeq）时下发。
        const afterSeqRaw = Number.parseInt(query.afterSeq ?? "", 10);
        const afterSeq = Number.isFinite(afterSeqRaw) && afterSeqRaw >= 0 ? afterSeqRaw : null;
        type HistoryItem = ThreadHistoryItem;
        // 一轮的全部气泡为一组：截断只按整轮截，游标只推进到「整轮都已回传」的序号，
        // 绝不会把只回传了一半的轮次标成已同步。
        //
        // 过滤（增量/旧 since 语义）放在组外做（2026-12-21）：分页需要「全部轮次」
        // 作为键值游标的坐标系，增量只是取其一个子集，两套选择器共用同一份组。
        const groups: Array<{
          seq: number | null;
          items: HistoryItem[];
          key: number;
          ts: number | null;
        }> = [];
        for (const turn of turns) {
          // 同步序号 = max(到达序号, 回填版本序号)：入口行先落、收尾回填后
          // seq 不变但 updatedSeq 推进——只按 seq 过滤会把「先拉到入口行、
          // 游标已推过、之后才补全的回复」永久跳过（回复被吞）。
          const syncSeq = Math.max(turn.seq ?? 0, turn.updatedSeq ?? 0);
          const items: HistoryItem[] = [];
          // 用户轮只要“有文字或有图”就必须下发：纯图轮（文字被视觉管线
          // 置空）只靠 userImageUrls 承载内容，按文字判空会把整条用户
          // 消息连图一起丢掉。
          const hasUserPayload = Boolean(turn.userText) ||
            (Array.isArray(turn.userImageUrls) && turn.userImageUrls.length > 0) ||
            hasUnknownPayload(turn.extra);
          if (hasUserPayload) {
            const item: HistoryItem = {
              role: "user",
              text: turn.userText ? turn.userText.slice(0, 8000) : "",
              ts: turn.ts,
              ...(typeof turn.order === "number" && turn.order > 0 ? { order: turn.order } : {}),
            };
            if (turn.clientMessageId) item.clientMessageId = turn.clientMessageId;
            // 用户随消息发出的照片（2026-11-18）：WAL 已持久化 URL，透传给
            // 两端按真实缩略图重建用户泡，替换旧的「配图 ×N」文案。
            if (turn.userImageUrls && turn.userImageUrls.length > 0) {
              item.userImageUrls = turn.userImageUrls;
            }
            items.push(item);
          }
          // 纯媒体卡轮（工具只产图/卡、模型没写正文）assistantText 天然为空。
          // 只按正文判空会把整条图片回复丢掉——重装/换设备后「搜图的对话」
          // 只剩用户那句提问、助手图片凭空消失，根因就在这。
          const hasVoiceMedia = Boolean(turn.voiceMessage?.mediaUrl?.trim());
          const hasAssistantPayload = Boolean(turn.assistantText) ||
            (Array.isArray(turn.mediaCards) && turn.mediaCards.length > 0) ||
            (Array.isArray(turn.bubbles) && turn.bubbles.length > 0) ||
            Boolean(turn.eveningDigest) ||
            Boolean(turn.summaryCard) ||
            (Array.isArray(turn.pushedCards) && turn.pushedCards.length > 0) ||
            hasVoiceMedia ||
            Boolean(turn.voiceMessage) ||
            // 未识别的扩展载荷（以后新增的文件/贴纸/位置等消息类型）：只要带内容
            // 就不能按「无正文」把整轮丢掉，原样透传给客户端。
            hasUnknownPayload(turn.extra);
          if (hasAssistantPayload) {
            const assistantItem: HistoryItem = {
              role: "assistant",
              // 语音条轮的正文（2026-12-21 根修）：写入侧语音行 assistantText
              // 恒为空（内容在 voiceMessage 里），所以保留正文不会与语音转写
              // 重复；但同轮真有正文时必须保留——此前 hasVoiceMedia 一律置空
              // 会把「先语音、后文字」那轮的文字说明整段吞掉。
              text: turn.assistantText
                ? capAssistantTextForHistory(turn.assistantText)
                : "",
              // 同轮 user/assistant 共享同一 ts（同一毫秒）会让客户端渲染层
              // 的不稳定排序随机翻序（回复冒到提问上面）——assistant 恒 +1ms
              // 保证「问在上、答在下」的次序在一切排序下确定（2026-10-16）；
              // 有正文实际出现时刻 replyTs / 同轮穿插了语音条时，用真实先后
              // 时刻避免「先语音、后文字」被排成「文字在前、语音最后」（2026-12-16）。
              ts: resolveAssistantHistoryTs(turn, turns),
            };
            // 助手回复的稳定 id（2026-12-14 统一消息日志，对齐主流「按消息 id
            // 去重/升级」）：
            // - 有用户锚的普通轮：`assistant-<用户消息 id>`，与 WS 直播流的
            //   助手泡 id 同口径（chat-user-message.ts 的 assistantMessageId），
            //   客户端按 id 原地升级，不再依赖文本包含关系（那是旧服务端兜底）；
            // - 无用户锚的轮次（明日预览 / 主动推送留底）：沿用锚 id——推送
            //   落泡的客户端 id 是 `push-<stableKey>`，与这里同源，回填时按 id
            //   去重，不会同一条通知在聊天记录里出现两遍（2026-12-03）。
            if (turn.clientMessageId) {
              assistantItem.messageId =
                  turn.eveningDigest || !turn.userText
                      ? turn.clientMessageId
                      : `assistant-${turn.clientMessageId}`;
            }
            // 统一时间线排序键（2026-12-16）：语音条/独立主动消息用行 order；
            // 普通回复/分泡用 replyOrder（首块正文时刻分配，晚于同轮先发语音条）。
            // 存量的无 order 旧行不填，客户端回退 ts。
            const assistantOrder = hasVoiceMedia
              ? turn.order ?? turn.replyOrder
              : turn.replyOrder ?? (hasUserPayload ? undefined : turn.order);
            if (typeof assistantOrder === "number" && assistantOrder > 0) {
              assistantItem.order = assistantOrder;
            }
            // 语音条：id 与实时推送事件同源（payload.messageId），客户端按 id 去重。
            if (hasVoiceMedia && turn.voiceMessage) {
              assistantItem.voiceMessage = turn.voiceMessage;
              if (turn.voiceMessage.messageId) {
                assistantItem.messageId = turn.voiceMessage.messageId;
              }
            }
            // 本轮媒体卡随行下发（2026-11-09）：客户端重装/换设备后回填历史
            // 才能重建照片气泡；URL 指向服务端转存资产，跨设备仍可加载。
            if (turn.mediaCards && turn.mediaCards.length > 0) {
              assistantItem.mediaCards = turn.mediaCards;
            }
            if (turn.eveningDigest) assistantItem.eveningDigest = turn.eveningDigest;
            // 真·分绿泡对账数组随行下发（2026-11-13）：真实分泡轮逐泡透传，
            // 客户端重装/换设备后回填按泡重建多条消息（与当轮实时形态一致）；
            // 旧行/塌缩/单泡轮缺省 → 客户端降级单泡，与升级前行为一致。
            if (turn.bubbles && turn.bubbles.length > 0) {
              const base =
                (turn.clientMessageId
                  ? `assistant-${turn.clientMessageId}`
                  : assistantBaseIdFromAny(assistantItem.messageId ?? "")) ||
                assistantBaseIdFromAny(turn.bubbles[0]?.id ?? "");
              assistantItem.bubbles = base
                ? canonicalizeAssistantBubbles(base, turn.bubbles)
                : turn.bubbles;
            }
            if (turn.summaryCard) assistantItem.summaryCard = turn.summaryCard;
            if (turn.pushedCards && turn.pushedCards.length > 0) {
              assistantItem.pushedCards = turn.pushedCards;
            }
            // 未识别的载荷字段（结构性保证）：不做白名单，原样透传给客户端。
            if (hasUnknownPayload(turn.extra)) {
              assistantItem.extra = turn.extra;
            }
            items.push(assistantItem);
          }
          groups.push({
            seq: syncSeq > 0 ? syncSeq : null,
            items,
            // 统一时间线键：行 order 优先，旧行退回 ts（与客户端同一比较口径）。
            key: turn.order ?? turn.ts ?? 0,
            ts: turn.ts,
          });
        }
        // 请求分三类（2026-12-21，对齐主流 IM）：
        // 1) 上滑加载更早：带 before* 游标 → 取「游标之前」的固定条数；
        // 2) 前进增量：afterSeq → 只取序号大于游标的整轮，客户端连续追平；
        // 3) 首屏：都不带 → 只取最近一页（客户端上滑再翻）。
        let selected: Array<{ seq: number | null; items: HistoryItem[]; key?: number }>;
        let hasMore = false;
        let hasMoreOlder = false;
        let oldestCursor: HistoryOlderCursor | null = null;
        if (olderCursor) {
          const page = selectOlderHistoryPage(groups, olderCursor, limit);
          selected = page.selected;
          hasMoreOlder = page.hasMoreOlder;
          oldestCursor = page.oldestCursor;
        } else if (afterSeq !== null) {
          // 增量过滤：无到达序号的存量行只在 afterSeq=0「从头对账」时放行
          // （序号机制 2026-12-13 才上线，否则 79% 的旧轮次永远拉不回）；
          // 游标一旦推进就不再重复下发。
          const filtered = groups.filter((group) => {
            const syncSeq = group.seq ?? 0;
            if (syncSeq <= 0) return afterSeq === 0;
            return syncSeq > afterSeq;
          });
          // 按同步序号升序：补全过的旧轮次会带更大的 updatedSeq 跳回队尾，
          // 排好序才能保证游标推进是「前缀完整」的（不漏、不双拉）。
          filtered.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
          const picked = selectHistoryGroups(filtered, { afterSeq, sinceMs, limit });
          selected = picked.selected;
          hasMore = picked.hasMore;
        } else {
          // 旧客户端兼容：不带 afterSeq 但带 since 时，仍按内容时间戳裁窗口。
          const tailGroups =
            sinceMs !== null
              ? groups.filter((group) => (group.ts ?? 0) > sinceMs)
              : groups;
          const page = selectOlderHistoryPage(tailGroups, null, limit);
          selected = page.selected;
          hasMoreOlder = page.hasMoreOlder;
          oldestCursor = page.oldestCursor;
          // 旧客户端兼容：全量分支的 hasMore 一直表示「窗口外还有更早历史」，
          // 沿用同一含义（新客户端只认 hasMoreOlder，不受影响）。
          hasMore = page.hasMoreOlder;
        }
        const walMessages = selected.flatMap((group) => group.items);
        // 存量线程历史并集（2026-12-14）：升级前的旁聊/笔记轮次只在 chat
        // thread store 里。WAL 有记录后不再整体回退到线程存储，若不并集，
        // 换设备/重装后这条线程就只剩升级后的新消息——旧轮次被静默吞掉。
        // 只做「全量拉取」并集（增量按序号，旧轮次没有序号）；afterSeq=0 是从头
        // 对账，同样要并集，否则旁聊/笔记里升级前的旧轮次永远补不上（2026-12-21）。
        const legacyOnly: ThreadHistoryItem[] = [];
        // 增量只在 afterSeq=0（从最早一轮追平）或首屏/翻旧页且 WAL 已翻到头时
        // 才需要并集：旧轮次全部早于 WAL 现存内容，翻到最后一页才能接上。
        const needLegacyUnion = olderCursor
          ? !hasMoreOlder
          : afterSeq === null
            ? true
            : afterSeq === 0;
        if (!isMainThread && needLegacyUnion) {
          const legacyAll = collectThreadStoreHistoryItems(threadKey);
          if (legacyAll.length > 0) {
            const walUserIds = new Set<string>();
            const walUserTexts = new Set<string>();
            // 锚点用「整段 WAL」而不是当前一页：翻旧页时当前页只是其中的一段，
            // 只按本页判重会把前面几页已经回传过的轮次再并一遍。
            const anchorItems = olderCursor
              ? groups.flatMap((group) => group.items)
              : walMessages;
            for (const item of anchorItems) {
              if (item.role !== "user") continue;
              if (item.clientMessageId) walUserIds.add(item.clientMessageId);
              const t = item.text.trim();
              if (t) walUserTexts.add(t);
            }
            let legacyTurnInWal = false;
            for (const item of legacyAll) {
              if (item.role === "user") {
                const t = item.text.trim();
                legacyTurnInWal =
                  (!!item.clientMessageId && walUserIds.has(item.clientMessageId)) ||
                  (t.length > 0 && walUserTexts.has(t));
                if (!legacyTurnInWal) legacyOnly.push(item);
              } else if (!legacyTurnInWal) {
                legacyOnly.push(item);
              }
            }
          }
        }
        const messages = (legacyOnly.length > 0
            ? [...legacyOnly, ...walMessages]
            : walMessages
        ).slice();
        // 统一时间线顺序（2026-12-16）：历史接口也按与客户端完全相同的
        // `order ?? ts` 升序返回，不再把同一轮的「用户行+回填正文」整组排在
        // 先发出的语音条前面。无 order 的旧行与有 order 的新行都在 epoch ms
        // 同一数值域，可直接比较；相同值按原始序号稳定兜底。
        messages
          .map((item, index) => ({ item, index, key: item.order ?? item.ts ?? 0 }))
          .sort((a, b) => (a.key !== b.key ? a.key - b.key : a.index - b.index))
          .forEach((entry, i) => {
            messages[i] = entry.item;
          });
        // 时间戳游标（旧客户端兼容）：只推进到本次真正回传的最后一条。
        const nextSince =
          messages.length > 0 ? Math.max(...messages.map((m) => m.ts ?? 0)) : sinceMs;
        // 序号游标：只推进到最后一个「带序号且整轮回传」的序号（2026-12-21）。
        // 存量无序号轮次排在最前，若取 selected 末组会拿到 null/0，游标原地不动
        // → 客户端重拉同一页。所以从尾部找第一个有 seq 的组。
        const lastSeqGroup = [...selected].reverse().find((group) => group.seq != null);
        const nextAfterSeq = lastSeqGroup ? (lastSeqGroup.seq ?? afterSeq) : afterSeq;
        // 最新序号按线程口径：主对话取全账号计数（主动推送等无线程行也算），
        // 独立线程只认该线程自己的行——否则别的线程在写会让本线程的
        // resync 判定永远为 false。
        const latestSeq = isMainThread
          ? Math.max(
              getTurnWalService().lastSeqOf(actorId),
              ...turns.map((turn) => Math.max(turn.seq ?? 0, turn.updatedSeq ?? 0)),
            )
          : Math.max(0, ...turns.map((turn) => Math.max(turn.seq ?? 0, turn.updatedSeq ?? 0)));
        const marks = await readActorTranscriptMarks(actorId);
        return {
          ok: true,
          actorId,
          sessionId: threadKey,
          source: "wal",
          // 不再按 limit 二次截断（2026-12-21）：截断发生在整轮选择之后，会静默
          // 砍掉头部条目，而 nextAfterSeq 已越过它们 → 被砍的条目永久丢失。
          // 条数由选择器按整轮控制。
          messages,
          nextSince,
          // 翻旧页不回序号游标（2026-12-21）：它只表示「这段之前的历史」，
          // 与「已同步到哪个序号」是两件事，混用会让前进增量跳过窗口前的轮次。
          nextAfterSeq: olderCursor ? null : nextAfterSeq,
          latestSeq,
          hasMore,
          // 上滑加载更早（2026-12-21，对齐主流 IM）：首屏与翻旧页都如实告知
          // 「前面还有没有」，客户端据此决定是否继续翻；oldestCursor 是下一页的
          // 键值游标，为 null 表示已经翻到头。
          hasMoreOlder,
          oldestCursor,
          // 本地游标已越过服务端最新序号 = 服务端历史被重置，客户端应作废游标全量重拉
          resync: olderCursor === null && afterSeq !== null && afterSeq > latestSeq,
          // 删除标记随增量下发：别的设备删掉/清空的轮次，本机同步时一并移除
          deletedTurnIds: marks.deletedMessageIds,
          ...(marks.clearedAt > 0 ? { clearedAt: marks.clearedAt } : {}),
        };
        }
      }

      return {
        ok: true,
        actorId,
        sessionId: threadKey,
        messages: collectThreadStoreHistoryItems(threadKey).slice(-limit),
      };
    },
  );
}