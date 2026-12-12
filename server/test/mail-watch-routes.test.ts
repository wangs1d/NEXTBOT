/**
 * 邮箱盯梢 HTTP 面身份绑定单测（多租户云端）。
 * 锁三件事：① 状态与授权码都按请求者自己那份走，无身份的请求一律拒；
 * ② 一个人提交授权码不会动到别人的邮箱连接；
 * ③ pipeline 为 null（主动管道没装）时这两个路由照在——设置页接邮箱不该被它联动掉。
 *
 * 身份（2026-12-12）：路由不再读 `?userId=`，改为从请求裁决结果取名。
 * 这里用 `installTestIdentity` 显式声明身份；「没有身份」= 不装 hook。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Fastify from "fastify";
import test from "node:test";

// 数据根钉到临时目录：加密凭据仓与 accounts.json 都挂在数据根下面
process.env.NEXTBOT_DATA_DIR = mkdtempSync(join(tmpdir(), "mailwatch-routes-"));

const { MailWatchRegistry } = await import("../src/services/mail-watch-registry.js");
const { registerProactivityPipelineRoutes } = await import("../src/routes/http/proactivity.js");
const { installTestIdentity } = await import("./support/test-identity.js");

function tmpStateDir(): string {
  return mkdtempSync(join(tmpdir(), "mailwatch-routes-state-"));
}

function makeApp(registry: MailWatchRegistry, actorId: string | null = "me@qq.com") {
  const app = Fastify();
  registerProactivityPipelineRoutes(app, {
    pipeline: null,
    fabric: {
      sensorHealth: () => ({}),
      arbiterPreview: () => ({}),
      goalStats: () => ({}),
      selftest: async () => ({}),
      mailWatchStatus: (actorId: string) => registry.statusFor(actorId),
      mailWatchApplyPass: (input) => registry.saveAccount(input),
    },
  });
  if (actorId) installTestIdentity(app, actorId, "token");
  return app;
}

test("GET /api/mail-watch/status：只回请求者自己那份", async () => {
  const registry = new MailWatchRegistry({ stateDir: tmpStateDir(), env: { MAIL_WATCH_ENABLED: "1" } });
  const app = makeApp(registry, "me@qq.com");
  try {
    const res = await app.inject({ method: "GET", url: "/api/mail-watch/status" });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.ok, true);
    assert.equal(body.actorId, "me@qq.com", "查询按请求主体归属");
    assert.equal(body.status.configured, false);
    assert.match(body.status.reason, /还没绑定邮箱/);
  } finally {
    await app.close();
  }
});

test("GET /api/mail-watch/status：自报 userId 冒充不了别人", async () => {
  const registry = new MailWatchRegistry({ stateDir: tmpStateDir(), env: { MAIL_WATCH_ENABLED: "1" } });
  const app = makeApp(registry, "me@qq.com");
  try {
    const res = await app.inject({
      method: "GET",
      url: "/api/mail-watch/status?userId=other@qq.com&actorId=other@qq.com",
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().actorId, "me@qq.com", "归属恒为裁决身份");
  } finally {
    await app.close();
  }
});

test("GET /api/mail-watch/status：不带身份拒答（不接受无身份查询）", async () => {
  const app = makeApp(new MailWatchRegistry({ stateDir: tmpStateDir(), env: { MAIL_WATCH_ENABLED: "1" } }), null);
  try {
    const res = await app.inject({ method: "GET", url: "/api/mail-watch/status" });
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().ok, false);
    assert.equal(res.json().code, "IDENTITY_REQUIRED");
  } finally {
    await app.close();
  }
});

test("POST /api/mail-watch/pass：绑到提交者名下，即刻起盯；别人的账号不受影响", async () => {
  const registry = new MailWatchRegistry({
    stateDir: tmpStateDir(),
    env: { MAIL_WATCH_ENABLED: "1", MODEL_KEY_SECRET: "unit-test-master-secret" },
  });
  registry.attachAutoAccounts([
    { actorId: "other@qq.com", email: "other@qq.com", imapHost: "imap.qq.com", imapPort: 993 },
  ]);
  const app = makeApp(registry, "me@qq.com");
  try {
    const res = await app.inject({
      method: "POST",
      url: "/api/mail-watch/pass",
      payload: { pass: "my-auth-code" },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.actorId, "me@qq.com");
    assert.equal(body.ok, true);
    assert.equal(body.persisted, true, "主密钥齐备 → 加密落盘");
    assert.equal(body.status.configured, true);
    assert.equal(body.status.user, "me@qq.com");
    assert.equal(JSON.stringify(body).includes("my-auth-code"), false, "响应不回显授权码");

    assert.equal(
      registry.statusFor("other@qq.com").user,
      "other@qq.com",
      "别人那份账号还在，只是地址/凭据都不动",
    );
    assert.equal(registry.statusFor("other@qq.com").configured, false, "没有因为这次提交被点亮");
    assert.deepEqual(
      registry.list().map((a) => [a.actorId, a.source, a.hasPass]).sort(),
      [
        ["me@qq.com", "user", true],
        ["other@qq.com", "auto", false],
      ],
    );
  } finally {
    await app.close();
  }
});

test("POST /api/mail-watch/pass：云端形态不带身份 → 401，不落任何账号", async () => {
  const registry = new MailWatchRegistry({ stateDir: tmpStateDir(), env: { MAIL_WATCH_ENABLED: "1" } });
  const app = makeApp(registry, null);
  try {
    const res = await app.inject({ method: "POST", url: "/api/mail-watch/pass", payload: { pass: "code" } });
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().code, "IDENTITY_REQUIRED");
    assert.equal(registry.list().length, 0, "无身份不落任何账号");

    // 自报邮箱也不算身份：仍然 401
    const forged = await app.inject({
      method: "POST",
      url: "/api/mail-watch/pass?userId=me@qq.com",
      payload: { pass: "code", actorId: "me@qq.com", userId: "me@qq.com" },
    });
    assert.equal(forged.statusCode, 401);
    assert.equal(registry.list().length, 0);

    // 有空授权码时仍是 400（身份齐全后才会走到这道校验）
    const noPass = await app.inject({ method: "POST", url: "/api/mail-watch/pass", payload: { pass: "code" } });
    assert.equal(noPass.statusCode, 401, "无身份优先于参数校验");
  } finally {
    await app.close();
    rmSync(process.env.NEXTBOT_DATA_DIR!, { recursive: true, force: true });
  }
});
