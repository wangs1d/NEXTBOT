import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";

/**
 * 规划会话路由的飞猪缓存作用域（2026-12-13）。
 *
 * 两层飞猪缓存都只在「有会话作用域」时生效；规划页此前从未建立作用域，缓存整体
 * 旁路——实测一次 13 步的规划会话打了 63 次 CLI，其中 31 次是同参数重复。
 * 这里锁住：规划会话路由都跑在 `plan:<会话 id>` 作用域里，其它路由不受影响。
 */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-session-flyai-scope-"));
process.env.TRAVEL_PLAN_SESSIONS_DIR = tmpDir;

const { bindPlanSessionFlyaiScope, registerTravelPlanSessionRoutes } = await import(
  "../src/skills/travel-planning/travel-plan-session.js"
);
const { currentFlyaiSession } = await import(
  "../src/services/booking/quote/flyai-response-cache.js"
);

/** 处理器里跨过 await 再读作用域——缓存是在层层 await 之后的深处读的。 */
async function scopeAfterAwait(): Promise<unknown> {
  await new Promise((resolve) => setTimeout(resolve, 5));
  return currentFlyaiSession() ?? null;
}

test("带会话 id 的路由：整个处理链都在 plan:<id> 作用域里", async () => {
  const app = Fastify();
  bindPlanSessionFlyaiScope(app);
  app.post<{ Params: { id: string } }>("/travel/plan-session/:id/turn", async () => ({
    scope: await scopeAfterAwait(),
  }));
  app.post<{ Params: { id: string } }>("/travel/plan-session/:id/generate", async () => ({
    scope: await scopeAfterAwait(),
  }));

  const turn = await app.inject({ method: "POST", url: "/travel/plan-session/ps-abc/turn", payload: {} });
  assert.equal(turn.statusCode, 200);
  assert.equal(turn.json().scope, "plan:ps-abc");

  const gen = await app.inject({ method: "POST", url: "/travel/plan-session/ps-xyz/generate", payload: {} });
  assert.equal(gen.json().scope, "plan:ps-xyz");
  assert.equal(currentFlyaiSession(), undefined, "请求结束后不残留作用域");
  await app.close();
});

test("发起会话（还没有 id）：用只属于本请求的临时作用域", async () => {
  const app = Fastify();
  bindPlanSessionFlyaiScope(app);
  app.post("/travel/plan-session", async () => ({ scope: await scopeAfterAwait() }));

  const a = await app.inject({ method: "POST", url: "/travel/plan-session", payload: {} });
  const b = await app.inject({ method: "POST", url: "/travel/plan-session", payload: {} });
  const scopeA = String(a.json().scope);
  const scopeB = String(b.json().scope);
  assert.ok(scopeA.startsWith("plan:new:"), scopeA);
  assert.ok(scopeB.startsWith("plan:new:"), scopeB);
  assert.notEqual(scopeA, scopeB, "两次发起是两次独立对话，不能共用缓存");
  await app.close();
});

test("作用域外的路由保持原样：非规划路由、_meta、绑定之前注册的路由都不包", async () => {
  const app = Fastify();
  app.get("/travel/plan-session/registered-before-bind", async () => ({
    scope: await scopeAfterAwait(),
  }));
  bindPlanSessionFlyaiScope(app);
  app.get("/travel/plan-session/_meta", async () => ({ scope: await scopeAfterAwait() }));
  app.get("/travel/plans", async () => ({ scope: await scopeAfterAwait() }));

  for (const url of ["/travel/plan-session/registered-before-bind", "/travel/plan-session/_meta", "/travel/plans"]) {
    const res = await app.inject({ method: "GET", url });
    assert.equal(res.statusCode, 200, url);
    assert.equal(res.json().scope, null, `${url} 不该被包进作用域`);
  }
  await app.close();
});

test("包装不改变处理器契约：this / request / reply / 状态码照旧", async () => {
  const app = Fastify();
  bindPlanSessionFlyaiScope(app);
  app.get<{ Params: { id: string } }>("/travel/plan-session/:id", async function (request, reply) {
    assert.equal(this, app, "this 仍是 FastifyInstance");
    assert.equal(typeof request.log?.info, "function", "request 原样传入");
    reply.code(201).header("x-probe", "1");
    return { id: request.params.id, scope: await scopeAfterAwait() };
  });

  const res = await app.inject({ method: "GET", url: "/travel/plan-session/ps-1" });
  assert.equal(res.statusCode, 201);
  assert.equal(res.headers["x-probe"], "1");
  assert.deepEqual(res.json(), { id: "ps-1", scope: "plan:ps-1" });
  await app.close();
});

test("注册规划会话路由域时确实装上了作用域（之后注册的规划路由都在作用域内）", async () => {
  const app = Fastify();
  registerTravelPlanSessionRoutes(app, {});
  // 探针路由必须在第一次 inject 之前注册（Fastify 启动后不再接受新路由）
  app.get("/travel/plan-session/registered-after-domain", async () => ({
    scope: await scopeAfterAwait(),
  }));
  app.get("/health-probe", async () => ({ scope: await scopeAfterAwait() }));

  const res = await app.inject({ method: "GET", url: "/travel/plan-session/registered-after-domain" });
  assert.equal(res.statusCode, 200);
  assert.equal(typeof res.json().scope, "string");
  assert.ok(String(res.json().scope).startsWith("plan:"), String(res.json().scope));

  // 顺手确认作用域没波及别的域
  const other = await app.inject({ method: "GET", url: "/health-probe" });
  assert.equal(other.statusCode, 200);
  assert.equal(other.json().scope, null);
  await app.close();
});
