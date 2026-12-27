// Agent Brain Center — 模块出口
//
// 2026-12-27 清理：删除未被主链路消费的仿生脑区（DecisionHub / RuleRouter /
// PlannerCortex / MemoryCortex / memory-cognitive / 海马体等）。
// 现在只保留真实在用的能力：安全与脱敏（LimbicCortex）、用户活动与睡眠窗
// （AwarenessCortex）、主动决策（ProactionCortex + Cerebellum）、记忆目录、
// 画像聚合与个性化片段。
export * from "./types.js";
export { BrainCenter } from "./brain-center.js";
export { AwarenessCortex } from "./awareness-cortex.js";
export {
  ProactionCortex,
  type EndToEndDecisionMaker,
  type EndToEndDecisionContext,
  type MemoryCortexLike,
  type RecentConversationProvider,
} from "./proaction-cortex.js";
export { LimbicCortex } from "./limbic-cortex.js";
export { Cerebellum } from "./cerebellum.js";
