import test from "node:test";
import assert from "node:assert/strict";

/**
 * 交通卡（travel_booking.search 机票结果 → travel_flight）。
 *
 * 断言点：
 *   - 只有 extra.type=flight 的选项进卡，酒店/火车票结果回落通用报价卡；
 *   - 航班号/起降时刻/舱位/票价/来源结构化进 extra.flights，时刻压成「12-20 23:10」；
 *   - 缺价格的航班如实「价格以平台为准」，不编数字；
 *   - 非机票选项 / 空结果不产 travel_flight 卡。
 */

const { buildToolCard } = await import("../src/services/tool-card-registry.js");

function flightOption(
  opts: { id?: string; amountCny?: number | null; extra?: Record<string, unknown> } = {},
) {
  return {
    id: opts.id ?? "opt-flight-1",
    title: "CA1234 北京→三亚",
    amountCny: opts.amountCny === undefined ? 1280 : opts.amountCny,
    extra: {
      type: "flight",
      code: "CA1234",
      from: "北京首都T3",
      to: "三亚凤凰T1",
      departTime: "2026-12-20 23:10:00",
      arriveTime: "2026-12-21 03:05:00",
      seat: "经济舱",
      bookingUrl: "https://fliggy.example.com/flight/1",
      priceSource: "fliggy_live",
      ...(opts.extra ?? {}),
    },
  };
}

test("机票结果 → travel_flight 卡：航班号/时刻/舱位/票价/来源齐全", () => {
  const card = buildToolCard("travel_booking.search", {
    providerLabel: "飞猪 FlyAI",
    options: [
      flightOption(),
      flightOption({
        id: "opt-flight-2",
        amountCny: null,
        extra: {
          code: "HU7890",
          from: "北京大兴",
          to: "三亚凤凰T1",
          departTime: "2026-12-20 08:40:00",
          arriveTime: "2026-12-20 13:20:00",
          seat: "公务舱",
          bookingUrl: "",
        },
      }),
    ],
  });

  assert.ok(card);
  assert.equal(card!.cardType, "travel_flight");
  assert.equal(card!.title, "✈️ 实时航班");
  assert.match(card!.footer ?? "", /飞猪 FlyAI/);

  const flights = (card!.extra as Record<string, any>).flights as Array<
    Record<string, any>
  >;
  assert.equal(flights.length, 2);

  const first = flights[0];
  assert.equal(first.code, "CA1234");
  assert.equal(first.from, "北京首都T3");
  assert.equal(first.to, "三亚凤凰T1");
  assert.equal(first.departTime, "2026-12-20 23:10:00");
  assert.equal(first.arriveTime, "2026-12-21 03:05:00");
  assert.equal(first.seat, "经济舱");
  assert.equal(first.amountCny, 1280);
  assert.equal(first.bookingUrl, "https://fliggy.example.com/flight/1");
  assert.equal(first.priceSource, "fliggy_live");

  // 行文本：压过的时刻 + 航班号 + 航线 + 舱位 + 票价
  assert.match(card!.items[0].text, /12-20 23:10 – 12-21 03:05/);
  assert.match(card!.items[0].text, /CA1234/);
  assert.match(card!.items[0].text, /¥1280/);

  // 没价格的航班如实标注，不编数字
  assert.equal(flights[1].amountCny, null);
  assert.match(card!.items[1].text, /价格以平台为准/);
  assert.doesNotMatch(card!.items[1].text, /¥/);
});

test("非机票选项回落通用报价卡；纯机票结果不到卡时返回 null", () => {
  const hotelOnly = buildToolCard("travel_booking.search", {
    options: [
      {
        id: "opt-hotel-1",
        title: "亚龙湾某度假酒店",
        amountCny: 980,
        extra: { type: "hotel", priceSource: "fliggy_live" },
      },
    ],
  });
  assert.ok(hotelOnly);
  assert.notEqual(hotelOnly!.cardType, "travel_flight");

  assert.equal(buildToolCard("travel_booking.search", { options: [] }), null);
  assert.equal(
    buildToolCard("travel_booking.search", {
      options: [{ id: "x", extra: { type: "flight" } }],
    }),
    null,
    "缺航班号的选项不进卡",
  );
});
