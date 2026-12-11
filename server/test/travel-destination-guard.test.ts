/**
 * 目的地串味回归（2026-10-24 真机实测）。
 *
 * 事故形态：用户说「帮我规划三亚3天…从成都出发坐高铁还是飞机你帮我比一下」，
 * 模型把**出发地**成都填进了 travel.plan-itinerary 的 destination，于是整份行程
 * 按成都排站（宽窄巷子/都江堰/川西竹海），用户点名的蜈支洲岛、西岛只在候选池里
 * 挂了个名，一天都没进去。
 *
 * 两层防线各自的可测契约：
 *   1. 确定性嗅探：原话里「从X出发 / X到Y」的 X 是出发地，不是目的地；
 *   2. 技能入口：模型参数与原话字面证据冲突时，以原话为准。
 */
import test from "node:test";
import assert from "node:assert/strict";

const { composeTravelPlanRequest } = await import("../src/agent/realtime-search-query.js");
const { createTravelPlanningBuiltinSkills } = await import(
  "../src/skills/travel-planning/travel-planning-skills.js"
);

const INCIDENT_TEXT =
  "帮我规划三亚3天，想住海边，必须去蜈支洲岛和西岛，从成都出发坐高铁还是飞机你帮我比一下，另外哪些景点需要提前预约也告诉我";

// ── 1. 确定性嗅探 ────────────────────────────────────────────

test("嗅探：出发地不抢目的地（三亚/成都同句事故原话）", () => {
  const r = composeTravelPlanRequest(INCIDENT_TEXT);
  assert.equal(r.destination, "三亚");
  assert.equal(r.days, 3);
});

test("嗅探：从X出发去Y / X到Y 都取 Y", () => {
  assert.equal(composeTravelPlanRequest("从成都出发去三亚3天").destination, "三亚");
  assert.equal(composeTravelPlanRequest("成都到三亚4天").destination, "三亚");
  assert.equal(composeTravelPlanRequest("我在上海想去杭州2天").destination, "杭州");
});

test("嗅探：意愿动词不粘进地名（旧实现抽出「上海想」这类脏词）", () => {
  const dest = composeTravelPlanRequest("我想去大理玩3天").destination;
  assert.equal(dest, "大理");
  assert.ok(!/想|从|在/.test(dest ?? ""), `目的地不该带连接词，实际 ${dest}`);
});

test("嗅探：只有一个候选且形似出发地时仍返回它（宁可次优，不能没有）", () => {
  assert.equal(composeTravelPlanRequest("去成都玩5天，喜欢美食和古迹").destination, "成都");
  assert.equal(composeTravelPlanRequest("从成都出发").destination, "成都");
});

// ── 2. 技能入口：destination 直接透传 agent 参数 ──────────────
// 2026-12-11 agent-first：「技能入口目的地守卫」（用嗅探覆盖模型 destination）退役。
// 内容→结构化由编排器承接，技能层不再做二次内容理解/改写；正确性由编排器 prompt
// 规则 0（本轮原话最高权威）保证。

type PlanningRequest = { input?: string; destination?: string; days?: number };

function planHandler() {
  const captured: PlanningRequest[] = [];
  const skills = createTravelPlanningBuiltinSkills({
    travelPlanningService: {
      generateItinerary: async (req: PlanningRequest) => {
        captured.push(req);
        throw new Error("stub：只验入参，规划本体由其他用例覆盖");
      },
    } as never,
  });
  const skill = skills.find((s) => s.metadata.name === "travel.plan-itinerary");
  assert.ok(skill, "应存在 travel.plan-itinerary 技能");
  return {
    captured,
    run: (input: Record<string, unknown>) =>
      skill!.handler(input as Record<string, unknown>, { sessionId: "s-guard" } as never),
  };
}

test("技能入口：destination 原样透传给规划引擎（代码不再用嗅探覆盖）", async () => {
  const h = planHandler();
  await h.run({ input: INCIDENT_TEXT, destination: "成都", days: 3 });
  assert.equal(
    h.captured[0].destination,
    "成都",
    "agent 参数即权威；目的地纠偏由编排器负责，不在技能层改写",
  );
});

test("技能入口：模型没传 destination 时不擅自注入（交由引擎兜底）", async () => {
  const h = planHandler();
  await h.run({ input: INCIDENT_TEXT, days: 3 });
  assert.equal(h.captured[0].destination, undefined);
});

test("技能入口：同族写法原样透传", async () => {
  const h = planHandler();
  await h.run({ input: "规划云南大理4天", destination: "大理", days: 4 });
  assert.equal(h.captured[0].destination, "大理");
});
