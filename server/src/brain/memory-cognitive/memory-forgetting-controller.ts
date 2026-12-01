// MemoryForgettingController —— 主动遗忘与再唤醒反弹子模块
//
// 实现 spec: .trae/specs/extend-memory-cognitive-architecture/spec.md 中的
// "MemoryForgettingController 主动遗忘与再唤醒反弹" 子模块。
//
// 核心能力：
//  1. 连续打分（非睡眠期也衰减）：score = freq*0.4 + recency*0.3 + importance*0.2 + feedback*0.1
//  2. 压缩梯度：score < 0.5 时按梯度截断 recall 文本（非 LLM）
//  3. 连接剪枝：score < 0.1 时清除节点所有 edge
//  4. 再唤醒反弹：recall 命中 downranked/cold 节点时，frequencyScore += 0.3 + deletionStage 回退一级
//
// 设计原则：不让 LLM 决定是否遗忘/加强。所有判断均由规则计算。
//
// 接线（2026-08-29 Phase 2 完成）：
//  - continuousScore / pruneConnections：create-app-services 实例化时注册
//    humanLikeMemory，BrainStem 45s 心跳驱动衰减/剪枝；
//  - reawakenAndStrengthen：MemoryCortex 召回路径在命中 downranked/cold 节点后
//    经 triggerReawakenForFadedHits 触发（遗忘反弹）。

import type { MemoryDeletionStage } from "../../services/human-like-memory-service.js";
import { memoryDecayFactor } from "../../services/memory-record-utils.js";
import { nextGraphRetentionStage, type GraphRetentionPolicy } from "../../memory/graph-retention.js";
import {
  forgettingVerdict,
  retentionThresholds,
} from "../../memory/retention-policy.js";
import {
  emotionalSalience as computeEmotionalSalience,
  emotionFromMetadata,
} from "../../services/emotion-memory.js";

// ─── 外观接口（结构兼容即可，不依赖具体实现） ─────────────────────────

/** 节点最小化结构（仅含本模块所需字段） */
interface MemoryNodeLike {
  id: string;
  frequencyScore: number;
  recencyScore: number;
  importance: number;
  userFeedbackScore: number;
  accessCount: number;
  deletionStage: MemoryDeletionStage;
  lastAccessedAt: string;
  correctness?: string;
  timestamp?: string;
  /** 情绪标记（P0/P2）：metadata.emotion 优先，旧节点按 emotionTags 兜底 */
  metadata?: Record<string, unknown>;
  emotionTags?: string[];
}

/**
 * HumanLikeMemoryService 的最小化外观接口。
 * 真实实现已提供这些方法（Phase 2 已完成），结构兼容即可注入。
 */
export interface HumanLikeMemoryForgettingLike {
  getRetentionPolicy?(actorId: string, nodeId: string): GraphRetentionPolicy;
  /** 获取指定 actor 的所有节点 */
  getAllNodes(actorId: string): MemoryNodeLike[];
  /** 更新节点 deletionStage */
  updateDeletionStage(actorId: string, nodeId: string, stage: string): void;
  /** 再唤醒节点：frequencyScore += 0.3 + deletionStage 回退一级 */
  reawakenNode(actorId: string, nodeId: string): void;
  /** 清除节点所有 edge（保留节点本体） */
  pruneNodeEdges(actorId: string, nodeId: string): void;
}

/** SynapseBus 的最小化外观接口 */
export interface SynapseBusLike {
  fire(
    type: string,
    data: Record<string, unknown>,
    opts?: { actorId?: string; source?: string },
  ): unknown;
}

// ─── 常量 ─────────────────────────────────────────────────────────

// deletionStage 推进顺序：active → downranked → cold → soft_deleted → hard_deleted
// 再唤醒回退方向相反。
// 2026-11-13：阶梯本身已迁到 memory/retention-policy.ts（RETENTION_TIER_ORDER
// + HM_STAGE_BY_TIER），本模块不再另存一份顺序表——此前这里一份 STAGE_ORDER、
// human-like-memory-service 里一份 STAGE_REGRESS，三处各写各的。

// ─── 控制器 ───────────────────────────────────────────────────────

/**
 * MemoryForgettingController —— 主动遗忘与再唤醒反弹控制器。
 *
 * 由 BrainStem 45s 心跳扫描触发 continuousScore；
 * recall 命中 downranked/cold 节点时触发 reawakenAndStrengthen。
 *
 * 降级行为：
 *  - BRAIN_MEMORY_FORGET_ENABLED=0 时，所有异步方法空操作
 *  - humanLike 未注入时，所有异步方法空操作
 *  - synapse 未注入时，reawakenAndStrengthen 仍执行 reawakenNode，仅跳过事件发射
 */
export class MemoryForgettingController {
  private readonly transitions = new Map<string, string>();
  private humanLike: HumanLikeMemoryForgettingLike | null = null;
  private synapse: SynapseBusLike | null = null;

  // ─── 子系统注册 ─────────────────────────────────────────────────

  registerHumanLikeMemory(svc: HumanLikeMemoryForgettingLike): void {
    this.humanLike = svc;
  }

  registerSynapseBus(svc: SynapseBusLike): void {
    this.synapse = svc;
  }

  // ─── 配置读取（环境变量） ──────────────────────────────────────

  /** 本子模块是否启用（BRAIN_MEMORY_FORGET_ENABLED=0 时关闭） */
  private isEnabled(): boolean {
    return process.env.BRAIN_MEMORY_FORGET_ENABLED !== "0";
  }

  /** 剪枝阈值（score < 此值时清除节点 edge），缺省 0.1 */
  private getPruneThreshold(): number {
    // 2026-11-13：阈值改由统一 retention policy 提供（与 KV 摘要共用同一组
    // 旋钮）。旧变量名 BRAIN_MEMORY_FORGET_PRUNE_THRESHOLD 保留可用，但含义
    // 从「认知图专用」升级为「全局档位边界」——两边不会再各调各的。
    return retentionThresholds().archived;
  }

  /** 再唤醒加成（frequencyScore 增量），缺省 0.3 */
  private getReawakenBoost(): number {
    const v = Number(process.env.BRAIN_MEMORY_FORGET_REAWAKEN_BOOST);
    return Number.isFinite(v) && v > 0 ? v : 0.3;
  }

  // ─── 公开方法 ───────────────────────────────────────────────────

  /**
   * 计算节点分数（纯函数，供外部调用）。
   * score = frequencyScore * 0.4 + recencyScore * 0.3 + importance * 0.2 + userFeedbackScore * 0.1
   *
   * P2 情绪保护：传入 emotionalSalience 时叠加最多 +0.10（截断到 1），
   * 让高光/至暗记忆更抗遗忘；不传时与旧口径完全一致（兼容既有调用/测试）。
   */
  computeNodeScore(
    node: {
      frequencyScore: number;
      recencyScore: number;
      importance: number;
      userFeedbackScore: number;
    },
    opts?: { emotionalSalience?: number },
  ): number {
    const base =
      node.frequencyScore * 0.4 +
      node.recencyScore * 0.3 +
      node.importance * 0.2 +
      node.userFeedbackScore * 0.1;
    if (!opts?.emotionalSalience) return base;
    return Math.min(1, base + 0.1 * Math.max(0, Math.min(1, opts.emotionalSalience)));
  }

  /** 读取节点情绪显著性 0-1：metadata.emotion 优先，旧节点按 emotionTags 兜底。 */
  private nodeEmotionalSalience(node: MemoryNodeLike): number {
    const fromMeta = emotionFromMetadata(node.metadata);
    if (fromMeta) return computeEmotionalSalience(fromMeta);
    // 旧节点没有 metadata.emotion：用情绪标签粗估（含 positive/negative 视为弱情绪）
    if (node.emotionTags && node.emotionTags.length > 0) {
      const hasPolarity = node.emotionTags.some((t) => t === "positive" || t === "negative");
      return hasPolarity ? 0.4 : 0.2;
    }
    return 0;
  }

  /**
   * 统一节点评分（P2）：先用共享遗忘曲线（7 天半衰期 + 访问频率 + 情绪显著性）
   * 重算"有效新颖度"，再交给 computeNodeScore。
   * 这样即使 recencyScore 字段长期未刷新，久远且低频的节点也会被正确推进遗忘档位。
   */
  private scoreNode(node: MemoryNodeLike): number {
    const salience = this.nodeEmotionalSalience(node);
    const lastAccessTs = Date.parse(node.lastAccessedAt);
    const ageDays = Number.isFinite(lastAccessTs)
      ? Math.max(0, (Date.now() - lastAccessTs) / 86_400_000)
      : 30;
    const decayedRecency = memoryDecayFactor({
      ageDays,
      accessCount: node.accessCount,
      emotionalSalience: salience,
    });
    const effectiveRecency = Math.min(node.recencyScore, decayedRecency);
    return this.computeNodeScore(
      { ...node, recencyScore: effectiveRecency },
      { emotionalSalience: salience },
    );
  }

  /**
   * 连续打分器（BrainStem 45s 心跳触发）。
   *
   * - 对所有节点计算 score（统一遗忘曲线 + 情绪保护）
   * - score < decayThreshold(0.2) 时推进 deletionStage 一级
   * - score < pruneThreshold(0.1) 时调用 pruneNodeEdges
   *
   * 不调 LLM。降级开关关闭或 humanLike 未注入时返回空统计。
   */
  async continuousScore(
    actorId: string,
  ): Promise<{ scanned: number; decayed: number; pruned: number }> {
    const stats = { scanned: 0, decayed: 0, pruned: 0 };
    if (!this.isEnabled()) return stats;
    if (!this.humanLike) return stats;

    const nodes = this.humanLike.getAllNodes(actorId);
    if (!nodes || nodes.length === 0) return stats;
    stats.scanned = nodes.length;

    for (const node of nodes) {
      if (node.correctness === "confirmed" || node.metadata?.pinned === true) continue;
      const score = this.scoreNode(node);
      // 档位判定统一走 retention policy（2026-11-13）：KV 摘要与认知图从此
      // 用同一组阈值、同一套档位阶梯，本模块只保留「档位 ↔ deletionStage」
      // 这一层映射（策略里的 cold / archived 边界即此前的 decay / prune 阈值）。
      const verdict = forgettingVerdict(score);

      // 1) 掉到 archive 及以下 → 推进 deletionStage 一级
      if (verdict === "archive" || verdict === "purge") {
        const transitionKey = `${actorId}:${node.id}`;
        const changedAt = this.transitions.get(transitionKey) ?? node.metadata?.retentionStageChangedAt;
        const nextStage = nextGraphRetentionStage({ ...node,
          metadata: { ...node.metadata, ...(changedAt ? { retentionStageChangedAt: changedAt } : {}) },
        }, this.humanLike.getRetentionPolicy?.(actorId, node.id) ?? {
          coldStorageAfterDays: 45, softDeleteAfterDays: 120, hardDeleteAfterDays: 365,
        });
        if (nextStage && nextStage !== node.deletionStage) {
          this.humanLike.updateDeletionStage(actorId, node.id, nextStage);
          this.transitions.set(transitionKey, new Date().toISOString());
          stats.decayed += 1;
        }
      }

      // 2) 掉到 purge → 清除该节点所有 edge
      if (verdict === "purge") {
        this.humanLike.pruneNodeEdges(actorId, node.id);
        stats.pruned += 1;
      }
    }
    return stats;
  }

  /**
   * 再唤醒反弹（recall 命中 downranked/cold 节点时调用）。
   *
   * - 调用 humanLike.reawakenNode（内部 frequencyScore += 0.3 + deletionStage 回退一级）
   * - 发射 memory.reawakened 事件到 SynapseBus
   *
   * 不调 LLM。降级开关关闭或 humanLike 未注入时空操作；
   * synapse 未注入时仍执行 reawakenNode，仅跳过事件发射。
   */
  async reawakenAndStrengthen(actorId: string, nodeId: string): Promise<void> {
    if (!this.isEnabled()) return;
    if (!this.humanLike) return;

    this.humanLike.reawakenNode(actorId, nodeId);

    if (this.synapse) {
      try {
        this.synapse.fire(
          "memory.reawakened",
          {
            actorId,
            nodeId,
            boost: this.getReawakenBoost(),
            reawakenedAt: new Date().toISOString(),
          },
          { actorId, source: "memory_forgetting_controller" },
        );
      } catch (err) {
        console.log(`[MemoryForgettingController] fire memory.reawakened 失败: ${err}`);
      }
    }
  }

  /**
   * 连接剪枝（独立入口，continuousScore 内部也会调用）。
   *
   * - 对 score < pruneThreshold(0.1) 的节点调用 humanLike.pruneNodeEdges
   *
   * 不调 LLM。降级开关关闭或 humanLike 未注入时空操作。
   */
  async pruneConnections(actorId: string): Promise<void> {
    if (!this.isEnabled()) return;
    if (!this.humanLike) return;

    const nodes = this.humanLike.getAllNodes(actorId);
    if (!nodes || nodes.length === 0) return;

    const pruneThreshold = this.getPruneThreshold();
    for (const node of nodes) {
      if (node.correctness === "confirmed" || node.metadata?.pinned === true) continue;
      const score = this.scoreNode(node);
      if (score < pruneThreshold) {
        this.humanLike.pruneNodeEdges(actorId, node.id);
      }
    }
  }

  /**
   * 压缩梯度（纯函数，非 LLM）——「该忘的退得掉」读侧体现。
   *
   * - score >= 0.5：原样返回
   * - 0.3 <= score < 0.5：保留 80% 内容（按字符长度截断）
   * - 0.1 <= score < 0.3：保留 50% 内容
   * - score < 0.1：保留 20% 内容（仅前 20% 字符 + "…"）
   *
   * 空文本直接返回空串。截断长度至少为 1 个字符。
   * 2026-10-22 接入 MemoryCortex.finalizeRecallItems：低遗忘分召回条目
   * 以残缺形式被想起（模拟记忆褪色），容量治理仍由 lifecycle TTL 两阶段遗忘承担。
   */
  compactRecallText(text: string, score: number): string {
    if (score >= 0.5) return text;
    if (text.length === 0) return text;

    let keepRatio: number;
    if (score >= 0.3) {
      keepRatio = 0.8;
    } else if (score >= 0.1) {
      keepRatio = 0.5;
    } else {
      keepRatio = 0.2;
    }

    const keepLen = Math.max(1, Math.floor(text.length * keepRatio));
    return text.slice(0, keepLen) + "…";
  }

}
