/**
 * 测试身份注入（2026-12-12「actorId 从身份解析」配套）。
 *
 * 改造后路由只认周界 hook 写入的 `request.accessIdentity`，不再读 query/body
 * 里的 actorId。既有单测常常直接注册一条路由、不挂周界——它们需要显式说明
 * 「这条请求的身份是谁」，而不是靠 ?actorId= 冒充。
 *
 * 用法：
 * ```ts
 * const app = Fastify();
 * registerSideChatRoutes(app);
 * installTestIdentity(app, "reuse-actor-1");   // 此后所有请求的裁决身份都是它
 * // 需要账号级身份（token 档）时：
 * installTestIdentity(app, "me@example.com", "token");
 * ```
 *
 * **只用于测试**：它等价于「周界 hook 已经裁决过」。生产里身份只能来自
 * token / inst_ 设备标识，绝不能由客户端自报。
 */
import type { FastifyInstance } from "fastify";

import type { HttpIdentitySource } from "../src/http/http-identity.js";

/**
 * 给已注册的 app 装上「已裁决身份」的 onRequest hook。
 *
 * 传 `getter` 可以在同一个 app 上按请求切换身份（验证跨账号隔离时用），
 * 传字符串则所有请求用同一个身份。
 */
export function installTestIdentity(
  app: FastifyInstance,
  actorId: string,
  source?: HttpIdentitySource,
): void;
export function installTestIdentity(
  app: FastifyInstance,
  getter: () => string | null,
  source?: HttpIdentitySource,
): void;
export function installTestIdentity(
  app: FastifyInstance,
  actor: string | (() => string | null),
  source: HttpIdentitySource = "guest",
): void {
  app.addHook("onRequest", async (request) => {
    const actorId = typeof actor === "function" ? actor() : actor;
    // null = 本次请求没有身份（模拟未登录 / 凭据缺失）
    if (!actorId) return;
    request.accessIdentity = {
      actorId,
      source,
      placeholder: false,
    };
  });
}
