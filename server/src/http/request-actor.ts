/**
 * 路由侧身份唯一入口（2026-12-12「actorId 从身份解析，不信任请求参数」）。
 *
 * 历史问题：HTTP 路由各自 `resolveActorId({ userId: query.userId, sessionId })`，
 * 身份来自客户端自报。周界 hook（`routes/http/auth.ts`）会改写 query/body 里的
 * 自报值，所以大部分情况下「恰好安全」——但这是**外部兜底**，不是路由自体保证：
 *   · 一条路由只要落在公开面、或 hook 没覆盖到，裸 `?actorId=victim@x.com`
 *     就能直接读别人的记忆 / 旁聊 / 画像；
 *   · 每个新写的路由都得记得「别信 query」，漏一次就是越权；
 *   · 身份究竟是 token、guest 还是无凭据 compat，路由自己看不见，无法分级。
 *
 * 现在收口成两层：
 *   1. 只有周界 hook 写入的 `request.accessIdentity` 是身份（token 裁决结果）；
 *   2. 路由一律经 `actorOf` / `requireActor` 取身份，**不再读 query/body 的身份字段**。
 *      自报值只作为「与裁决结果不一致」的审计线索，绝不参与归属。
 *
 * 分级取值（`ActorMode`）：
 *   · `account`   仅 token 来源：真实登录账号，可挂账号级数据（记忆/钱包/画像）。
 *   · `device`    token 或本机安装标识（`inst_…`）：未登录设备也是合法身份，
 *                 其数据与账号天然隔离，闹钟/偏好等设备级数据可用。
 *   · `any`       上面的并集，**不含** anonymous 与无凭据 compat/占位值。
 *                 宽松模式（无 ACCESS_AUTH_REQUIRED）下的旧客户端兼容面用这个。
 *
 * 兼容：`allowInsecureIdentity` 只为「本地单用户部署 + 存量客户端」保留，
 * 调用点必须写明理由；它允许无凭据的非账号 id（compat/占位/anonymous），
 * 但**永远不允许**自报的账号形态（含 `@` 的邮箱）——那一条与开关无关。
 */
import type { FastifyReply, FastifyRequest } from "fastify";

import { ANONYMOUS_ACTOR_ID } from "../agent/actor-id.js";
import { isAccountIdentitySource, type HttpIdentitySource } from "./http-identity.js";
import {
  PLACEHOLDER_ACTOR_IDS,
  isStructuredSessionId,
  looksLikeAccountId,
} from "../ws/session-identity.js";

/** 身份强度分级。 */
export type ActorMode = "account" | "device" | "any";

export type ActorResolution =
  /** 解析成功；`source` 是裁决来源，写审计时带上。 */
  | {
      ok: true;
      actorId: string;
      source: HttpIdentitySource;
      /** 客户端自报但未被采纳的身份（与 token 归属不一致时才有）。 */
      claimedActorId?: string;
    }
  /** 没有合格身份；路由应直接回绝。 */
  | {
      ok: false;
      /** HTTP 状态：401 = 没被认出来，403 = 自称了账号却没凭据。 */
      status: 401 | 403;
      code: "IDENTITY_REQUIRED" | "ACCOUNT_REQUIRED";
      message: string;
      claimedActorId?: string;
    };

export interface ActorResolveOptions {
  mode?: ActorMode;
  /** 迁移逃生开关：允许无凭据的非账号 id（见文件头注释）。默认关。 */
  allowInsecureIdentity?: boolean;
}

function clean(raw: unknown): string {
  return typeof raw === "string" ? raw.trim() : "";
}

/** 从 query / body 收集客户端**自报**的身份，仅用于审计留痕，绝不参与归属。 */
function claimedFromRequest(request: FastifyRequest): string {
  const query = (request.query ?? {}) as Record<string, unknown>;
  const body =
    request.body !== null && typeof request.body === "object" && !Buffer.isBuffer(request.body)
      ? (request.body as Record<string, unknown>)
      : {};
  return (
    clean(query.userId) ||
    clean(query.actorId) ||
    clean(body.userId) ||
    clean(body.actorId) ||
    clean(query.sessionId) ||
    clean(body.sessionId)
  );
}

/**
 * 客户端在载荷里**声明**的身份（userId 优先，其次 sessionId）。
 *
 * 返回 null = 什么都没声明。它**不是身份**，只用于「声明与已裁决身份是否一致」
 * 这类校验（WS 消息一致性、审计留痕）。任何归属计算都不得使用它的返回值。
 *
 * 这是取代旧 `resolveActorId({ userId, sessionId })` 的正名：旧函数把「客户端
 * 说的」和「服务端认的」混成同一个 `actorId`，调用方根本分不清哪个可信。
 */
export function declaredActorOf(
  userId?: string | null,
  sessionId?: string | null,
): string | null {
  return clean(userId) || clean(sessionId) || null;
}

/** 存储层路径形态：允许的 actorId 字面形式（防路径穿越 / 控制字符）。 */
export function isSafeActorId(value: string): boolean {
  if (!value || value.length > 256) return false;
  // 与 sanitizeActorKey 同口径的保守白名单：字母数字与 . _ - @ : 以及中文等非控制字符
  return !/[\s\u0000-\u001f/\\]/.test(value);
}

/**
 * 判定一个**已裁决**的身份是否满足所需强度。
 *
 * 注意 `source === "guest"` 里同时包含 `inst_…`（真设备）与占位值
 * （`session-mvp-001` / `default` / `default_user` …）。占位值不是任何人的
 * 身份，挂上去就是跨用户共享桶，所以除 `allowInsecureIdentity` 外一律排除。
 */
function satisfies(source: HttpIdentitySource, actorId: string, mode: ActorMode, allowInsecure: boolean): boolean {
  const lowered = actorId.toLowerCase();
  if (PLACEHOLDER_ACTOR_IDS.has(lowered)) return allowInsecure;
  if (source === "token") return true;
  // 自报账号形态永远不认（与开关无关）：没有 token 就没有账号身份。
  if (looksLikeAccountId(actorId)) return false;
  if (source === "guest") {
    // guest = 本机安装标识 / 占位值（占位值上面已处理）。
    return mode === "device" || mode === "any";
  }
  if (source === "anonymous") return allowInsecure;
  // compat：无凭据的非账号 id（探针 / 联调 / 桥接工具）。
  return allowInsecure && mode !== "account";
}

/**
 * 解析本次请求的身份（唯一入口）。
 *
 * 身份**只**来自周界 hook 的裁决结果 `request.accessIdentity`；请求参数里的
 * `userId` / `actorId` / `sessionId` 只在「与裁决结果不一致」时作为审计线索。
 */
export function resolveRequestActor(
  request: FastifyRequest,
  options: ActorResolveOptions = {},
): ActorResolution {
  const mode: ActorMode = options.mode ?? "any";
  const allowInsecure = options.allowInsecureIdentity === true;
  const claimed = claimedFromRequest(request);
  const identity = request.accessIdentity;

  if (!identity) {
    // 周界 hook 没跑（极少数：未挂 hook 的独立 app / 单测直接注册路由）。
    // 无裁决结果 = 无身份，一律不放行——绝不再回退去读 query。
    return {
      ok: false,
      status: 401,
      code: "IDENTITY_REQUIRED",
      message: "需要访问凭证：请登录后重试",
      ...(claimed ? { claimedActorId: claimed } : {}),
    };
  }

  const actorId = clean(identity.actorId);
  const claimedDiffers = claimed !== "" && claimed !== actorId;
  const trail = claimedDiffers ? { claimedActorId: claimed } : {};

  if (!actorId || !isSafeActorId(actorId)) {
    return {
      ok: false,
      status: 401,
      code: "IDENTITY_REQUIRED",
      message: "身份裁决结果为空或格式非法，请重新登录",
      ...(claimed ? { claimedActorId: claimed } : {}),
    };
  }

  if (satisfies(identity.source, actorId, mode, allowInsecure)) {
    return { ok: true, actorId, source: identity.source, ...trail };
  }

  // 走到这里：有身份但强度不够。
  if (mode === "account" || isAccountIdentitySource(identity.source)) {
    // token 身份一定会被上面的 satisfies 放行，走不到这里；这里是
    // 「需要账号但没有 token」。
    return {
      ok: false,
      status: 401,
      code: "ACCOUNT_REQUIRED",
      message: "该接口需要登录账号：请登录后重试",
      ...(claimed ? { claimedActorId: claimed } : {}),
    };
  }

  return {
    ok: false,
    status: 401,
    code: "IDENTITY_REQUIRED",
    message: "需要访问凭证：请登录后重试",
    ...(claimed ? { claimedActorId: claimed } : {}),
  };
}

/**
 * 取当前请求者的 actorId；不合格时抛 `ActorResolutionError`。
 *
 * 适合 `get` / `post` 回调内部（此时已可 throw）。需要自定义错误响应时用
 * `requireActor`。
 */
export function actorOf(request: FastifyRequest, options: ActorResolveOptions = {}): string {
  const result = resolveRequestActor(request, options);
  if (!result.ok) throw new ActorResolutionError(result);
  return result.actorId;
}

/** 取身份来源（token / guest / compat …），用于分级放行与审计。 */
export function actorSourceOf(request: FastifyRequest): HttpIdentitySource {
  return request.accessIdentity?.source ?? "anonymous";
}

/** 是否为真实登录账号（可挂账号级数据）。 */
export function isAccountRequest(request: FastifyRequest): boolean {
  return request.accessIdentity?.source === "token";
}

/**
 * 取当前请求者的 actorId；不合格时**已经写完错误响应**，返回 null。
 *
 * 用法：
 * ```ts
 * const actorId = requireActor(request, reply);
 * if (!actorId) return;
 * ```
 */
export function requireActor(
  request: FastifyRequest,
  reply: FastifyReply,
  options: ActorResolveOptions = {},
): string | null {
  const result = resolveRequestActor(request, options);
  if (result.ok) return result.actorId;
  void reply.code(result.status).send({
    ok: false,
    code: result.code,
    error: result.message,
  });
  return null;
}

/** 需要真实登录账号的快捷方式（记忆 / 钱包 / 画像等账号级数据）。 */
export function requireAccountActor(request: FastifyRequest, reply: FastifyReply): string | null {
  return requireActor(request, reply, { mode: "account" });
}

/** 身份不足时由 `actorOf` 抛出；全局错误处理会把它转成 JSON 错误响应。 */
export class ActorResolutionError extends Error {
  readonly status: number;
  readonly code: string;
  readonly claimedActorId?: string;

  constructor(result: Extract<ActorResolution, { ok: false }>) {
    super(result.message);
    this.name = "ActorResolutionError";
    this.status = result.status;
    this.code = result.code;
    if (result.claimedActorId) this.claimedActorId = result.claimedActorId;
  }
}

/**
 * 结构性会话键归属校验：`side:<actor>[:<id>]` / `notes:<actor>` 等前缀键里
 * 嵌着 actor，必须属于本次请求者，否则返回 null（调用方按 403 处理）。
 *
 * `sessionId` 从身份来源降级为会话键后，这条是「不能靠它冒充别人」的兜底。
 */
export function sessionIdBelongsTo(sessionId: string, actorId: string): boolean {
  const sid = clean(sessionId);
  if (!sid) return true; // 没带会话键 = 主会话，归属由 actorId 决定
  if (sid === actorId) return true;
  // 渠道隔离键 `<actorId>@<channel>`（登录态 `me@x.com@wechat`，未登录 `inst_x@wechat`）：
  // 去掉末段渠道名后必须等于本人。它同时含 `@`，所以必须在通用分支之前判。
  if (isChannelScopedSessionId(sid)) {
    const cut = sid.lastIndexOf("@");
    return sid.slice(0, cut) === actorId;
  }
  if (!isStructuredSessionId(sid)) {
    // 非结构性键：只允许「不是账号形态」的等价写法（历史上 sessionId 直接
    // 存过 actorId）。账号形态必须严格相等，上面已经判过。
    return !looksLikeAccountId(sid);
  }
  const sep = sid.indexOf(":");
  if (sep < 0) return false;
  const prefix = sid.slice(0, sep);
  // actor 本身可能含 `:`（渠道键 `<actor>@<channel>` 里没有，但自定义 id 可能有），
  // 所以从**最后一个** `:` 之前取 actor 会把 `side:a:b:c` 的 actor 判错；
  // 这里按各前缀自身的形状取：`side:` 后面是 `<actor>` 或 `<actor>:<id>`，
  // actor 形如邮箱时只有一种合法切法，其余按「前缀后整段等于 actor 或其前缀」判。
  const rest = sid.slice(sep + 1);
  if (prefix === "side" || prefix === "notes" || prefix === "incognito") {
    return rest === actorId || rest.startsWith(`${actorId}:`);
  }
  if (prefix === "master" || prefix === "master-delegate") {
    return rest === actorId || rest.startsWith(`${actorId}:`);
  }
  return false;
}

/** 渠道隔离键：末段是无点的渠道名，且前面还有至少一段。 */
function isChannelScopedSessionId(sid: string): boolean {
  const cut = sid.lastIndexOf("@");
  if (cut <= 0) return false;
  const channel = sid.slice(cut + 1);
  return /^[\w-]+$/.test(channel);
}

// 严格归属判定（2026-12-17 引入，2026-12-18 下沉到 security/session-ownership.ts）：
// 路由层此前从这里 import，现统一由该模块提供单一来源；这里保留重导出兼容旧引用。
export {
  SessionOwnershipError,
  ResourceNotFoundError,
  sessionKeyBelongsToActor,
  resolveOwnedSessionKey,
  requireOwnedSessionKey,
} from "../security/session-ownership.js";

export { ANONYMOUS_ACTOR_ID };
