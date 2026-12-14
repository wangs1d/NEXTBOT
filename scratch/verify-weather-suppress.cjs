const { weatherScene } = require("/opt/nextbot/server/dist/render/scenes/weather.scene.js");
function test(name, effects, expectNull) {
  const ctx = { effects };
  const m = weatherScene.detect(ctx);
  const ok = expectNull ? m === null : m !== null;
  console.log((ok ? "PASS" : "FAIL") + " | " + name + " => " + (m === null ? "null(不出卡)" : "出卡"));
  return ok;
}
let all = true;
all = test("ai-search规划轮 + 成都天气回执 → 不出天气卡", [
  { tool: "travel.plan-itinerary", status: "ok", result: { source: "flyai-ai-search", markdown: "# 成都三日游..." } },
  { tool: "weather.get_local", status: "ok", result: { locationLabel: "成都市 · 四川省", weatherText: "晴", tempC: 12 } },
], true) && all;
all = test("老路由规划轮(带destination) + 目的地当天天气 → 仍剔除", [
  { tool: "travel.plan-itinerary", status: "ok", result: { destination: "成都", days: [] } },
  { tool: "weather.get_local", status: "ok", result: { locationLabel: "成都市" } },
], true) && all;
all = test("用户单独问天气 → 照常出卡", [
  { tool: "weather.get_local", status: "ok", result: { locationLabel: "成都市", weatherText: "晴" } },
], false) && all;
console.log(all ? "ALL PASS" : "SOME FAIL");
