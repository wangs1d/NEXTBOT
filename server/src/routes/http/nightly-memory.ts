import type { FastifyInstance } from "fastify";
import { requireActor } from "../../http/request-actor.js";
import { getNightlyMemoryTaskService } from "../../services/nightly-memory-task-service.js";
import { getDailyChatSyncService } from "../../services/daily-chat-sync-service.js";
import type { ChatSyncRecord } from "../../services/daily-chat-sync-service.js";
import { getHumanLikeMemoryService } from "../../services/human-like-memory-service.js";
import { getAgenticMemoryRuntime } from "../../agentic-memory/index.js";
import { getMemoryConsolidationService } from "../../services/memory-consolidation-service.js";

export function registerNightlyMemoryRoutes(app: FastifyInstance): void {
  app.get("/api/nightly-memory/status", async (_request, reply) => {
    const service = getNightlyMemoryTaskService();
    
    if (!service) {
      return reply.status(503).send({
        error: "Nightly memory service not initialized",
        enabled: false,
      });
    }

    return {
      enabled: true,
      isInNightMode: service.isInNightMode(),
      shouldDeferConsolidation: service.shouldDeferConsolidation(),
      timestamp: new Date().toISOString(),
    };
  });

  app.post("/api/nightly-memory/trigger", async (_request, reply) => {
    const service = getNightlyMemoryTaskService();
    
    if (!service) {
      return reply.status(503).send({
        error: "Nightly memory service not initialized",
        success: false,
      });
    }

    try {
      const result = await service.forceRunNightTasks();
      return {
        success: true,
        result,
        triggeredAt: new Date().toISOString(),
      };
    } catch (err) {
      return reply.status(500).send({
        success: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get("/api/nightly-memory/reports/latest", async (_request, reply) => {
    const service = getNightlyMemoryTaskService();
    if (!service) {
      return reply.status(503).send({
        error: "Nightly memory service not initialized",
      });
    }
    return {
      report: service.getLatestReport(),
      timestamp: new Date().toISOString(),
    };
  });

  app.get("/api/nightly-memory/reports", async (_request, reply) => {
    const service = getNightlyMemoryTaskService();
    if (!service) {
      return reply.status(503).send({
        error: "Nightly memory service not initialized",
      });
    }
    return {
      reports: service.getRecentReports(),
      count: service.getRecentReports().length,
      timestamp: new Date().toISOString(),
    };
  });

  app.get("/api/nightly-memory/policy", async (_request, reply) => {
    const memory = getHumanLikeMemoryService();
    if (!memory) {
      return reply.status(503).send({ error: "Human-like memory service not initialized" });
    }
    return {
      policy: memory.getPolicySnapshot(),
      telemetry: memory.getTelemetrySnapshot(),
      timestamp: new Date().toISOString(),
    };
  });

  app.get("/api/nightly-memory/stats", async (_request, reply) => {
    const service = getNightlyMemoryTaskService();

    if (!service) {
      return reply.status(503).send({
        error: "Nightly memory service not initialized",
      });
    }

    try {
      // 统计来自 daily-chat-sync 持久层（原实现误用浏览器 localStorage，服务端必然 500）
      const sync = getDailyChatSyncService().getSyncStatus();
      const actorStats = sync.actorStats ?? [];
      const days = new Set(actorStats.map((s) => s.day));
      const today = new Date().toISOString().split("T")[0];
      const todayMessages = actorStats
        .filter((s) => s.day === today)
        .reduce((sum, s) => sum + s.messageCount, 0);

      return {
        totalDays: days.size,
        totalMessages: sync.totalMessages,
        todayMessages,
        storedDays: Array.from(days).sort().reverse(),
        timestamp: new Date().toISOString(),
      };
    } catch (err) {
      return reply.status(500).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.post<{ Body: ChatSyncRecord }>("/api/chat/sync", async (request, reply) => {
    const syncService = getDailyChatSyncService();
    
    if (!syncService) {
      return reply.status(503).send({
        error: "Chat sync service not initialized",
        success: false,
      });
    }

    try {
      const record = request.body;
      
      if (!record.actorId || !record.day || !Array.isArray(record.messages)) {
        return reply.status(400).send({
          error: "Invalid sync record format",
          success: false,
        });
      }

      const result = syncService.receiveClientChatSync(record);
      
      return {
        ...result,
        serverTimestamp: new Date().toISOString(),
      };
    } catch (err) {
      return reply.status(500).send({
        success: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get<{ Querystring: { actorId?: string } }>("/api/chat/sync/status", async (request, reply) => {
    const syncService = getDailyChatSyncService();
    
    if (!syncService) {
      return reply.status(503).send({
        error: "Chat sync service not initialized",
      });
    }

    // 身份（2026-12-12）：从请求凭据裁决，不再读 ?actorId=。
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    return syncService.getSyncStatus(actorId);
  });

  // ─── 记忆管理层手动触发（lifecycle 巡检 / 统一写入者固化） ───

  app.post("/api/memory/lifecycle/run", async (_request, reply) => {
    const runtime = getAgenticMemoryRuntime();
    if (!runtime) {
      return reply.status(503).send({
        error: "Agentic memory runtime not initialized",
        success: false,
      });
    }
    try {
      const result = await runtime.lifecycle.runCycle();
      return { success: true, result, triggeredAt: new Date().toISOString() };
    } catch (err) {
      return reply.status(500).send({
        success: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // 遗忘可观测：上一轮 cycle 结果 / 去重游标 / LLM 审查时间 / 当前归档量
  app.get("/api/memory/lifecycle/stats", async (_request, reply) => {
    const runtime = getAgenticMemoryRuntime();
    if (!runtime) {
      return reply.status(503).send({
        error: "Agentic memory runtime not initialized",
      });
    }
    return {
      stats: runtime.lifecycle.getStatsSnapshot(),
      timestamp: new Date().toISOString(),
    };
  });

  app.post("/api/memory/consolidation/flush", async (_request, reply) => {
    const service = getMemoryConsolidationService();
    if (!service) {
      return reply.status(503).send({
        error: "Memory consolidation service not initialized",
        success: false,
      });
    }
    const pendingBefore = service.pendingCount();
    try {
      await service.flushAll();
      return {
        success: true,
        pendingBefore,
        pendingAfter: service.pendingCount(),
        triggeredAt: new Date().toISOString(),
      };
    } catch (err) {
      return reply.status(500).send({
        success: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
