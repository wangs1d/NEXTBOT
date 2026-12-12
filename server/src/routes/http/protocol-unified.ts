import type { FastifyInstance } from "fastify";

import { requireActor } from "../../http/request-actor.js";
import type { AgentMemorySyncService } from "../../services/agent-memory-sync-service.js";
import type { ComputeQuotaService } from "../../services/compute-quota-service.js";

export type UnifiedProtocolRouteDeps = {
  computeQuotaService: ComputeQuotaService;
  agentMemorySyncService: AgentMemorySyncService;
};

/**
 * 统一协议自省面（配额 / 记忆快照）。
 *
 * 身份（2026-12-12）：actorId 从请求凭据裁决。此前读 `?userId=`/`?sessionId=`，
 * 裸传别人邮箱就能读到别人的配额与记忆快照。`keys` 只是筛选条件，仍从 query 取。
 */
export function registerUnifiedProtocolRoutes(app: FastifyInstance, deps: UnifiedProtocolRouteDeps): void {
  app.get("/protocol/unified/quota", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    return { ok: true, ...deps.computeQuotaService.getState(actorId) };
  });

  app.get("/protocol/unified/memory", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const keysRaw = (request.query as { keys?: string }).keys;
    const keys =
      typeof keysRaw === "string" && keysRaw.length > 0
        ? keysRaw
            .split(",")
            .map((k) => k.trim())
            .filter(Boolean)
        : undefined;
    const snap = deps.agentMemorySyncService.getSnapshot(actorId, keys);
    return { ok: true, revision: snap.revision, entries: snap.entries };
  });
}
