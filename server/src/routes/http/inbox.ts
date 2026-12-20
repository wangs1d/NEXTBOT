import type { FastifyInstance } from "fastify";

import {
  inboxListQuerySchema,
  inboxReadBodySchema,
  inboxSendBodySchema,
} from "../../schemas/api.js";
import type { InboxImportance, InboxService } from "../../services/inbox-service.js";
import { requireAdmin } from "./admin-auth.js";
import { requireActor } from "../../http/request-actor.js";

/**
 * 站内信（平台→用户收件箱）：
 * - POST /api/inbox/send          推送站内消息（单发/群发）；先落盘必达，在线设备 WS 实时提醒
 * - GET  /api/inbox/messages      拉取收件箱（含未读数；离线消息补齐入口）
 * - POST /api/inbox/read          批量置已读（ids 缺省 = 全部未读）
 * - GET  /api/inbox/unread-count  未读数（角标轮询）
 *
 * 账号隔离（2026-12-17）：
 *  - 读取/已读三条只认周界裁决出的本人身份（`requireActor`），载荷里的 userId 不再参与归属；
 *  - 发送是平台侧能力，普通用户不得向任意账号投递/伪造 fromActorId，一律 `requireAdmin`
 *    （管理端正式入口是 /api/admin/inbox/send，这里保留同能力是为了老脚本，鉴权口径一致）。
 */
export function registerInboxRoutes(
  app: FastifyInstance,
  deps: { inboxService: InboxService },
): void {
  const { inboxService } = deps;

  app.post("/api/inbox/send", { preHandler: requireAdmin }, async (request, reply) => {
    const parsed = inboxSendBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: parsed.error.flatten() });
    }
    const { userId, userIds, kind, importance, fromActorId, messageId, ...content } =
      parsed.data;
    const targets = userIds ?? (userId ? [userId] : []);
    if (targets.length === 0) {
      return reply.code(400).send({ ok: false, message: "missing userId or userIds" });
    }
    const results = [];
    for (const target of targets) {
      // 群发时调用方的幂等键按目标展开，避免互相吞并
      const targetMessageId =
        targets.length > 1 && messageId ? `${messageId}:${target}` : messageId;
      const sent = await inboxService.send({
        actorId: target,
        title: content.title,
        body: content.body,
        kind,
        importance: importance as InboxImportance | undefined,
        fromActorId,
        messageId: targetMessageId,
      });
      results.push({
        userId: target,
        messageId: sent.message.messageId,
        deliveredLive: sent.deliveredLive,
      });
    }
    return { ok: true, results };
  });

  app.get("/api/inbox/messages", async (request, reply) => {
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    const parsed = inboxListQuerySchema.omit({ userId: true }).safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: parsed.error.flatten() });
    }
    const { limit, unreadOnly } = parsed.data;
    const [messages, unreadCount] = await Promise.all([
      inboxService.list(actorId, { limit, unreadOnly: unreadOnly === "1" || unreadOnly === "true" }),
      inboxService.unreadCount(actorId),
    ]);
    return { ok: true, messages, unreadCount };
  });

  app.post("/api/inbox/read", async (request, reply) => {
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    const parsed = inboxReadBodySchema.omit({ userId: true }).safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: parsed.error.flatten() });
    }
    return { ok: true, marked: await inboxService.markRead(actorId, parsed.data.ids) };
  });

  app.get("/api/inbox/unread-count", async (request, reply) => {
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    return { ok: true, unreadCount: await inboxService.unreadCount(actorId) };
  });
}
