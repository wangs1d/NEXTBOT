/**
 * query 驱动回执裁剪契约（2026-12-07 推广，天气 parseWeatherQueryScope 同构方案）。
 *
 * 原则（主流「意图驱动取数 + 最小回执」）：回复粒度 = query 粒度，由服务端
 * 从用户原话确定性解析问到的维度、在回执层裁剪保证——回执里没有的数，
 * 模型想多说也没数据可说。不靠 prompt 硬规则。
 *
 * 本文件锁死行情（字段维度）与热点榜单（条数/平台）两个域的裁剪行为。
 */

import assert from "node:assert/strict";
import test from "node:test";
import * as iconv from "iconv-lite";

import {
  extractSymbolsFromUserText,
  parseQuoteQueryScope,
  registerMarketQuoteTools,
} from "../src/tools/market-quote-tools.js";
import {
  parseHotListQueryScope,
  trimHotItemsByScope,
} from "../src/tools/web-tools.js";
import { ToolRegistry, type ToolContext } from "../src/tools/tool-registry.js";

// ---------- 1. 行情字段维度解析 ----------

test("parseQuoteQueryScope：问价只点 price，问涨跌只点 change", () => {
  const price = parseQuoteQueryScope("特斯拉现在多少钱");
  assert.ok(price);
  assert.equal(price.aspects.price, true);
  assert.equal(price.aspects.change, false);

  assert.equal(parseQuoteQueryScope("大盘多少点了")?.aspects.price, true);
  assert.equal(parseQuoteQueryScope("美元汇率多少")?.aspects.price, true);

  const change = parseQuoteQueryScope("特斯拉涨了吗");
  assert.ok(change);
  assert.equal(change.aspects.change, true);
  assert.equal(change.aspects.price, false);

  assert.equal(parseQuoteQueryScope("纳指跌了多少")?.aspects.change, true);
});

test("parseQuoteQueryScope：概览/双维度/无原话返回 null（全量回执）", () => {
  assert.equal(parseQuoteQueryScope("大盘怎么样"), null, "概览提问不裁");
  assert.equal(parseQuoteQueryScope("特斯拉多少钱，涨了还是跌了"), null, "双维度=概览级，不裁");
  assert.equal(parseQuoteQueryScope(""), null);
  assert.equal(parseQuoteQueryScope(undefined), null);
});

// ---------- 2. 行情执行器：回执字段按维度裁剪 ----------

/** 构造腾讯行情 GBK 响应：字段口径 1=名称 3=最新价 4=昨收 30=时间。 */
function stubTencentFetch(body: string): { restore: () => void } {
  const originalFetch = globalThis.fetch;
  const buf = iconv.encode(body, "gbk");
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  globalThis.fetch = (async () => ({
    ok: true,
    status: 200,
    arrayBuffer: async () => ab,
  })) as unknown as typeof fetch;
  return { restore: () => (globalThis.fetch = originalFetch) };
}

function tencentBody(code: string, name: string, price: string, prevClose: string): string {
  const fields = Array.from({ length: 34 }, () => "0");
  fields[1] = name;
  fields[3] = price;
  fields[4] = prevClose;
  fields[30] = "20261207150000";
  return `v_${code}="${fields.join("~")}";\n`;
}

const QUOTE_CONTEXT: ToolContext = {
  sessionId: "s-query-driven-receipts",
};

async function execQuote(userText: string | undefined, symbols?: string[]) {
  const registry = new ToolRegistry();
  registerMarketQuoteTools(registry);
  const body =
    tencentBody("usTSLA", "特斯拉", "345.6", "340.0") +
    tencentBody("sh000001", "上证指数", "3245.6", "3200.0");
  const { restore } = stubTencentFetch(body);
  try {
    const { result } = await registry.execute(
      "market.quote",
      symbols ? { symbols } : {},
      { ...QUOTE_CONTEXT, userText },
    );
    return result as Record<string, any>;
  } finally {
    restore();
  }
}

test("问「特斯拉现在多少钱」：回执只有 price，不带涨跌字段", async () => {
  const result = await execQuote("特斯拉现在多少钱");
  assert.equal(result.ok, true);
  assert.equal(result.queryScope, "price");
  assert.equal(result.quotes.length, 1, "标的粒度本就 query 驱动（原话提取）");
  const q = result.quotes[0];
  assert.equal(q.price, 345.6);
  assert.ok(q.quoteTime, "quoteTime 任何裁剪下都保留：防旧数据纪律");
  assert.equal(q.changePct, undefined, "没问涨跌——回执里没有，模型说不出");
  assert.equal(q.change, undefined);
  assert.equal(q.prevClose, undefined);
});

test("问「特斯拉涨了吗」：回执带涨跌字段+价格锚，无 prevClose 缺失", async () => {
  const result = await execQuote("特斯拉涨了吗");
  assert.equal(result.queryScope, "change");
  const q = result.quotes[0];
  assert.equal(q.price, 345.6, "涨跌以现价为锚");
  assert.equal(q.changePct, "+1.65%");
  assert.equal(q.prevClose, 340.0);
});

test("概览问「大盘怎么样」：全量回执，字段不裁", async () => {
  const result = await execQuote("大盘怎么样");
  assert.equal(result.queryScope, undefined);
  const q = result.quotes[0];
  assert.equal(q.name, "上证指数");
  assert.equal(q.price, 3245.6);
  assert.equal(q.prevClose, 3200.0);
  assert.ok(q.changePct);
});

test("无原话（主动任务等）：模型参数兜底，全量回执不被改坏", async () => {
  const result = await execQuote(undefined, ["usTSLA"]);
  assert.equal(result.ok, true);
  assert.equal(result.queryScope, undefined);
  assert.ok(result.quotes[0].changePct);
});

test("extractSymbolsFromUserText 既有契约不被破坏", () => {
  assert.deepEqual(extractSymbolsFromUserText("特斯拉和英伟达怎么样"), ["usTSLA", "usNVDA"]);
});

// ---------- 3. 热点榜单：条数/平台裁剪 ----------

test("parseHotListQueryScope：条数与平台识别", () => {
  const first = parseHotListQueryScope("微博热搜第一是什么");
  assert.ok(first);
  assert.equal(first.topN, 1);
  assert.equal(first.platform, "weibo");

  assert.equal(parseHotListQueryScope("热搜前三")?.topN, 3);
  assert.equal(parseHotListQueryScope("B站热榜前五")?.topN, 5);
  assert.equal(parseHotListQueryScope("B站热榜前五")?.platform, "bilibili");
  assert.equal(parseHotListQueryScope("知乎前十")?.topN, 10);
  assert.equal(parseHotListQueryScope("今天大家都在看什么"), null, "泛问返回 null");
  assert.equal(parseHotListQueryScope("微博热搜")?.platform, "weibo");
  assert.equal(parseHotListQueryScope("微博热搜是什么")?.topN, null, "点名平台但没点名条数 → 只裁平台");
});

test("parseHotListQueryScope：泛问返回 null（全量回执）", () => {
  assert.equal(parseHotListQueryScope("热搜都有啥"), null);
  assert.equal(parseHotListQueryScope(""), null);
  assert.equal(parseHotListQueryScope(undefined), null);
});

test("trimHotItemsByScope：每平台各自保留 rank<=topN", () => {
  const items = [
    { platform: "weibo", rank: 1, title: "a" },
    { platform: "weibo", rank: 2, title: "b" },
    { platform: "weibo", rank: 3, title: "c" },
    { platform: "baidu", rank: 1, title: "d" },
    { platform: "baidu", rank: 4, title: "e" },
  ];
  const trimmed = trimHotItemsByScope(items, { topN: 2, platform: null });
  assert.deepEqual(trimmed.map((i) => `${i.platform}${i.rank}`), ["weibo1", "weibo2", "baidu1"]);
  assert.equal(trimHotItemsByScope(items, null).length, 5, "null 不裁");
  assert.equal(trimHotItemsByScope(items, { topN: null, platform: "weibo" }).length, 5, "未点名条数不裁");
});
