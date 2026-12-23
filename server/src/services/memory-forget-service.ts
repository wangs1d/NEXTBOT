import { getMemoryLifecycleService } from "../agentic-memory/memory-lifecycle-controller.js";
import { getAgenticMemoryRuntime, getMemoryComponents } from "../agentic-memory/index.js";

export interface MemoryForgetResult {
  target: string;
  facts: number;
  understandings: number;
  memories: number;
  graphNodes: number;
  opId: string;
  skipped: string[];
}

/** 关键词遗忘的统一级联出口；对话工具与 HTTP 管理共用。 */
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
  result.memories = Number((lifecycle.actions["forget:vector"] as { memories?: number } | undefined)?.memories ?? 0);
  result.graphNodes = Number((lifecycle.actions["forget:graph"] as { graphNodes?: number } | undefined)?.graphNodes ?? 0);
  // 独立事实主库（唯一权威源）：同一关键词同步立墓碑 + 立即撤下 FTS/向量/关系投影
try {
    const primaryForgot = getMemoryComponents().primary?.forget(actorId, {
      keyword,
      reason: "user_forget",
    });
    if (primaryForgot) {
      result.facts += primaryForgot.forgottenFacts;
      result.graphNodes += primaryForgot.forgottenEpisodes;
    }
  } catch (err) {
    result.skipped.push(`primary(${err instanceof Error ? err.message : "forget failed"})`);
  }
  if (!getAgenticMemoryRuntime()?.memory) result.skipped.push("memory(本地 sqlite 索引未启用，向量记忆未清除)");
  return result;
}
