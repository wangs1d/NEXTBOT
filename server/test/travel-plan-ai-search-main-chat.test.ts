/**
 * 主聊天 travel.plan-itinerary 新主链路 mock（2026-12-14）。
 *
 * 验证用户定稿的行为：
 *   用户原话 → 一次飞猪 ai-search → Markdown 成稿原文直出；
 *   不跑 generateItinerary 重量级引擎；结果带解析候选、无结构化 days
 *   （→ 附卡链不会出含 POI 的旅游总卡）。
 *   ai-search 失败时降级回老引擎（不挂）。
 */
import assert from "node:assert/strict";
import test from "node:test";

const { createTravelPlanningBuiltinSkills } = await import(
  "../src/skills/travel-planning/travel-planning-skills.js"
);

const MD = [
  "### 景点推荐",
  "**[西岛](https://fliggy.example/poi/1)**",
  "- **推荐理由**：海水清澈，可浮潜",
  "**[蜈支洲岛](https://fliggy.example/poi/2)**",
  "- **亮点**：潜水胜地",
  "### 酒店推荐",
  "**[亚龙湾海景酒店](https://fliggy.example/hotel/1)**",
  "- **推荐理由**：一线海景",
  "### 航班建议",
  "**[上海飞三亚](https://fliggy.example/flight/1)**",
].join("\n");

type AiPlan = {
  attractions: Array<{ name: string; url?: string; reason?: string }>;
  hotels: Array<{ name: string; url?: string; reason?: string }>;
  flights: Array<{ name: string; url?: string; reason?: string }>;
  markdown: string;
};

function fakePlan(): AiPlan {
  return {
    markdown: MD,
    attractions: [
      { name: "西岛", url: "https://fliggy.example/poi/1", reason: "海水清澈" },
      { name: "蜈支洲岛", url: "https://fliggy.example/poi/2", reason: "潜水胜地" },
    ],
    hotels: [{ name: "亚龙湾海景酒店", url: "https://fliggy.example/hotel/1" }],
    flights: [{ name: "上海飞三亚", url: "https://fliggy.example/flight/1" }],
  };
}

test("主链路：一次 ai-search 出 Markdown 原文，不跑 generateItinerary，无旅游总卡数据", async () => {
  let calls = 0;
  let queried = "";
  let generateCalled = 0;
  const skills = createTravelPlanningBuiltinSkills({
    travelPlanningService: {
      generateItinerary: async () => {
        generateCalled++;
        throw new Error("不该走到老引擎");
      },
    } as never,
    aiSearchAdvice: async (q: string) => {
      calls++;
      queried = q;
      return fakePlan();
    },
  });
  const skill = skills.find((s) => s.metadata.name === "travel.plan-itinerary")!;

  const res = (await skill.handler(
    { input: "三亚4天，从上海出发，想浮潜", destination: "三亚", origin: "上海", days: 4 } as Record<string, unknown>,
    { sessionId: "s-main-chat" } as never,
  )) as Record<string, unknown>;

  assert.equal(calls, 1, `只调一次 ai-search，实际 ${calls}`);
  assert.equal(generateCalled, 0, "ai-search 成功不该降级到 generateItinerary");
  assert.equal(res.ok, true);
  assert.equal(res.source, "flyai-ai-search");
  assert.equal(res.markdown, MD, "Markdown 成稿原文直出");
  assert.equal(res.destination, "三亚");
  assert.equal((res.candidates as { attractions: unknown[] }).attractions.length, 2);
  assert.equal((res.candidates as { hotels: unknown[] }).hotels.length, 1);
  // 无 days[] / planId → 附卡链不会出 travel_itinerary 旅游总卡
  assert.equal((res as { days?: unknown }).days, undefined);
  assert.equal((res as { planId?: unknown }).planId, undefined);
  // query 用用户原话；显式槽位已在原话里的不重复拼
  assert.ok(queried.includes("三亚4天"), `原话要进 query，实际：${queried}`);
  assert.ok(queried.includes("上海"), `出发地要进 query，实际：${queried}`);
  assert.ok(!queried.includes("去三亚"), `原话已有目的地不该重复拼，实际：${queried}`);
});

test("降级：ai-search 失败时回老引擎，不挂", async () => {
  let generateCalled = 0;
  const skills = createTravelPlanningBuiltinSkills({
    travelPlanningService: {
      generateItinerary: async () => {
        generateCalled++;
        return {
          ok: true,
          id: "plan-fallback",
          days: [{ date: "2026-12-14", items: [] }],
          destination: "成都",
        };
      },
    } as never,
    aiSearchAdvice: async () => null,
  });
  const skill = skills.find((s) => s.metadata.name === "travel.plan-itinerary")!;

  const res = (await skill.handler(
    { input: "去成都玩5天" } as Record<string, unknown>,
    { sessionId: "s-fallback" } as never,
  )) as Record<string, unknown>;

  assert.equal(generateCalled, 1, "ai-search 失败应降级到老引擎");
  assert.equal(res.ok, true);
  // 老引擎返回 summarizeItinerary 摘要：带 id/dayCount/bookingHint（→ 旅游总卡照旧），无 markdown。
  assert.equal(res.id, "plan-fallback");
  assert.equal(res.dayCount, 1);
  assert.ok(typeof res.bookingHint === "string", "降级结果带预订提示（老引擎特征）");
  assert.equal((res as { markdown?: unknown }).markdown, undefined, "降级结果不带 markdown");
  assert.equal(res.source, undefined, "降级结果不带 ai-search 的 source 标记");
});

test("降级：ai-search 抛异常也不挂，回老引擎", async () => {
  let generateCalled = 0;
  const skills = createTravelPlanningBuiltinSkills({
    travelPlanningService: {
      generateItinerary: async () => {
        generateCalled++;
        return { ok: true, id: "p2", days: [], destination: "大理" };
      },
    } as never,
    aiSearchAdvice: async () => {
      throw new Error("flyai 超时");
    },
  });
  const skill = skills.find((s) => s.metadata.name === "travel.plan-itinerary")!;
  const res = (await skill.handler(
    { input: "去大理玩3天" } as Record<string, unknown>,
    { sessionId: "s-throw" } as never,
  )) as Record<string, unknown>;
  assert.equal(generateCalled, 1, "ai-search 抛错应被 catch 后降级");
  assert.equal(res.ok, true);
});

test("prompt：description 保留交通/住宿追问话术", () => {
  const skills = createTravelPlanningBuiltinSkills({
    travelPlanningService: {} as never,
  });
  const skill = skills.find((s) => s.metadata.name === "travel.plan-itinerary")!;
  const desc = skill.metadata.description;
  assert.ok(desc.includes("追问"), "保留成稿后追问话术");
  assert.ok(desc.includes("高铁") || desc.includes("交通"), "保留交通追问");
  assert.ok(desc.includes("住宿"), "保留住宿追问");
  assert.ok(desc.includes("一次飞猪"), "声明一次 ai-search 直出");
});
