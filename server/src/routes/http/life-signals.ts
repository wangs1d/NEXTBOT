import type { FastifyInstance } from "fastify";
import { requireActor } from "../../http/request-actor.js";
import type { HttpRouteDeps } from "./types.js";
import type { LifeSignal } from "../../services/life-signal-types.js";

/**
 * 归一一条生活信号。
 *
 * 身份（2026-12-12）：actorId 由调用方传入（来自 `requireActor`），
 * 不再从 body.actorId/body.sessionId 读——否则任何人都能把生活信号
 * 投进别人的信号流里，进而影响 Agent 对别人说什么。
 */
function normalizeSignal(body: Record<string, unknown>, actorId: string): LifeSignal {
  const source = String(body.source ?? "manual") as LifeSignal["source"];
  const kind = String(body.kind ?? "generic").trim() || "generic";
  const title = String(body.title ?? kind).trim() || kind;
  const summary = String(body.summary ?? body.description ?? title).trim() || title;
  const tags = Array.isArray(body.tags) ? body.tags.map((v) => String(v)).filter(Boolean) : [];
  const evidence = Array.isArray(body.evidence)
    ? body.evidence.map((v) => String(v)).filter(Boolean)
    : [];
  const metrics =
    body.metrics && typeof body.metrics === "object"
      ? Object.fromEntries(
          Object.entries(body.metrics as Record<string, unknown>)
            .filter((entry): entry is [string, number] => typeof entry[1] === "number"),
        )
      : undefined;

  return {
    id: String(body.id ?? `${actorId}:${kind}:${Date.now()}`),
    actorId,
    source,
    kind,
    title,
    summary,
    description: body.description ? String(body.description) : undefined,
    tags,
    importance: String(body.importance ?? "medium") as LifeSignal["importance"],
    evidence,
    metrics,
    occurredAt: String(body.occurredAt ?? new Date().toISOString()),
    expiresAt: body.expiresAt ? String(body.expiresAt) : undefined,
    metadata:
      body.metadata && typeof body.metadata === "object"
        ? (body.metadata as Record<string, unknown>)
        : undefined,
  };
}

export function registerLifeSignalRoutes(app: FastifyInstance, deps: HttpRouteDeps): void {
  app.post("/life/signals", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    try {
      const signal = normalizeSignal((request.body ?? {}) as Record<string, unknown>, actorId);
      deps.lifeSignalHubService?.publish(signal);
      return reply.send({ ok: true, signalId: signal.id });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return reply.code(400).send({ ok: false, error: message });
    }
  });

  app.get("/life/signals/:actorId", async (request, reply) => {
    // 身份（2026-12-12）：路径里的 :actorId 不再被信任——只认裁决身份。
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const requested = String((request.params as { actorId?: string }).actorId ?? "").trim();
    if (requested && requested !== actorId) {
      return reply.code(403).send({ ok: false, error: "只能查看自己的信号" });
    }
    const limit = Number((request.query as { limit?: string }).limit ?? "20");
    return reply.send({
      ok: true,
      // legacy 主动运行时已删（2026-12-01 出口统一）：信号/候选历史改由管道
      // decision log 与 outcome store 承担（/api/proactivity/diagnostics）。
      signals: [],
      candidates: [],
    });
  });
}
