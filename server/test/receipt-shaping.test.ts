/**
 * query 驱动回执整形统一层契约（2026-12-07 用户定稿）。
 *
 * 统一层原则：回复粒度 = query 粒度，机制保证而非 prompt 硬规则——
 * 取数层恒构造全量事实回执；ToolRegistry.execute 统一出口按域注册的
 * shaper 把回执裁到「用户问到的维度」。本文件锁死统一层行为：
 * 注册制接入、红线（失败回执/无原话/解析不出/shaper 异常→原样透出）、
 * 以及天气/行情/热搜三个域的真实注册接线。
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  registerReceiptShaper,
  resetReceiptShapersForTest,
  shapeReceiptAtOutlet,
} from "../src/tools/receipt-shaping.js";
import { ToolRegistry, type ToolContext } from "../src/tools/tool-registry.js";
import { registerWeatherTools } from "../src/tools/weather-tools.js";
import { registerMarketQuoteTools } from "../src/tools/market-quote-tools.js";
import { registerWebTools } from "../src/tools/web-tools.js";
import { WeatherService } from "../src/services/weather-service.js";

const CTX = (userText?: string): ToolContext => ({ sessionId: "s-receipt-shaping", userText });

test("统一层红线：无 shaper 的工具原样透传（新工具默认全量）", async () => {
  resetReceiptShapersForTest();
  const registry = new ToolRegistry();
  registry.register("dummy.tool", async () => ({ ok: true, value: 1, extra: "全量" }));
  const { result } = await registry.execute("dummy.tool", {}, CTX("随便问点啥"));
  assert.deepEqual(result, { ok: true, value: 1, extra: "全量" });
});

test("统一层行为：注册 shaper 后 execute 出口按原话裁剪", async () => {
  resetReceiptShapersForTest();
  const registry = new ToolRegistry();
  registry.register("fake.info", async () => ({
    ok: true,
    title: "X",
    price: 10,
    humidity: 50,
    wind: 5,
  }));
  registerReceiptShaper("fake.info", {
    parseScope: (t) => (/多少/.test(t) ? { aspects: ["price"] } : null),
    shape: (result, scope) => {
      const keep: Record<string, unknown> = { ok: true, title: result.title };
      for (const k of scope.aspects) keep[k] = result[k];
      return keep;
    },
  });
  const asked = await registry.execute("fake.info", {}, CTX("现在多少"));
  assert.deepEqual(asked.result, { ok: true, title: "X", price: 10 }, "只留问到的维度");
  const overview = await registry.execute("fake.info", {}, CTX("情况怎么样"));
  assert.equal(overview.result.humidity, 50, "解析不出维度 → 全量不裁");
});

test("统一层红线：ok=false 失败回执永不裁", async () => {
  resetReceiptShapersForTest();
  const registry = new ToolRegistry();
  registry.register("fake.fail", async () => ({ ok: false, error: "失败" }));
  registerReceiptShaper("fake.fail", {
    parseScope: () => ({ any: true }),
    shape: () => {
      throw new Error("不应被调用");
    },
  });
  const { result } = await registry.execute("fake.fail", {}, CTX("多少"));
  assert.equal(result.ok, false);
  assert.ok(result.error);
});

test("统一层红线：无原话（主动任务等）永不裁", async () => {
  resetReceiptShapersForTest();
  const registry = new ToolRegistry();
  registry.register("fake.info", async () => ({ ok: true, price: 10, humidity: 50 }));
  registerReceiptShaper("fake.info", {
    parseScope: () => ({ aspects: ["price"] }),
    shape: () => ({ ok: true, price: 10 }),
  });
  const noText = await registry.execute("fake.info", {}, CTX(undefined));
  assert.equal(noText.result.humidity, 50, "没有意图源就没有裁剪依据");
  const emptyText = await registry.execute("fake.info", {}, CTX("   "));
  assert.equal(emptyText.result.humidity, 50);
});

test("统一层红线：shaper 抛异常按无 shaper 处理，原样透出全量", async () => {
  resetReceiptShapersForTest();
  const registry = new ToolRegistry();
  registry.register("fake.info", async () => ({ ok: true, price: 10, humidity: 50 }));
  registerReceiptShaper("fake.info", {
    parseScope: () => ({ aspects: ["price"] }),
    shape: () => {
      throw new Error("整形 bug");
    },
  });
  const { result } = await registry.execute("fake.info", {}, CTX("多少"));
  assert.equal(result.humidity, 50, "整形失败绝不破坏事实链路");
});

// ---------- 真实域注册接线（迁移后三域裁剪必须经由统一层生效）----------

function wireRealDomains(): void {
  resetReceiptShapersForTest();
  registerWeatherTools(new ToolRegistry(), {} as unknown as WeatherService);
  registerMarketQuoteTools(new ToolRegistry());
  registerWebTools(new ToolRegistry(), {} as never, {} as never);
}

test("weather.get_local 已接统一层：点问温度裁出只含温度的回执", () => {
  wireRealDomains();
  const full = {
    ok: true,
    currentTempC: 11,
    apparentTempC: 10,
    todayRangeC: "9°–16°",
    weatherText: "晴",
    humidityPct: 50,
    windKmh: 8,
    peakRainPct: 0,
    clothingAdvice: "长袖",
    locationLabel: "兴义市",
  };
  const shaped = shapeReceiptAtOutlet("weather.get_local", full, "现在多少度");
  assert.equal(shaped.queryScope, "temp");
  assert.equal(shaped.currentTempC, 11);
  assert.equal(shaped.todayRangeC, undefined);
  assert.equal(shaped.humidityPct, undefined);
  assert.equal(shaped.weatherText, "晴", "卡片必需字段恒保留");
});

test("market.quote 已接统一层：问价裁出只含 price 的报价", () => {
  wireRealDomains();
  const full = {
    ok: true,
    quotes: [
      {
        query: "特斯拉",
        symbol: "usTSLA",
        name: "特斯拉",
        market: "美股",
        price: 345.6,
        prevClose: 340.0,
        change: 5.6,
        changePct: "+1.65%",
        quoteTime: "2026-12-07T15:00:00+08:00",
      },
    ],
    quoteCount: 1,
  };
  const shaped = shapeReceiptAtOutlet("market.quote", full, "特斯拉现在多少钱");
  const q = (shaped.quotes as Array<Record<string, unknown>>)[0];
  assert.equal(shaped.queryScope, "price");
  assert.equal(q.price, 345.6);
  assert.ok(q.quoteTime, "quoteTime 防旧数据纪律：任何裁剪都保留");
  assert.equal(q.changePct, undefined);
});

test("hot_rankings 已接统一层：问第一只留 rank<=1", () => {
  wireRealDomains();
  const full = {
    ok: true,
    items: [
      { platform: "weibo", rank: 1, title: "a" },
      { platform: "weibo", rank: 2, title: "b" },
    ],
    fetchedSources: ["weibo"],
  };
  const shaped = shapeReceiptAtOutlet("hot_rankings", full, "微博热搜第一是什么");
  assert.equal((shaped.items as unknown[]).length, 1);
  assert.equal(shaped.queryScope, "top1");
});
