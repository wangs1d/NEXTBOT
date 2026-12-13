/**
 * 飞猪全场景发现（travel_booking.discover）单测。
 *
 * 不联网、不依赖 flyai CLI：用同形桩返回官方 data.itemList 结构，验证
 *   1) 8 个场景 → CLI 子命令与参数构造正确（筛选只来自调用方，不写死）；
 *   2) 各场景返回归一（价格/官图/链接/时刻/门票免费状态），脱敏价不当实价；
 *   3) 参数不足 / CLI 失败 / 体验模式如实回执，绝不编造条目。
 */

import assert from "node:assert/strict";
import test from "node:test";

import {
  buildFlyaiDiscoverArgs,
  discoverFlyai,
  parseFlyaiDiscoverScene,
  type FlyAiRunner,
} from "../src/services/booking/quote/index.js";
import { createTravelDiscoverHandler } from "../src/tools/capability-modules/travel-booking/handlers.js";
import { ToolRegistry, type ToolContext } from "../src/tools/tool-registry.js";
import {
  normalizeCompositeAction,
  registerCompositeTools,
  resolveCompositeAction,
  resolveCompositeCall,
  resolveEffectiveToolName,
} from "../src/external-model/composite-chat-tools.js";

const toolCtx: ToolContext = { sessionId: "discover-test", userId: "u-discover" };

function envelope(itemList: unknown[], systemMessage = "") {
  return { status: 0, message: "success", systemMessage, data: { itemList } };
}

function stubRunner(
  payload: unknown,
  calls: string[][],
  systemMessage = "",
): FlyAiRunner {
  return async (args) => {
    calls.push(args);
    if (payload instanceof Error) {
      return { ok: false, stdout: "", stderr: payload.message };
    }
    return { ok: true, stdout: JSON.stringify(envelope(payload as unknown[], systemMessage)), stderr: "" };
  };
}

function argsOf(scene: Parameters<typeof buildFlyaiDiscoverArgs>[0]): string[] {
  const built = buildFlyaiDiscoverArgs({ ...scene });
  assert.ok("args" in built, "应当构造出 CLI 参数");
  return built.args;
}

// ── 参数构造 ──

test("attraction：search-poi + 城市/关键词/等级/类型", () => {
  const args = argsOf({
    scene: "attraction",
    city: "三亚",
    keyword: "亚特兰蒂斯",
    poiLevel: 5,
    category: "theme park",
  });
  assert.deepEqual(args, [
    "search-poi",
    "--city-name",
    "三亚",
    "--keyword",
    "亚特兰蒂斯",
    "--poi-level",
    "5",
    "--category",
    "theme park",
  ]);
});

test("hotel：筛选全部来自入参（不写死星级/排序），关键词合并酒店名", () => {
  const args = argsOf({
    scene: "hotel",
    city: "上海",
    hotelName: "华尔道夫",
    keyword: "海景",
    poiName: "外滩",
    hotelStars: "4,5",
    hotelTypes: "hotel",
    hotelBedTypes: "king",
    maxPrice: 2000,
    sort: "price_asc",
    checkInDate: "2026-12-20",
    checkOutDate: "2026-12-22",
  });
  assert.deepEqual(args, [
    "search-hotel",
    "--dest-name",
    "上海",
    "--key-words",
    "华尔道夫 海景",
    "--poi-name",
    "外滩",
    "--hotel-stars",
    "4,5",
    "--hotel-types",
    "hotel",
    "--hotel-bed-types",
    "king",
    "--max-price",
    "2000",
    "--sort",
    "price_asc",
    "--check-in-date",
    "2026-12-20",
    "--check-out-date",
    "2026-12-22",
  ]);
  // 用户没提偏好时用平台相关度排序，不替用户选便宜/高分
  assert.equal(argsOf({ scene: "hotel", city: "上海" }).at(-2), "--sort");
  assert.equal(argsOf({ scene: "hotel", city: "上海" }).at(-1), "no_rank");
});

test("marriott_hotel：走万豪子命令，不传不支持的星级/住宿类型参数", () => {
  const args = argsOf({
    scene: "marriott_hotel",
    city: "三亚",
    hotelStars: "5",
    hotelTypes: "hotel",
    hotelBedTypes: "twin",
  });
  assert.equal(args[0], "search-marriott-hotel");
  assert.ok(!args.includes("--hotel-stars"));
  assert.ok(!args.includes("--hotel-types"));
  assert.ok(args.includes("--hotel-bed-types"));
});

test("flight/train：出发地/目的地必填，日期/航班号/舱位/排序编号", () => {
  const flight = argsOf({
    scene: "flight",
    from: "北京",
    to: "上海",
    departTime: "2026-12-20 08:30",
    code: "MU5107",
    seat: "经济舱",
    maxPrice: 1200,
  });
  assert.deepEqual(flight, [
    "search-flight",
    "--origin",
    "北京",
    "--destination",
    "上海",
    "--dep-date",
    "2026-12-20",
    "--transport-no",
    "MU5107",
    "--seat-class-name",
    "经济舱",
    "--max-price",
    "1200",
    "--sort-type",
    "3",
  ]);
  assert.equal(argsOf({ scene: "train", from: "北京", to: "上海" })[0], "search-train");
  const missing = buildFlyaiDiscoverArgs({ scene: "flight", from: "北京" });
  assert.ok("error" in missing && /from 和 to/.test(missing.error));
});

test("flight 全参数面：往返/日期范围/直飞·中转/时段/时长/中转城市都进 CLI", () => {
  const args = argsOf({
    scene: "flight",
    from: "北京",
    to: "上海",
    departTime: "2026-12-20 08:30",
    backDate: "2026-12-25",
    depDateStart: "2026-12-20",
    depDateEnd: "2026-12-22",
    backDateStart: "2026-12-25",
    backDateEnd: "2026-12-27",
    journeyType: "1",
    transferCity: "青岛",
    depHourStart: 6,
    depHourEnd: 12,
    arrHourStart: 8,
    arrHourEnd: 14,
    maxDurationHour: 3,
    sort: "4",
  });
  assert.deepEqual(args, [
    "search-flight",
    "--origin", "北京",
    "--destination", "上海",
    "--dep-date", "2026-12-20",
    "--dep-date-start", "2026-12-20",
    "--dep-date-end", "2026-12-22",
    "--back-date", "2026-12-25",
    "--back-date-start", "2026-12-25",
    "--back-date-end", "2026-12-27",
    "--journey-type", "1",
    "--transfer-city", "青岛",
    "--dep-hour-start", "6",
    "--dep-hour-end", "12",
    "--arr-hour-start", "8",
    "--arr-hour-end", "14",
    "--total-duration-hour", "3",
    "--sort-type", "4",
  ]);
  // 越界时段与非法中转类型不猜值、不传
  const clamped = argsOf({
    scene: "train",
    from: "北京",
    to: "上海",
    journeyType: "3",
    depHourStart: 24,
    depHourEnd: -1,
  });
  assert.ok(!clamped.includes("--journey-type"));
  assert.ok(!clamped.includes("--dep-hour-start"));
  assert.ok(!clamped.includes("--dep-hour-end"));
});

test("product/auto/package：语义查询与万豪套餐参数", () => {
  assert.deepEqual(argsOf({ scene: "product", query: "三亚 一日游" }), [
    "keyword-search",
    "--query",
    "三亚 一日游",
  ]);
  assert.deepEqual(argsOf({ scene: "auto", query: "带娃去迪士尼有什么推荐" }), [
    "ai-search",
    "--query",
    "带娃去迪士尼有什么推荐",
  ]);
  assert.deepEqual(
    argsOf({
      scene: "package",
      keyword: "三亚 度假",
      hotelName: "三亚万豪",
      city: "海南",
      sort: "price_asc",
    }),
    [
      "search-marriott-package",
      "--keyword",
      "三亚 度假",
      "--hotel-name",
      "三亚万豪",
      "--province-or-city",
      "海南",
      "--sort-type",
      "price_asc",
    ],
  );
  const noPackageKeyword = buildFlyaiDiscoverArgs({ scene: "package" });
  assert.ok("error" in noPackageKeyword);
});

test("参数不足不猜城市：景点/酒店缺 city 直接报错；未知 scene 归一为 null", () => {
  const attraction = buildFlyaiDiscoverArgs({ scene: "attraction" });
  assert.ok("error" in attraction && attraction.error.includes("city"));
  const hotel = buildFlyaiDiscoverArgs({ scene: "hotel" });
  assert.ok("error" in hotel && hotel.error.includes("city"));
  assert.equal(parseFlyaiDiscoverScene("attraction"), "attraction");
  assert.equal(parseFlyaiDiscoverScene("Flight"), "flight");
  assert.equal(parseFlyaiDiscoverScene("restaurant"), null);
});

// ── 返回归一 ──

test("attraction 解析门票实价/免费景点/官图/简介/坐标", async () => {
  const calls: string[][] = [];
  const runner = stubRunner(
    [
      {
        name: "故宫博物院",
        mainPic: "https://img.example/gugong.jpg",
        description: "明清两代皇宫",
        address: "北京市东城区景山前街4号",
        listRank: "景点榜第1名",
        poiLevel: 5,
        ticketInfo: { price: "¥60" },
        latitude: "39.9163",
        longitude: "116.3972",
      },
      {
        name: "天安门广场",
        mainPic: "https://img.example/tam.jpg",
        freePoiStatus: "FREE",
        ticketInfo: { price: "" },
      },
      { name: "", mainPic: "https://img.example/bad.jpg" },
    ],
    calls,
  );

  const result = await discoverFlyai({ scene: "attraction", city: "北京" }, runner);
  assert.equal(result.ok, true);
  assert.equal(calls[0]![0], "search-poi");
  assert.equal(result.items.length, 2, "无名字的脏条目要丢弃");
  const palace = result.items[0]!;
  assert.equal(palace.scene, "attraction");
  assert.equal(palace.name, "故宫博物院");
  assert.equal(palace.price, 60);
  assert.match(palace.priceNote ?? "", /门票参考价/);
  assert.equal(palace.level, 5);
  assert.equal(palace.rankLabel, "景点榜第1名");
  assert.equal(palace.latitude, 39.9163);
  assert.equal(palace.longitude, 116.3972);
  assert.equal(result.items[1]!.price, 0);
  assert.equal(result.items[1]!.priceNote, "免费景点");
});

test("hotel 解析价格/评分/官图/详情链接；脱敏价不当实价", async () => {
  const runner = stubRunner(
    [
      {
        name: "上海外滩华尔道夫酒店",
        price: "¥2,100",
        rate: "4.8",
        star: "豪华型",
        address: "上海市黄浦区中山东一路2号",
        mainPic: "https://img.example/waldorf.jpg",
        detailUrl: "https://h5.m.fliggy.com/hotel-detail?shId=1",
      },
      { name: "体验模式脱敏酒店", price: "¥2xx", detailUrl: "https://h5.m.fliggy.com/hotel-detail?shId=2" },
    ],
    [],
  );
  const result = await discoverFlyai({ scene: "hotel", city: "上海" }, runner);
  assert.equal(result.items.length, 2);
  const first = result.items[0]!;
  assert.equal(first.price, 2100);
  assert.equal(first.rating, 4.8);
  assert.equal(first.rankLabel, "豪华型");
  assert.equal(first.bookingUrl, "https://h5.m.fliggy.com/hotel-detail?shId=1");
  assert.equal(result.items[1]!.price, undefined, "¥2xx 不能被宽松匹配成 ¥2");
  assert.match(result.items[1]!.priceNote ?? "", /以飞猪页面为准/);
});

test("flight 解析航段/时刻/价格/预订链接；中转航段号用 / 连接", async () => {
  const runner = stubRunner(
    [
      {
        adultPrice: "¥400.0",
        jumpUrl: "https://h5.m.fliggy.com/flight-booking?orderToken=1",
        journeys: [
          {
            segments: [
              {
                depCityName: "北京",
                depDateTime: "2026-12-20 08:00",
                arrCityName: "上海",
                arrDateTime: "2026-12-20 10:20",
                marketingTransportName: "国航",
                marketingTransportNo: "CA1883",
                seatClassName: "经济舱",
              },
            ],
          },
        ],
      },
      {
        price: "¥880",
        journeys: [
          {
            segments: [
              { depCityName: "北京", marketingTransportNo: "MU1" },
              { arrCityName: "曼谷", marketingTransportNo: "MU2" },
            ],
          },
        ],
      },
    ],
    [],
  );
  const result = await discoverFlyai({ scene: "flight", from: "北京", to: "上海" }, runner);
  const direct = result.items[0]!;
  assert.equal(direct.scene, "flight");
  assert.equal(direct.name, "国航 CA1883");
  assert.equal(direct.from, "北京");
  assert.equal(direct.to, "上海");
  assert.equal(direct.departTime, "2026-12-20 08:00");
  assert.equal(direct.arriveTime, "2026-12-20 10:20");
  assert.equal(direct.seat, "经济舱");
  assert.equal(direct.price, 400);
  assert.equal(direct.bookingUrl, "https://h5.m.fliggy.com/flight-booking?orderToken=1");
  assert.equal(result.items[1]!.code, "MU1 / MU2");
});

test("product/package/auto 解析商品名/价格/官图/落地页", async () => {
  const productRunner = stubRunner(
    [
      {
        info: {
          title: "三亚蜈支洲岛一日游",
          picUrl: "https://img.example/wuzhizhou.jpg",
          price: "¥199",
          rate: "4.9",
          jumpUrl: "https://h5.m.fliggy.com/product/1",
        },
      },
    ],
    [],
  );
  const product = await discoverFlyai({ scene: "product", query: "三亚 一日游" }, productRunner);
  const item = product.items[0]!;
  assert.equal(item.scene, "product");
  assert.equal(item.name, "三亚蜈支洲岛一日游");
  assert.equal(item.price, 199);
  assert.equal(item.rating, 4.9);
  assert.equal(item.image, "https://img.example/wuzhizhou.jpg");
  assert.equal(item.bookingUrl, "https://h5.m.fliggy.com/product/1");

  const packageRunner = stubRunner(
    [
      {
        title: "三亚万豪2天1晚度假套餐",
        price: "¥1299",
        picUrl: "https://img.example/pkg.jpg",
        subTitle: "含双早 + 延迟退房",
        jumpUrl: "https://h5.m.fliggy.com/pkg/1",
      },
    ],
    [],
  );
  const pkg = await discoverFlyai({ scene: "package", city: "三亚" }, packageRunner);
  assert.equal(pkg.items[0]!.description, "含双早 + 延迟退房");

  const autoRunner = stubRunner(
    [{ info: { title: "上海迪士尼乐园门票", price: "¥475", picUrl: "https://img.example/disney.jpg" } }],
    [],
  );
  const auto = await discoverFlyai({ scene: "auto", query: "带娃去迪士尼有什么推荐" }, autoRunner);
  assert.equal(auto.items[0]!.name, "上海迪士尼乐园门票");
  assert.equal(auto.items[0]!.price, 475);
});

// ── 失败与诚实边界 ──

test("CLI 失败/参数不足：ok=false 并如实带原因，不返回条目", async () => {
  const failed = await discoverFlyai(
    { scene: "attraction", city: "北京" },
    async () => ({ ok: false, stdout: "", stderr: "HTTP 429 Trial limit reached" }),
  );
  assert.equal(failed.ok, false);
  assert.match(failed.error ?? "", /429/);
  assert.equal(failed.items.length, 0);

  const invalid = await discoverFlyai({ scene: "attraction" }, stubRunner([], []));
  assert.equal(invalid.ok, false);
  assert.match(invalid.error ?? "", /city/);
});

test("体验模式：note 如实提示价格受限；空结果不当成「确实没有」", async () => {
  const runner = stubRunner([], [], "活动太火爆，当前为体验模式，结果仅展示部分");
  const result = await discoverFlyai({ scene: "product", query: "三亚 一日游" }, runner);
  assert.equal(result.ok, true);
  assert.equal(result.items.length, 0);
  assert.match(result.note ?? "", /体验模式/);
  assert.match(result.note ?? "", /体验模式下未取到可用条目/);

  const emptyRunner = stubRunner([], []);
  const empty = await discoverFlyai({ scene: "product", query: "冷门关键词" }, emptyRunner);
  assert.match(empty.note ?? "", /平台没给数据≠确实没有/);
});

test("limit 截断展示但 total 保留真实条数", async () => {
  const runner = stubRunner(
    [
      { name: "A酒店", price: "¥100" },
      { name: "B酒店", price: "¥200" },
      { name: "C酒店", price: "¥300" },
    ],
    [],
  );
  const result = await discoverFlyai({ scene: "hotel", city: "成都", limit: 2 }, runner);
  assert.equal(result.items.length, 2);
  assert.equal(result.total, 3);
});

test("handler 注册契约：scene 必填、回执带 count/items/summary", async () => {
  const runner = stubRunner(
    [{ name: "广州天河希尔顿酒店", price: "¥980", detailUrl: "https://h5.m.fliggy.com/hotel-detail?shId=9" }],
    [],
  );
  const handler = createTravelDiscoverHandler(runner);
  const ok = (await handler(
    { scene: "hotel", city: "广州", poiName: "天河", hotelStars: "5" },
    toolCtx,
  )) as Record<string, unknown>;
  assert.equal(ok.ok, true);
  assert.equal(ok.scene, "hotel");
  assert.equal(ok.count, 1);
  assert.equal((ok.items as unknown[]).length, 1);
  assert.match(String(ok.summary), /飞猪酒店实时检索/);

  const bad = (await handler({ scene: "restaurant" }, toolCtx)) as Record<string, unknown>;
  assert.equal(bad.ok, false);
  assert.match(String(bad.error), /scene 必须是/);
});

// ── 复合工具 flyai（action 分流 8 个飞猪垂直场景） ──

test("flyai 复合：每个 action 归一为 discover 执行器，forwardAction 改写为对应 scene", () => {
  const expected: Record<string, { scene: string; params: Record<string, unknown> }> = {
    search_hotel: { scene: "hotel", params: { city: "上海" } },
    search_flight: { scene: "flight", params: { from: "北京", to: "上海" } },
    search_train: { scene: "train", params: { from: "北京", to: "上海" } },
    search_poi: { scene: "attraction", params: { city: "北京" } },
    keyword_search: { scene: "product", params: { query: "三亚 一日游" } },
    ai_search: { scene: "auto", params: { query: "带娃去迪士尼有什么推荐" } },
    marriott_hotel: { scene: "marriott_hotel", params: { city: "三亚" } },
    marriott_package: { scene: "package", params: { city: "三亚" } },
  };
  for (const [action, { scene, params }] of Object.entries(expected)) {
    const resolved = resolveCompositeCall("flyai", { action, ...params });
    assert.ok(resolved?.ok, `${action} 应能解析：${JSON.stringify(resolved)}`);
    assert.equal(resolved!.capability.effectiveTool, "travel_booking.discover");
    assert.equal(resolved!.input.action, scene, `${action} → scene=${scene}`);
    assert.equal(resolveEffectiveToolName("flyai", { action }), "travel_booking.discover");
  }
  // 8 个分支共用执行器：原工具名/旧名不得归一成某单一 action（否则会串场景）
  assert.equal(normalizeCompositeAction("flyai", "travel_booking.discover"), null);
  // 缺 action 且无参数时落到只读的语义搜索兜底
  assert.equal(resolveCompositeAction("flyai", {}), "ai_search");
});

test("flyai 复合：经 ToolRegistry 真实执行（action=search_poi → 飞猪景点结果）", async () => {
  const runner = stubRunner(
    [
      {
        name: "故宫博物院",
        ticketInfo: { price: "¥60" },
        mainPic: "https://img.example/gugong.jpg",
      },
    ],
    [],
  );
  const registry = new ToolRegistry();
  registry.register("travel_booking.discover", createTravelDiscoverHandler(runner));
  registerCompositeTools(registry);

  const executed = await registry.execute("flyai", { action: "search_poi", city: "北京" }, toolCtx);
  assert.equal(executed.ok, true, JSON.stringify(executed.result));
  const result = executed.result as Record<string, unknown>;
  assert.equal(result.ok, true);
  assert.equal(result.scene, "attraction");
  assert.equal(result.command, "search-poi");
  assert.equal((result.items as unknown[]).length, 1);
  assert.equal((result.items as Array<Record<string, unknown>>)[0]!.price, 60);
});

test("flyai 复合：分支必填缺失时由复合层校验拦下（不空打 CLI）", async () => {
  const calls: string[][] = [];
  const registry = new ToolRegistry();
  registry.register(
    "travel_booking.discover",
    createTravelDiscoverHandler(stubRunner([], calls)),
  );
  registerCompositeTools(registry);

  const missingTo = await registry.execute(
    "flyai",
    { action: "search_flight", from: "北京" },
    toolCtx,
  );
  assert.equal(missingTo.ok, false);
  assert.match(JSON.stringify(missingTo.result), /to/);
  assert.equal(calls.length, 0, "缺必填参数不应真的起 CLI");

  const unknown = await registry.execute("flyai", { action: "book_hotel" }, toolCtx);
  assert.equal(unknown.ok, false);
  assert.match(JSON.stringify(unknown.result), /INVALID_ACTION|未知 action/);
});

test("flyai 复合：8 个 action 都能真实执行到对应 flyai 子命令", async () => {
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["search_hotel", { city: "上海" }, "search-hotel"],
    ["search_flight", { from: "北京", to: "上海" }, "search-flight"],
    ["search_train", { from: "北京", to: "上海" }, "search-train"],
    ["search_poi", { city: "北京" }, "search-poi"],
    ["keyword_search", { query: "三亚 一日游" }, "keyword-search"],
    ["ai_search", { query: "带娃去迪士尼有什么推荐" }, "ai-search"],
    ["marriott_hotel", { city: "三亚" }, "search-marriott-hotel"],
    ["marriott_package", { city: "三亚" }, "search-marriott-package"],
  ];
  for (const [action, params, command] of cases) {
    const calls: string[][] = [];
    const registry = new ToolRegistry();
    registry.register(
      "travel_booking.discover",
      createTravelDiscoverHandler(stubRunner([], calls)),
    );
    registerCompositeTools(registry);
    const out = await registry.execute("flyai", { action, ...params }, toolCtx);
    assert.equal(out.ok, true, `${action} 执行失败：${JSON.stringify(out.result)}`);
    assert.equal(calls.length, 1, `${action} 应真实起一次 CLI`);
    assert.equal(calls[0]![0], command, `${action} 应调用 ${command}`);
    assert.equal((out.result as Record<string, unknown>).count, 0);
  }
});

