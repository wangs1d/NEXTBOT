import type { AppServices } from "./types.js";
import { measureBootStage } from "./boot-readiness.js";
import { seedIdentityMarkdown } from "../agent/identity-markdown-seeder.js";

/** 身份种子并发度：磁盘读 + KV 写，4 路足够摊平等待又不至于压满磁盘队列。 */
const SEED_CONCURRENCY = 4;

export async function initializeRuntimeState(services: AppServices): Promise<void> {
  // 无相互依赖的持久化加载并行执行（文件读 + JSON.parse 均为异步 IO，
  // 串行等待会把各文件加载时间累加；并行后总耗时 ≈ 最慢的一个）。
  // 注：部分服务在 createAppServices 中已 load 过一次，此处保留重复调用作为
  // 二次校验（文件损坏时抛错阻止启动，避免后续 persist 覆盖损坏文件造成数据丢失）。
  await Promise.all([
    measureBootStage("load.agentMemorySyncService", () => services.agentMemorySyncService.load()),
    measureBootStage("load.agentPairingService", () => services.agentPairingService.load()),
    measureBootStage("load.agentAccountService", () => services.agentAccountService.load()),
    measureBootStage("load.emailRegistrationService", () => services.emailRegistrationService.load()),
    measureBootStage("load.infoHubService", () => services.infoHubService.load()),
    measureBootStage("load.scheduleTaskService", () => services.scheduleTaskService.load()),
    measureBootStage("load.weatherPrefsService", () => services.weatherPrefsService.load()),
    measureBootStage("load.virtualPhoneService", () => services.virtualPhoneService.load()),
  ]);
  services.scheduleTaskService.startScheduler();

  // 身份/记忆 Markdown 文档种子：为所有已存在 actor 幂等写入 KV。
  // SOUL/USER/MEMORY.md 只在对应 KV 键为空时写入，跨重启不覆盖运行时学习到的
  // 人格内核 / 用户画像 / 长期事实；新建 actor 在 agent-core 每轮开头懒种子。
  // 按小并发池跑（每个 actor 一次异步磁盘读 + KV 写）：串行会随 actor 数线性
  // 拉长启动，全并发则在大账号量下把磁盘队列压满。
  try {
    const sessionIds = services.agentMemorySyncService.listSessionIds();
    let cursor = 0;
    const worker = async (): Promise<void> => {
      while (cursor < sessionIds.length) {
        const actorId = sessionIds[cursor++];
        try {
          await seedIdentityMarkdown(services.agentMemorySyncService, actorId);
        } catch (e) {
          console.error(`[initialize-runtime-state] 身份/记忆种子失败(${actorId}):`, e);
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(SEED_CONCURRENCY, sessionIds.length) }, worker),
    );
  } catch (e) {
    console.error("[initialize-runtime-state] 身份/记忆种子遍历失败:", e);
  }

  // 重启后自动恢复未完成的自主任务（状态机任务：pending/planning/executing/verifying，
  // 跳过 paused 与 awaiting_approval），从持久化断点继续执行
  try {
    const restored = await services.runtime.resumeAutonomousTasks();
    if (restored > 0) {
      console.log(`[initialize-runtime-state] 已自动恢复 ${restored} 个未完成的自主任务`);
    }
  } catch (e) {
    console.error("[initialize-runtime-state] 自动恢复自主任务失败:", e);
  }

  // Agent World 已删除（2026-12-14）：世界状态/社交动态/已购技能恢复/A2A escrow
  // 对账整链下线；技能持久化仅保留 SkillManager 自身的磁盘装载。
  await measureBootStage("load.skillManager.loadEnabledFromDisk", () => services.skillManager.loadEnabledFromDisk());
  // 跨重启恢复"越用越强"的技能：procedural（经验文档）+ 自我进化 code（handlerCode）
  await measureBootStage("load.skillManager.loadProceduralSkillsFromDisk", () => services.skillManager.loadProceduralSkillsFromDisk());
  await measureBootStage("load.skillManager.loadEvolvedSkillsFromDisk", () => services.skillManager.loadEvolvedSkillsFromDisk());
}
