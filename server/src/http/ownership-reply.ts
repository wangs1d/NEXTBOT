/**
 * 归属类错误 → HTTP 响应（账号隔离统一出口，2026-12-18）。
 *
 * service / 存储层做归属校验并抛类型化错误，路由层统一在这里翻译：
 *   - `SessionOwnershipError` → 403 SESSION_FORBIDDEN（自称了别人的会话键）
 *   - `ResourceNotFoundError`  → 404 NOT_FOUND（不存在或不是你的，不泄露存在性）
 * 返回 true 表示已写响应，调用方直接 return；false 表示不是归属错误，继续走原处理。
 */
import type { FastifyReply } from "fastify";

import {
  ResourceNotFoundError,
  SessionOwnershipError,
} from "../security/session-ownership.js";

export function replyOwnershipError(reply: FastifyReply, error: unknown): boolean {
  if (error instanceof SessionOwnershipError) {
    void reply.code(403).send({ ok: false, code: error.code, error: error.message });
    return true;
  }
  if (error instanceof ResourceNotFoundError) {
    void reply.code(404).send({ ok: false, code: error.code, error: `${error.resource} not found` });
    return true;
  }
  return false;
}