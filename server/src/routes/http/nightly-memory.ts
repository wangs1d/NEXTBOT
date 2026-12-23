import type { FastifyInstance } from "fastify";
import { requireActor } from "../../http/request-actor.js";
import { getNightlyMemoryTaskService } from "../../services/nightly-memory-task-service.js";
import { getDailyChatSyncService } from "../../services/daily-chat-sync-service.js";
import type { ChatSyncRecord } from "../../services/daily-chat-sync-service.js";
import { getHumanLikeMemoryService } from "../../services/human-like-memory-service.js";
import { getAgenticMemoryRuntime, getMemoryComponents } from "../../agentic-memory/index.js";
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

  // 夜间报告按请求者裁剪：只返回该 actor 自己的条目（其他 actor 的 id / stage notes 不出现）
  const scopeReportToActor = (report: any, actorId: string) => {
    if (!report) return null;
    const actorIds: string[] = Array.isArray(report.actorIds) ? report.actorIds : [];
    const reports = Array.isArray(report.reports)
      ? report.reports.filter((r: { actorId?: string }) => r?.actorId === actorId)
      : [];
    if (!actorIds.includes(actorId) && reports.length === 0) return null;
    return { runAt: report.runAt, actorIds: [actorId], reports };
  };

  app.get("/api/nightly-memory/reports/latest", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const service = getNightlyMemoryTaskService();
    if (!service) {
      return reply.status(503).send({
        error: "Nightly memory service not initialized",
      });
    }
    return {
      report: scopeReportToActor(service.getLatestReport(), actorId),
      timestamp: new Date().toISOString(),
    };
  });

  app.get("/api/nightly-memory/reports", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const service = getNightlyMemoryTaskService();
    if (!service) {
      return reply.status(503).send({
        error: "Nightly memory service not initialized",
      });
    }
    const reports = service
      .getRecentReports()
      .map((report) => scopeReportToActor(report, actorId))
      .filter((report): report is NonNullable<typeof report> => report !== null);
    return {
      reports,
      count: reports.length,
      timestamp: new Date().toISOString(),
    };
  });

  app.get("/api/nightly-memory/policy", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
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

  app.get("/api/nightly-memory/stats", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const service = getNightlyMemoryTaskService();

    if (!service) {
      return reply.status(503).send({
        error: "Nightly memory service not initialized",
      });
    }

    try {
      // 统计来自 daily-chat-sync 持久层（原实现误用浏览器 localStorage，服务端必然 500）
      // 隔离收尾：只统计请求者自己的同步记录
      const sync = getDailyChatSyncService().getSyncStatus(actorId);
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
    // 身份从请求凭据裁决：不接受客户端自报 actorId，避免把记录写进别人的同步分区
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const syncService = getDailyChatSyncService();
    
    if (!syncService) {
      return reply.status(503).send({
        error: "Chat sync service not initialized",
        success: false,
      });
    }

    try {
      const record = { ...(request.body ?? {}), actorId } as ChatSyncRecord;
      
      if (!record.day || !Array.isArray(record.messages)) {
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

  // ─── 记忆管理层手动触发（主库维护：情景 TTL 归档 / 遗忘清理 / L0 过期事件 / 向量 outbox 补齐） ───

  app.post("/api/memory/lifecycle/run", async (_request, reply) => {
    const runtime = getAgenticMemoryRuntime();
    if (!runtime) {
      return reply.status(503).send({
        error: "Agentic memory runtime not initialized",
        success: false,
      });
    }
    try {
      // SQLite 索引（唯一运行档）下 runCycle 直接委托 memory-primary.runMaintenance()，
      // 不再执行旧 Mem0 的 TTL 归档 / 语义去重 / LLM 审查。
      const result = await runtime.lifecycle.runCycle();
      return { success: true, result, triggeredAt: new Date().toISOString() };
    } catch (err) {
      return reply.status(500).send({
        success: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // 遗忘/维护可观测：只回报请求者自己的主库规模（跨用户聚合计数不再下发）
  app.get("/api/memory/lifecycle/stats", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const runtime = getAgenticMemoryRuntime();
    if (!runtime) {
      return reply.status(503).send({
        error: "Agentic memory runtime not initialized",
      });
    }
    const snapshot = runtime.lifecycle.getStatsSnapshot();
    return {
      stats: {
        lastCycleAt: snapshot.lastCycleAt,
        llmReviewLastAt: snapshot.llmReviewLastAt,
      },
      primary: getMemoryComponents().primary?.getStats(actorId) ?? null,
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
