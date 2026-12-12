/**
 * 天气卡「只回文字」根因回归（2026-11-21）。
 *
 * 根因：天气工具被复合工具 web_search 收编后不再对模型暴露，而 prompt 4️⃣ 却仍写
 * `weather.get_local`。模型看不到语义明确的入口，常把天气查询落到 web_search 的
 * web 分支（或直接凭知识作答）→ 本轮没有 effectiveTool=weather.get_local 的回执 →
 * weather.scene.ts detect 不命中 → done 只剩文字，用户看不到天气卡。
 *
 * 锁定三条：
 *   1. weather.get_local 必须直接对模型可见（与语音细分工具同一例外机制）；
 *   2. 复合路径 web_search(action=weather) 仍归一到同一执行器（两条路等价）；
 *   3. 拿到真实天气回执后，唯一渲染出口必须产出 cardType=weather 的信封块。
 */
process.env.AGENT_TOOL_SEARCH_ENABLED = "on";
process.env.AGENT_NEURAL_EMBED_ENABLED = "off";
process.env.AGENT_NEURAL_RERANK_ENABLED = "off";
process.env.AGENT_NEURAL_INTENT_ENABLED = "off";

import assert from "node:assert/strict";
import { test } from "node:test";

const { getBuiltinAgentChatTools } = await import(
  "../src/external-model/openai-compatible-tool-loop.js"
);
const { resolveEffectiveToolName } = await import(
  "../src/external-model/composite-chat-tools.js"
);
const { renderTurn } = await import("../src/render/index.js");

test("可见性：weather.get_local 必须直接暴露给 LLM", () => {
  const names = new Set(
    getBuiltinAgentChatTools()
      .filter((t) => t.type === "function")
      .map((t) => t.function.name),
  );
  assert.ok(
    names.has("weather.get_local"),
    "天气工具被复合收编会让模型只拿到 web_search，回执为空 → 天气卡恒不出",
  );
  assert.ok(names.has("web_search"), "复合入口仍保留，作为等价路径");
});

test("复合路径：web_search(action=weather) 归一到 weather.get_local", () => {
  assert.equal(
    resolveEffectiveToolName("web_search", { action: "weather", city: "兴义" }),
    "weather.get_local",
  );
  assert.equal(
    resolveEffectiveToolName("web_search", { action: "web", query: "天气" }),
    "search_web",
    "关键词不再改写 action：选错分支就拿不到天气回执，这正是可见性修复要防的场景",
  );
});

test("出卡：天气回执经唯一渲染出口产出 weather 卡块", () => {
  const result = renderTurn(
    {
      text: "明天有小雨，出门带把伞。",
      userText: "明天天气怎么样",
      effects: [
        {
          tool: "weather.get_local",
          status: "ok",
          result: {
            ok: true,
            weatherText: "小雨",
            todayRangeC: "18–24℃",
            summary: "兴义 · 明天天气",
            focusDay: "tomorrow",
            tomorrowRangeC: "18–24℃",
          },
        },
      ],
    },
    "cards-only",
  );
  const cardBlocks = result.envelope.blocks.filter((b) => b.type === "card");
  assert.ok(cardBlocks.length > 0, "有天气回执就必须有卡块");
  assert.ok(
    cardBlocks.some((b) => b.cardType === "weather" || b.card?.cardType === "weather"),
    `卡块必须是 weather 类型，实际=${JSON.stringify(cardBlocks)}`,
  );
});

test("多日预报：dailyForecast → weather_forecast 卡（每天一行，正文不再排表格）", () => {
  const result = renderTurn(
    {
      text: "三天里前两天晴，最后一天有雨，记得带伞。",
      userText: "未来三天天气",
      effects: [
        {
          tool: "weather.get_local",
          status: "ok",
          result: {
            ok: true,
            weatherText: "晴",
            todayRangeC: "24–30°",
            locationLabel: "三亚市",
            dailyForecast: [
              { date: "2026-12-20", dayLabel: "今天", weatherText: "晴", minC: 24, maxC: 30, rainPct: 5 },
              { date: "2026-12-21", dayLabel: "明天", weatherText: "多云", minC: 23, maxC: 29, rainPct: 20 },
              { date: "2026-12-22", dayLabel: "周二", weatherText: "小雨", minC: 21, maxC: 26, rainPct: 70 },
            ],
          },
        },
      ],
    },
    "cards-only",
  );
  const card = result.envelope.blocks.find((b) => b.type === "card");
  assert.equal(card?.cardType, "weather_forecast", `逐日预报应走多日预报卡，实际=${JSON.stringify(card)}`);
  const payload = (card?.type === "card" ? card.card : undefined) as
    | { extra?: { forecast?: unknown[] } }
    | undefined;
  const forecast = payload?.extra?.forecast ?? [];
  assert.equal(forecast.length, 3, "卡片每天一行，三天的数据都要在");
});

test("规划轮：目的地「当天」天气卡被剔除，未来某天的照常出（2026-12-12 定稿）", () => {
  const planEffect = {
    tool: "travel.plan-itinerary",
    status: "ok" as const,
    result: { ok: true, destination: "三亚", days: [] },
  };
  const todayWeather = {
    tool: "weather.get_local",
    status: "ok" as const,
    result: { ok: true, weatherText: "晴", todayRangeC: "24–30°", locationLabel: "三亚市" },
  };
  const tomorrowWeather = {
    tool: "weather.get_local",
    status: "ok" as const,
    result: {
      ok: true,
      weatherText: "多云",
      focusDay: "tomorrow",
      tomorrowRangeC: "23–29°",
      locationLabel: "三亚市",
    },
  };

  const onlyToday = renderTurn(
    { text: "行程排好了。", effects: [planEffect, todayWeather] },
    "cards-only",
  );
  assert.equal(
    onlyToday.envelope.blocks.some((b) => b.type === "card" && b.cardType === "weather"),
    false,
    "规划轮里不该再顶一张目的地当天天气卡",
  );

  const withTomorrow = renderTurn(
    { text: "明天多云，出行没影响。", effects: [planEffect, tomorrowWeather] },
    "cards-only",
  );
  assert.equal(
    withTomorrow.envelope.blocks.some((b) => b.type === "card" && b.cardType === "weather"),
    true,
    "用户问的是未来某天，天气卡照常出",
  );
});
