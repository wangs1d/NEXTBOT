import type { FastifyInstance } from "fastify";
import {
  UNIFIED_LAYER_MANIFEST,
  UNIFIED_PROTOCOL_VERSION,
  UnifiedClientEventType,
  UnifiedServerEventType,
} from "../../protocol-unified.js";
import { bootSnapshot, isBootPending } from "../../bootstrap/boot-readiness.js";
import { buildThinkingBudgetHealth } from "../../external-model/thinking-policy.js";
import type { HttpRouteDeps } from "./types.js";
import type { BrainCenter } from "../../brain/brain-center.js";
import { runtimePerformanceSnapshot } from "../../runtime/performance-metrics.js";
import { profileBacklogSnapshot } from "../../services/profile-consolidation-metrics.js";
import { memoryWriteMetricsSnapshot } from "../../services/memory-write-metrics.js";
import { backgroundRuntime } from "../../services/background-scheduler.js";
import { getActiveDomainEventOutbox } from "../../services/domain-event-outbox.js";

/**
 * 系统级：健康检查（根路径，便于探针与旧文档链接）。
 * ready=false 表示端口已开、运行状态仍在初始化；业务路由此时返回 503 + Retry-After。
 */
export function registerSystemRoutes(
  app: FastifyInstance,
  deps: Pick<HttpRouteDeps, "upstreamSearchService" | "brainCenter">,
): void {
  app.get("/health", async () => ({
    ok: true,
    ready: !isBootPending(),
    boot: bootSnapshot(),
    pid: process.pid,
    /**
     * 思考档位学习快照（2026-11-12）：各模型在各档位下的首字延迟 P50/P90，
     * 以及「不下发档位反而更慢」的隐性陷阱诊断。
     *
     * 放在 /health 而不是单独端点，是因为它的用途就是「用户说慢的时候，
     * 运维第一眼能看到现在是哪一档、实际多少毫秒」——多一跳就没用了。
     * 纯内存计算，无 IO，重活（落盘）在采样侧 debounce 完成。
     */
    thinkingBudget: buildThinkingBudgetHealth(4),
  }));

  app.get("/health/live", async () => ({ ok: true }));
  app.get("/system/performance", async () => ({ ok: true, ...runtimePerformanceSnapshot() }));
  /**
   * 后台运行时统一快照（2026-12-25 后台架构统一 P0）：
   * 所有通过 BackgroundRuntime 注册的定时/心跳任务（归属、关键级、触发器、次数、失败、下次运行）。
   */
  app.get("/system/background", async () => {
    const tasks = backgroundRuntime.snapshot();
    const byOwner: Record<string, number> = {};
    const byCriticality: Record<string, number> = {};
    let totalSuccesses = 0;
    let totalFailures = 0;
    for (const t of tasks) {
      byOwner[t.owner] = (byOwner[t.owner] ?? 0) + 1;
      byCriticality[t.criticality] = (byCriticality[t.criticality] ?? 0) + 1;
      totalSuccesses += t.successes;
      totalFailures += t.failures;
    }
    const taskAttempts = totalSuccesses + totalFailures;
    const outbox = getActiveDomainEventOutbox()?.stats() ?? null;
    return {
      ok: true,
      summary: {
        total: tasks.length,
        running: tasks.filter((t) => t.running).length,
        withFailures: tasks.filter((t) => t.failures > 0).length,
        totalSuccesses,
        totalFailures,
        successRate: taskAttempts > 0 ? Number((totalSuccesses / taskAttempts).toFixed(4)) : null,
        byOwner,
        byCriticality,
      },
      outbox,
      alerts: {
        taskFailures: tasks.filter((t) => t.failures > 0).map((t) => t.name),
        deadLetters: outbox?.dead ?? 0,
        oldestOpenAt: outbox?.oldestOpenAt ?? null,
      },
      tasks,
    };
  });
  /**
   * 画像批抽取积压与趋势（2026-12-01）。
   *
   * 数据来自夜间任务每批落盘的 profile-consolidation-metrics.json：
   *   - actors/总积压 → 「现在欠了多少、最久欠几天」
   *   - trend → 「在缩小还是扩大」
   * 从未运行过时 updatedAt 为 null，这本身就是信号（夜间任务没跑）。
   */
  app.get("/system/memory-backlog", async () => profileBacklogSnapshot());
  /**
   * 记忆写入运行指标（第五阶段，2026-12-19）。
   *
   * 一次看三件事：
   *   - write：候选写入延迟 P50/P95、裁决分布、敏感自动提交次数（必须为 0）；
   *   - backlog：夜间批积压年龄（跨天趋势见 /system/memory-backlog）；
   *   - extractorRevision：当前写入标注的抽取器版本，发版后先确认这里变了。
   */
  app.get("/system/memory-write", async () => {
    const write = memoryWriteMetricsSnapshot();
    const backlog = await profileBacklogSnapshot();
    return {
      ...write,
      backlog: {
        updatedAt: backlog.updatedAt,
        lastBatchAt: backlog.lastBatchAt,
        actorsWithBacklog: backlog.actorsWithBacklog,
        totalBacklogTurns: backlog.totalBacklogTurns,
        maxBacklogDays: backlog.maxBacklogDays,
      },
    };
  });
  app.get("/health/ready", async (_request, reply) => {
    const boot = bootSnapshot();
    return reply.code(boot.ready ? 200 : 503).send({ ok: boot.ready, ...boot });
  });

  app.get("/system/protocol", async () => ({
    unifiedProtocol: {
      version: UNIFIED_PROTOCOL_VERSION,
      wsClientEvents: Object.values(UnifiedClientEventType),
      wsServerEvents: Object.values(UnifiedServerEventType),
      http: {
        quotaPath: "/protocol/unified/quota",
        memoryPath: "/protocol/unified/memory",
      },
      layers: UNIFIED_LAYER_MANIFEST,
    },
  }));
  app.get("/system/upstream-health", async () => {
    const health = await deps.upstreamSearchService.checkUpstreamHealth();
    return { ok: true, ...health };
  });

  /** 并发控制实时指标：全局 turn + 按 actor 名额 + 按工具类别的 active/queued/max。 */
  app.get("/system/concurrency", async () => {
    const { getConcurrencyStats } = await import("../../services/concurrency-limiter.js");
    const { actorQuotaSnapshot } = await import("../../services/actor-quota.js");
    return { ok: true, actorQuota: actorQuotaSnapshot(), ...getConcurrencyStats() };
  });

  /** Brain 模块健康状态（仅 brain 启用时有效）。 */
  app.get("/brain/health", async () => {
    const bc = deps.brainCenter;
    if (!bc) return { ok: false, reason: "BrainCenter 未启用" };
    return { ok: true, ...bc.getHealth() };
  });
}
