import test from "node:test";
import assert from "node:assert/strict";

/**
 * 机票查询口径（2026-12-13 定稿）：默认只查单程——先直达、只查一次；直达没票
 * 才让平台给中转方案（--journey-type 2）。用户先答过「要往返」时才带
 * --back-date 按返程日查往返总价（见文末用例）；不再无脑先查往返——同一航线
 * 两次调用，而 flyai 1.0.16 的往返查询对大量日期组合直接回「暂无票源」，
 * 直飞有票也会被判成无直飞（实测被写成「经上海转机」）。
 */

const { lookupTransportOptions, lookupTransportPrice } = await import(
  "../src/skills/travel-planning/travel-live-pricing.js"
);
type FlyAiRunResult = import("../src/services/booking/quote/flyai-quote-source.js").FlyAiRunResult;

const envelope = (items: unknown[]): FlyAiRunResult => ({
  ok: true,
  stdout: JSON.stringify({
    status: items.length ? 0 : 1,
    message: items.length ? "success" : "机票：本次查询范围内暂无票源",
    data: { itemList: items },
  }),
  stderr: "",
});

const leg = (no: string, dep: string, arr: string, from: string, to: string) => ({
  marketingTransportNo: no,
  marketingTransportName: "测试航空",
  depCityName: from,
  arrCityName: to,
  depDateTime: dep,
  arrDateTime: arr,
  duration: "135",
});

const directItem = {
  ticketPrice: "270.00",
  jumpUrl: "https://example.invalid/booking",
  journeys: [
    { totalDuration: "135", segments: [leg("C1", "2026-12-20 08:30:00", "2026-12-20 10:45:00", "甲城", "乙城")] },
  ],
};

const transitItem = {
  ticketPrice: "620.00",
  jumpUrl: "https://example.invalid/booking",
  journeys: [
    {
      totalDuration: "280",
      segments: [
        leg("C2", "2026-12-20 07:10:00", "2026-12-20 08:40:00", "甲城", "中转城"),
        leg("C3", "2026-12-20 10:20:00", "2026-12-20 12:30:00", "中转城", "乙城"),
      ],
    },
  ],
};

/** 记录每次调用的完整参数；按 journey-type 返回直达/中转结果。 */
function makeRunner(
  calls: string[],
  opts: { direct: unknown[]; transit?: unknown[]; train?: unknown[] } = { direct: [] },
) {
  return async (args: string[]): Promise<FlyAiRunResult> => {
    calls.push(args.join(" "));
    if (args[0] === "search-train") return envelope(opts.train ?? []);
    if (args[0] !== "search-flight") return envelope([]);
    const type = args[args.indexOf("--journey-type") + 1];
    if (type === "1") return envelope(opts.direct);
    if (type === "2") return envelope(opts.transit ?? []);
    return envelope([]);
  };
}

test("直达有票：只查一次（journey-type 1），不查往返、不查中转", async () => {
  const calls: string[] = [];
  const out = await lookupTransportOptions({
    origin: "甲城",
    destination: "乙城",
    startDate: "2026-12-20",
    endDate: "2026-12-22",
    runner: makeRunner(calls, { direct: [directItem] }),
    modes: ["flight"],
  });

  assert.equal(calls.length, 1, `直达命中只该有一次调用，实际：${calls.join(" | ")}`);
  assert.ok(calls[0]!.includes("--journey-type 1"), "必须显式要直达");
  assert.ok(!calls.some((c) => c.includes("--back-date")), "不再查往返日期");
  assert.equal(out.flights.length, 1);
  assert.equal(out.flights[0]!.amount, 270);
  assert.equal(out.flights[0]!.oneWay, true, "单程查询的价格必须标单程");
  assert.equal(out.flights[0]!.inbound, undefined);
});

test("直达没票：第二次才要平台中转方案（journey-type 2），航段来自平台返回", async () => {
  const calls: string[] = [];
  const out = await lookupTransportOptions({
    origin: "丙城",
    destination: "丁城",
    startDate: "2026-12-20",
    runner: makeRunner(calls, { direct: [], transit: [transitItem] }),
    modes: ["flight"],
  });

  assert.deepEqual(
    calls.map((c) => c.match(/--journey-type (\d)/)?.[1]),
    ["1", "2"],
    `顺序必须是先直达后中转，实际：${calls.join(" | ")}`,
  );
  assert.equal(out.flights.length, 1);
  assert.equal(out.flights[0]!.amount, 620);
  assert.equal(out.flights[0]!.oneWay, true);
  assert.equal(out.flights[0]!.segments?.length, 2, "中转两段都来自平台数据");
});

test("行程核价：机票直达 + 火车各一次，标签与说明都写单程", async () => {
  const calls: string[] = [];
  const price = await lookupTransportPrice({
    origin: "戊城",
    destination: "己城",
    startDate: "2026-12-20",
    endDate: "2026-12-25",
    runner: makeRunner(calls, { direct: [directItem] }),
  });

  assert.equal(calls.filter((c) => c.startsWith("search-flight")).length, 1, "机票只查一次");
  assert.equal(calls.filter((c) => c.startsWith("search-train")).length, 1, "火车只查一次");
  assert.ok(price, "应能核出价格");
  assert.equal(price.mode, "flight");
  assert.equal(price.amount, 270);
  assert.ok(price.label.startsWith("单程机票"), `标签要写单程，实际：${price.label}`);
  assert.ok(price.note.includes("单程总价"), `说明要写单程总价，实际：${price.note}`);
  assert.ok(!price.note.includes("往返"), `不能把去程价说成往返，实际：${price.note}`);
});

test("不传 roundTrip：任何路径都不带 --back-date（默认单程）", async () => {
  const calls: string[] = [];
  await lookupTransportOptions({
    origin: "庚城",
    destination: "辛城",
    startDate: "2026-12-20",
    endDate: "2026-12-24",
    runner: makeRunner(calls, { direct: [], transit: [transitItem] }),
  });
  await lookupTransportPrice({
    origin: "壬城",
    destination: "癸城",
    startDate: "2026-12-20",
    endDate: "2026-12-24",
    runner: makeRunner(calls, { direct: [directItem] }),
  });
  assert.ok(calls.length > 0);
  assert.ok(!calls.some((c) => c.includes("--back-date")), `默认单程，不该出现往返查询：${calls.join(" | ")}`);
});

test("用户要往返：带返程日查一次，价格标签写往返、不再标单程", async () => {
  const calls: string[] = [];
  const price = await lookupTransportPrice({
    origin: "子城",
    destination: "丑城",
    startDate: "2026-12-20",
    endDate: "2026-12-25",
    roundTrip: true,
    runner: makeRunner(calls, { direct: [directItem] }),
  });

  const flightCalls = calls.filter((c) => c.startsWith("search-flight"));
  assert.equal(flightCalls.length, 1, `往返有票只该查一次，实际：${calls.join(" | ")}`);
  assert.ok(flightCalls[0]!.includes("--back-date 2026-12-25"), flightCalls[0]);
  assert.ok(price, "应能核出价格");
  assert.ok(price.label.startsWith("往返机票"), `标签要写往返，实际：${price.label}`);
  assert.ok(price.note.includes("往返总价"), `说明要写往返总价，实际：${price.note}`);
});

test("往返查询无票源：退一次单程（最多 2 次），如实标单程", async () => {
  const calls: string[] = [];
  /** 带 --back-date 的往返查询一律无票；单程查询有票。 */
  const runner = async (args: string[]): Promise<FlyAiRunResult> => {
    calls.push(args.join(" "));
    if (args[0] === "search-train") return envelope([]);
    if (args[0] !== "search-flight") return envelope([]);
    return envelope(args.includes("--back-date") ? [] : [directItem]);
  };
  const price = await lookupTransportPrice({
    origin: "寅城",
    destination: "卯城",
    startDate: "2026-12-20",
    endDate: "2026-12-25",
    roundTrip: true,
    runner,
  });

  const flightCalls = calls.filter((c) => c.startsWith("search-flight"));
  assert.equal(flightCalls.length, 2, `往返空 → 退一次单程，实际：${calls.join(" | ")}`);
  assert.ok(price);
  assert.ok(price.label.startsWith("单程机票"), `退成单程就必须如实标单程，实际：${price.label}`);
  assert.ok(price.note.includes("单程总价"), price.note);
});
