import assert from "node:assert/strict";
import test from "node:test";
import {
  BrowserQuoteSource,
  type BrowserRunner,
} from "../src/services/booking/quote/browser-quote-source.js";
import {
  LocalQuoteSource,
} from "../src/services/booking/quote/local-quote-source.js";
import {
  createFlyAiHotelSource,
  type FlyAiRunner,
} from "../src/services/booking/quote/flyai-quote-source.js";
import {
  createFliggyHotelWebSource,
} from "../src/services/booking/quote/hotel-web-price-source.js";
import {
  createCtripFlightSource,
} from "../src/services/booking/quote/site-adapters.js";
import {
  buildDefaultQuoteSources,
} from "../src/services/booking/quote/aggregator-factory.js";
import {
  QuoteAggregator,
} from "../src/services/booking/quote/quote-aggregator.js";
import type {
  QuoteRequest,
  QuoteSource,
  QuoteSourceResult,
  TravelQuote,
} from "../src/services/booking/quote/quote-source.js";
import type { ToolContext } from "../src/tools/tool-registry.js";

/**
 * 手机端不连云端浏览器（2026-12-13 用户定稿）。
 *
 * 真机事故：手机上查机票，右上角弹出「正在打开网页 · flights.ctrip.com」悬浮窗——
 * 报价聚合器里的「浏览器代查·携程机票」源在服务端无头 Chromium 里开了携程列表页，
 * 逐帧截图推给了手机。浏览器源必须在聚合器入口按端整类跳过：不开页、不推预览帧、
 * 也不进失败明细。
 */

const FLIGHT_REQ: QuoteRequest = {
  type: "flight",
  from: "贵阳",
  to: "厦门",
  departTime: "2026-12-20",
};

const HOTEL_REQ: QuoteRequest = { type: "hotel", city: "厦门" };

function quote(source: string, type: TravelQuote["type"], amountCny: number): TravelQuote {
  return {
    source,
    sourceLabel: source,
    type,
    ...(type === "hotel" ? { name: `${source} 酒店` } : { code: "MU5107" }),
    amountCny,
    currency: "CNY",
    priceSource: "scraped",
    fetchedAt: 1,
  };
}

/** 记录 fetch 次数的源桩：一旦被调用就「开了页面」。 */
function spySource(
  id: string,
  opts: { type: TravelQuote["type"]; needsBrowser?: boolean },
): QuoteSource & { calls: number } {
  const source = {
    id,
    label: id,
    calls: 0,
    ...(opts.needsBrowser ? { needsBrowser: true } : {}),
    supports: (t: TravelQuote["type"]) => t === opts.type,
    async fetch(_req: QuoteRequest): Promise<QuoteSourceResult> {
      source.calls += 1;
      return { ok: true, quotes: [quote(id, opts.type, 500)] };
    },
  };
  return source;
}

const ctxOf = (deviceClass?: "desktop" | "mobile"): ToolContext =>
  ({ sessionId: "s", ...(deviceClass ? { deviceClass } : {}) }) as ToolContext;

test("手机端：浏览器源整类跳过——fetch 不被调用、不进 sources、不进 note", async () => {
  const browser = spySource("browser.ctrip", { type: "flight", needsBrowser: true });
  const api = spySource("flyai.flight", { type: "flight" });
  const agg = new QuoteAggregator([browser, api]);

  const out = await agg.aggregate(FLIGHT_REQ, ctxOf("mobile"));

  assert.equal(browser.calls, 0, "手机端不该开页面");
  assert.equal(api.calls, 1);
  assert.deepEqual(out.sources.map((s) => s.source), ["flyai.flight"]);
  assert.ok(!String(out.note).includes("browser.ctrip"), String(out.note));
});

test("手机端：全是浏览器源时直接无报价，也不开页", async () => {
  const browser = spySource("fliggy.hotel.web", { type: "hotel", needsBrowser: true });
  const out = await new QuoteAggregator([browser]).aggregate(HOTEL_REQ, ctxOf("mobile"));

  assert.equal(browser.calls, 0);
  assert.equal(out.ok, false);
  assert.deepEqual(out.sources, []);
});

test("桌面端 / 未带端型：浏览器源照常参与（行为不变）", async () => {
  for (const deviceClass of ["desktop", undefined] as const) {
    const browser = spySource("browser.ctrip", { type: "flight", needsBrowser: true });
    const out = await new QuoteAggregator([browser]).aggregate(FLIGHT_REQ, ctxOf(deviceClass));

    assert.equal(browser.calls, 1, `deviceClass=${deviceClass}`);
    assert.equal(out.ok, true);
    assert.equal(out.quotes.length, 1);
  }
});

test("真实源集：两个浏览器源都打了 needsBrowser，本地库与飞猪 CLI 源没打", () => {
  const neverRun: FlyAiRunner = async () => {
    throw new Error("不该执行 flyai");
  };
  const browser = {} as BrowserRunner;

  assert.equal(new BrowserQuoteSource(browser, {
    id: "browser.x",
    label: "x",
    supports: () => true,
    buildUrl: () => null,
    parseText: () => [],
  }).needsBrowser, true);
  assert.equal(createCtripFlightSource(browser).needsBrowser, true);
  assert.equal(createFliggyHotelWebSource({ flyai: neverRun, browser }).needsBrowser, true);

  assert.equal(new LocalQuoteSource().needsBrowser, undefined);
  assert.equal(createFlyAiHotelSource(neverRun).needsBrowser, undefined);
});

test("默认源集端到端：手机端查机票，携程浏览器执行器一次都不被调用", async () => {
  const opened: string[] = [];
  const browserRunner: BrowserRunner = {
    async open(_ctx, url) {
      opened.push(url);
      return { ok: false, error: "test" };
    },
    async extractText() {
      return { ok: false, error: "test" };
    },
    async close() {
      return { ok: true };
    },
  };
  const missingCli: FlyAiRunner = async () => ({ stdout: "", stderr: "", exitCode: 127, timedOut: false });
  const sources = buildDefaultQuoteSources({
    flyAiRunner: missingCli,
    browserRunner,
    sharedBrowserRunner: browserRunner,
  });

  const out = await new QuoteAggregator(sources, { timeoutMs: 1_000 }).aggregate(
    FLIGHT_REQ,
    ctxOf("mobile"),
  );

  assert.deepEqual(opened, [], "手机端不该开任何页面");
  assert.ok(
    !out.sources.some((s) => s.label.includes("浏览器")),
    out.sources.map((s) => s.label).join("、"),
  );
  assert.ok(!String(out.note).includes("浏览器"), String(out.note));
});
