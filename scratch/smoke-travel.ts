/**
 * 临时 smoke：travel 复合工具 13 个 action 的参数映射 + 导航实现（stub 高德）。
 */
process.env.AMAP_WEB_KEY = process.env.AMAP_WEB_KEY || "test-key";

const { createTravelHandler, buildNavigationResult } = await import(
  "../server/src/tools/capability-modules/travel/handlers.js"
);

const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
const fakeRegistry = {
  getSkillManager: () => ({
    execute: async (name: string, input: Record<string, unknown>) => {
      calls.push({ name, input });
      return { ok: true, result: { ok: true, fromSkill: name } };
    },
  }),
};

const handler = createTravelHandler(fakeRegistry as never);
const ctx = {} as never;

const CASES: Array<[string, Record<string, unknown>]> = [
  ["plan", { action: "plan", text: "去成都玩5天喜欢美食", days: 5 }],
  ["route", { action: "route", to: "重庆" }],
  ["route-from", { action: "route", from: "兴义", to: "重庆", mode: "driving" }],
  ["depart", { action: "depart", to: "机场", date: "2026-12-16 08:00" }],
  ["poi", { action: "poi", to: "大理", options: { type: "attraction" } }],
  ["destination", { action: "destination", to: "日本" }],
  ["itinerary", { action: "itinerary", planId: "pl_1", options: { day: 2 } }],
  ["edit", { action: "edit", planId: "pl_1", options: { action: "add", day: 2, name: "洱海" } }],
  ["approve", { action: "approve", planId: "pl_1" }],
  ["pickup", { action: "pickup", options: { planId: "pl_1", segmentNo: "2", accepted: true } }],
  ["ticket", { action: "ticket", text: "MU5107 12月20日 首都机场T2 08:00", options: { type: "flight", carrier: "东方航空" } }],
  ["tickets", { action: "tickets", options: { limit: 3 } }],
  ["packing", { action: "packing", to: "大理", days: 4 }],
  ["bad-action", { action: "teleport", to: "x" }],
  ["missing-to", { action: "route" }],
];

for (const [label, input] of CASES) {
  const r = (await handler(input, ctx)) as Record<string, unknown>;
  console.log(`\n[${label}] ok=${r.ok} action=${r.action ?? "-"}`);
  if (r.error) console.log(`  error: ${String(r.error).slice(0, 120)}`);
  const call = calls[calls.length - 1];
  if (r.ok && call && r.skill) console.log(`  → ${call.name} ${JSON.stringify(call.input)}`);
}

// ── 导航（stub 高德：地理编码 + 驾车折线）──
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: unknown) => {
  const url = new URL(String(input));
  const body = url.pathname.endsWith("/v3/geocode/geo")
    ? { status: "1", geocodes: [{ location: "106.551556,29.563009" }] }
    : {
        status: "1",
        route: {
          paths: [
            {
              distance: "612300",
              duration: "27000",
              steps: [{ polyline: "106.656,26.583;106.551,29.563" }],
            },
          ],
        },
      };
  return { ok: true, json: async () => body } as Response;
}) as typeof fetch;

try {
  const nav = await buildNavigationResult(
    { to: "重庆" },
    {
      sessionId: "smoke",
      clientLocation: { latitude: 25.0887, longitude: 104.8955, label: "贵州省 · 黔西南州" },
    } as never,
  );
  console.log("\n[navigate]");
  console.log(JSON.stringify({ ...nav, routePoints: (nav.routePoints as unknown[])?.length }, null, 1));

  const navFail = await buildNavigationResult({ to: "重庆" }, { sessionId: "smoke" } as never);
  console.log("\n[navigate 无定位]", JSON.stringify({ ok: navFail.ok, needOrigin: navFail.needOrigin }));

  const toolNav = await (await import("../server/src/tools/capability-modules/travel/handlers.js"))
    .createTravelNavigateHandler()({ to: "重庆" }, {
      sessionId: "smoke",
      clientLocation: { latitude: 25.0887, longitude: 104.8955, label: "兴义" },
    } as never);
  console.log("\n[travel.navigate]", JSON.stringify({ ok: toolNav.ok, action: toolNav.action, from: toolNav.from }));
} finally {
  globalThis.fetch = realFetch;
}
