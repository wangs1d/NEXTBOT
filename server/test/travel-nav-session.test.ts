import assert from "node:assert/strict";
import { test } from "node:test";
import Fastify from "fastify";

import {
  AmapWebNavProvider,
  getNavigationProvider,
} from "../src/services/navigation/nav-provider.js";
import {
  NavigationSessionError,
  NavigationSessionService,
} from "../src/services/navigation/navigation-session-service.js";
import { registerTravelMapRoutes } from "../src/routes/http/travel-map.js";

const STOPS = [
  { name: "清水寺", lat: 34.994_856, lng: 135.785_041 },
  { name: "八坂神社", lat: 35.003_713, lng: 135.778_247 },
  { name: "祇园, 晚餐", lat: 35.003_9, lng: 135.774_6 },
];

test("amap provider: full leg url with from/to/mode/coordinate/callnative", () => {
  const url = new AmapWebNavProvider().buildLegUrl({
    from: STOPS[0]!,
    to: STOPS[1]!,
    mode: "walking",
  });
  assert.ok(url.startsWith("https://uri.amap.com/navigation?"));
  assert.ok(url.includes("from=135.785041,34.994856"));
  assert.ok(url.includes(`to=135.778247,35.003713,${encodeURIComponent("八坂神社")}`));
  assert.ok(url.includes("mode=walk"));
  assert.ok(url.includes("coordinate=gaode"));
  assert.ok(url.includes("callnative=0"));
  assert.ok(url.includes("src=Nextbot"));
});

test("amap provider: no from when origin unknown, name commas sanitized", () => {
  const url = new AmapWebNavProvider().buildLegUrl({ from: null, to: STOPS[2]! });
  assert.ok(!url.includes("from="));
  // 名称里的逗号必须清掉，否则会破坏 lng,lat,名称 三元组
  assert.ok(!url.includes(encodeURIComponent("祇园,")));
  assert.ok(url.includes(encodeURIComponent("祇园 晚餐")));
});

test("provider registry: unknown id falls back to default amap", () => {
  assert.equal(getNavigationProvider("baidu-x").id, "amap-web");
  assert.equal(getNavigationProvider().id, "amap-web");
  assert.equal(getNavigationProvider("amap-web").id, "amap-web");
});

test("session flow: create → arrive → depart → done, legUrl tracks progress", () => {
  const svc = new NavigationSessionService();
  const s0 = svc.create("plan-1", { stops: STOPS, startIndex: 0, mode: "walking" });
  assert.equal(s0.phase, "going");
  assert.equal(s0.legIndex, 1);
  assert.equal(s0.total, 3);
  // 首段无起点（交给导航源自定位），目标 = 第一站
  assert.ok(s0.legUrl!.includes("to=" + "135.785041"));
  assert.ok(!s0.legUrl!.includes("from="));

  const s1 = svc.arrive("plan-1");
  assert.equal(s1.phase, "stay");
  assert.equal(s1.legUrl, null); // 停留中无导航链接

  const s2 = svc.depart("plan-1");
  assert.equal(s2.phase, "going");
  assert.equal(s2.legIndex, 2);
  // 上一站作起点
  assert.ok(s2.legUrl!.includes("from=135.785041,34.994856"));
  assert.ok(s2.legUrl!.includes(encodeURIComponent("八坂神社")));

  svc.arrive("plan-1");
  const s3 = svc.depart("plan-1");
  assert.equal(s3.legIndex, 3);
  svc.arrive("plan-1");
  const s4 = svc.depart("plan-1"); // 最后一站出发 → done
  assert.equal(s4.phase, "done");
  assert.equal(s4.legUrl, null);
  assert.equal(svc.getActive("plan-1"), null);
});

test("session: skip advances while going; depart before arrive rejected", () => {
  const svc = new NavigationSessionService();
  svc.create("plan-2", { stops: STOPS, startIndex: 0 });
  assert.throws(() => svc.depart("plan-2"), (e: unknown) => {
    assert.ok(e instanceof NavigationSessionError);
    assert.equal(e.status, 409);
    return true;
  });
  const s = svc.skip("plan-2");
  assert.equal(s.legIndex, 2);
  assert.equal(s.phase, "going");

  const s2 = svc.skip("plan-2");
  assert.equal(s2.legIndex, 3);
  const s3 = svc.skip("plan-2");
  assert.equal(s3.phase, "done");
});

test("session: recreate replaces active session; end clears it", () => {
  const svc = new NavigationSessionService();
  svc.create("plan-3", { stops: STOPS, startIndex: 0 });
  const rebuilt = svc.create("plan-3", { stops: STOPS, startIndex: 2 });
  assert.equal(rebuilt.startIdx, 2);
  assert.equal(rebuilt.legIndex, 1);
  assert.equal(rebuilt.total, 1);

  const ended = svc.end("plan-3");
  assert.equal(ended.phase, "done");
  assert.equal(svc.getActive("plan-3"), null);
});

test("session: validation errors", () => {
  const svc = new NavigationSessionService();
  assert.throws(
    () => svc.create("", { stops: STOPS }),
    (e: unknown) => e instanceof NavigationSessionError && e.status === 400,
  );
  assert.throws(
    () => svc.create("plan-4", { stops: [] }),
    (e: unknown) => e instanceof NavigationSessionError && e.status === 400,
  );
  assert.throws(
    () => svc.create("plan-4", { stops: [{ name: "x", lat: 999, lng: 0 }] }),
    (e: unknown) => e instanceof NavigationSessionError && e.status === 400,
  );
  assert.throws(
    () => svc.arrive("plan-missing"),
    (e: unknown) => e instanceof NavigationSessionError && e.status === 404,
  );
});

test("session: startIndex clamped into range", () => {
  const svc = new NavigationSessionService();
  const s = svc.create("plan-5", { stops: STOPS, startIndex: 99 });
  assert.equal(s.startIdx, STOPS.length - 1);
  assert.equal(s.curIdx, STOPS.length - 1);
});

/**
 * 路由级用例的 app：挂周界裁决身份（账号隔离 2026-12-17 后 nav 路由只认本人行程），
 * 行程先经 POST /travel-plans 落到本人名下，再用返回的 id 建导航会话。
 */
const TEST_ACTOR = "nav-test@example.com";
function makeNavApp() {
  const app = Fastify();
  app.addHook("onRequest", async (request) => {
    (request as unknown as { accessIdentity: unknown }).accessIdentity = {
      actorId: TEST_ACTOR,
      source: "token",
      placeholder: false,
    };
  });
  registerTravelMapRoutes(app);
  return app;
}
async function seedPlan(app: ReturnType<typeof Fastify>): Promise<string> {
  const r = await app.inject({ method: "POST", url: "/travel-plans", payload: { days: [] } });
  assert.equal(r.statusCode, 200);
  return (r.json() as { id: string }).id;
}

test("nav routes: create → arrive → restore → depart → end over HTTP", async () => {
  const app = makeNavApp();
  const planId = await seedPlan(app);
  const created = await app.inject({
    method: "POST",
    url: "/travel-map/nav/session",
    payload: { planId, stops: STOPS, startIndex: 0, mode: "walking" },
  });
  assert.equal(created.statusCode, 200);
  const body = created.json();
  assert.equal(body.phase, "going");
  assert.ok(String(body.legUrl).includes("uri.amap.com/navigation"));

  const arrived = await app.inject({
    method: "POST",
    url: "/travel-map/nav/arrive",
    payload: { planId },
  });
  assert.equal(arrived.json().phase, "stay");

  // 页面从高德网页返回重载后按 planId 恢复
  const restored = await app.inject({
    method: "GET",
    url: `/travel-map/nav/session?planId=${planId}`,
  });
  assert.equal(restored.json().session.phase, "stay");

  const departed = await app.inject({
    method: "POST",
    url: "/travel-map/nav/depart",
    payload: { planId },
  });
  assert.equal(departed.json().phase, "going");
  assert.equal(departed.json().legIndex, 2);

  const ended = await app.inject({
    method: "POST",
    url: "/travel-map/nav/end",
    payload: { planId },
  });
  assert.equal(ended.json().phase, "done");
  const gone = await app.inject({
    method: "GET",
    url: `/travel-map/nav/session?planId=${planId}`,
  });
  assert.equal(gone.json().session, null);

  // 账号隔离：别人的 planId 一律 404，哪怕会话确实存在
  const other = Fastify();
  other.addHook("onRequest", async (request) => {
    (request as unknown as { accessIdentity: unknown }).accessIdentity = {
      actorId: "someone-else@example.com",
      source: "token",
      placeholder: false,
    };
  });
  registerTravelMapRoutes(other);
  const foreign = await other.inject({ method: "GET", url: `/travel-map/nav/session?planId=${planId}` });
  assert.equal(foreign.statusCode, 404);
  await other.close();
  await app.close();
});

test("session: persistence roundtrip across service instances (server restart)", () => {
  // 用独立 planId 避免与同目录其它用例/历史残留串扰
  const planId = "plan-persist-rt";
  const writer = new NavigationSessionService();
  writer.create(planId, { stops: STOPS, startIndex: 1, mode: "driving" });
  writer.arrive(planId);

  // 新实例 = 模拟服务重启：从磁盘恢复活跃会话（phase/进度无损）
  const restarted = new NavigationSessionService();
  const restored = restarted.getActive(planId);
  assert.ok(restored);
  assert.equal(restored.phase, "stay");
  assert.equal(restored.curIdx, 1);
  assert.equal(restored.mode, "driving");

  // 清场：end 后落盘同步移除，下次运行不留残留
  restarted.end(planId);
  assert.equal(new NavigationSessionService().getActive(planId), null);
});

test("session: create on a fresh process keeps other persisted sessions", () => {
  // 落盘是全量覆盖写：新进程第一次操作若是 create，必须先读盘，
  // 否则会把别处仍在进行的导航会话一起抹掉（重启后必现「会话凭空消失」）。
  const keep = "plan-persist-keep";
  const writer = new NavigationSessionService();
  writer.create(keep, { stops: STOPS, startIndex: 0 });

  const fresh = new NavigationSessionService();
  fresh.create("plan-persist-fresh", { stops: STOPS, startIndex: 0 });

  const restored = new NavigationSessionService().getActive(keep);
  assert.ok(restored, "新建会话不得抹掉已持久化的其它会话");
  assert.equal(restored.curIdx, 0);

  // 清场
  fresh.end("plan-persist-fresh");
  new NavigationSessionService().end(keep);
});

test("nav routes: auto-arrive is rejected when the fix is far from the current stop", async () => {
  const app = makeNavApp();
  const planId = await seedPlan(app);
  await app.inject({
    method: "POST",
    url: "/travel-map/nav/session",
    payload: { planId, stops: STOPS, startIndex: 1, mode: "driving" },
  });
  // 人还在几公里外（客户端自报「已到达」）：服务端必须拒掉，不能收尾
  const far = await app.inject({
    method: "POST",
    url: "/travel-map/nav/end",
    payload: {
      planId,
      reason: "arrive",
      fix: { lat: 25.063, lng: 104.891, acc: 8, distM: 5, remainingM: 0 },
    },
  });
  assert.equal(far.statusCode, 409);
  assert.equal(far.json().error, "not arrived yet");
  const still = await app.inject({
    method: "GET",
    url: `/travel-map/nav/session?planId=${planId}`,
  });
  assert.equal(still.json().session.phase, "going");   // 误判不能动会话

  // 真的到站（坐标与当前站重合）才放行
  const near = await app.inject({
    method: "POST",
    url: "/travel-map/nav/end",
    payload: {
      planId,
      reason: "arrive",
      fix: { lat: STOPS[1]!.lat, lng: STOPS[1]!.lng, acc: 8, distM: 5, remainingM: 0 },
    },
  });
  assert.equal(near.statusCode, 200);
  assert.equal(near.json().phase, "done");
  await app.close();
});

test("nav routes: unknown action → 404; invalid stops → 400; foreign plan → 404", async () => {
  const app = makeNavApp();
  const planId = await seedPlan(app);
  const bad = await app.inject({
    method: "POST",
    url: "/travel-map/nav/nope",
    payload: { planId },
  });
  assert.equal(bad.statusCode, 404);
  const invalid = await app.inject({
    method: "POST",
    url: "/travel-map/nav/session",
    payload: { planId, stops: [] },
  });
  assert.equal(invalid.statusCode, 400);
  // 不存在的 / 不属于本人的 planId：不是 400（缺参），而是 404（不泄露存在性）
  const foreign = await app.inject({
    method: "POST",
    url: "/travel-map/nav/session",
    payload: { planId: "plan-not-mine", stops: STOPS },
  });
  assert.equal(foreign.statusCode, 404);
  await app.close();
});
