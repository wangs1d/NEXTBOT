import { getMemoryLifecycleService } from "../agentic-memory/memory-lifecycle-controller.js";

export interface MemoryForgetResult {
  target: string;
  facts: number;
  understandings: number;
  /** 长期主库（memory-primary）里被撤回的事实数 */
  memories: number;
  /** 长期主库（memory-primary）里被撤回的情景数（字段名保留兼容旧调用方） */
  graphNodes: number;
  opId: string;
  skipped: string[];
}

/** 关键词遗忘的统一级联出口；对话工具与 HTTP 管理共用（2026-12-27 起只走单一主库链路）。 */
export async function forgetMemoryTarget(actorId: string, target: string): Promise<MemoryForgetResult> {
  const keyword = target.trim().toLowerCase();
  const result: MemoryForgetResult = {
    target,
    facts: 0,
    understandings: 0,
    memories: 0,
    graphNodes: 0,
    opId: "",
    skipped: [],
  };
  if (!actorId.trim() || keyword.length < 2) return result;

  const lifecycle = await getMemoryLifecycleService().execute({
    actorId,
    intent: "forget",
    target: { kind: "keyword", key: keyword },
    reason: "user_forget",
  });
  result.opId = lifecycle.opId;
  result.facts = Number((lifecycle.actions["forget:facts"] as { facts?: number } | undefined)?.facts ?? 0);
  result.understandings = Number((lifecycle.actions["forget:understandings"] as { understandings?: number } | undefined)?.understandings ?? 0);
  const primaryForgot = lifecycle.actions["forget:primary"] as { facts?: number; episodes?: number } | undefined;
  result.memories = Number(primaryForgot?.facts ?? 0);
  result.graphNodes = Number(primaryForgot?.episodes ?? 0);
  return result;
}