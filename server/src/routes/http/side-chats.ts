// HTTP 路由：手机端侧边栏「旁聊」（2026-11-07）。
//
// 旁聊 = 独立上下文的新会话：线程键 `side:<actor>:<id>` 与主会话物理隔离，
// 主会话消息完全不受影响。注册表只存标题/时间，消息正文在线程里。
//
// 端点：
//  - GET    /api/side-chats?q=                列表（标题 + 实时预览/条数/最近时间）
//  - POST   /api/side-chats {title}           新建（该 actor 已有零内容旁聊时直接
//            复用返回，响应带 reused:true；显式传 title 视为明确要新开，不复用）
//  - PATCH  /api/side-chats {id,title}        重命名
//  - DELETE /api/side-chats?id=               删除（同时清空该线程）
//
// 身份（2026-12-12）：actorId 一律从请求凭据裁决（`requireActor`），
// query/body 里的 actorId 不再参与归属——此前裸传别人邮箱即可读写别人的旁聊。
import type { FastifyInstance } from "fastify";

import { requireActor } from "../../http/request-actor.js";
import {
  parseMessageTimestamp,
  readMessageTimestampPrefix,
  getChatThreadStore,
} from "../../external-model/chat-thread-store.js";
import { readMessageTimestampMeta } from "../../external-model/chat-thread-ts-meta.js";
import { sideChatSessionId } from "../../agent/master-chat-session.js";
import { getSideChatRegistry } from "../../services/side-chat-registry.js";
import { readActorTranscript } from "../../services/wal-transcript.js";
import type { WalTranscriptTurn } from "../../services/wal-transcript.js";

interface ThreadSummary {
  preview: string;
  messageCount: number;
  lastAt: number | null;
}

type ThreadMsg = NonNullable<
  ReturnType<ReturnType<typeof getChatThreadStore>["peekThread"]>
>[number];

/** 从线程消息里派生预览/条数/最后时间（只读，异常静默降级为空）。 */
function threadSummary(sessionId: string): ThreadSummary {
  let msgs: ThreadMsg[] = [];
  try {
    msgs = getChatThreadStore().peekThread(sessionId) ?? [];
  } catch {
    return { preview: "", messageCount: 0, lastAt: null };
  }
  let preview = "";
  let count = 0;
  let lastAt: number | null = null;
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
    const text = (readMessageTimestampPrefix(content)?.rest ?? content).trim();
    if (!text || text.startsWith("[session-recap]")) continue;
    count += 1;
    preview = text.replace(/\s+/g, " ").slice(0, 90);
    const ts = readMessageTimestampMeta(msg) ?? parseMessageTimestamp(content);
    if (ts) lastAt = ts.getTime();
  }
  return { preview, messageCount: count, lastAt };
}

function walTurnSummaryText(turn: WalTranscriptTurn): string {
  const assistant = (turn.assistantText ?? "").trim();
  if (assistant) return assistant;
  const user = (turn.userText ?? "").trim();
  if (user) return user;
  if (turn.voiceMessage) return "[语音消息]";
  if (turn.mediaCards?.length || turn.userImageUrls?.length || turn.pushedCards?.length) {
    return "[图片/卡片消息]";
  }
  return "";
}

/**
 * WAL 兜底摘要（2026-12-20 根修）：统一消息日志才是全量消息真相，线程可能因为
 * 历史/边界路径没落正文（如纯语音条回复轮），只要 WAL 里该 threadId 有轮次就
 * 算「有内容」，不能因为线程里 0 条文本就当成空旁聊反复复用。
 */
async function walThreadSummary(actorId: string, sessionId: string): Promise<ThreadSummary> {
  try {
    const turns = await readActorTranscript(actorId, undefined, sessionId);
    let preview = "";
    let count = 0;
    let lastAt: number | null = null;
    for (const turn of turns) {
      const text = walTurnSummaryText(turn).replace(/\s+/g, " ").trim();
      if (!text) continue;
      count += 1;
      preview = text.slice(0, 90);
      const ts = turn.replyTs ?? turn.ts ?? turn.replyOrder ?? turn.order;
      if (typeof ts === "number" && ts > 0 && (lastAt == null || ts > lastAt)) lastAt = ts;
    }
    return { preview, messageCount: count, lastAt };
  } catch {
    return { preview: "", messageCount: 0, lastAt: null };
  }
}

/** 线程摘要优先；线程里没内容时再用 WAL 兜底判定是否真的从未发过消息。 */
async function summarizeThread(actorId: string, sessionId: string): Promise<ThreadSummary> {
  const fromThread = threadSummary(sessionId);
  if (fromThread.messageCount > 0) return fromThread;
  const fromWal = await walThreadSummary(actorId, sessionId);
  return fromWal.messageCount > 0 ? fromWal : fromThread;
}

export function registerSideChatRoutes(app: FastifyInstance): void {
  const registry = getSideChatRegistry();

  app.get<{ Querystring: { actorId?: string; q?: string } }>(
    "/api/side-chats",
    async (request, reply) => {
      // 身份从请求凭据裁决而来（周界 hook），不再读 ?actorId=：
      // 此前裸传别人邮箱就能列出别人的旁聊。
      const actorId = requireActor(request, reply, { mode: "device" });
      if (!actorId) return;
      const q = String(request.query?.q ?? "").trim().toLowerCase();
      const entries = await registry.list(actorId);
      const chats = await Promise.all(
        entries.map(async (entry) => {
          const sessionId = sideChatSessionId(actorId, entry.id);
          const summary = await summarizeThread(actorId, sessionId);
          return {
            id: entry.id,
            sessionId,
            title: entry.title,
            preview: summary.preview,
            messageCount: summary.messageCount,
            createdAt: entry.createdAt,
            updatedAt:
              summary.lastAt != null
                ? new Date(summary.lastAt).toISOString()
                : entry.updatedAt,
          };
        }),
      );
      const filtered = q
        ? chats.filter(
            (c) => c.title.toLowerCase().includes(q) || c.preview.toLowerCase().includes(q),
          )
        : chats;
      filtered.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
      return { ok: true, actorId, chats: filtered };
    },
  );

  app.post<{ Body: { actorId?: string; title?: string } }>(
    "/api/side-chats",
    async (request, reply) => {
      const body = request.body ?? {};
      const actorId = requireActor(request, reply, { mode: "device" });
      if (!actorId) return;
      // 复用零内容旁聊（2026-11-24）：侧边栏反复点「新建」不该攒出一堆空会话，
      // 已有从未发过消息的旁聊时路由回它。显式传 title = 明确要新开，不复用。
      if (!String(body.title ?? "").trim()) {
        for (const entry of await registry.list(actorId)) {
          const sessionId = sideChatSessionId(actorId, entry.id);
          if ((await summarizeThread(actorId, sessionId)).messageCount === 0) {
            return {
              ok: true,
              reused: true,
              chat: {
                id: entry.id,
                sessionId,
                title: entry.title,
                preview: "",
                messageCount: 0,
                createdAt: entry.createdAt,
                updatedAt: entry.updatedAt,
              },
            };
          }
        }
      }
      const entry = await registry.create(actorId, body.title);
      return {
        ok: true,
        chat: {
          id: entry.id,
          sessionId: sideChatSessionId(actorId, entry.id),
          title: entry.title,
          preview: "",
          messageCount: 0,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
        },
      };
    },
  );

  app.patch<{ Body: { actorId?: string; id?: string; title?: string } }>(
    "/api/side-chats",
    async (request, reply) => {
      const body = request.body ?? {};
      const actorId = requireActor(request, reply, { mode: "device" });
      if (!actorId) return;
      const id = String(body.id ?? "").trim();
      if (!id) {
        return reply.code(400).send({ ok: false, error: "id required" });
      }
      const entry = await registry.rename(actorId, id, body.title);
      if (!entry) {
        return reply.code(404).send({ ok: false, error: "chat not found or empty title" });
      }
      return {
        ok: true,
        chat: {
          id: entry.id,
          sessionId: sideChatSessionId(actorId, entry.id),
          title: entry.title,
          createdAt: entry.createdAt,
          updatedAt: entry.updatedAt,
        },
      };
    },
  );

  app.delete<{ Querystring: { actorId?: string; id?: string } }>(
    "/api/side-chats",
    async (request, reply) => {
      const actorId = requireActor(request, reply, { mode: "device" });
      if (!actorId) return;
      const id = String(request.query?.id ?? "").trim();
      if (!id) {
        return reply.code(400).send({ ok: false, error: "id required" });
      }
      const removed = await registry.remove(actorId, id);
      if (!removed) {
        return reply.code(404).send({ ok: false, error: "chat not found" });
      }
      // 线程本体一并清掉：删旁聊 = 删会话（主会话线程不受影响）。
      try {
        getChatThreadStore().clearSession(sideChatSessionId(actorId, id));
      } catch {
        /* 线程清理失败不阻断注册表删除 */
      }
      return { ok: true };
    },
  );
}
