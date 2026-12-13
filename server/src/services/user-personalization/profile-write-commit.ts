/**
 * 画像唯一写入口（Profile Write Commit，2026-12-02）。
 *
 * 背景：画像的写去重已经有两层判据（profile-write-identity 的自由文本余弦、
 * profile-entity-identity 的实体坐标/名称），但**没有唯一落盘口**——
 * `syncFrequentPlaces` / `observeTurnAsync` / 周期整文重写 /
 * `reconcileProfileFactsFromStores` 各自 read-modify-write，谁都可以绕开
 * 同一性判定直接写文件。判据再准，只要有一条旁路没接上，重复就会从那里漏回来。
 *
 * 本模块把「读 → 改 → 判同一性 → 落盘」收敛成一个事务式入口：
 *
 *   1. **串行**：同一 actor 的写操作按到达顺序排队（此前串行链在
 *      UserProfileAggregator 里，个人化服务/权威收敛各自为政，交叉写会丢更新）；
 *   2. **无变化不写盘**：mutate 返回的 markdown 与读入一致即跳过 IO，
 *      幂等操作（如权威投影无变化）不会刷新 mtime、不触发下游重建；
 *   3. **落盘前过净噪 + 压缩**：仍由 UserProfileStore.write 负责，口径不变；
 *   4. **写后钩子**：投影/行元数据这类副作用挂在 commit 上，而不是散在各调用点
 *      自己再写一次。
 *
 * 与 memory-authority 的关系：那边登记「谁有权写 user_profile 槽位」，
 * 这边是该契约的**实现**——所有 producer 最终都经 commitProfileWrite 落盘；
 * `assertProfileWriter` 负责在运行时挡住未登记的生产者。
 */

import { AsyncLocalStorage } from "node:async_hooks";

import { assertMemoryWriter } from "../../memory/memory-authority.js";
import { recordProfileAudit } from "./profile-audit.js";
import type { UserProfileStore } from "./user-profile-store.js";

/** 一次画像变更的结果 */
export interface ProfileCommitResult {
  /** 落盘后的画像全文（无变化时等于读入值） */
  profile: string;
  /** 是否真的写了盘 */
  changed: boolean;
}

/**
 * mutate 的返回值。
 * - 字符串：新的画像全文；
 * - `{ md, write?: false }`：显式声明「无需落盘」（例如只想读一遍算副作用）。
 */
export type ProfileMutateResult = string | { md: string; write?: boolean };

export type ProfileMutator = (
  current: string,
) => ProfileMutateResult | null | Promise<ProfileMutateResult | null>;

export interface ProfileCommitOptions {
  /** 写入者身份（必须是 memory-authority 里 user_profile 槽位的 producer） */
  writer: string;
  /** 审计里的一句话说明（这次写入是为什么发生的） */
  auditReason?: string;
  /** 写后钩子：拿到落盘后的全文与是否变更；抛错不影响主链路 */
  afterCommit?: (profile: string, result: ProfileCommitResult) => void | Promise<void>;
}

/**
 * 串行链表：actorId → 队尾 promise。
 *
 * 放在模块级而非实例级：不同服务各自 new 一个 store 也要共享同一条队列，
 * 否则「聚合器串行」对「个人化服务」不生效——这正是此前并发丢更新的成因。
 */
const writeChains = new Map<string, Promise<unknown>>();

/**
 * 重入标记：fn（及其整条 await 链）执行期间经 ALS 记录「本 actor 已持有写锁」。
 * 嵌套入口（如聚合器持锁后 commitProfileWrite 再次入队同一 actor）检测到已持锁
 * 就内联执行——否则内层会排在外层队尾 promise 之后，而外层又在等内层，自死锁。
 */
const serialContext = new AsyncLocalStorage<ReadonlySet<string>>();

/** 持锁超龄告警阈值：仅告警不释放（fn 无法取消，释放锁会放并发写进来）。0/负数关闭。 */
function resolveStallWarnMs(): number {
  const n = Number.parseInt(process.env.AGENT_PROFILE_WRITE_STALL_WARN_MS ?? "", 10);
  return Number.isFinite(n) ? Math.max(0, n) : 10_000;
}

function runWithinLock<T>(actorId: string, fn: () => Promise<T>): Promise<T> {
  const held = new Set(serialContext.getStore() ?? []);
  held.add(actorId);
  return serialContext.run(held, async () => {
    const stallWarnMs = resolveStallWarnMs();
    const startedAt = Date.now();
    const watcher = stallWarnMs > 0
      ? setTimeout(() => {
          console.warn(
            `[profile-commit] 写锁持有超龄 ${Date.now() - startedAt}ms actor=${actorId}` +
            "（疑似挂死；链不释放，以避免并发写乱序）",
          );
        }, stallWarnMs)
      : null;
    watcher?.unref();
    try {
      return await fn();
    } finally {
      if (watcher) clearTimeout(watcher);
    }
  });
}

/** 同一 actor 的画像写操作串行执行（前一个失败不阻断后一个；同一临界区内可重入） */
export function runProfileSerialized<T>(actorId: string, fn: () => Promise<T>): Promise<T> {
  // 已在同一 actor 的临界区内：独占已成立，直接执行，不再排队
  if (serialContext.getStore()?.has(actorId)) return fn();
  const prev = writeChains.get(actorId) ?? Promise.resolve();
  const next = prev.then(
    () => runWithinLock(actorId, fn),
    () => runWithinLock(actorId, fn),
  );
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  writeChains.set(actorId, settled);
  void settled.then(() => {
    if (writeChains.get(actorId) === settled) writeChains.delete(actorId);
  });
  return next;
}

function normalizeForCompare(md: string): string {
  // 与 UserProfileStore.write 的落盘口径对齐（trim），否则无变化判断会失真
  return (md ?? "").trim();
}

function unwrap(result: ProfileMutateResult | null): { md: string | null; write: boolean } {
  if (result == null) return { md: null, write: false };
  if (typeof result === "string") return { md: result, write: true };
  return { md: result.md ?? null, write: result.write !== false };
}

/**
 * 画像唯一落盘口：读 → mutate → 比对 → 写 → 钩子。
 *
 * mutate 抛错时**不写盘**并把错误抛回调用方——画像宁可不更新，
 * 也不要写入半成品。
 */
export async function commitProfileWrite(
  store: UserProfileStore,
  actorId: string,
  mutate: ProfileMutator,
  opts: ProfileCommitOptions,
): Promise<ProfileCommitResult> {
  // 越权写者直接抛错（与 structured_facts 同一套契约，2026-11-13 起恒严格）
  assertMemoryWriter("user_profile", opts.writer);
  if (!actorId?.trim()) throw new Error("[profile-commit] actorId 为空");

  return runProfileSerialized(actorId, async () => {
    const current = await store.read(actorId);
    const { md, write } = unwrap(await mutate(current));
    const before = normalizeForCompare(current);

    if (md == null || !write || normalizeForCompare(md) === before) {
      const result: ProfileCommitResult = { profile: current, changed: false };
      recordProfileAudit({
        actorId,
        writer: opts.writer,
        stage: "commit",
        outcome: "unchanged",
        reason: md == null ? "mutate 返回空" : !write ? "显式声明无需落盘" : "与当前画像一致",
      });
      await safeAfterCommit(opts, current, result);
      return result;
    }

    await store.write(actorId, md);
    // 落盘后以 store 的净噪/压缩结果为准：write 会 trim + compact，
    // 回读才能拿到「真正存进去的」文本，钩子不该看到未落盘的中间态。
    const written = await store.read(actorId);
    const result: ProfileCommitResult = { profile: written, changed: true };
    recordProfileAudit({
      actorId,
      writer: opts.writer,
      stage: "commit",
      outcome: "updated",
      reason: opts.auditReason,
    });
    await safeAfterCommit(opts, written, result);
    return result;
  });
}

async function safeAfterCommit(
  opts: ProfileCommitOptions,
  profile: string,
  result: ProfileCommitResult,
): Promise<void> {
  if (!opts.afterCommit) return;
  try {
    await opts.afterCommit(profile, result);
  } catch (err) {
    console.warn(
      `[profile-commit] 写后钩子失败（忽略）writer=${opts.writer}: ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }
}
