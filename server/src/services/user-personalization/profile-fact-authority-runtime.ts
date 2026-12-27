/**
 * 档案字段权威源的运行期装配（Runtime）
 *
 * 把「结构事实库（权威源）+ USER_PROFILE.md + KV 槽位」三者的收敛入口收在一处，
 * 供 bootstrap 写钩子 / 启动期批量收敛 / 夜间任务 / 手动脚本复用，避免各处
 * 自行拼装依赖导致判定口径再次分叉。
 */

import { getMemoryComponents } from "../../agentic-memory/index.js";
import {
  reconcileProfileFactsFromStores,
  type ProfileAuthorityReport,
} from "./profile-fact-authority.js";
import { commitProfileWrite } from "./profile-write-commit.js";
import { UserProfileStore } from "./user-profile-store.js";

/** AgentMemorySyncService 的最小结构接口 */
export interface MemorySyncLike {
  getSnapshot(
    actorId: string,
    keys?: string[],
  ): { revision: number; entries: Record<string, unknown> };
  setEntry(actorId: string, key: string, value: unknown): void;
}

/**
 * 收敛单个 actor：画像档案字段行投影为权威值 + 清 KV 槽位里的档案字段副本。
 * 幂等；权威库为空时零写入。
 */
export async function reconcileProfileFactsRuntime(
  actorId: string,
  memorySync: MemorySyncLike | null,
  forgottenFields?: readonly string[],
): Promise<ProfileAuthorityReport> {
  // memory-primary 是唯一事实源后，旧「结构化事实→画像 markdown」收敛必须停用：
  // 旧 factStore 门面只给单值 canonical 投影，legacy 净噪/压缩还会删掉多值事实与原句，
  // 再经行级 diff 反向遗忘主库（2026-12-27 实测会误删 饮食偏好/爱好/作息）。
  if (getMemoryComponents().primary) {
    return { actorId, fields: {}, profileChanged: false, legacyProfileKvCleared: false };
  }
  const profileStore = new UserProfileStore();
  return reconcileProfileFactsFromStores(actorId, {
    profileStore,
    // 经唯一落盘口提交：与聚合器/个人化服务共用同一条串行链。
    commitProfile: (actor, mutate, writer) =>
      commitProfileWrite(profileStore, actor, () => mutate(), { writer }),
    factStore: getMemoryComponents().factStore,
    memorySync,
    forgottenFields,
  });
}

/** 批量收敛（启动期 / 手动脚本）：逐个 actor，单个失败不影响其余。 */
export async function reconcileProfileFactsForActors(
  actorIds: Iterable<string>,
  memorySync: MemorySyncLike | null,
): Promise<{ scanned: number; changed: number; reports: ProfileAuthorityReport[] }> {
  const reports: ProfileAuthorityReport[] = [];
  let scanned = 0;
  let changed = 0;
  for (const actorId of actorIds) {
    scanned += 1;
    try {
      const report = await reconcileProfileFactsRuntime(actorId, memorySync);
      reports.push(report);
      if (report.profileChanged || report.legacyProfileKvCleared) changed += 1;
    } catch {
      /* 单 actor 失败跳过 */
    }
  }
  return { scanned, changed, reports };
}
