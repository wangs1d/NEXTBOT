import test from "node:test";
import assert from "node:assert/strict";

/**
 * 住宿候选调用预算（2026-12-13 定稿）：用户先答过的住宿要求（档次 + 位置/
 * 诉求关键词）必须合成同一次 search-hotel，一次返回多家候选；只有「点名要住
 * 某家且不在池里」时才为那家补一次同名查询。此前一张住宿卡要打 2 次
 * （档次池 + 关键词池），勾选的酒店每家再补一次。
 */

const { lookupHotelOptions } = await import(
  "../src/skills/travel-planning/travel-live-pricing.js"
);
type FlyAiRunResult = import("../src/services/booking/quote/flyai-quote-source.js").FlyAiRunResult;

const hotel = (name: string, price: string) => ({
  name,
  price,
  star: "舒适型",
  rate: "4.6",
  mainPic: `https://example.invalid/${encodeURIComponent(name)}.jpg`,
  address: "测试路 1 号",
});

const envelope = (items: unknown[]): FlyAiRunResult => ({
  ok: true,
  stdout: JSON.stringify({
    status: items.length ? 0 : 1,
    message: items.length ? "success" : "暂无结果",
    data: { itemList: items },
  }),
  stderr: "",
});

test("档次 + 关键词：只打一次 search-hotel，返回多家满足要求的酒店", async () => {
  const calls: string[] = [];
  const runner = async (args: string[]): Promise<FlyAiRunResult> => {
    calls.push(args.join(" "));
    return envelope([hotel("甲海景酒店", "520.00"), hotel("乙海景公寓", "480.00"), hotel("丙海景民宿", "360.00")]);
  };

  const out = await lookupHotelOptions({
    city: "测试城",
    tier: "mid",
    keywords: "海景",
    checkIn: "2026-12-20",
    checkOut: "2026-12-23",
    limit: 3,
    runner,
  });

  assert.equal(calls.length, 1, `住宿候选只该有一次查询，实际：${calls.join(" | ")}`);
  assert.ok(calls[0]!.startsWith("search-hotel"), calls[0]);
  assert.ok(calls[0]!.includes("--hotel-stars 3,4"), `档次必须进同一次查询，实际：${calls[0]}`);
  assert.ok(calls[0]!.includes("--key-words 海景"), `用户要求必须进同一次查询，实际：${calls[0]}`);
  assert.equal(out.length, 3);
  assert.ok(out.every((h) => h.amount != null), "有实价的酒店应带上每晚价");
});

test("没点名酒店：不产生任何逐店补查", async () => {
  const calls: string[] = [];
  const runner = async (args: string[]): Promise<FlyAiRunResult> => {
    calls.push(args.join(" "));
    return envelope([hotel("甲酒店", "300.00"), hotel("乙酒店", "320.00"), hotel("丙酒店", "340.00")]);
  };

  await lookupHotelOptions({ city: "测试城二", limit: 3, runner });

  assert.equal(calls.length, 1, `没点名酒店时不该有补查，实际：${calls.join(" | ")}`);
});

test("点名酒店不在池里：只给那一家补一次同名查询", async () => {
  const calls: string[] = [];
  const runner = async (args: string[]): Promise<FlyAiRunResult> => {
    calls.push(args.join(" "));
    if (args.includes("--key-words")) return envelope([hotel("点名酒店", "680.00")]);
    return envelope([hotel("甲酒店", "300.00"), hotel("乙酒店", "320.00")]);
  };

  const out = await lookupHotelOptions({
    city: "测试城三",
    names: ["点名酒店"],
    limit: 3,
    runner,
  });

  assert.equal(calls.length, 2, `池一次 + 点名那家一次，实际：${calls.join(" | ")}`);
  assert.equal(out[0]!.name, "点名酒店", "点名酒店应被置顶");
  assert.equal(out[0]!.fromPicks, true);
});

test("关键词过窄导致空结果：退回同档池再查一次（仍不超过 2 次）", async () => {
  const calls: string[] = [];
  const runner = async (args: string[]): Promise<FlyAiRunResult> => {
    calls.push(args.join(" "));
    if (args.includes("--key-words")) return envelope([]);
    return envelope([hotel("甲酒店", "300.00"), hotel("乙酒店", "320.00")]);
  };

  const out = await lookupHotelOptions({ city: "测试城四", keywords: "私人无边泳池", limit: 3, runner });

  assert.equal(calls.length, 2, `关键词空 → 退同档池一次，实际：${calls.join(" | ")}`);
  assert.ok(out.length >= 2);
});
