/**
 * tool-card-registry 单元测试：结构异常/空数据/已含标记时的确定性回退。
 * 端到端行为（LLM 纯叙述 + toolResult → 直出卡）由 reply-format-golden 覆盖。
 */

import test from "node:test";
import assert from "node:assert/strict";

import {
  buildToolCard,
  tryAttachToolResultCard,
  attachWeatherResultCardFromExecuted,
} from "../src/services/tool-card-registry.js";

test("weather: full fields → weather card payload", () => {
  const p = buildToolCard("weather.get_local", {
    summary: "明天晴转多云",
    weatherText: "晴转多云",
    todayRangeC: "18–26",
    humidityPct: 62,
    windKmh: 8,
    peakRainPct: 10,
    clothingAdvice: "带薄外套",
    locationLabel: "上海",
  });
  assert.ok(p);
  assert.equal(p.cardType, "weather");
  assert.equal(p.title, "明天晴转多云");
  // 2026-11-04 定稿：低概率（10%）不进降水行，只留 天气/气温/湿度/风速 四项
  assert.equal(p.items.length, 4);
  // 2026-11-04 定稿：着装不放卡片（footer 不再承载 clothingAdvice），由 LLM 正文带出
  assert.equal(p.footer, undefined);
});

test("weather: missing weather fields → null（回退文本路由）", () => {
  assert.equal(buildToolCard("weather.get_local", { ok: true }), null);
  assert.equal(buildToolCard("weather.get_local", { weatherText: "" }), null);
});

test("calendar: tasks → schedule card，时间截取格式化（跨时区稳定）", () => {
  const p = buildToolCard("calendar", { action: "list_tasks", count: 2,
    tasks: [
      { title: "牙医复诊", nextRunAt: "2026-09-10T09:30:00" },
      { title: "给妈妈打电话", nextRunAt: "2026-09-11T20:00:00" },
    ],
  });
  assert.ok(p);
  assert.equal(p.cardType, "schedule");
  assert.deepEqual(p.items.map((i) => i.text), [
    "09-10 09:30 牙医复诊",
    "09-11 20:00 给妈妈打电话",
  ]);
});

test("calendar: 空 tasks → null", () => {
  assert.equal(buildToolCard("calendar", { action: "list_tasks", tasks: [] }), null);
  assert.equal(buildToolCard("calendar", { action: "list_tasks", }), null);
});

test("unregistered tool → null", () => {
  assert.equal(buildToolCard("notes.save", { ok: true }), null);
  assert.equal(buildToolCard("", { ok: true }), null);
});

test("shopping.pay.submit: ok → 支付确认按钮卡（actions 非空）", () => {
  const p = buildToolCard("shopping.pay.submit", {
    ok: true,
    summary: "已在内置浏览器打开收银台",
    orderId: "so_123",
    platform: "蜜雪冰城",
    amountCny: 9.9,
    paymentUrl: "https://cashier.alipay.com/x",
    browserMode: "shared",
  });
  assert.ok(p);
  // 2026-11 购物卡族满版化：支付确认卡是自绘的 shopping_pay（客户端据此渲染支付版面）
  assert.equal(p.cardType, "shopping_pay");
  assert.equal(p.actions?.length, 2);
  assert.equal(p.actions?.[0]?.id, "shopping_pay_done");
  assert.equal(p.actions?.[0]?.label, "我已完成支付，帮我确认");
  assert.deepEqual(p.actions?.[0]?.payload, { localOrderId: "so_123", platform: "蜜雪冰城" });
  assert.equal(p.actions?.[1]?.label, "稍后再说");
  assert.ok(p.items.some((i) => i.text.includes("¥9.9")));

  // 失败/缺单号 → null（回退文本路由，不打扰用户）
  assert.equal(buildToolCard("shopping.pay.submit", { ok: false, error: "x" }), null);
  assert.equal(buildToolCard("shopping.pay.submit", { ok: true }), null);
});

test("tryAttach: 前导正文 + 卡标记；异常输入 → null", () => {
  const out = tryAttachToolResultCard("查好了。", "wallet.get_balance", {
    balance: 42,
    currency: "CNY",
  });
  assert.ok(out);
  assert.ok(out.startsWith("查好了。"));
  assert.ok(out.includes("[AGENT_RESULT_CARD_START]"));

  assert.equal(tryAttachToolResultCard("x", "notes.save", { ok: true }), null);
  assert.equal(tryAttachToolResultCard("x", "wallet.get_balance", undefined), null);
  assert.equal(tryAttachToolResultCard("x", "wallet.get_balance", "not-object"), null);
  assert.equal(
    tryAttachToolResultCard("x", "weather.get_local", { ok: true }),
    null,
    "builder 建卡失败（字段缺失）→ null 回退",
  );
});

test("tryAttach: 正文已含结构化标记 → null（防双重包裹）", () => {
  const marked = "前导。[AGENT_RESULT_CARD_START]\n{}\n[AGENT_RESULT_CARD_END]";
  assert.equal(
    tryAttachToolResultCard(marked, "wallet.get_balance", { balance: 1 }),
    null,
  );
});

test("attachWeatherFromExecuted: tool-loop 天气回执 → weather 卡", () => {
  const out = attachWeatherResultCardFromExecuted(
    "王哥，明天有毛毛雨，出门带把伞。",
    [
      {
        toolName: "weather.get_local",
        result: {
          ok: true,
          summary: "明天兴义有毛毛雨",
          weatherText: "毛毛雨",
          todayRangeC: "19–25",
          humidityPct: 88,
          peakRainPct: 92,
          todayRainPeriod: "上午 9–12 点最明显",
          clothingAdvice: "出门带把伞，薄外套够了",
          locationLabel: "贵州 · 兴义",
        },
      },
    ],
  );
  assert.ok(out.startsWith("王哥，明天有毛毛雨，出门带把伞。"));
  assert.ok(out.includes("[AGENT_RESULT_CARD_START]"));
  assert.ok(out.includes('"cardType":"weather"'));
  // 用户定稿（2026-11-04）：不报概率百分比，只说清什么时候有雨
  assert.ok(out.includes("今天 上午 9–12 点有雨"), out);
  assert.ok(!out.includes("降水"), "降水行不再用「降水 N%」口径");
});

test("天气卡：低概率且无时段 → 不给降水行；高概率无时段 → 退整天口径", () => {
  const low = attachWeatherResultCardFromExecuted("看过了。", [
    {
      toolName: "weather.get_local",
      result: { weatherText: "多云", todayRangeC: "18–24", peakRainPct: 35 },
    },
  ]);
  assert.ok(!low.includes("有雨"), "35% 无时段不值得承诺下雨，降水行整行省略");
  const high = attachWeatherResultCardFromExecuted("看过了。", [
    {
      toolName: "weather.get_local",
      result: { weatherText: "阴", todayRangeC: "18–24", peakRainPct: 75 },
    },
  ]);
  assert.ok(high.includes("今天有雨"), high);
  assert.ok(!high.includes("降水"), "整天口径也不报百分号");
});

test("天气卡：focusDay=tomorrow 明日聚焦回执 → 只构建明天的行，不掺今天与实况", () => {
  const out = attachWeatherResultCardFromExecuted("明天有雨，记得带伞。", [
    {
      toolName: "weather.get_local",
      result: {
        ok: true,
        focusDay: "tomorrow",
        summary: "兴义 明日小雨，15–19°C，降水概率 100%（凌晨到深夜 0–24 点）。",
        weatherText: "小雨",
        tomorrowRangeC: "15°–19°",
        tomorrowRainPct: 100,
        tomorrowRainPeriod: "凌晨到深夜 0–24 点最明显",
        clothingAdvice: "薄外套；携带雨具（凌晨到深夜 0–24 点最明显）",
        locationLabel: "兴义",
      },
    },
  ]);
  assert.ok(out.includes("[AGENT_RESULT_CARD_START]"));
  assert.ok(out.includes('"cardType":"weather"'));
  // 明日聚焦：只有现象/气温区间/明天降雨行
  assert.ok(out.includes("小雨"), out);
  assert.ok(out.includes("气温 15°–19°"), out);
  assert.ok(out.includes("明天 凌晨到深夜 0–24 点有雨"), out);
  // 不掺今天的字段：无湿度/风速/今日区间/「今天」前缀行
  assert.ok(!out.includes("湿度"), out);
  assert.ok(!out.includes("风速"), out);
  assert.ok(!out.includes("今天"), "明日聚焦卡不应再出现今天的行");
});

test("attachWeatherFromExecuted: 多地调用 → 合并为一张多地卡", () => {
  const out = attachWeatherResultCardFromExecuted("两地都看过了。", [
    {
      toolName: "weather.get_local",
      result: { weatherText: "晴", todayRangeC: "20–28", locationLabel: "上海" },
    },
    {
      toolName: "weather.get_local",
      result: {
        weatherText: "小雨",
        todayRangeC: "18–24",
        peakRainPct: 70,
        clothingAdvice: "带伞",
        locationLabel: "杭州",
      },
    },
  ]);
  assert.ok(out.includes("[AGENT_RESULT_CARD_START]"));
  assert.ok(out.includes('"cardType":"weather"'));
  assert.ok(out.includes("上海 晴"));
  assert.ok(out.includes("杭州 小雨"));
  assert.ok(out.includes("今天有雨"), "高概率无时段退整天口径");
  // 2026-11-04 定稿：clothingAdvice 不再进卡 footer（留给 LLM 正文），footer 串化为空
  assert.ok(out.includes('"footer":""'));
});

test("attachWeatherFromExecuted: 无天气回执/正文已带标记 → 原文返回", () => {
  assert.equal(
    attachWeatherResultCardFromExecuted("普通回复。", [
      { toolName: "search_web", result: { items: [] } },
    ]),
    "普通回复。",
  );
  const marked =
    "已带卡。[AGENT_RESULT_CARD_START]\n{}\n[AGENT_RESULT_CARD_END]";
  assert.equal(
    attachWeatherResultCardFromExecuted(marked, [
      {
        toolName: "weather.get_local",
        result: { weatherText: "晴" },
      },
    ]),
    marked,
  );
});

test("flyai hotel: 酒店列表 → 带主图的住宿卡（图/价/评分/档次/详情链接/只读浏览）", () => {
  const p = buildToolCard("flyai", {
    ok: true,
    scene: "hotel",
    sceneLabel: "酒店",
    city: "阿勒泰",
    keyword: "禾木",
    checkInDate: "2026-12-30",
    checkOutDate: "2026-12-31",
    count: 2,
    items: [
      {
        name: "新疆喀纳斯禾木山庄",
        price: 573,
        rating: 4.8,
        rankLabel: "舒适型",
        address: "禾木景区内",
        brandName: "禾木品牌",
        decorationTime: "2023-11-01",
        interestsPoi: "近喀纳斯禾木山庄",
        latitude: 48.57691,
        longitude: 87.5312,
        image: "https://img.alicdn.com/a.jpg",
        bookingUrl: "https://router.feizhu.com/multi/webview?url=x",
      },
      { name: "阿勒泰禾木康莱德酒店", price: 5236, image: "https://img.alicdn.com/b.jpg" },
    ],
  });
  assert.ok(p);
  assert.equal(p.cardType, "travel_hotel_select", "酒店结果走富住宿卡而不是通用列表卡");
  assert.match(p.title, /住哪 · 阿勒泰 禾木/);
  const hs = (p.extra as { hotelSelect: Record<string, unknown> }).hotelSelect as {
    selectable: boolean;
    nights: number;
    dateLabel: string;
    pricePending: boolean;
    hotels: Array<Record<string, unknown>>;
  };
  assert.equal(hs.selectable, false, "查价结果没有选店流程");
  assert.equal(hs.nights, 1);
  assert.equal(hs.dateLabel, "12月30日入住 · 12月31日退房 · 1 晚");
  assert.equal(hs.pricePending, false);
  assert.equal(hs.hotels.length, 2);
  assert.equal(hs.hotels[0]!.image, "https://img.alicdn.com/a.jpg");
  assert.equal(hs.hotels[0]!.nightly, 573);
  assert.equal(hs.hotels[0]!.total, 573);
  assert.equal(hs.hotels[0]!.rating, 4.8);
  assert.equal(hs.hotels[0]!.star, "舒适型");
  assert.equal(hs.hotels[0]!.latitude, 48.57691);
  assert.equal(hs.hotels[0]!.longitude, 87.5312);
  assert.equal(hs.hotels[0]!.brandName, "禾木品牌");
  assert.equal(hs.hotels[0]!.decorationTime, "2023-11-01");
  assert.equal(hs.hotels[0]!.interestsPoi, "近喀纳斯禾木山庄");
  // 名称语义分组：禾木山庄归民宿/客栈且排在酒店前，康莱德归酒店
  assert.equal(hs.hotels[0]!.category, "homestay");
  assert.equal(hs.hotels[0]!.categoryLabel, "民宿/客栈");
  assert.equal(hs.hotels[1]!.name, "阿勒泰禾木康莱德酒店");
  assert.equal(hs.hotels[1]!.category, "hotel");
  assert.equal(hs.hotels[1]!.categoryLabel, "酒店");
  assert.equal(hs.hotels[0]!.bookingUrl, "https://router.feizhu.com/multi/webview?url=x");
});

test("flyai hotel: 缺日期按单晚起价展示；无主图时 items 仍有兜底清单", () => {
  const p = buildToolCard("flyai", {
    ok: true,
    scene: "hotel",
    sceneLabel: "酒店",
    city: "阿勒泰",
    count: 1,
    items: [{ name: "某民宿", price: 320 }],
  });
  assert.ok(p);
  const hs = (p.extra as { hotelSelect: Record<string, unknown> }).hotelSelect as {
    nights: number;
    dateLabel: string;
    hotels: Array<Record<string, unknown>>;
  };
  assert.equal(hs.nights, 1);
  assert.match(hs.dateLabel, /单晚起价/);
  assert.equal(hs.hotels[0]!.total, 320);
  assert.equal(p.items.length, 1);
  assert.match(p.items[0]!.text, /¥320 起 某民宿/);
});
