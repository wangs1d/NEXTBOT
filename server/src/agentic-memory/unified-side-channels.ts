/**
 * 统一抽取旁路产物（画像/理解/事实/指代/遗忘/跟进/重要日子/待定事项）的
 * 单一分发口（2026-12-27）。
 *
 * 背景：Mem0 时代的 AgenticMemoryIngestService 已随第二套索引（native-index.db +
 * FTS + 账本 + 溯源）整体退役。原先挂在 ingest.addWriteHook 上的旁路消费者
 * 改由本模块直接分发，不再依赖任何 Mem0 索引实例。
 */
import type { MemoryRecord } from "./memory-record.js";
import { isEphemeralActorId, isTestActorId } from "../agent/actor-id.js";
import type {
  UnifiedCorrection,
  UnifiedFact,
  UnifiedFollowUp,
  UnifiedImportantDate,
  UnifiedPendingPlan,
  UnifiedProfileOp,
  UnifiedReferent,
  UnifiedUnderstanding,
} from "./unified-extractor.js";

export interface UnifiedSideChannelEvent {
  actorId: string;
  sourceId: string;
  context?: "main" | "notes";
  highSignal?: boolean;
  record?: MemoryRecord;
  corrections?: UnifiedCorrection[];
  understandings?: UnifiedUnderstanding[];
  facts?: UnifiedFact[];
  forget?: string[];
  referents?: UnifiedReferent[];
  followUps?: UnifiedFollowUp[];
  importantDates?: UnifiedImportantDate[];
  pendingPlans?: UnifiedPendingPlan[];
  profileOps?: UnifiedProfileOp[];
}

export type UnifiedSideChannelHandler = (event: UnifiedSideChannelEvent) => void | Promise<void>;

const handlers: Array<{ handler: UnifiedSideChannelHandler; critical: boolean }> = [];

export function addUnifiedSideChannelHandler(
  handler: UnifiedSideChannelHandler,
  options?: { critical?: boolean },
): () => void {
  const entry = { handler, critical: options?.critical === true };
  handlers.push(entry);
  return () => {
    const i = handlers.indexOf(entry);
    if (i >= 0) handlers.splice(i, 1);
  };
}

export async function publishUnifiedSideChannels(event: UnifiedSideChannelEvent): Promise<void> {
  // 写入侧身份契约（2026-12-27 收口）：匿名/占位身份与测试/压测前缀身份整条拒绝，
  // 结构化事实 / 理解 / 画像等显式存储不得被测试数据污染（覆盖自原 write-policy）。
  if (!event.actorId?.trim() || isEphemeralActorId(event.actorId) || isTestActorId(event.actorId)) return;
  const failures: unknown[] = [];
  for (const { handler, critical } of handlers) {
    try {
      await handler(event);
    } catch (err) {
      if (critical) failures.push(err);
      else console.error("[unified-side-channels] handler failed:", err);
    }
  }
  if (failures.length) throw new AggregateError(failures, "Critical memory side-channel projections failed");
}