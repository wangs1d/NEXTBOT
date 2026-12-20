/**
 * 公开面 + 有效 token 的身份裁决回归闸（2026-12-19）。
 *
 * 背景：周界 hook 的公开面分支此前只写 request.accessUserId（manifest 用），
 * 不写 request.accessIdentity。路由内 resolveRequestActor 只认 accessIdentity，
 * 导致公开面白名单里的路由（/api/proactivity/phone-presence 等）即使前台带了
 * 有效 Bearer token，也被判成「无身份」，只能退化到 push token 分支。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

const TMP = mkdtempSync(join(tmpdir(), "public-path-identity-"));
process.env.NEXTBOT_DATA_DIR = TMP;
process.env.ACCESS_TOKENS_FILE = join(TMP, "access-tokens.json");
process.env.ACCESS_AUTH_REQUIRED = "1";

import Fastify, { type FastifyInstance } from "fastify";

import { AccessAuthService } from "../src/services/access-auth-service.js";
import { registerAccessAuthHook } from "../src/routes/http/auth.js";
import { resolveRequestActor } from "../src/http/request-actor.js";

const OWNER = "fish@example.com";

function makePublicDeviceRouteApp(): { app: FastifyInstance; auth: AccessAuthService } {
  const accessAuthService = new AccessAuthService();
  const app = Fastify();
  registerAccessAuthHook(app, accessAuthService);
  app.post("/api/proactivity/phone-presence", async (request) => {
    const resolved = resolveRequestActor(request, { mode: "device" });
    return {
      ok: resolved.ok,
      actorId: resolved.ok ? resolved.actorId : null,
      source: resolved.ok ? resolved.source : null,
      accessUserId: (request as unknown as { accessUserId?: string }).accessUserId ?? null,
    };
  });
  return { app, auth: accessAuthService };
}

async function bindToken(accessAuthService: AccessAuthService): Promise<string> {
  const code = accessAuthService.issueBindingCode(OWNER);
  const { token } = await accessAuthService.consumeBindingCode(code, "device-1");
  return token;
}

after(() => {
  try {
    rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

test("公开面带有效 Bearer token：resolveRequestActor 能拿到裁决身份", async () => {
  const { app, auth } = makePublicDeviceRouteApp();
  try {
    const token = await bindToken(auth);
    const res = await app.inject({
      method: "POST",
      url: "/api/proactivity/phone-presence",
      headers: { authorization: `Bearer ${token}` },
      payload: { actorId: OWNER, state: { screenOn: true } },
    });
    assert.equal(res.statusCode, 200, "公开面不拒绝任何请求");
    const body = res.json();
    assert.equal(body.ok, true, "带有效 token 的公开面请求必须拿到裁决身份");
    assert.equal(body.actorId, OWNER);
    assert.equal(body.source, "token");
    assert.equal(body.accessUserId, OWNER, "accessUserId 兼容字段继续保留（manifest 依赖）");
  } finally {
    await app.close();
  }
});

test("公开面不带 token / 带无效 token：拿不到裁决身份（回落 push token 分支），但不被周界拒", async () => {
  const { app } = makePublicDeviceRouteApp();
  try {
    const bare = await app.inject({
      method: "POST",
      url: "/api/proactivity/phone-presence",
      payload: { actorId: OWNER },
    });
    assert.equal(bare.statusCode, 200);
    assert.equal(bare.json().ok, false);

    const bad = await app.inject({
      method: "POST",
      url: "/api/proactivity/phone-presence",
      headers: { authorization: "Bearer not-a-real-token" },
      payload: { actorId: OWNER },
    });
    assert.equal(bad.statusCode, 200, "公开面对无效 token 保持原行为：不拒绝");
    assert.equal(bad.json().ok, false);
    assert.equal(bad.json().accessUserId, null);
  } finally {
    await app.close();
  }
});

test("非公开面路由：带有效 token 同样能拿到裁决身份（回归不变）", async () => {
  const accessAuthService = new AccessAuthService();
  const app = Fastify();
  registerAccessAuthHook(app, accessAuthService);
  app.post("/api/private-echo", async (request) => {
    const resolved = resolveRequestActor(request, { mode: "device" });
    return { ok: resolved.ok, actorId: resolved.ok ? resolved.actorId : null };
  });
  try {
    const token = await bindToken(accessAuthService);
    const res = await app.inject({
      method: "POST",
      url: "/api/private-echo",
      headers: { authorization: `Bearer ${token}` },
      payload: {},
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().ok, true);
    assert.equal(res.json().actorId, OWNER);
  } finally {
    await app.close();
  }
});