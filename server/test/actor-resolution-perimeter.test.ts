/**
 * 端到端周界测试（2026-12-12「actorId 从身份解析」）：
 *
 * 真起一个挂了周界 hook（`registerAccessAuthHook`）的 Fastify 实例，挂上已迁移
 * 的路由，然后验证：
 *   · 无 token + `?actorId=victim@…` → 403/401，且**数据没被读到**；
 *   · 有 token + `?actorId=victim@…` → 200，但拿到的是 token 主体的数据；
 *   · 未登录设备（inst_）按 device 档放行，拿不到账号数据；
 *   · 公开面外的一切仍然要凭证。
 *
 * 这是「这条路由自己不再信 query」的证据——之前的安全依赖 hook 改写 query，
 * 现在即使 hook 被绕过语义，路由自身也只认裁决结果。
 */
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TMP = mkdtempSync(join(tmpdir(), "actor-e2e-"));
process.env.NEXTBOT_DATA_DIR = TMP;
process.env.ACCESS_TOKENS_FILE = join(TMP, "access-tokens.json");

import Fastify, { type FastifyInstance } from "fastify";

import { AccessAuthService } from "../src/services/access-auth-service.js";
import {
  isPublicAccessPath,
  registerAccessAuthHook,
} from "../src/routes/http/auth.js";
import { ActorResolutionError, requireActor } from "../src/http/request-actor.js";

const OWNER = "me@example.com";
const VICTIM = "victim@other.com";

/**
 * 摸清「谁是本次请求者」的最小路由组：与真实路由同一种写法
 * （`requireActor(request, reply)`），便于端到端验证 hook + 路由的组合行为。
 */
function makeApp(): { app: FastifyInstance; accessAuthService: AccessAuthService } {
  const accessAuthService = new AccessAuthService();
  const app = Fastify();
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ActorResolutionError) {
      return reply.code(error.status).send({ ok: false, code: error.code, error: error.message });
    }
    throw error;
  });
  registerAccessAuthHook(app, accessAuthService);

  // 模拟「已迁移」的业务路由：只认 requireActor 的结果。
  app.get("/gallery-wall/layout", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    return { ok: true, actorId };
  });
  app.get("/api/memory/items", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "account" });
    if (!actorId) return;
    return { ok: true, actorId };
  });
  app.post("/api/side-chats", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    return { ok: true, actorId, body: request.body };
  });

  return { app, accessAuthService };
}

async function bindToken(accessAuthService: AccessAuthService, userId = OWNER): Promise<string> {
  const code = accessAuthService.issueBindingCode(userId);
  const { token } = await accessAuthService.consumeBindingCode(code, `device-${Date.now()}`);
  return token;
}

test("无 token 传 ?actorId=别人邮箱：拒绝，且动作没有执行", async () => {
  delete process.env.ACCESS_AUTH_REQUIRED;
  const { app } = makeApp();
  try {
    for (const url of [
      `/gallery-wall/layout?actorId=${VICTIM}`,
      `/api/memory/items?actorId=${VICTIM}`,
      `/api/memory/items?userId=${VICTIM}`,
      `/api/memory/items?sessionId=${VICTIM}`,
    ]) {
      const res = await app.inject({ method: "GET", url });
      assert.ok(res.statusCode === 401 || res.statusCode === 403, `${url} 必须被拒，实际 ${res.statusCode}`);
      assert.equal(res.json().ok, false);
    }
  } finally {
    await app.close();
  }
});

test("无 token 在 body 里塞别人 actorId：同样拒绝", async () => {
  delete process.env.ACCESS_AUTH_REQUIRED;
  const { app } = makeApp();
  try {
    const res = await app.inject({
      method: "POST",
      url: "/api/side-chats",
      payload: { actorId: VICTIM, title: "别人的旁聊" },
    });
    assert.ok(res.statusCode === 401 || res.statusCode === 403);
  } finally {
    await app.close();
  }
});

test("有 token 传 ?actorId=别人邮箱：以 token 为准，读到的是自己的数据", async () => {
  delete process.env.ACCESS_AUTH_REQUIRED;
  const { app, accessAuthService } = makeApp();
  try {
    const token = await bindToken(accessAuthService);
    const res = await app.inject({
      method: "GET",
      url: `/gallery-wall/layout?actorId=${VICTIM}&userId=${VICTIM}`,
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().actorId, OWNER, "归属恒为 token 主体");
  } finally {
    await app.close();
  }
});

test("会话级接口（device 档）：未登录设备放行，但账号级接口要求登录", async () => {
  delete process.env.ACCESS_AUTH_REQUIRED;
  const { app } = makeApp();
  try {
    const guest = "inst_9f8e7d6c5b4a3210";
    const deviceOk = await app.inject({
      method: "GET",
      url: "/gallery-wall/layout",
      headers: { "x-nb-actor": guest },
    });
    assert.equal(deviceOk.statusCode, 200, "未登录设备是合法身份");
    assert.equal(deviceOk.json().actorId, guest);

    const accountOnly = await app.inject({
      method: "GET",
      url: "/api/memory/items",
      headers: { "x-nb-actor": guest },
    });
    assert.equal(accountOnly.statusCode, 401, "记忆是账号级数据，设备身份不够");
    assert.equal(accountOnly.json().code, "ACCOUNT_REQUIRED");
  } finally {
    await app.close();
  }
});

test("占位身份不能拿来挂数据（不给共享桶）", async () => {
  delete process.env.ACCESS_AUTH_REQUIRED;
  const { app } = makeApp();
  try {
    for (const placeholder of ["session-mvp-001", "default_user"]) {
      const res = await app.inject({
        method: "GET",
        url: "/gallery-wall/layout",
        headers: { "x-nb-actor": placeholder },
      });
      assert.ok(res.statusCode === 401 || res.statusCode === 403, `${placeholder} 必须被拒`);
    }
  } finally {
    await app.close();
  }
});

test("公开面判定没有因为本次改造变宽（越权面不扩大）", () => {
  for (const path of ["/api/memory/items", "/api/side-chats", "/gallery-wall/layout", "/api/proactivity/goals/view"]) {
    assert.equal(isPublicAccessPath(path), false, `${path} 不该是公开面`);
  }
});

after(() => {
  rmSync(TMP, { recursive: true, force: true });
});
