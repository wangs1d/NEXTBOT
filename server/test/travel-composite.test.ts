/**
 * 出行复合工具（travel）+ 专门导航（travel.navigate）契约测试（2026-12-15）。
 *
 * 锁四件事：
 *   1. 两个工具都在统一常驻面（用户要求：必须在手上，不能靠会话中途召回）；
 *   2. 13 个 action 的参数映射逐一对上原 skill（复合工具最大的坑是参数错位）；
 *   3. 缺必填/未知 action 给出「缺什么、可选什么」的可自愈错误，不静默改动作；
 *   4. 导航返回真实结构（路网折线 + WGS 坐标 + 会话 id），卡片坐标只在结构化
 *      字段里、绝不进 items 文本（坐标不进用户可见内容）。
 */
process.env.AMAP_WEB_KEY = "test-amap-key";

import test from "node:test";
import assert from "node:assert/strict";

import { RESIDENT_TOOL_NAMES } from "../src/external-model/tool-exposure-sets.js";
import { createTravelHandler, createTravelNavigateHandler } from "../src/tools/capability-modules/travel/handlers.js";
import { TRAVEL_CHAT_TOOLS, TRAVEL_NAVIGATE_TOOL_NAME, TRAVEL_TOOL_NAME } from "../src/tools/capability-modules/travel/chat-tools.js";
import { buildToolCard } from "../src/services/tool-card-registry.js";
import { isTravelPlanTool } from "../src/services/travel-plan-tool-match.js";
import { gcj02ToWgs84 } from "../src/skills/travel-planning/coord-transform.js";

const ctx = { sessionId: "travel-test" } as never;

type Call = { name: string; input: Record<string, unknown> };

function makeHandler(): { handler: ReturnType<typeof createTravelHandler>; calls: Call[] } {
  const calls: Call[] = [];
  const registry = {
    getSkillManager: () => ({
      execute: async (name: string, input: Record<string, unknown>) => {
        calls.push({ name, input });
        return { ok: true, result: { ok: true, id: "pl_1" } };
      },
    }),
  };
  return { handler: createTravelHandler(registry as never), calls };
}

test("两个出行工具都在统一常驻面", () => {
  const names = new Set(RESIDENT_TOOL_NAMES);
  assert.ok(names.has(TRAVEL_TOOL_NAME), "travel 必须常驻");
  assert.ok(names.has(TRAVEL_NAVIGATE_TOOL_NAME), "travel.navigate 必须常驻");
  for (const tool of TRAVEL_CHAT_TOOLS) {
    assert.equal(tool.type, "function");
    assert.ok(tool.type === "function" && tool.function.name);
  }
});

test("action 参数映射：13 个动作逐个对上原 skill", async () => {
  const { handler, calls } = makeHandler();
  const cases: Array<[string, Record<string, unknown>, string, Record<string, unknown>]> = [
    ["plan", { action: "plan", text: "去成都玩5天", days: 5 }, "travel.plan-itinerary", { input: "去成都玩5天", days: 5 }],
    ["route", { action: "route", to: "重庆" }, "travel.compute-route", { to: "重庆", mode: "auto" }],
    ["route-mode", { action: "route", from: "兴义", to: "重庆", mode: "driving" }, "travel.compute-route", { to: "重庆", from: "兴义", mode: "driving" }],
    ["depart", { action: "depart", to: "机场", date: "2026-12-16 08:00" }, "travel.departure-advice", { to: "机场", arriveBy: "2026-12-16 08:00", mode: "auto" }],
    ["poi", { action: "poi", to: "大理", options: { type: "hotel" } }, "travel.search-poi", { destination: "大理", type: "hotel" }],
    ["destination", { action: "destination", to: "日本" }, "travel.destination-info", { destination: "日本" }],
    ["itinerary", { action: "itinerary", planId: "pl_1" }, "travel.get-itinerary", { planId: "pl_1" }],
    ["edit", { action: "edit", planId: "pl_1", options: { action: "add", day: 2, name: "洱海" } }, "travel.edit-itinerary", { planId: "pl_1", action: "add", day: 2, name: "洱海" }],
    ["approve", { action: "approve", planId: "pl_1" }, "travel.approve-plan", { planId: "pl_1" }],
    ["pickup", { action: "pickup", options: { planId: "pl_1", segmentNo: "2", accepted: false } }, "travel.pickup-answer", { planId: "pl_1", segmentNo: "2", accepted: false }],
    ["ticket", { action: "ticket", text: "MU5107 12月20日", options: { type: "flight", carrier: "东方航空" } }, "travel.parse-ticket", { type: "flight", carrier: "东方航空", rawText: "MU5107 12月20日" }],
    ["tickets", { action: "tickets", options: { limit: 3 } }, "travel.list-tickets", { limit: 3 }],
    ["packing", { action: "packing", to: "大理", days: 4 }, "travel.packing-list", { destination: "大理", days: 4 }],
  ];

  for (const [label, input, skill, expected] of cases) {
    calls.length = 0;
    const r = (await handler(input, ctx)) as Record<string, unknown>;
    assert.equal(r.ok, true, `${label} 应成功: ${JSON.stringify(r)}`);
    assert.equal(calls.length, 1, `${label} 应恰好调用一次 skill`);
    assert.equal(calls[0]!.name, skill, `${label} 应调用 ${skill}`);
    for (const [k, v] of Object.entries(expected)) {
      assert.deepEqual(calls[0]!.input[k], v, `${label} 参数 ${k} 不符`);
    }
    assert.equal(r.action, input.action, `${label} 回执应带 action`);
    assert.equal(r.skill, skill, `${label} 回执应带 skill`);
  }
});

test("复合回执：时长补人类可读 durationText（模型不用自己换算）", async () => {
  const registry = {
    getSkillManager: () => ({
      execute: async () => ({ ok: true, result: { ok: true, distanceKm: 612.3, durationMin: 450 } }),
    }),
  };
  const handler = createTravelHandler(registry as never);
  const r = (await handler({ action: "route", to: "重庆" }, ctx)) as Record<string, unknown>;
  assert.equal(r.distanceKm, 612.3);
  // 原技能只有 durationMin；复合回执必须补出可直接复述的文本
  assert.equal(r.durationText, "7 小时 30 分钟");
  assert.equal(r.action, "route");

  // 技能已自带 durationText 时不覆盖（口径交给技能）
  const registry2 = {
    getSkillManager: () => ({
      execute: async () => ({ ok: true, result: { ok: true, durationText: "约 1 小时 5 分钟" } }),
    }),
  };
  const r2 = (await createTravelHandler(registry2 as never)(
    { action: "depart", to: "机场" },
    ctx,
  )) as Record<string, unknown>;
  assert.equal(r2.durationText, "约 1 小时 5 分钟");
});

test("缺必填/未知 action：给可自愈错误，不调 skill", async () => {
  const { handler, calls } = makeHandler();
  const bad: Array<[Record<string, unknown>, RegExp]> = [
    [{ action: "route" }, /需要 to/],
    [{ action: "plan" }, /需要 text/],
    [{ action: "ticket", options: { type: "flight" } }, /options\.carrier/],
    [{ action: "edit", planId: "p" }, /editAction/],
    [{ action: "teleport" }, /未知 action/],
    [{}, /缺少 action/],
  ];
  for (const [input, pattern] of bad) {
    calls.length = 0;
    const r = (await handler(input, ctx)) as Record<string, unknown>;
    assert.equal(r.ok, false, `${JSON.stringify(input)} 应失败`);
    assert.match(String(r.error), pattern);
    assert.equal(calls.length, 0, `${JSON.stringify(input)} 不应调 skill`);
  }
});

test("导航：真实路网 + WGS 坐标 + 卡片坐标不进正文", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const u = new URL(String(input));
    const body = u.pathname.endsWith("/v3/geocode/geo")
      ? { status: "1", geocodes: [{ location: "106.551556,29.563009" }] }
      : {
          status: "1",
          route: {
            paths: [
              { distance: "612300", duration: "27000", steps: [{ polyline: "106.656,26.583;106.551,29.563" }] },
            ],
          },
        };
    return { ok: true, json: async () => body } as Response;
  }) as typeof fetch;

  try {
    const nav = (await createTravelNavigateHandler()(
      { to: "重庆" },
      {
        sessionId: "nav-test",
        clientLocation: { latitude: 25.0887, longitude: 104.8955, label: "兴义" },
      } as never,
    )) as Record<string, unknown>;

    assert.equal(nav.ok, true);
    assert.equal(nav.action, "navigate");
    assert.equal(nav.distanceKm, 612.3);
    assert.equal(nav.durationMin, 450);
    assert.equal(nav.durationText, "7 小时 30 分钟");
    assert.ok(Array.isArray(nav.routePoints) && (nav.routePoints as unknown[]).length >= 2, "应有真实路网折线");
    assert.match(String(nav.navPlanId), /^nav-[0-9a-f]{12}$/);
    assert.match(String(nav.legUrl), /^https:\/\/uri\.amap\.com\/navigation\?/);

    const card = buildToolCard(TRAVEL_NAVIGATE_TOOL_NAME, nav);
    assert.ok(card, "应生成导航卡");
    assert.equal(card!.cardType, "travel_nav");
    const nav2 = card!.travelNav!;
    assert.equal(nav2.from.latitude, 25.0887);
    assert.ok(nav2.routePoints.length >= 2);
    // 坐标只走结构化字段：items 文本里不能出现经纬度
    const text = card!.items.map((i) => i.text).join("|");
    assert.ok(!/\d{2,3}\.\d{4,}/.test(text), `卡面正文不应出现坐标: ${text}`);
    assert.match(text, /612/);
  } finally {
    globalThis.fetch = real;
  }
});

test("导航：拿不到定位时如实要起点，绝不编造", async () => {
  const real = globalThis.fetch;
  // 目的地能解析、但没有用户定位：必须停在「要起点」，不能用目的地反推/猜起点
  globalThis.fetch = (async () =>
    ({ ok: true, json: async () => ({ status: "1", geocodes: [{ location: "106.551556,29.563009" }] }) }) as Response) as typeof fetch;
  try {
    const nav = (await createTravelNavigateHandler()(
      { to: "重庆" },
      { sessionId: "no-loc" } as never,
    )) as Record<string, unknown>;
    assert.equal(nav.ok, false);
    assert.equal(nav.needOrigin, true);
    assert.match(String(nav.error), /允许定位|从哪出发/);
  } finally {
    globalThis.fetch = real;
  }
});

test("导航目的地：本地同名 POI 就近取（街心花园不落到外省乡镇）", async () => {
  const real = globalThis.fetch;
  const calls: string[] = [];
  const expectedWgs = gcj02ToWgs84(25.089853, 104.898244);
  globalThis.fetch = (async (input: unknown) => {
    const u = new URL(String(input));
    calls.push(u.pathname + "?" + u.searchParams.toString());
    if (u.pathname.endsWith("/v3/geocode/geo")) {
      // 复现事故：高德对纯 POI 名会编码成外省乡镇
      return {
        ok: true,
        json: async () => ({
          status: "1",
          geocodes: [{ location: "104.923709,28.576840", level: "乡镇", formatted_address: "四川省宜宾市长宁县街心花园" }],
        }),
      } as Response;
    }
    if (u.pathname.endsWith("/v3/place/text")) {
      return {
        ok: true,
        json: async () => ({
          status: "1",
          pois: [
            // 近处「街心花园(公交站)」只是前缀匹配；远处「街心花园」完全同名 → 必须选完全同名
            { name: "街心花园(公交站)", location: "104.898142,25.089596", pname: "贵州省", cityname: "黔西南布依族苗族自治州", adname: "兴义市", address: "桔山街道" },
            { name: "街心花园", location: "104.898244,25.089853", pname: "贵州省", cityname: "黔西南布依族苗族自治州", adname: "兴义市", address: "桔山街道" },
          ],
        }),
      } as Response;
    }
    return {
      ok: true,
      json: async () => ({
        status: "1",
        route: { paths: [{ distance: "1200", duration: "240", steps: [{ polyline: "104.898244,25.089853;104.898500,25.089900" }] }] },
      }),
    } as Response;
  }) as typeof fetch;
  try {
    const nav = (await createTravelNavigateHandler()(
      { to: "街心花园" },
      {
        sessionId: "nav-local-poi",
        clientLocation: { latitude: 25.0887, longitude: 104.8955, label: "兴义", city: "兴义" },
      } as never,
    )) as Record<string, unknown>;
    assert.equal(nav.ok, true);
    assert.equal(nav.to, "街心花园");
    assert.match(String(nav.toAddress), /兴义市/);
    assert.ok(!JSON.stringify(nav).includes("宜宾"), "不能落到四川宜宾乡镇");
    const navTo = nav.navTo as { latitude: number; longitude: number };
    assert.ok(Math.abs(navTo.latitude - expectedWgs.latitude) < 1e-5);
    assert.ok(Math.abs(navTo.longitude - expectedWgs.longitude) < 1e-5);
    // POI 搜索必须带定位偏置 + 距离排序（主流地图「同名取最近」的前提）
    const placeCall = calls.find((c) => c.includes("/v3/place/text"));
    assert.ok(placeCall && placeCall.includes("sortrule=distance") && placeCall.includes("location="));
  } finally {
    globalThis.fetch = real;
  }
});

test("导航目的地：城市名走地理编码，不被同城店名抢走", async () => {
  const real = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    const u = new URL(String(input));
    calls.push(u.pathname + "?" + u.searchParams.toString());
    if (u.pathname.endsWith("/v3/geocode/geo")) {
      return {
        ok: true,
        json: async () => ({ status: "1", geocodes: [{ location: "106.551787,29.562680", level: "省", formatted_address: "重庆市" }] }),
      } as Response;
    }
    if (u.pathname.endsWith("/v3/place/text")) {
      // 若误走 POI 搜索，会返回同城「重庆酸辣粉」这类店
      return {
        ok: true,
        json: async () => ({ status: "1", pois: [{ name: "重庆酸辣粉", location: "104.898965,25.088585" }] }),
      } as Response;
    }
    return {
      ok: true,
      json: async () => ({
        status: "1",
        route: { paths: [{ distance: "612300", duration: "27000", steps: [{ polyline: "104.8955,25.0887;106.551787,29.562680" }] }] },
      }),
    } as Response;
  }) as typeof fetch;
  try {
    const nav = (await createTravelNavigateHandler()(
      { to: "重庆" },
      {
        sessionId: "nav-city",
        clientLocation: { latitude: 25.0887, longitude: 104.8955, label: "兴义", city: "兴义" },
      } as never,
    )) as Record<string, unknown>;
    assert.equal(nav.ok, true);
    assert.equal(nav.to, "重庆");
    assert.ok(!calls.some((c) => c.includes("/v3/place/text")), "城市名不应走 POI 搜索");
  } finally {
    globalThis.fetch = real;
  }
});

test("复合工具的 plan 回执被行程链路识别", () => {
  assert.equal(isTravelPlanTool("travel.plan-itinerary", {}), true);
  assert.equal(isTravelPlanTool("travel", { action: "plan" }), true);
  assert.equal(isTravelPlanTool("travel", { action: "route" }), false);
  assert.equal(isTravelPlanTool("travel.navigate", { action: "navigate" }), false);
});
