/**
 * 记忆系统健康快照（P2-16）。
 *
 * 此前各层有零散 telemetry（recall 命中率、token audit、lifecycle 日志），
 * 排查"记忆为什么没召回/为什么没忘"时要翻多处。本模块把所有层的规模与
 * 健康指标聚合成一个快照，经 GET /api/memory/health 暴露（调试用）。
 */

import { getAgenticMemoryRuntime, getMemoryComponents } from "./index.js";
import { getHumanLikeMemoryService } from "../services/human-like-memory-service.js";
import { resolveHumanMemoryStoreMode } from "../services/graph-sqlite-store.js";
import { getMemoryRerankerMode } from "./env.js";

export function getMemoryHealthSnapshot(actorId?: string): Record<string, unknown> {
  const runtime = getAgenticMemoryRuntime();
  const { ledger, provenance, bridge, understandingStore, factStore, fts, primary } =
    getMemoryComponents();
  const humanLike = getHumanLikeMemoryService();
  const scoped = typeof actorId === "string" && actorId.trim().length > 0;
  const actor = scoped ? actorId.trim() : null;

  if (actor) {
    // 按请求者收口：只回报该 actor 自己的规模，不暴露全库/其他用户计数
    const links = bridge ? bridge.listLinks() : [];
    return {
      generatedAt: new Date().toISOString(),
      index: { enabled: Boolean(runtime), provider: runtime?.memory.provider ?? null },
      primary: primary ? primary.getStats(actor) : null,
      graph: {
        persistence: resolveHumanMemoryStoreMode(),
        nodeCount: humanLike ? countGraphNodes(humanLike, actor) : null,
      },
      bridge: bridge
        ? {
            activeLinks: links.filter((l) => l.actorId === actor && !l.forgottenAt).length,
            totalLinks: links.filter((l) => l.actorId === actor).length,
          }
        : null,
      structuredFacts: factStore ? factStore.stats(actor) : null,
      reranker: { mode: getMemoryRerankerMode() },
    };
  }

  return {
    generatedAt: new Date().toISOString(),
    // 长期语义索引（原 Mem0 已下线）：仅作读侧投影，权威源见 primary
    index: { enabled: Boolean(runtime), provider: runtime?.memory.provider ?? null },
    primary: primary ? primary.getStats() : null,
    graph: {
      persistence: resolveHumanMemoryStoreMode(),
      telemetry: humanLike?.getTelemetrySnapshot() ?? null,
      nodeCount: humanLike ? countGraphNodes(humanLike) : null,
    },
    ledger: ledger?.stats() ?? null,
    provenance: provenance?.stats() ?? null,
    bridge: bridge
      ? {
          activeLinks: bridge.listLinks({ activeOnly: true }).length,
          totalLinks: bridge.listLinks().length,
        }
      : null,
    userUnderstanding: understandingStore?.stats() ?? null,
    structuredFacts: factStore?.stats() ?? null,
    // 混合检索第三路 + 精排档位（P0/P1）：排查"召回为什么没走词面路/精排是否开启"
    fts: fts?.stats() ?? null,
    reranker: { mode: getMemoryRerankerMode() },
  };
}

function countGraphNodes(
  service: NonNullable<ReturnType<typeof getHumanLikeMemoryService>>,
  actorId?: string | null,
): number {
  try {
    const store = (service as unknown as { store?: { nodes?: Record<string, { actorId?: string }> } }).store;
    if (!store?.nodes) return 0;
    const nodes = Object.values(store.nodes);
    if (actorId) return nodes.filter((n) => n?.actorId === actorId).length;
    return nodes.length;
  } catch {
    return 0;
  }
}
