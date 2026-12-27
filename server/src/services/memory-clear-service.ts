import type { ExternalChatProvider } from "../external-model/types.js";
import type { AgentMemorySyncService } from "./agent-memory-sync-service.js";
import { getAgentRuntimeConfig } from "../agent/agent-runtime-config.js";
import { resolvePrimaryChatSessionId } from "../agent/master-chat-session.js";
import { getMemoryComponents } from "../agentic-memory/index.js";
import { actorIdVariants } from "../agentic-memory/actor-key.js";
import { getMemorySuppressionStore } from "../agentic-memory/memory-suppression.js";
import { getShortTermMemoryGatewayService } from "./short-term-memory-gateway.js";
import { getConversationTimelineService } from "./conversation-timeline.js";
import { clearActorTranscript } from "./wal-transcript.js";
import { getMemoryConsolidationService } from "./memory-consolidation-service.js";
import { getMemoryLifecycleService } from "../agentic-memory/memory-lifecycle-controller.js";
import { getMemoryLifecycleOpStore } from "../agentic-memory/memory-lifecycle-ops.js";

export type ClearAllMemoryResult = {
  chat: boolean;
  primarySessionId: string;
  humanMemoryNodes: number;
  structuredMemory: boolean;
  agenticMemory: number;
  shortTermSessions: number;
  /** Read barriers are installed, but physical index deletion needs retry. */
  indexCleanupPending: boolean;
};

/**
 * 清空某 actor 的全部聊天记录与 Agent 记忆（所有记忆来源，含内存态）。
 * HTTP 路由与 WS chat.clear_history 共用，保证两条清理路径行为一致。
 *
 * 2026-12-27：Mem0 时代第二套索引（native-index / FTS / 账本 / 溯源 / 桥接 / 强化侧表）
 * 已退役，长期记忆只清唯一权威 memory-primary（L0~L3 + 投影 + outbox）与
 * 结构化事实库 / 理解库 / 生活模型 / 抑制闸门。
 */
export async function clearAllMemoryForActor(
  actorId: string,
  deps: { externalChat?: ExternalChatProvider | null; agentMemorySyncService: AgentMemorySyncService },
): Promise<ClearAllMemoryResult> {
  const variants = actorIdVariants(actorId);
  const consolidation = getMemoryConsolidationService();
  const lifecycle = getMemoryLifecycleService();
  const suppression = getMemorySuppressionStore();
  if (!suppression) throw new Error("Cannot persist actor-clear barrier");
  for (const variant of variants) suppression.markActorCleared(variant);
  try {
  for (const variant of variants) {
    await lifecycle.pauseActor(variant);
    await consolidation?.pauseAndDiscardActor(variant);
    await getMemoryComponents().factStore?.projections.pauseActor(variant);
  }
  const masterOn = getAgentRuntimeConfig().masterDelegation.enabled;
  const primarySessionId = resolvePrimaryChatSessionId(actorId, masterOn);

  // 1. 清空 Agent 主会话聊天线程（内存 + 持久层）
  let chatCleared = false;
  if (deps.externalChat?.clearSession) {
    for (const variant of actorIdVariants(actorId)) {
      deps.externalChat.clearSession(resolvePrimaryChatSessionId(variant, masterOn));
      deps.externalChat.clearSession(`notes:${variant}`);
    }
    chatCleared = true;
  }

  // 1b. 聊天记录可见性：turn WAL 是聊天记录的权威源（append-only），清空通过
  // 记 per-actor cleared-at 读取过滤实现——任何设备拉转史（?full=1）都不会
  // 复活已清轮次（2026-10-16，桌面端跨端回填接入的前置）。
  try {
    await clearActorTranscript(actorId);
  } catch (e) {
    console.warn(
      "[memory-clear] clear transcript failed:",
      e instanceof Error ? e.message : e,
    );
  }

  // 2. 旧记忆图谱（海马体）已拆除，无图节点需要清理
  const nodesCleared = 0;

  // 3. 结构化记忆（agent-memory-sync）——任一形式清成功即视为已清
  const syncCleared = actorIdVariants(actorId).reduce(
    (cleared, v) => deps.agentMemorySyncService.clearActor(v) || cleared,
    false,
  );

  // 6. 短期任务栈 + 情景记忆（STM）
  const stmCleared = actorIdVariants(actorId).reduce((sum, v) => {
    const sessionId = resolvePrimaryChatSessionId(v, masterOn);
    return sum + (getShortTermMemoryGatewayService()?.clearSessions([sessionId, `notes:${v}`]) ?? 0);
  }, 0);

  // 7. 对话时间线内存态（首次对话/累计轮次）
  for (const variant of actorIdVariants(actorId)) {
    getConversationTimelineService()?.clearActor(variant);
  }

  // 9. 显式记忆存储级联清理：结构化事实库 / 用户理解库 / 生活模型 /
  //    独立事实主库（memory-primary：L0 事件 / L1 事实 / L2 情景 / L3 关系 /
  //    投影 / outbox 全清）/ 遗忘抑制闸门 / 生命周期回执。
  const components = getMemoryComponents();
  let understandingCleared = 0;
  let factsCleared = 0;
  let lifeModelCleared = 0;
  let primaryCleared = 0;
  for (const variant of actorIdVariants(actorId)) {
    understandingCleared += components.understandingStore?.purgeActor(variant) ?? 0;
    factsCleared += components.factStore?.purgeActor(variant) ?? 0;
    // 生活模型（实体/关系/轨迹/图式/信念/经历）：级联清空，隐私闭环覆盖新表
    lifeModelCleared += components.lifeModel?.purgeActor(variant) ?? 0;
    // 独立事实主库（memory-primary，唯一权威源）：L0~L3 + 投影 + outbox 全清
    if (components.primary) {
      const stats = components.primary.getStats(variant) as { factsActive?: number; episodesActive?: number } | null;
      primaryCleared += Number(stats?.factsActive ?? 0) + Number(stats?.episodesActive ?? 0);
      components.primary.purgeActor(variant);
    }
    getMemorySuppressionStore()?.purgeActor(variant);
    getMemoryLifecycleOpStore().purgeActor(variant);
  }
  if (understandingCleared + factsCleared + lifeModelCleared + primaryCleared > 0) {
    console.info(
      `[memory-clear] 记忆存储级联清理：primary=${primaryCleared} facts=${factsCleared} ` +
        `understanding=${understandingCleared} lifeModel=${lifeModelCleared}`,
    );
  }

  // 10. 用户画像文件级联删除（2026-09-29 隐私闭环补口）：USER_PROFILE.md +
  //     pending-turns.json 此前清记忆时不删，画像里的个人信息会残留。
  let userProfileCleared = false;
  try {
    const { UserProfileStore } = await import("./user-personalization/user-profile-store.js");
    userProfileCleared = await new UserProfileStore().deleteAll(actorId);
  } catch (e) {
    console.warn("[memory-clear] 画像文件清理失败:", e instanceof Error ? e.message : e);
  }
  if (userProfileCleared) {
    console.info(`[memory-clear] 已删除用户画像文件目录: ${actorId}`);
  }

  return {
    chat: chatCleared,
    primarySessionId,
    humanMemoryNodes: nodesCleared,
    structuredMemory: syncCleared,
    agenticMemory: primaryCleared,
    shortTermSessions: stmCleared,
    indexCleanupPending: false,
  };
  } finally {
    for (const variant of variants) {
      lifecycle.resumeActor(variant);
      consolidation?.resumeActor(variant);
      getMemoryComponents().factStore?.projections.resumeActor(variant);
    }
  }
}