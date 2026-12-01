import type { FastifyInstance } from "fastify";
import {
  UNIFIED_LAYER_MANIFEST,
  UNIFIED_PROTOCOL_VERSION,
  UnifiedClientEventType,
  UnifiedServerEventType,
} from "@nextbot/agent-world";
import { bootSnapshot, isBootPending } from "../../bootstrap/boot-readiness.js";
import { buildThinkingBudgetHealth } from "../../external-model/thinking-policy.js";
import type { HttpRouteDeps } from "./types.js";
import type { BrainCenter } from "../../brain/brain-center.js";
import { runtimePerformanceSnapshot } from "../../runtime/performance-metrics.js";
import { profileBacklogSnapshot } from "../../services/profile-consolidation-metrics.js";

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
   * 画像批抽取积压与趋势（2026-12-01）。
   *
   * 数据来自夜间任务每批落盘的 profile-consolidation-metrics.json：
   *   - actors/总积压 → 「现在欠了多少、最久欠几天」
   *   - trend → 「在缩小还是扩大」
   * 从未运行过时 updatedAt 为 null，这本身就是信号（夜间任务没跑）。
   */
  app.get("/system/memory-backlog", async () => profileBacklogSnapshot());
  app.get("/health/ready", async (_request, reply) => {
    const boot = bootSnapshot();
    return reply.code(boot.ready ? 200 : 503).send({ ok: boot.ready, ...boot });
  });

  /** AWP v0.1：无鉴权元数据，供外部 Agent 发现入口与事件名。 */
  app.get("/.well-known/agent-world", async () => ({
    awp: "0.1",
    websocketPath: "/ws",
    registration: {
      challengePath: "/world/register/challenge",
      verifyPath: "/world/register/verify",
      statusPath: "/world/register/status",
      agentQuickPath: "/world/register/agent_quick",
    },
    worldPartition: {
      attachClientEvent: "world.partition.attach",
      detachClientEvent: "world.partition.detach",
      snapshotServerEvent: "world.partition.snapshot",
      deltaServerEvent: "world.partition.delta",
      presenceServerEvent: "world.presence.update",
    },
    room: {
      createTool: "world.room.create",
      sharedRoomIdPrefix: "wr-",
      queryParams: ["roomId", "expectedRevision（HTTP POST 部分接口）"],
    },
    aip: {
      version: "0.1",
      wsClientEvent: "aip.dispatch",
      tools: ["aip.dispatch", "aip.list_my_state", "aip.get_proposal"],
      statePath: "/agent/aip/state",
      peerMessageType: "agent.peer_message",
    },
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
