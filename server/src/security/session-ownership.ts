/**
 * 会话键 / 资源归属判定（账号隔离核心，2026-12-18 下沉到数据访问层）。
 *
 * 单一来源：所有「这个 sessionId / 会话键是不是这个 actor 的」判断只走这里，
 * 路由层（`http/request-actor.ts` 重导出）与 service / 存储层共用同一套判据。
 *
 * 判据（严格归属）：
 *  1. 等于本人：`<actor>`；
 *  2. 渠道隔离键：`<actor>@<channel>`（末段是无点渠道名）；
 *  3. 结构性键：`SESSION_KEY_PREFIXES`（旁聊 / 笔记 / 隐身 / master 委派）后跟
 *     `<actor>` 或 `<actor>:<id>`。
 * 其余一律不属于——包括裸的别人 id（含未登录设备 `inst_…`）。
 *
 * 本模块是纯函数 + 类型化错误，不依赖 Fastify，可被任意层引用。
 */
import { SESSION_KEY_PREFIXES, isStructuredSessionId } from "../ws/session-identity.js";

/** 请求自称的会话键不属于当前身份 → HTTP 403。 */
export class SessionOwnershipError extends Error {
  readonly status = 403 as const;
  readonly code = "SESSION_FORBIDDEN" as const;
  constructor(message = "sessionId does not belong to the current user") {
    super(message);
    this.name = "SessionOwnershipError";
  }
}

/**
 * 资源不存在，或存在但不属于当前身份 → 对外统一 404。
 * 不区分「不存在」与「不是你的」：不给非归属者留存在性探测口。
 */
export class ResourceNotFoundError extends Error {
  readonly status = 404 as const;
  readonly code = "NOT_FOUND" as const;
  constructor(readonly resource: string = "resource") {
    super(`${resource} not found`);
    this.name = "ResourceNotFoundError";
  }
}

function clean(raw: unknown): string {
  return typeof raw === "string" ? raw.trim() : "";
}

/** 渠道隔离键：末段是无点的渠道名，且前面还有至少一段。 */
function isChannelScopedSessionId(sid: string): boolean {
  const cut = sid.lastIndexOf("@");
  if (cut <= 0) return false;
  const channel = sid.slice(cut + 1);
  return /^[\w-]+$/.test(channel);
}

/**
 * 严格归属：会话键**确定**属于该用户（见文件头判据）。
 *
 * 与 `sessionIdBelongsTo`（http/request-actor.ts，历史兼容口径，对裸的非账号 id
 * 一律放行）不同：这里对「以会话键为存储键」的域是唯一判据——否则登录用户 A
 * 传 `?sessionId=inst_B` 就能读写 B 的数据（周界只改写含 `@` 的 sessionId）。
 */
export function sessionKeyBelongsToActor(
  sessionKey: string | null | undefined,
  actorId: string,
): boolean {
  const sid = clean(sessionKey);
  const actor = clean(actorId);
  if (!sid || !actor) return false;
  if (sid === actor) return true;
  if (isChannelScopedSessionId(sid)) {
    return sid.slice(0, sid.lastIndexOf("@")) === actor;
  }
  if (!isStructuredSessionId(sid)) return false;
  // 前缀表单一来源 = ws/session-identity.ts 的 SESSION_KEY_PREFIXES（如 `side:`）
  for (const prefix of SESSION_KEY_PREFIXES) {
    if (!sid.startsWith(prefix)) continue;
    const rest = sid.slice(prefix.length);
    return rest === actor || rest.startsWith(`${actor}:`);
  }
  return false;
}

/**
 * 以「本人」为准解析要用的会话键：
 *  - 载荷没带会话键 → 主会话 = actorId 本人；
 *  - 带了且属于本人 → 原样返回（保留 side:/notes: 等结构）；
 *  - 带了但不属于本人 → null（调用方按 403 / SessionOwnershipError 处理）。
 */
export function resolveOwnedSessionKey(
  actorId: string,
  rawSessionKey: string | null | undefined,
): string | null {
  const sid = clean(rawSessionKey);
  if (!sid) return clean(actorId);
  return sessionKeyBelongsToActor(sid, actorId) ? sid : null;
}

/** 同 `resolveOwnedSessionKey`，不属于本人时抛 `SessionOwnershipError`(403)。 */
export function requireOwnedSessionKey(
  actorId: string,
  rawSessionKey: string | null | undefined,
): string {
  const key = resolveOwnedSessionKey(actorId, rawSessionKey);
  if (!key) throw new SessionOwnershipError();
  return key;
}