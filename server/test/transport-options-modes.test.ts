import test from "node:test";
import assert from "node:assert/strict";

/**
 * 交通候选按「用户点名的出行方式」查询（2026-12-13）。
 *
 * 实测取证：用户答复「坐高铁」后，规划页的交通卡一步打了 6 次飞猪——机票直飞、
 * 3 条枢纽转机航段全是白查（调用方的结果池只取火车）。modes 让这一步只发必要的
 * 查询；缺省行为不变（机票 + 火车都查）。
 */

const { lookupTransportOptions } = await import(
  "../src/skills/travel-planning/travel-live-pricing.js"
);
type FlyAiRunResult = import("../src/services/booking/quote/flyai-quote-source.js").FlyAiRunResult;

/** 直飞查不到、火车有票的桩：记录每次调用的命令。 */
function makeRunner(calls: string[], opts: { directFlight: boolean; train: boolean }) {
  const ok = (items: unknown[]): FlyAiRunResult => ({
    ok: true,
    stdout: JSON.stringify({ status: 0, data: { itemList: items } }),
    stderr: "",
  });
  const leg = (no: string, priceField: Record<string, string>) => ({
    ...priceField,
    jumpUrl: "https://example.invalid/booking",
    journeys: [
      {
        totalDuration: "300",
        segments: [
          {
            marketingTransportNo: no,
            marketingTransportName: "测试",
            depCityName: "甲城",
            arrCityName: "乙城",
            depDateTime: "2026-12-20 08:00:00",
            arrDateTime: "2026-12-20 13:00:00",
            seatClassName: "二等座",
          },
        ],
      },
    ],
  });
  return async (args: string[]): Promise<FlyAiRunResult> => {
    const get = (flag: string): string => {
      const i = args.indexOf(flag);
      return i >= 0 ? (args[i + 1] as string) : "";
    };
    const cmd = args[0] ?? "";
    calls.push(`${cmd} ${get("--origin")}->${get("--destination")}`);
    if (cmd === "search-flight") {
      return ok(get("--destination") === "乙城" && opts.directFlight ? [leg("A1", { ticketPrice: "520.00" })] : []);
    }
    return ok(opts.train ? [leg("G1", { price: "300.00" })] : []);
  };
}

test("只点名高铁：不发任何机票查询，也不触发转机航段（直飞为空也不查）", async () => {
  const calls: string[] = [];
  const out = await lookupTransportOptions({
    origin: "甲城",
    originRegion: "测试省",
    destination: "乙城",
    startDate: "2026-12-20",
    endDate: "2026-12-22",
    runner: makeRunner(calls, { directFlight: false, train: true }),
    modes: ["train"],
  });

  assert.deepEqual(calls, ["search-train 甲城->乙城"], "只该有一次火车查询");
  assert.equal(out.trains.length, 1);
  assert.equal(out.trains[0]!.no, "G1");
  assert.equal(out.trains[0]!.amount, 300);
  assert.deepEqual(out.flights, []);
});

test("只点名机票：不发火车查询", async () => {
  const calls: string[] = [];
  const out = await lookupTransportOptions({
    origin: "甲城",
    destination: "乙城",
    startDate: "2026-12-20",
    runner: makeRunner(calls, { directFlight: true, train: true }),
    modes: ["flight"],
  });

  assert.deepEqual(calls, ["search-flight 甲城->乙城"]);
  assert.equal(out.flights.length, 1);
  assert.equal(out.flights[0]!.amount, 520);
  assert.deepEqual(out.trains, []);
});

test("只点名机票且无直飞：转机航段照常补查（全是机票查询）", async () => {
  const calls: string[] = [];
  const out = await lookupTransportOptions({
    origin: "甲城",
    originRegion: "测试省",
    destination: "乙城",
    startDate: "2026-12-20",
    runner: makeRunner(calls, { directFlight: false, train: true }),
    modes: ["flight"],
  });

  assert.ok(calls.length > 1, "无直飞时应继续查枢纽航段");
  assert.ok(calls.every((c) => c.startsWith("search-flight ")), calls.join(", "));
});

test("缺省不传 modes：机票 + 火车都查（行为不变）", async () => {
  const calls: string[] = [];
  const out = await lookupTransportOptions({
    origin: "甲城",
    destination: "乙城",
    startDate: "2026-12-20",
    runner: makeRunner(calls, { directFlight: true, train: true }),
  });

  assert.deepEqual(calls, ["search-flight 甲城->乙城", "search-train 甲城->乙城"]);
  assert.equal(out.flights.length, 1);
  assert.equal(out.trains.length, 1);
});

test("体验模式脱敏的火车价：选项保留、金额如实为 null（不受 modes 影响）", async () => {
  const masked: FlyAiRunResult = {
    ok: true,
    stdout: JSON.stringify({
      status: 0,
      systemMessage: "当前为体验模式",
      data: {
        itemList: [
          {
            price: "2xx",
            journeys: [
              {
                segments: [
                  {
                    marketingTransportNo: "V232",
                    depCityName: "兴义",
                    arrCityName: "厦门",
                    depDateTime: "2026-12-20 23:03:00",
                    arrDateTime: "2026-12-22 08:52:00",
                  },
                ],
              },
            ],
          },
        ],
      },
    }),
    stderr: "",
  };
  const out = await lookupTransportOptions({
    origin: "兴义",
    destination: "厦门",
    startDate: "2026-12-20",
    runner: async () => masked,
    modes: ["train"],
  });
  assert.equal(out.trains.length, 1);
  assert.equal(out.trains[0]!.no, "V232");
  assert.equal(out.trains[0]!.amount, null);
});
