import type { AgentStreamOptions } from "../../external-model/types.js";
import type { LlmExecutionMode } from "../task-router.js";
import type { BrainCenter } from "../../brain/index.js";

export type ToolPolicyResolverDeps = {
  getBrainCenter?: () => BrainCenter | null;
};

export class ToolPolicyResolver {
  constructor(_deps: ToolPolicyResolverDeps = {}) {}

  resolveExposureProfile(mode: LlmExecutionMode): AgentStreamOptions["toolExposureProfile"] {
    return mode === "task" ? "delegate" : "contextual";
  }

  /**
   * 工具排序提示：原实现依赖 MemoryCortex 的 experience-learning belief 快照，
   * 该链路（旧记忆皮层）已于 2026-12-27 删除；当前不再做工具降权。
   */
  resolveRankingHint(_actorId: string): AgentStreamOptions["toolRankingHint"] {
    return undefined;
  }
}