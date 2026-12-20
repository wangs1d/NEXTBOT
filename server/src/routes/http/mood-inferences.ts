import type { FastifyInstance } from "fastify";

import type { MoodInferenceService } from "../../services/mood-inference-service.js";
import { requireActor } from "../../http/request-actor.js";
import { replyOwnershipError } from "../../http/ownership-reply.js";

export type MoodInferenceRouteDeps = {
  moodInferenceService: MoodInferenceService;
};

/**
 * 心情推断按会话键存储。账号隔离（2026-12-17 收口，2026-12-18 下沉）：
 * 路由只取周界裁决身份；归属校验在 `MoodInferenceService.*ForActor` 内完成
 * （会话键不属于本人 → SessionOwnershipError → 403）。
 */
export function registerMoodInferenceRoutes(
  app: FastifyInstance,
  deps: MoodInferenceRouteDeps,
): void {
  app.get("/api/mood-inferences", async (request, reply) => {
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    const query = request.query as { sessionId?: string; limit?: string };
    const limit = Math.max(1, Math.min(200, Number(query.limit ?? "30") || 30));
    try {
      return reply.send({
        ok: true,
        inferences: deps.moodInferenceService.listForActor(actorId, query.sessionId, limit),
      });
    } catch (e) {
      if (replyOwnershipError(reply, e)) return;
      throw e;
    }
  });

  app.get("/api/mood-inferences/daily", async (request, reply) => {
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    const query = request.query as { sessionId?: string; days?: string };
    const days = Math.max(1, Math.min(30, Number(query.days ?? "7") || 7));
    try {
      return reply.send({
        ok: true,
        aggregates: deps.moodInferenceService.dailyAggregatesForActor(actorId, query.sessionId, days),
      });
    } catch (e) {
      if (replyOwnershipError(reply, e)) return;
      throw e;
    }
  });

  app.get("/api/mood-inferences/today", async (request, reply) => {
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    const query = request.query as { sessionId?: string };
    try {
      return reply.send({
        ok: true,
        mood: deps.moodInferenceService.todayMoodForActor(actorId, query.sessionId),
      });
    } catch (e) {
      if (replyOwnershipError(reply, e)) return;
      throw e;
    }
  });
}