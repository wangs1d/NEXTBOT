/**
 * 记忆系统健康快照（2026-12-27 收敛版）。
 *
 * 长期记忆唯一权威 = memory-primary（L0 证据 / L1 事实 / L2 情景 / L3 关系）。
 * Mem0 时代的第二套索引（native-index / FTS / 账本 / 溯源 / 桥接）已整体退役，
 * 本快照只报告仍在服役的存储：primary、结构化事实库、用户理解库、生活模型与精排档位。
 * 经 GET /api/memory/health 暴露（调试用）。
 */

import { getMemoryComponents } from "./index.js";
import { getMemoryRerankerMode } from "./env.js";

export function getMemoryHealthSnapshot(actorId?: string): Record<string, unknown> {
  const { understandingStore, factStore, lifeModel, primary } = getMemoryComponents();
  const scoped = typeof actorId === "string" && actorId.trim().length > 0;
  const actor = scoped ? actorId.trim() : null;

  if (actor) {
    // 按请求者收口：只回报该 actor 自己的规模，不暴露全库/其他用户计数
    return {
      generatedAt: new Date().toISOString(),
      primary: primary ? primary.getStats(actor) : null,
      structuredFacts: factStore ? factStore.stats(actor) : null,
      reranker: { mode: getMemoryRerankerMode() },
    };
  }

  return {
    generatedAt: new Date().toISOString(),
    primary: primary ? primary.getStats() : null,
    userUnderstanding: understandingStore?.stats() ?? null,
    structuredFacts: factStore?.stats() ?? null,
    lifeModel: lifeModel?.stats() ?? null,
    reranker: { mode: getMemoryRerankerMode() },
  };
}