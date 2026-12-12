import type { FastifyInstance } from "fastify";
import { requireActor } from "../../http/request-actor.js";
import { phoneMeQuerySchema } from "../../schemas/api.js";
import type { HttpRouteDeps } from "./types.js";

/**
 * 虚拟电话域。
 *
 * 身份（2026-12-12）：actorId 一律从请求凭据裁决（`requireActor`），不再读
 * query/body 里自报的 userId/sessionId。号码是挂在账号名下的资源：裸传别人
 * 邮箱不仅能看别人的号码，还能**释放**它。`phoneMeQuerySchema` 仅保留做兼容
 * 校验，其中的身份字段不参与归属。
 */
export function registerPhoneRoutes(app: FastifyInstance, deps: HttpRouteDeps): void {
  const { virtualPhoneService } = deps;

  app.get("/phone", async () => ({
    domain: "phone",
    mePath: "/phone/me",
    wsEventIncoming: "agent.phone.incoming",
    wsEventCallStatus: "agent.phone.call_status",
    digits: 6,
    features: ["agent_to_agent", "agent_to_user", "user_to_agent"],
  }));

  app.get("/phone/me", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const virtualPhone = virtualPhoneService.getPhoneForActor(actorId) ?? null;
    return {
      ok: true,
      actorId,
      claimed: virtualPhone != null,
      virtualPhone,
      ttsConfigured: deps.ttsService.isEnabled(),
    };
  });

  // 申领站内号码（与 DELETE 对称；6 位号登记在 Actor 名下后方可呼出/接听虚拟电话）
  app.post("/phone/me", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    try {
      const virtualPhone = await virtualPhoneService.ensureNumber(actorId);
      return { ok: true, actorId, virtualPhone, ttsConfigured: deps.ttsService.isEnabled() };
    } catch (e) {
      return reply.code(503).send({
        ok: false,
        error: e instanceof Error ? e.message : String(e),
      });
    }
  });

  // 释放站内号码（号码回池；账号注销/用户主动解绑走这里）
  app.delete("/phone/me", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const result = virtualPhoneService.releaseNumber(actorId);
    if (!result.ok) {
      return reply.code(404).send({ ok: false, error: result.error });
    }
    return { ok: true, actorId, released: result.released };
  });

  app.post("/phone/call-agent", async (request, reply) => {
    const body = request.body as Record<string, unknown>;
    const toActorId = String(body.toActorId ?? "").trim();
    const userMessage = String(body.userMessage ?? body.message ?? "").trim();

    const fromUserId = requireActor(request, reply, { mode: "device" });
    if (!fromUserId) return;
    if (!toActorId) {
      return reply.code(400).send({ ok: false, error: "缺少 toActorId（目标Agent ID）" });
    }

    const result = await virtualPhoneService.handleUserCallAgent({
      fromUserId,
      toActorId,
      userMessage: userMessage || undefined,
    });

    if (!result.ok) {
      return reply.code(400).send({ ok: false, error: result.error });
    }

    return {
      ok: true,
      callId: result.callId,
      status: "ringing",
      message: "已发起呼叫，请等待 Agent 接听",
    };
  });

  app.post("/phone/call-my-agent", async (request, reply) => {
    const body = request.body as Record<string, unknown>;
    const userMessage = String(body.userMessage ?? body.message ?? "").trim();

    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;

    const result = await virtualPhoneService.handleUserCallAgent({
      fromUserId: actorId,
      toActorId: actorId,
      userMessage: userMessage || undefined,
    });

    if (!result.ok) {
      return reply.code(400).send({ ok: false, error: result.error });
    }

    return {
      ok: true,
      callId: result.callId,
      status: "ringing",
      toActorId: actorId,
      message: "正在呼叫你的 Agent…",
    };
  });
}
