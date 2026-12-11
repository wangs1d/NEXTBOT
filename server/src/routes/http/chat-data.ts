import type { FastifyInstance } from "fastify";

import { resolveActorId } from "../../agent/actor-id.js";
import {
  isSideChatSessionId,
  isSideChatSessionIdForActor,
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
import { readActorTranscript } from "../../services/wal-transcript.js";
import type { ExternalChatProvider } from "../../external-model/types.js";
import { getAgentRuntimeConfig } from "../../agent/agent-runtime-config.js";
import type { AgentMemorySyncService } from "../../services/agent-memory-sync-service.js";
import { clearAllMemoryForActor } from "../../services/memory-clear-service.js";
import { deleteActorTranscriptTurns } from "../../services/wal-transcript.js";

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
      const body = request.body ?? {};
      const actorId = resolveActorId({
        userId: body.userId,
        sessionId: body.sessionId ?? "",
      });
      if (!actorId) {
        return reply.code(400).send({ ok: false, message: "missing userId or sessionId" });
      }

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
    Body: { userId?: string; sessionId?: string; messageId?: string; text?: string };
  }>(
    "/api/chat-data/delete-turn",
    async (request, reply) => {
      const body = request.body ?? {};
      const actorId = resolveActorId({
        userId: body.userId,
        sessionId: body.sessionId ?? "",
      });
      if (!actorId) {
        return reply.code(400).send({ ok: false, message: "missing userId or sessionId" });
      }
      const messageId = body.messageId?.trim();
      if (!messageId) {
        return reply.code(400).send({ ok: false, message: "missing messageId" });
      }

      // text 可选：被删消息的原文。仅用于本功能上线前落盘的旧线程（没有 clientMessageId
      // 字段，重启后按 id 定位不到）——服务端只在唯一命中时才按文本兜底定位。
      const fallbackText = typeof body.text === "string" ? body.text.slice(0, 4000) : undefined;

      const masterOn = getAgentRuntimeConfig().masterDelegation.enabled;
      const result = getChatThreadStore().deleteTurn(
        resolvePrimaryChatSessionId(actorId, masterOn),
        messageId,
        fallbackText,
      );

      // WAL 墓碑（2026-11-22）：chat thread 摘除只管模型上下文，WAL 才是聊天
      // 记录权威源。不在 WAL 记墓碑，这轮会在换设备/重连拉 ?full=1 时复活。
      // result.ok 或「线程里已没有」（被窗口裁掉）都要记——用户明确删了就不回来；
      // 仅 ambiguous_text_match 不动（没删成功，避免误伤同文本的其他轮）。
      if (result.ok || result.reason === "message_not_found") {
        await deleteActorTranscriptTurns(actorId, [messageId]);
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
  app.get<{ Querystring: { userId?: string; sessionId?: string; limit?: string; full?: string; since?: string } }>(
    "/api/chat-data/history",
    async (request, reply) => {
      const query = request.query ?? {};
      const actorId = resolveActorId({
        userId: query.userId,
        sessionId: query.sessionId ?? "",
      });
      if (!actorId) {
        return reply.code(400).send({ ok: false, message: "missing userId or sessionId" });
      }
      // 回放上限 200 条（2026-11-22 恢复）：全量文本历史保留在手机/电脑本地，
      // 服务端只回放最近 200 条（约 100 轮）+ WAL 90 天，控制 ECS 内存与读盘。
      // 换设备时云端只回填最近一段，更早历史仍在本机本地库。
      const limitRaw = Number.parseInt(query.limit ?? "", 10);
      const limit =
        Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 200) : 200;
      // 增量游标（2026-12-09 write-ahead 归链配套）：since=epoch ms，
      // 只回传 ts 严格大于它的轮次。客户端回前台/点通知走增量，冷启动或
      // 换设备（本地无游标）才不带 since 全量。客户端自带少量重叠窗口去重。
      const sinceRaw = Number.parseInt(query.since ?? "", 10);
      const sinceMs = Number.isFinite(sinceRaw) && sinceRaw > 0 ? sinceRaw : null;

      // 旁聊线程历史（2026-11-07）：sessionId 必须属于当前 actor 的 `side:` 会话。
      // 旁聊是独立线程，没有 WAL 全量转录——只读该线程最近一段即可（full 忽略）。
      const requestedSessionId = String(query.sessionId ?? "").trim();
      const sideThread = isSideChatSessionId(requestedSessionId)
        ? isSideChatSessionIdForActor(requestedSessionId, actorId)
          ? requestedSessionId
          : null
        : undefined;
      if (sideThread === null) {
        return reply.code(403).send({ ok: false, message: "side chat session mismatch" });
      }

      if (query.full === "1" && !sideThread) {
        const turns = await readActorTranscript(actorId);
        const messages: Array<{
          role: "user" | "assistant";
          text: string;
          ts: number | null;
          clientMessageId?: string;
          userImageUrls?: string[];
          mediaCards?: unknown[];
          eveningDigest?: Record<string, unknown>;
          bubbles?: Array<{ id: string; text: string }>;
          summaryCard?: Record<string, unknown>;
          pushedCards?: unknown[];
        }> = [];
        for (const turn of turns) {
          if (sinceMs !== null && (turn.ts ?? 0) <= sinceMs) continue;
          // 用户轮只要“有文字或有图”就必须下发：纯图轮（文字被视觉管线
          // 置空）只靠 userImageUrls 承载内容，按文字判空会把整条用户
          // 消息连图一起丢掉。
          const hasUserPayload = Boolean(turn.userText) ||
            (Array.isArray(turn.userImageUrls) && turn.userImageUrls.length > 0);
          if (hasUserPayload) {
            const item: {
              role: "user" | "assistant";
              text: string;
              ts: number | null;
              clientMessageId?: string;
              userImageUrls?: string[];
            } = {
              role: "user",
              text: turn.userText ? turn.userText.slice(0, 8000) : "",
              ts: turn.ts,
            };
            if (turn.clientMessageId) item.clientMessageId = turn.clientMessageId;
            // 用户随消息发出的照片（2026-11-18）：WAL 已持久化 URL，透传给
            // 两端按真实缩略图重建用户泡，替换旧的「配图 ×N」文案。
            if (turn.userImageUrls && turn.userImageUrls.length > 0) {
              item.userImageUrls = turn.userImageUrls;
            }
            messages.push(item);
          }
          // 纯媒体卡轮（工具只产图/卡、模型没写正文）assistantText 天然为空。
          // 只按正文判空会把整条图片回复丢掉——重装/换设备后「搜图的对话」
          // 只剩用户那句提问、助手图片凭空消失，根因就在这。
          const hasAssistantPayload = Boolean(turn.assistantText) ||
            (Array.isArray(turn.mediaCards) && turn.mediaCards.length > 0) ||
            (Array.isArray(turn.bubbles) && turn.bubbles.length > 0) ||
            Boolean(turn.eveningDigest) ||
            Boolean(turn.summaryCard) ||
            (Array.isArray(turn.pushedCards) && turn.pushedCards.length > 0);
          if (hasAssistantPayload) {
            const assistantItem: {
              role: "user" | "assistant";
              text: string;
              ts: number | null;
              messageId?: string;
              mediaCards?: unknown[];
              eveningDigest?: Record<string, unknown>;
              bubbles?: Array<{ id: string; text: string }>;
              summaryCard?: Record<string, unknown>;
              pushedCards?: unknown[];
            } = {
              role: "assistant",
              text: turn.assistantText
                ? capAssistantTextForHistory(turn.assistantText)
                : "",
              // 同轮 user/assistant 共享同一 ts（同一毫秒）会让客户端渲染层
              // 的不稳定排序随机翻序（回复冒到提问上面）——assistant 恒 +1ms
              // 保证「问在上、答在下」的次序在一切排序下确定（2026-10-16）。
              ts: turn.ts == null ? null : turn.ts + 1,
            };
            // 普通轮次的 WAL messageId 是用户消息锚，不能拿来当助手泡 id；
            // 只有无用户锚的轮次（明日预览 / 主动推送留底）才用它做助手 id——
            // 推送落泡的客户端 id 是 `push-<stableKey>`，与这里同源，回填时按 id
            // 去重，不会同一条通知在聊天记录里出现两遍（2026-12-03）。
            if (turn.clientMessageId && (turn.eveningDigest || !turn.userText)) {
              assistantItem.messageId = turn.clientMessageId;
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
              assistantItem.bubbles = turn.bubbles;
            }
            if (turn.summaryCard) assistantItem.summaryCard = turn.summaryCard;
            if (turn.pushedCards && turn.pushedCards.length > 0) {
              assistantItem.pushedCards = turn.pushedCards;
            }
            messages.push(assistantItem);
          }
        }
        const sliced = messages.slice(-limit);
        // 游标只推进到本次真正回传的最后一条：既不跳过中间轮次，也不因
        // 截断（limit）而把更早的增量误标为已同步。
        const nextSince =
          sliced.length > 0
            ? Math.max(...sliced.map((m) => m.ts ?? 0))
            : sinceMs;
        return {
          ok: true,
          actorId,
          sessionId: actorId,
          source: "wal",
          messages: sliced,
          nextSince,
        };
      }

      const masterOn = getAgentRuntimeConfig().masterDelegation.enabled;
      const threadKey =
        sideThread || resolvePrimaryChatSessionId(actorId, masterOn);
      const msgs = getChatThreadStore().peekThread(threadKey) ?? [];

      const messages: Array<{
        role: "user" | "assistant";
        text: string;
        ts: number | null;
        clientMessageId?: string;
        mediaCards?: unknown[];
        bubbles?: Array<{ id: string; text: string }>;
        summaryCard?: Record<string, unknown>;
        pushedCards?: unknown[];
        blocks?: unknown[];
      }> = [];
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
        // 旁聊没有 WAL：卡片/媒体/摘要卡只存在于出口附着的呈现快照里。
        // 只读正文会让侧聊里本已渲染的卡片在重启后整张消失（2026-12-11）。
        const presentation =
          msg.role === "assistant" ? readThreadPresentation(msg) : null;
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
        const item: {
          role: "user" | "assistant";
          text: string;
          ts: number | null;
          clientMessageId?: string;
          mediaCards?: unknown[];
          bubbles?: Array<{ id: string; text: string }>;
          summaryCard?: Record<string, unknown>;
          pushedCards?: unknown[];
          blocks?: unknown[];
        } = {
          role: msg.role,
          // 旁聊正文同样要按卡片边界截断：行程卡 JSON 几十 KB，硬切 8000
          // 会切出半截卡片标记，客户端解析失败 → 回放整张卡消失。
          text:
            msg.role === "assistant"
              ? capAssistantTextForHistory(text)
              : text.slice(0, 8000),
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
            item.bubbles = presentation.bubbles;
          }
          if (presentation.summaryCard) item.summaryCard = presentation.summaryCard;
          if (Array.isArray(presentation.pushedCards) && presentation.pushedCards.length > 0) {
            item.pushedCards = presentation.pushedCards;
          }
          if (Array.isArray(presentation.blocks) && presentation.blocks.length > 0) {
            item.blocks = presentation.blocks;
          }
        }
        messages.push(item);
      }

      return {
        ok: true,
        actorId,
        sessionId: threadKey,
        messages: messages.slice(-limit),
      };
    },
  );
}