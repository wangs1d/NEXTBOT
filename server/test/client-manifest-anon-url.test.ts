// 2026-12-15 安装包出口收口：清单接口只向已登录账号下发下载地址。
// 背景：清单接口是公开面，脚本一条 curl 就能换到 CDN 签名直链，URL 鉴权形同虚设。
// 期望：匿名 / 仅设备标识 → 版本号照给、下载地址与补丁表为空；
//      带有效 token → 完整清单（含下载地址）。MANIFEST_ANON_URL=1 可整体关闭。
import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify, { type FastifyInstance } from "fastify";

import { AccessAuthService } from "../src/services/access-auth-service.js";
import { registerAccessAuthHook } from "../src/routes/http/auth.js";
import { registerClientManifestRoutes } from "../src/routes/http/client-manifest.js";

const OWNER = "me@example.com";

function makeApp(): { app: FastifyInstance; accessAuthService: AccessAuthService } {
  const accessAuthService = new AccessAuthService();
  const app = Fastify();
  registerAccessAuthHook(app, accessAuthService);
  registerClientManifestRoutes(app);
  return { app, accessAuthService };
}

test("匿名请求的清单不带下载地址；有效 token 的清单带地址", async () => {
  delete process.env.MANIFEST_ANON_URL;
  const { app, accessAuthService } = makeApp();
  try {
    const anonymous = await app.inject({ method: "GET", url: "/api/client/manifest" });
    assert.equal(anonymous.statusCode, 200);
    const anonBody = anonymous.json();
    assert.equal(anonBody.ok, true);
    assert.equal(typeof anonBody.latest, "string");
    assert.equal(anonBody.url, "");
    assert.equal(anonBody.blockmap, null);
    assert.equal("patches" in anonBody, false, "旧补丁表字段已下线");

    const guest = await app.inject({
      method: "GET",
      url: "/api/client/manifest",
      headers: { "x-nb-actor": "inst_device_without_account" },
    });
    assert.equal(guest.statusCode, 200);
    assert.equal(guest.json().url, "");

    const code = accessAuthService.issueBindingCode(OWNER);
    const { token } = await accessAuthService.consumeBindingCode(code, "device-1");
    const loggedIn = await app.inject({
      method: "GET",
      url: "/api/client/manifest",
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(loggedIn.statusCode, 200);
    assert.notEqual(loggedIn.json().url, "", "已登录账号必须拿到下载地址");

    process.env.MANIFEST_ANON_URL = "1";
    const optedOut = await app.inject({ method: "GET", url: "/api/client/manifest" });
    assert.notEqual(optedOut.json().url, "", "逃生开关打开时匿名也下发地址");
  } finally {
    delete process.env.MANIFEST_ANON_URL;
    await app.close();
  }
});
