import test from "node:test";
import assert from "node:assert/strict";

/**
 * 住宿选择卡（行程定稿后的确定性附卡）。
 *
 * 断言点：
 *   - 载荷只来自飞猪 lookup 结果（名称/评分/档次/地址/位置/坐标/图/价/详情页），
 *     总价 = 每晚 × 晚数，距行程中心按坐标直算；
 *   - 体验模式全部脱敏（amount=null）→ pricePending + 待核价，绝不标实价；
 *   - lookup 空/抛错/超时 → 不附卡（done 不被拖住）；
 *   - 附卡链只认行程卡之后的位置，重复附卡去重，版式顺序 行程 → 住宿 → 简报。
 */

const { buildHotelSelectCard, planHotelNames } = await import(
  "../src/skills/travel-planning/travel-hotel-select.js"
);
const { attachTravelHotelSelectCard } = await import(
  "../src/services/deterministic-card-chain.js"
);
const { normalizeReplyCardLayout } = await import(
  "../src/services/reply-envelope.js"
);

const CARD_START = "[AGENT_RESULT_CARD_START]";
const CARD_END = "[AGENT_RESULT_CARD_END]";

function plan(overrides: Record<string, unknown> = {}) {
  return {
    planId: "plan-hotel-1",
    actorId: "tester@example.com",
    destination: "成都",
    title: "成都4日游",
    startDate: "2026-12-14",
    endDate: "2026-12-18",
    center: { latitude: 30.659, longitude: 104.063 },
    budgetTier: "high",
    days: [
      {
        date: "2026-12-14",
        items: [
          { type: "attraction", name: "宽窄巷子" },
          { type: "hotel", name: "成都博舍" },
        ],
      },
      { date: "2026-12-15", items: [{ type: "attraction", name: "武侯祠" }] },
      { date: "2026-12-16", items: [] },
      { date: "2026-12-17", items: [] },
      { date: "2026-12-18", items: [] },
    ],
    ...overrides,
  } as never;
}

function hotel(overrides: Record<string, unknown> = {}) {
  return {
    name: "成都博舍",
    amount: 1800,
    rating: 4.8,
    star: "豪华型",
    address: "锦江区笔帖式街81号",
    near: "近春熙路商圈",
    image: "https://img.example.com/bo.jpg",
    bookingUrl: "https://fliggy.example.com/hotel/1",
    latitude: 30.657,
    longitude: 104.083,
    ...overrides,
  };
}

function readPayload(card: Record<string, unknown>) {
  return card.extra as { hotelSelect: Record<string, any> };
}

// ==================== 载荷映射 ====================

test("buildHotelSelectCard 映射飞猪字段：晚数/日期/总价/距离/详情页", async () => {
  let seenArgs: Record<string, unknown> | null = null;
  const card = await buildHotelSelectCard({
    plan: plan(),
    lookup: async (args: Record<string, unknown>) => {
      seenArgs = args;
      return [
        hotel(),
        hotel({
          name: "成都春熙路希尔顿花园酒店",
          amount: 366,
          rating: undefined,
          star: "高档型",
          latitude: 30.66,
          longitude: 104.07,
          bookingUrl: "https://fliggy.example.com/hotel/2",
        }),
        hotel({
          name: "成都宽窄巷子希尔顿花园酒店",
          amount: null,
          star: "舒适型",
          latitude: 30.672,
          longitude: 104.052,
          bookingUrl: "https://fliggy.example.com/hotel/3",
        }),
        hotel({ name: "第四家不该出现", amount: 99 }),
      ] as never;
    },
  });

  assert.ok(card);
  assert.equal(card!.title, "住哪");
  assert.equal(card!.cardType, "travel_hotel_select");
  assert.ok(Array.isArray(card!.items));

  const data = readPayload(card!).hotelSelect as Record<string, any>;
  assert.equal(data.destination, "成都");
  assert.equal(data.checkIn, "2026-12-14");
  assert.equal(data.checkOut, "2026-12-18");
  assert.equal(data.nights, 4);
  assert.equal(data.dateLabel, "12月14日入住 · 12月18日退房 · 4 晚");
  assert.equal(data.pricePending, false);
  // 只能出 MAX_HOTELS 家
  assert.equal(data.hotels.length, 3);

  const first = data.hotels[0];
  assert.equal(first.name, "成都博舍");
  assert.equal(first.nightly, 1800);
  assert.equal(first.total, 7200);
  assert.equal(first.rating, 4.8);
  assert.equal(first.star, "豪华型");
  assert.equal(first.address, "锦江区笔帖式街81号");
  assert.equal(first.near, "近春熙路商圈");
  assert.equal(first.image, "https://img.example.com/bo.jpg");
  assert.equal(first.bookingUrl, "https://fliggy.example.com/hotel/1");
  assert.equal(first.fromPlan, true);
  assert.equal(typeof first.distanceKm, "number");
  assert.ok(first.distanceKm > 0 && first.distanceKm < 12);

  // 没评分的行不编评分
  assert.equal(data.hotels[1].rating, undefined);
  // 脱敏行如实待核价
  assert.equal(data.hotels[2].nightly, null);
  assert.equal(data.hotels[2].total, null);

  // 查询口径：中心 + 首站景点锚点 + 档次 + 晚数
  const args = seenArgs as Record<string, any>;
  assert.equal(args.city, "成都");
  assert.deepEqual(args.names, ["成都博舍"]);
  assert.equal(args.tier, "luxury");
  assert.equal(args.poiName, "宽窄巷子");
  assert.equal(args.maxDistanceKm, 12);
  assert.equal(args.limit, 3);
  assert.equal(args.checkIn, "2026-12-14");
  assert.equal(args.checkOut, "2026-12-18");
});

test("planHotelNames 按天去重且最多三家", () => {
  const names = planHotelNames(
    plan({
      days: [
        {
          date: "2026-12-14",
          items: [
            { type: "hotel", name: "A" },
            { type: "hotel", name: "A" },
            { type: "hotel", name: "B" },
          ],
        },
        { date: "2026-12-15", items: [{ type: "hotel", name: "C" }] },
        { date: "2026-12-16", items: [{ type: "hotel", name: "D" }] },
      ],
    }),
  );
  assert.deepEqual(names, ["A", "B", "C"]);
});

// ==================== 脱敏 / 失败边界 ====================

test("全部价格脱敏时 pricePending=true 且不把脱敏价当实价", async () => {
  const card = await buildHotelSelectCard({
    plan: plan(),
    lookup: async () =>
      [hotel({ amount: null }), hotel({ name: "某酒店", amount: null })] as never,
  });
  assert.ok(card);
  const data = readPayload(card!).hotelSelect as Record<string, any>;
  assert.equal(data.pricePending, true);
  assert.ok(data.hotels.every((h: any) => h.nightly === null && h.total === null));
  assert.match(data.note, /脱敏|下单页/);
});

test("lookup 空 / 抛错 / 超时都不附卡", async () => {
  assert.equal(
    await buildHotelSelectCard({ plan: plan(), lookup: async () => [] as never }),
    null,
  );
  assert.equal(
    await buildHotelSelectCard({
      plan: plan(),
      lookup: async () => {
        throw new Error("flyai down");
      },
    }),
    null,
  );
  const started = Date.now();
  assert.equal(
    await buildHotelSelectCard({
      plan: plan(),
      timeoutMs: 40,
      lookup: () => new Promise(() => {}),
    }),
    null,
  );
  assert.ok(Date.now() - started < 2_000);
});

test("缺城市或非法开始日期直接不建卡", async () => {
  let called = false;
  const lookup = async () => {
    called = true;
    return [] as never;
  };
  assert.equal(
    await buildHotelSelectCard({ plan: plan({ destination: "" }), lookup }),
    null,
  );
  assert.equal(
    await buildHotelSelectCard({ plan: plan({ startDate: "下周" }), lookup }),
    null,
  );
  assert.equal(called, false);
});

// ==================== 附卡与版式 ====================

function itineraryCard(): string {
  return `${CARD_START}\n${JSON.stringify({
    title: "成都4日游",
    cardType: "travel_itinerary",
    items: [],
  })}\n${CARD_END}`;
}

function briefCard(): string {
  return `${CARD_START}\n${JSON.stringify({
    title: "明日速览",
    cardKind: "travel_brief",
    items: [],
  })}\n${CARD_END}`;
}

const HOTEL_CARD = {
  title: "住哪",
  cardType: "travel_hotel_select",
  items: [{ type: "num", text: "成都博舍 · 4.8 分 · ¥1800/晚" }],
  extra: { hotelSelect: { destination: "成都", hotels: [{ name: "成都博舍" }] } },
};

test("attachTravelHotelSelectCard：只有行程卡在才附，且不重复附", () => {
  const itineraryOnly = `行程排好了\n\n${itineraryCard()}`;
  const attached = attachTravelHotelSelectCard(itineraryOnly, HOTEL_CARD);
  assert.ok(attached.includes('"cardType":"travel_hotel_select"'));
  assert.ok(attached.indexOf("travel_itinerary") < attached.indexOf("travel_hotel_select"));

  // 再附一次不产生第二张
  const again = attachTravelHotelSelectCard(attached, HOTEL_CARD);
  assert.equal(again, attached);

  // 没有行程卡不附
  const noItinerary = "只有一段说明";
  assert.equal(attachTravelHotelSelectCard(noItinerary, HOTEL_CARD), noItinerary);

  // 没有酒店卡原样返回
  assert.equal(attachTravelHotelSelectCard(itineraryOnly, undefined), itineraryOnly);
});

test("normalizeReplyCardLayout：正文在前，行程 → 住宿 → 简报", () => {
  const text = [
    "行程和住宿都在下面。",
    briefCard(),
    `${CARD_START}\n${JSON.stringify(HOTEL_CARD)}\n${CARD_END}`,
    itineraryCard(),
  ].join("\n\n");
  const out = normalizeReplyCardLayout(text);
  const prose = out.indexOf("行程和住宿都在下面。");
  const itinerary = out.indexOf("travel_itinerary");
  const hotel = out.indexOf("travel_hotel_select");
  const brief = out.indexOf("travel_brief");
  assert.ok(prose >= 0 && prose < itinerary, "正文应在卡片之前");
  assert.ok(itinerary < hotel, "住宿卡应跟在行程卡之后");
  assert.ok(hotel < brief, "简报卡应排在住宿卡之后");
});
