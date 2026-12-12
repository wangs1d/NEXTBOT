import type { FastifyInstance } from "fastify";

import { requireActor } from "../../http/request-actor.js";
import type { HttpRouteDeps } from "./types.js";

/**
 * 市场信号上行（持仓 / 异动）。
 *
 * 身份（2026-12-12）：actorId 从请求凭据裁决，不再读 body.actorId/sessionId——
 * 持仓与异动是账号级数据，往别人名下发信号会误导别人的主动提醒。
 */
export function registerMarketSignalRoutes(app: FastifyInstance, deps: HttpRouteDeps): void {
  app.post("/life/market/positions", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    try {
      const body = (request.body ?? {}) as Record<string, unknown>;
      const symbol = String(body.symbol ?? "").trim();
      if (!symbol) {
        return reply.code(400).send({ ok: false, error: "symbol is required" });
      }

      const signal = deps.marketSignalService?.publishPositionSnapshot({
        actorId,
        symbol,
        side: body.side === "short" ? "short" : "long",
        quantity: typeof body.quantity === "number" ? body.quantity : undefined,
        averageCost: typeof body.averageCost === "number" ? body.averageCost : undefined,
        currentPrice: typeof body.currentPrice === "number" ? body.currentPrice : undefined,
        unrealizedPnlPct:
          typeof body.unrealizedPnlPct === "number" ? body.unrealizedPnlPct : undefined,
        volatilityPct: typeof body.volatilityPct === "number" ? body.volatilityPct : undefined,
        thesis: body.thesis ? String(body.thesis) : undefined,
        tags: Array.isArray(body.tags) ? body.tags.map((item) => String(item)) : undefined,
        occurredAt: body.occurredAt ? String(body.occurredAt) : undefined,
      });
      return reply.send({ ok: true, signalId: signal?.id });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return reply.code(400).send({ ok: false, error: message });
    }
  });

  app.post("/life/market/anomalies", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    try {
      const body = (request.body ?? {}) as Record<string, unknown>;
      const symbol = String(body.symbol ?? "").trim();
      const anomalyType = String(body.anomalyType ?? "").trim();
      const summary = String(body.summary ?? "").trim();
      if (!symbol || !anomalyType || !summary) {
        return reply
          .code(400)
          .send({ ok: false, error: "symbol, anomalyType, and summary are required" });
      }

      const signal = deps.marketSignalService?.publishAnomaly({
        actorId,
        symbol,
        anomalyType,
        summary,
        priceChangePct: typeof body.priceChangePct === "number" ? body.priceChangePct : undefined,
        volumeRatio: typeof body.volumeRatio === "number" ? body.volumeRatio : undefined,
        confidence: typeof body.confidence === "number" ? body.confidence : undefined,
        evidence: Array.isArray(body.evidence)
          ? body.evidence.map((item) => String(item))
          : undefined,
        tags: Array.isArray(body.tags) ? body.tags.map((item) => String(item)) : undefined,
        occurredAt: body.occurredAt ? String(body.occurredAt) : undefined,
      });
      return reply.send({ ok: true, signalId: signal?.id });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return reply.code(400).send({ ok: false, error: message });
    }
  });
}
