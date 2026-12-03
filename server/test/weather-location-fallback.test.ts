/**
 * weather.get_local 定位链路契约：
 *   1. 实时 GPS 拿不到时逐级回落到「最近一次已知位置」，坐标仍是真数，
 *      label 必须带龄期标注（不把旧定位当实时透出）
 *   2. 全部来源都拿不到时自报 `{ok:false}`，判定层据此归为 error 出告警卡，
 *      不出空天气卡；且失败不写工具结果缓存，用户补上定位后立即可查
 */

import assert from "node:assert/strict";
import test from "node:test";

import { registerWeatherTools, userTextMentionsCity } from "../src/tools/weather-tools.js";
import { ToolRegistry, type ToolContext } from "../src/tools/tool-registry.js";
import type { WeatherService } from "../src/services/weather-service.js";
import { effectStatusOf } from "../src/render/index.js";

/** 只关心工具怎么拿坐标、怎么标注来源，取数部分用桩替掉。 */
const fakeWeather = {
  getBrief: async (
    lat: number,
    lon: number,
    _tz?: string,
    label?: string,
  ): Promise<any> => ({
    clothingAdvice: "长袖即可",
    currentTempC: 18,
    apparentTempC: 17,
    todayMinC: 15,
    todayMaxC: 22,
    weatherText: "晴",
    humidityPct: 60,
    windKmh: 9,
    peakRainPct: 5,
    locationLabel: label || `${lat.toFixed(2)}, ${lon.toFixed(2)}`,
    timezone: "Asia/Shanghai",
    tomorrow: null,
    rainWindow: null,
    hourlyForecast: [],
    daily: [],
  }),
} as unknown as WeatherService;

const XINGYI = {
  latitude: 25.0631,
  longitude: 104.8915,
  city: "兴义市",
  region: "贵州省",
  country: "中国",
  timezone: "Asia/Shanghai",
};

function buildRegistry(): ToolRegistry {
  const registry = new ToolRegistry();
  registerWeatherTools(registry, fakeWeather);
  return registry;
}

const BASE_CONTEXT: ToolContext = { sessionId: "s-weather-loc" };

test("实时 GPS 超时 → 回落最近已知位置，仍能出真天气并标注龄期", async () => {
  const registry = buildRegistry();
  const { ok, result } = await registry.execute("weather.get_local", {}, {
    ...BASE_CONTEXT,
    requestLocation: async () => null,
    getLastKnownLocation: () => ({ ...XINGYI, ageMs: 25 * 60_000 }),
  });

  assert.equal(ok, true);
  assert.equal(result.ok, true, "回落成功不该自报失败");
  assert.match(String(result.locationLabel), /兴义市/);
  assert.match(String(result.locationLabel), /约 25 分钟前的定位/, "旧定位必须标龄期");
  assert.equal(effectStatusOf(result), "ok", "有数据的效果应计入数据源");
});

test("没有任何位置来源 → 自报失败，判定层归为 error 而非空天气卡", async () => {
  const registry = buildRegistry();
  const { result } = await registry.execute("weather.get_local", {}, {
    ...BASE_CONTEXT,
    requestLocation: async () => null,
    getLastKnownLocation: () => null,
  });

  assert.equal(result.ok, false);
  assert.equal(effectStatusOf(result), "error");
});

test("一次瞬时失败不写结果缓存：用户补上定位后立刻能查出天气", async () => {
  const registry = buildRegistry();
  const failing = {
    ...BASE_CONTEXT,
    requestLocation: async () => null,
    getLastKnownLocation: () => null,
  };
  const first = await registry.execute("weather.get_local", {}, failing);
  assert.equal(first.result.ok, false);

  const succeeding = {
    ...BASE_CONTEXT,
    requestLocation: async () => XINGYI,
  };
  const second = await registry.execute("weather.get_local", {}, succeeding);
  assert.equal(second.result.ok, true, "失败结果被缓存会让「稍后重试」在这一分钟内永远失败");
  assert.equal(second.result.locationLabel, "兴义市 · 贵州省 · 中国");
});

test("成功结果不进任何跨轮缓存：每次问天气都真正执行 handler（2026-11-22 根修）", async () => {
  // 天气结果由 context.userText 决定，而工具结果缓存键只有 name+input（不含 userText），
  // 缓存会让「问明天」命中上一次「问今天」的回执（真机复现今明两套温度打架）。
  // 缓存层已整层拆除（2026-11-22）：跨轮无任何复用；同轮同参由 turnDedupeCache 去重；
  // 服务内新鲜度由 GPS 的 LocationCoordinator 缓存、WeatherService.briefCache（键含 days）兜住。
  const registry = buildRegistry();
  let calls = 0;
  const context = {
    ...BASE_CONTEXT,
    requestLocation: async () => {
      calls++;
      return XINGYI;
    },
  };
  await registry.execute("weather.get_local", {}, context);
  await registry.execute("weather.get_local", {}, context);
  assert.equal(calls, 2, "两轮都真正执行 handler，不得被跨轮结果缓存短路");
});

// ─── 模型自报城市必须有原话背书（2026-12-04 真机事故）─────────────────────
// 用户站在兴义问「今天天气怎么样」，模型把 city 填成「上海」（线索来自几天前
// 聊过的行程），旧实现里 city 非空就短路掉实时 GPS，天气卡答了上海。

test("原话没提城市时，模型自报的 city 一律丢弃，改用设备实时定位", async () => {
  const registry = buildRegistry();
  const { ok, result } = await registry.execute(
    "weather.get_local",
    { city: "上海" },
    { ...BASE_CONTEXT, userText: "今天天气怎么样", requestLocation: async () => XINGYI },
  );

  assert.equal(ok, true);
  assert.equal(result.ok, true);
  assert.match(String(result.locationLabel), /兴义市/, "必须以设备坐标所在地出天气");
  assert.doesNotMatch(String(result.locationLabel), /上海/);
});

test("原话点名了城市 → 尊重用户说的城市（模型转述成立）", async () => {
  assert.equal(userTextMentionsCity("上海天气怎么样", "上海市"), true);
  assert.equal(userTextMentionsCity("明天去上海出差，那边热不热", "上海"), true);
  assert.equal(userTextMentionsCity("呼和浩特明天冷不冷", "呼和浩特市"), true);
});

test("原话没提城市 → 判为模型臆测（含两字城市不被前缀误命中）", async () => {
  assert.equal(userTextMentionsCity("今天天气怎么样", "上海"), false);
  assert.equal(userTextMentionsCity("今晚吃什么", "兴义市"), false);
  assert.equal(userTextMentionsCity("", "上海"), false);
  assert.equal(userTextMentionsCity(undefined, "上海"), false);
});
