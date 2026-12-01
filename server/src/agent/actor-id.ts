/**
 * 稳定用户标识：优先 WebSocket / 工具上下文中的 `userId`，否则回退 `sessionId`（兼容旧客户端）。
 * #8 隔离强化：`userId` / `sessionId` 均先 trim，纯空白视为缺失；两者皆空时回退到
 * 与 file-processing / voice-message 一致的身份哨兵 `anonymous`，避免返回空串导致
 * 无身份请求的记忆被收拢进同一 `""` 共享桶（跨请求串台）。
 */

import { PLACEHOLDER_ACTOR_IDS } from "../ws/session-identity.js";

export const ANONYMOUS_ACTOR_ID = "anonymous";

export function resolveActorId(ctx: { userId?: string | undefined; sessionId: string }): string {
  const u = ctx.userId?.trim();
  if (u) return u;
  const s = ctx.sessionId?.trim();
  if (s) return s;
  return ANONYMOUS_ACTOR_ID;
}

/**
 * 匿名/临时身份判定：无 userId 且无 sessionId 的请求没有稳定身份，
 * 其"长期记忆"会落进共享桶造成跨请求串台。此类身份只允许会话内（短期）记忆，
 * 长期记忆读写一律拦截。
 */
export function isEphemeralActorId(actorId: string | undefined | null): boolean {
  const t = actorId?.trim();
  if (!t || t === ANONYMOUS_ACTOR_ID) return true;
  // 占位值（session-mvp-001 / local-device / default_user …）同样不是任何人的
  // 账号：强鉴权改版后它们被降级为 guest，长期记忆写进去就是跨用户共享桶
  // （2026-11-11 身份裁决重构的收尾）。
  return PLACEHOLDER_ACTOR_IDS.has(t.toLowerCase());
}

const warnedEphemeralActors = new Set<string>();

/** 匿名身份触发长期记忆拦截时告警（每进程每身份只告警一次，避免刷日志）。 */
export function warnEphemeralActorMemoryBlocked(actorId: string, action: string): void {
  if (warnedEphemeralActors.has(actorId)) return;
  warnedEphemeralActors.add(actorId);
  console.warn(
    `[actor-id] 无稳定身份（actorId="${actorId}"）的${action}已被拦截：` +
      `客户端未传 userId/sessionId，长期记忆写入共享桶会导致跨请求串台。` +
      `请检查该链路是否遗漏身份字段。`,
  );
}

/* ─────────────────── 测试身份契约（2026-12-01） ─────────────────── */

/**
 * 测试/压测身份的**显式前缀契约**。
 *
 * 背景：此前判定测试 actor 只有一处启发式正则（在画像调度器里按 `-test`、
 * `probe-` 等名字猜），而且只管「要不要进夜间批抽取」，**不管写入**。结果是
 * 测试数据能正常写进长期记忆与画像，只是靠后续过滤兜——两个问题：名字一改就
 * 漏（名单腐化），以及测试数据确实污染了真实存储。
 *
 * 现在改成两层：
 *   1. 新测试**必须**用这些前缀命名（`makeTestActorId` 生成），写入侧直接拒绝；
 *   2. 存量历史命名（style-gate-test / mem50-xxx / e2e-xxx …）继续由启发式
 *      识别，仅用于夜间枚举过滤与写入兜底，不再新增依赖。
 */
export const TEST_ACTOR_PREFIXES = ["test:", "probe:", "fixture:", "e2e:", "bench:"] as const;

/** 显式契约：`test:xxx` 之类。唯一推荐的新测试命名方式。 */
export function hasTestActorPrefix(actorId: string | undefined | null): boolean {
  const t = actorId?.trim().toLowerCase();
  if (!t) return false;
  return TEST_ACTOR_PREFIXES.some((prefix) => t.startsWith(prefix));
}

/**
 * 存量启发式：历史测试/压测/探针命名。
 *
 * 逐字保留原有形态（含 `-test` 后缀、`probe-` 前缀、`mem50-` 之类），用于兼容
 * 已沉淀在 WAL / 记忆库里的历史数据。**不要在此新增模式**——新测试用前缀契约。
 */
const LEGACY_TEST_ACTOR_RE =
  /(?:^|[-_.])(?:test|tests|e2e|probe|smoke|mock|fixture|bench|demo|sample|perf|load)(?:$|[-_.])|^style-gate|^actor-live|^mem\d+-|^caps-probe|^leak-probe|^session-mvp/i;

/** 测试身份判定：显式前缀优先，其次存量启发式。 */
export function isTestActorId(actorId: string | undefined | null): boolean {
  if (hasTestActorPrefix(actorId)) return true;
  const t = actorId?.trim();
  return !!t && LEGACY_TEST_ACTOR_RE.test(t);
}

/** 生成契约合规的测试 actorId。新测试一律用它，别再手写魔法字符串。 */
export function makeTestActorId(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `test:${slug || "actor"}`;
}
