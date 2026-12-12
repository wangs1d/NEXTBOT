/**
 * 比价卡升级链路测试（2026-10-24）：
 *   1. shopping.compare.prices builder：缩略图（imageUrl）+ 整行可点（url）
 *      + 疑似同款标注 + 决策页入口行
 *   2. shopping.compare.watch builder：建档/列表卡
 *   3. shopping.compare.research builder：可点来源清单 + disclaimer
 *   4. ShoppingCompareService：CompareGroup 代表图透传 + onCompareResult →
 *      decisionPageUrl 回填
 *   5. 决策页存储 + 路由（POST 直投 / 页面取数 / 过期兜底）
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Fastify from "fastify";

import { buildToolCard } from "../src/services/tool-card-registry.js";
import {
  ShoppingCompareService,
  groupSameProducts,
  type TaggedProduct,
} from "../src/services/shopping-compare-service.js";
import type { ShoppingOrderService } from "../src/services/shopping-order-service.js";
import type { ToolContext } from "../src/tools/tool-registry.js";
import {
  getShoppingDecisionPage,
  recordShoppingDecisionPage,
} from "../src/services/shopping-decision-store.js";
import { registerShoppingDecisionRoutes } from "../src/routes/http/shopping-decision.js";
import { installTestIdentity } from "./support/test-identity.js";

/* ─────────────── 1. compare.prices builder ─────────────── */

function compareResultFixture(): Record<string, unknown> {
  return {
    ok: true,
    query: "Sony WH-1000XM5",
    groups: [
      {
        matchType: "exact",
        confidence: 1,
        minPriceCny: 1869,
        imageUrl: "https://img.example.com/xm5.jpg",
        offers: [
          {
            platform: "拼多多", title: "Sony WH-1000XM5 头戴降噪耳机", priceCny: 1869,
            shop: "百亿补贴", url: "https://pdd.com/xm5", imageUrl: "https://img.example.com/xm5.jpg",
          },
          { platform: "京东", title: "Sony WH-1000XM5 头戴降噪耳机", priceCny: 1899, url: "https://jd.com/xm5" },
        ],
      },
      {
        matchType: "similar",
        confidence: 0.72,
        minPriceCny: 1999,
        offers: [
          { platform: "抖音", title: "索尼 WH-1000XM5 头戴式耳机 国行", priceCny: 1999, url: "https://dy.com/x" },
        ],
      },
    ],
    bestOffer: { platform: "拼多多", priceCny: 1869, url: "https://pdd.com/xm5" },
  };
}

test("compare.prices 卡：行带缩略图、疑似同款标注；卡内不承载网页链接与决策页入口行", () => {
  const p = buildToolCard("shopping.compare.prices", {
    ...compareResultFixture(),
    decisionPageUrl: "/shopping/decision-page?id=abc123",
  });
  assert.ok(p);
  assert.equal(p.cardType, "price_compare");
  assert.ok(p.title.includes("比价结果"));
  // 两组报价（决策页不再作为卡内入口行）
  assert.equal(p.items.length, 2);
  const row0 = p.items[0]!;
  assert.ok(row0.text.includes("¥1869"), `实际：${row0.text}`);
  assert.ok(row0.text.includes("[拼多多]"));
  assert.ok(row0.text.includes("等2家"), `应标注组内报价数：${row0.text}`);
  assert.equal((row0 as { url?: unknown }).url, undefined);
  assert.equal(row0.thumbnailUrl, "https://img.example.com/xm5.jpg");
  const row1 = p.items[1]!;
  assert.ok(row1.text.includes("疑似同款"));
  assert.equal((row1 as { url?: unknown }).url, undefined);
  // 无图的组不产出 thumbnailUrl 字段
  assert.equal(row1.thumbnailUrl, undefined);
  assert.ok(!p.items.some((i) => i.text.includes("决策页")), "卡内不再有决策页入口行");
  // 专属卡结构化载荷：分组报价（客户端只展示，无跳转字段）
  assert.ok(p.priceCompare);
  assert.equal(p.priceCompare.groups.length, 2);
  assert.equal(p.priceCompare.groups[0]!.priceCny, 1869);
  assert.equal(p.priceCompare.groups[0]!.platform, "拼多多");
  assert.equal((p.priceCompare.groups[0] as { url?: unknown }).url, undefined);
  assert.equal(p.priceCompare.groups[0]!.image, "https://img.example.com/xm5.jpg");
  assert.equal(p.priceCompare.groups[0]!.offerCount, 2);
  assert.equal(p.priceCompare.groups[1]!.similar, true);
  assert.equal((p.priceCompare as { decisionPageUrl?: unknown }).decisionPageUrl, undefined);
  // footer 不回显「最低价 ¥X 来自 平台」搜索源内容（2026-10-28 移除，列表行已含价格与平台）
  assert.ok(!p.footer!.includes("来自 拼多多"));
  assert.ok(!p.footer!.includes("行可点"), `footer 不应再宣称可点跳转：${p.footer}`);
  assert.ok(p.footer!.includes("以下单结算页为准"));
});

test("compare.prices 卡：无图无链接的旧形态回执仍出卡（向后兼容）", () => {
  const p = buildToolCard("shopping.compare.prices", {
    query: "戴森 V8",
    groups: [
      {
        matchType: "exact",
        offers: [{ platform: "京东", title: "戴森 V8 Fluffy", priceCny: 1899, shop: "京东自营" }],
      },
    ],
  });
  assert.ok(p);
  assert.equal(p.items.length, 1);
  assert.equal((p.items[0] as { url?: unknown }).url, undefined);
  assert.equal(p.items[0]!.thumbnailUrl, undefined);
  // 无决策页存档时不追加入口行
  assert.ok(!p.items[0]!.text.includes("决策页"));
});

test("order.search 卡：单平台搜索与比价卡同版式（缩略图+报价行+最低价 footer，条目不挂链接）", () => {
  const p = buildToolCard("shopping.order.search", {
    ok: true,
    query: "小米 15",
    platform: "taobao",
    summary: "在taobao搜索「小米 15」找到 2 个商品",
    products: [
      { title: "小米15 御中版 12+256", price: 3799, shop: "能良数码官方旗舰店", url: "https://item.taobao.com/item.htm?id=1" },
      { title: "小米15 御中版 16+512", price: 4099, shop: "能良数码官方旗舰店", url: "https://item.taobao.com/item.htm?id=2" },
    ],
  });
  assert.ok(p);
  assert.equal(p.cardType, "");
  assert.ok(p.title!.includes("搜索结果：小米 15 · taobao"));
  assert.equal(p.items.length, 2);
  assert.ok(p.items[0]!.text.includes("¥3799"));
  assert.equal((p.items[0] as { url?: unknown }).url, undefined);
  assert.ok(p.footer!.includes("最低 ¥3799"));
  assert.ok(!p.footer!.includes("行可点"), `footer 不应再宣称可点跳转：${p.footer}`);
});

/* ─────────────── 2. compare.watch builder ─────────────── */

test("compare.watch 卡：add 建档 → 标题已建档 + 每条监控一行", () => {
  const p = buildToolCard("shopping.compare.watch", {
    ok: true,
    action: "add",
    summary: "已开始监控",
    count: 2,
    watches: [
      { watchId: "w1", query: "Sony WH-1000XM5", platform: "拼多多", targetPrice: 1700, lastPriceCny: 1869 },
      { watchId: "w2", query: "AirPods Pro", platform: "京东", targetPrice: 1500, lastPriceCny: null },
    ],
  });
  assert.ok(p);
  assert.equal(p.title, "降价监控 · 已建档");
  assert.equal(p.items.length, 2);
  assert.ok(p.items[0]!.text.includes("「Sony WH-1000XM5」@拼多多 目标 ≤¥1700（当前 ¥1869）"));
  assert.ok(p.items[1]!.text.includes("（待首次复查）"));
  assert.ok(p.footer!.includes("每 60 分钟"));
});

test("compare.watch 卡：空列表 / 失败回执 → null（回退文本路由）", () => {
  assert.equal(buildToolCard("shopping.compare.watch", { ok: true, action: "list", count: 0, watches: [] }), null);
  assert.equal(
    buildToolCard("shopping.compare.watch", { ok: false, error: "平台不支持", watches: [] }),
    null,
  );
});

/* ─────────────── 3. compare.research 不再出卡 ─────────────── */

test("compare.research 不出卡：调研资料清单只作模型素材（与搜索结果卡同形，已退役）", () => {
  const p = buildToolCard("shopping.compare.research", {
    ok: true,
    topic: "好医保 vs 平安e生保",
    summary: "检索到 2 条资料",
    sources: [
      {
        title: "百万医疗险横向测评（2026 版）",
        snippet: "从保费/保额/免赔额/续保四个维度对比",
        url: "https://example.com/review",
        source: "测评站",
      },
      { title: "好医保长期医疗条款摘要", url: "https://example.com/t1", source: "官方" },
    ],
    disclaimer: "以上为网页调研结果，仅供参考。",
  });
  assert.equal(
    p,
    null,
    "调研比价的 sources 是网页资料清单，不再以卡片形式铺给用户（对比表由正文承载）",
  );
});

/* ─────────────── 4. Service：代表图 + 决策页回填 ─────────────── */

function stubOrderService(
  productsByPlatform: Record<string, Array<{ title: string; price?: number; url?: string; imageUrl?: string; shop?: string }>>,
): ShoppingOrderService {
  return {
    listSupportedPlatforms: () => Object.keys(productsByPlatform),
    // 缺省比价集合 = 匿名平台 + 该用户已有授权 Cookie 的登录平台；
    // 本 stub 把这些平台都当作已授权（否则缺省集合为空，comparePrices 直接判「未指定有效平台」）
    listPlatformsWithCookies: async (_actorId: string, platforms: string[]) =>
      platforms.filter((p) => p in productsByPlatform),
    // 测试环境没有可见浏览器：比价走无头并发路径
    canUseVisibleBrowser: () => false,
    searchProduct: async (_ctx: unknown, platform: string) => ({
      ok: true,
      products: productsByPlatform[platform] ?? [],
    }),
  } as unknown as ShoppingOrderService;
}

function makeCtx(): ToolContext {
  return { sessionId: "test-cards", userId: "user-cards" };
}

test("groupSameProducts：组代表图取组内首个带 imageUrl 的报价", () => {
  const tagged: TaggedProduct[] = [
    { platform: "jd", product: { title: "Sony WH-1000XM5 头戴降噪耳机", price: 1899 } },
    {
      platform: "pdd",
      product: {
        title: "Sony WH-1000XM5 头戴降噪耳机",
        price: 1869,
        imageUrl: "https://img.example.com/xm5.jpg",
      },
    },
  ];
  const groups = groupSameProducts(tagged);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.imageUrl, "https://img.example.com/xm5.jpg");
});

test("comparePrices：onCompareResult 返回 id → 回执携带 decisionPageUrl", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "npc-"));
  try {
    const seen: Array<Record<string, unknown>> = [];
    const service = new ShoppingCompareService({
      shoppingOrderService: stubOrderService({
        pdd: [{ title: "Sony WH-1000XM5 头戴降噪耳机", price: 1869, url: "https://pdd.com/x", imageUrl: "https://img/x.jpg" }],
        jd: [{ title: "Sony WH-1000XM5 头戴降噪耳机", price: 1899, url: "https://jd.com/x" }],
      }),
      onCompareResult: (_actorId, payload) => {
        seen.push(payload as unknown as Record<string, unknown>);
        return "dp_test_id";
      },
      dataDir,
    });
    const res = await service.comparePrices(makeCtx(), "Sony WH-1000XM5");
    assert.ok(res.ok);
    assert.equal(seen.length, 1);
    const payload = seen[0]!;
    assert.equal(payload.query, "Sony WH-1000XM5");
    assert.ok(payload.groups);
    const typed = res as unknown as Record<string, unknown>;
    assert.equal(typed.decisionPageUrl, "/shopping/decision-page?id=dp_test_id");
    assert.ok(typed.fetchedAt);
    await service.flush(); // 价格历史异步落盘，先等写完再清临时目录
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("comparePrices：onCompareResult 抛异常不影响比价回执", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "npc-"));
  try {
    const service = new ShoppingCompareService({
      shoppingOrderService: stubOrderService({
        pdd: [{ title: "Sony WH-1000XM5", price: 1869 }],
      }),
      onCompareResult: () => {
        throw new Error("store down");
      },
      dataDir,
    });
    const res = await service.comparePrices(makeCtx(), "Sony WH-1000XM5");
    assert.ok(res.ok);
    assert.equal((res as unknown as Record<string, unknown>).decisionPageUrl, undefined);
    await service.flush();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("comparePrices：平台把页面拦到登录页 → 面板留在登录页，其余平台改走无头继续取数", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "npc-"));
  const calls: string[] = [];
  const visibleCalls: string[] = [];
  try {
    const service = new ShoppingCompareService({
      shoppingOrderService: {
        listSupportedPlatforms: () => ["jd", "pdd", "taobao"],
        canUseVisibleBrowser: () => true,
        searchProduct: async (
          _ctx: unknown,
          platform: string,
          _query: unknown,
          _opts: unknown,
          gate: { preferHeadless?: boolean } = {},
        ) => {
          calls.push(platform);
          if (!gate.preferHeadless) visibleCalls.push(platform);
          if (platform === "pdd") {
            return { ok: false, error: "等待扫码登录超时（20s）", retryable: true, loginRequired: { platform: "pdd" } };
          }
          return {
            ok: true,
            products: [{ title: "红牛维生素功能饮料250ml*24罐 整箱", price: platform === "jd" ? 129 : 135 }],
          };
        },
      } as unknown as ShoppingOrderService,
      dataDir,
    });
    const res = await service.comparePrices(makeCtx(), "红牛", { platforms: ["jd", "pdd", "taobao"] });
    assert.ok(res.ok);
    const typed = res as unknown as Record<string, unknown>;
    // 登录墙不再中断取数：后续平台回落无头通道继续跑（2026-11-02 行为变更，
    // 修复「比价只拿到一家」的代码层根因），可见面板只停在登录页等交接。
    assert.deepEqual(calls, ["jd", "pdd", "taobao"], "被墙平台之后其余平台仍要继续取数");
    // jd 正常、pdd 首次尝试仍走可见通道（面板尚未被占用）；pdd 被墙后 taobao 必须走无头
    assert.deepEqual(visibleCalls, ["jd", "pdd"], "登录墙后的平台必须走无头通道，不得把可见面板从登录页导航走");
    assert.deepEqual(typed.loginRequired, { platform: "pdd", label: "拼多多" });
    assert.ok(String(typed.summary).includes("拼多多需要登录"), `summary 要说明哪个平台在等登录：${typed.summary}`);
    // handoff 链路必须保留：登录墙平台进一次交接（建等待步 + 回执带 instruction/doneAction）
    const handoff = typed.handoff as { platforms: string[]; labels: string[]; reason: string; instruction: string; doneAction: string };
    assert.ok(handoff, "登录墙必须产出 handoff（交人补价），不能静默放弃");
    assert.deepEqual(handoff.platforms, ["pdd"]);
    assert.deepEqual(handoff.labels, ["拼多多"]);
    assert.equal(handoff.reason, "login");
    assert.ok(handoff.instruction.includes("登录") && handoff.instruction.includes("我已完成"), `交接指引要可执行：${handoff.instruction}`);
    assert.equal(handoff.doneAction, "我已完成");
    // 被墙平台之后的平台照常出报价（淘宝走无头取到数）
    const groups = typed.groups as Array<{ offers: Array<{ platform: string }> }>;
    const groupPlatforms = groups.flatMap((g) => g.offers.map((o) => o.platform));
    assert.ok(groupPlatforms.includes("taobao"), `淘宝报价不应因拼多多登录墙丢失：${JSON.stringify(groupPlatforms)}`);
    await service.flush();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("comparePrices：规格冲突（2罐 vs 24瓶）→ bestIndex=null，summary 不宣称最低价", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "npc-"));
  try {
    const service = new ShoppingCompareService({
      shoppingOrderService: stubOrderService({
        taobao: [{ title: "红牛维生素功能饮料250ml*2罐装 中国红牛", price: 21 }],
        jd: [{ title: "红牛维生素功能饮料250ml*24瓶 整箱装", price: 118 }],
      }),
      dataDir,
    });
    const res = await service.comparePrices(makeCtx(), "红牛维生素功能饮料");
    assert.ok(res.ok);
    const typed = res as Extract<typeof res, { ok: true }>;
    assert.equal(typed.groups.length, 2, "规格冲突应各自成组");
    assert.equal(typed.bestIndex, null, "不同规格不构成同规格比价");
    assert.ok(!typed.summary.includes("最低"), `summary 不得宣称最低价：${typed.summary}`);
    await service.flush();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("comparePrices：型号子集（写法繁简）、数量无冲突 → bestIndex=0 可比", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "npc-"));
  try {
    const service = new ShoppingCompareService({
      shoppingOrderService: stubOrderService({
        jd: [{ title: "戴森吹风机 HD08 紫红色", price: 3199 }],
        // 标题不能含「支架」等配件词：配件闸会把它当非主体商品丢弃（本用例要测的是型号子集可比性）
        pdd: [{ title: "戴森吹风机 HD08 AMR07 紫红色", price: 3299 }],
      }),
      dataDir,
    });
    const res = await service.comparePrices(makeCtx(), "戴森吹风机 HD08");
    assert.ok(res.ok);
    const typed = res as Extract<typeof res, { ok: true }>;
    assert.equal(typed.groups.length, 2, "规格集不等的写法各自成组");
    assert.equal(typed.bestIndex, 0, "数量规格一致、型号互为子集 → 最低价可标");
    assert.ok(typed.summary.includes("最低 ¥3199"), `summary：${typed.summary}`);
    await service.flush();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("comparePrices：普通空结果/读取失败不交人（只如实标注，不误判成需要登录）", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "npc-"));
  const handoffs: Array<Record<string, unknown>> = [];
  try {
    const service = new ShoppingCompareService({
      shoppingOrderService: {
        listSupportedPlatforms: () => ["jd", "pdd", "taobao"],
        canUseVisibleBrowser: () => true,
        searchProduct: async (_ctx: unknown, platform: string) => {
          if (platform === "taobao") {
            return { ok: true, products: [{ title: "Sony WH-1000XM5 降噪耳机", price: 1869 }] };
          }
          // 页面正常落页、但没有解析到匹配商品（无 human-required 信号）
          return {
            ok: true,
            products: [],
            summary: `在${platform}搜索「Sony WH-1000XM5」未找到商品（可能无匹配或页面结构变更）`,
          };
        },
      } as unknown as ShoppingOrderService,
      onUserActionRequired: (info) => handoffs.push(info as unknown as Record<string, unknown>),
      dataDir,
    });
    const res = await service.comparePrices(makeCtx(), "Sony WH-1000XM5", { platforms: ["jd", "pdd", "taobao"] });
    assert.ok(res.ok);
    const typed = res as unknown as Record<string, unknown>;
    assert.equal(handoffs.length, 0, "普通空结果不触发交接（主流 Agent 只在 human-required 时交人）");
    assert.equal(typed.handoff, undefined);
    const unavailable = typed.unavailablePlatforms as Array<{ platform: string; reason: string; humanRequired: boolean }> | undefined;
    assert.equal(unavailable?.length, 2);
    assert.ok(unavailable!.every((u) => u.reason === "no_data" && u.humanRequired === false));
    assert.ok(String(typed.summary).includes("这次没取到报价"), `summary 如实说明：${typed.summary}`);
    assert.ok(!String(typed.summary).includes("需要登录"), `不得把普通失败写成需要登录：${typed.summary}`);
    await service.flush();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("comparePrices：登录墙 + 普通空结果 → 只有需要登录的平台进入一次 handoff", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "npc-"));
  const handoffs: Array<Record<string, unknown>> = [];
  try {
    const service = new ShoppingCompareService({
      shoppingOrderService: {
        listSupportedPlatforms: () => ["jd", "pdd"],
        canUseVisibleBrowser: () => true,
        searchProduct: async (_ctx: unknown, platform: string) => {
          if (platform === "pdd") {
            return { ok: false, error: "等待扫码登录超时（20s）", retryable: true, loginRequired: { platform: "pdd" } };
          }
          return { ok: true, products: [] };
        },
      } as unknown as ShoppingOrderService,
      onUserActionRequired: (info) => handoffs.push(info as unknown as Record<string, unknown>),
      dataDir,
    });
    const res = await service.comparePrices(makeCtx(), "红牛", { platforms: ["jd", "pdd"] });
    assert.equal(res.ok, false, "全部平台失败时如实返回失败");
    const typed = res as unknown as Record<string, unknown>;
    assert.equal(handoffs.length, 1);
    const info = handoffs[0]!;
    assert.equal(info.reason, "login");
    assert.deepEqual(info.platforms, ["pdd"], "普通空结果的京东不并入交接");
    assert.deepEqual(info.platformLabels, ["拼多多"]);
    assert.ok(String(typed.error).includes("我已完成"), `失败回执要带交接指引：${typed.error}`);
    assert.ok((typed.handoff as { instruction?: string }).instruction!.includes("扫码登录"));
    const unavailable = typed.unavailablePlatforms as Array<{ platform: string; humanRequired: boolean }> | undefined;
    assert.equal(unavailable?.length, 2);
    assert.equal(unavailable!.find((u) => u.platform === "jd")!.humanRequired, false);
    assert.equal(unavailable!.find((u) => u.platform === "pdd")!.humanRequired, true);
    await service.flush();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("comparePrices：验证码拦截 → captcha handoff（原因与文案对准安全验证）", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "npc-"));
  const handoffs: Array<Record<string, unknown>> = [];
  try {
    const service = new ShoppingCompareService({
      shoppingOrderService: {
        listSupportedPlatforms: () => ["jd", "taobao"],
        canUseVisibleBrowser: () => true,
        searchProduct: async (_ctx: unknown, platform: string) => {
          if (platform === "jd") {
            return {
              ok: false,
              error: "搜索失败：需要完成安全验证",
              retryable: true,
              humanRequired: { platform: "jd", reason: "captcha", evidence: "正文命中「安全验证」" },
            };
          }
          return { ok: true, products: [{ title: "Sony WH-1000XM5", price: 1869 }] };
        },
      } as unknown as ShoppingOrderService,
      onUserActionRequired: (info) => handoffs.push(info as unknown as Record<string, unknown>),
      dataDir,
    });
    // taobao 先成功；jd 撞验证页后停止（浏览器留在验证页，不再导航走）
    const res = await service.comparePrices(makeCtx(), "Sony WH-1000XM5", { platforms: ["taobao", "jd"] });
    assert.ok(res.ok);
    const typed = res as unknown as Record<string, unknown>;
    assert.equal(handoffs.length, 1);
    assert.equal(handoffs[0]!.reason, "captcha");
    assert.deepEqual(handoffs[0]!.platformLabels, ["京东"]);
    const handoff = typed.handoff as { reason?: string; instruction?: string } | undefined;
    assert.equal(handoff?.reason, "captcha");
    assert.ok(handoff!.instruction!.includes("安全验证"));
    assert.ok(String(typed.summary).includes("需要完成安全验证"));
    await service.flush();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

/* ─────────────── 5. 决策页存储 + 路由 ─────────────── */

function decisionPayload(): Record<string, unknown> {
  return {
    actorId: "user-cards",
    query: "Sony WH-1000XM5",
    searchedPlatforms: ["pdd", "jd"],
    groups: [
      {
        matchType: "exact",
        minPriceCny: 1869,
        imageUrl: "https://img.example.com/xm5.jpg",
        offers: [
          { platform: "拼多多", title: "Sony WH-1000XM5", priceCny: 1869, url: "https://pdd.com/x" },
        ],
      },
    ],
    bestOffer: { platform: "拼多多", priceCny: 1869, url: "https://pdd.com/x" },
    fetchedAt: 1761270000000,
  };
}

test("决策页存储：record → get 幂等取回；未知 id → null", () => {
  const id = recordShoppingDecisionPage(decisionPayload() as Parameters<typeof recordShoppingDecisionPage>[0]);
  assert.ok(id.length >= 8);
  const got = getShoppingDecisionPage(id);
  assert.ok(got);
  assert.equal(got!.query, "Sony WH-1000XM5");
  assert.equal(getShoppingDecisionPage("no_such_id"), null);
});

test("决策页路由：POST 直投 → 页面 HTML 可载 → :id 取数渲染", async () => {
  const app = Fastify();
  registerShoppingDecisionRoutes(app);
  await app.ready();

  const post = await app.inject({
    method: "POST",
    url: "/shopping/decision-pages",
    payload: decisionPayload(),
  });
  assert.equal(post.statusCode, 200);
  const { id, url } = post.json() as { id: string; url: string };
  assert.ok(id);
  assert.equal(url, `/shopping/decision-page?id=${id}`);

  const page = await app.inject({ method: "GET", url: "/shopping/decision-page" });
  assert.equal(page.statusCode, 200);
  assert.match(page.headers["content-type"] as string, /text\/html/);
  assert.ok(page.body.includes("比价决策"), "页面标识");
  assert.ok(page.body.includes("/shopping/decision-pages/"), "页面要同源取数");

  const data = await app.inject({ method: "GET", url: `/shopping/decision-pages/${id}` });
  assert.equal(data.statusCode, 200);
  const json = data.json() as { query?: string; groups?: unknown[] };
  assert.equal(json.query, "Sony WH-1000XM5");
  assert.ok(Array.isArray(json.groups) && json.groups.length === 1);

  const missing = await app.inject({ method: "GET", url: "/shopping/decision-pages/does_not_exist" });
  assert.equal(missing.statusCode, 404);

  const badPost = await app.inject({
    method: "POST",
    url: "/shopping/decision-pages",
    payload: { noQuery: true },
  });
  assert.equal(badPost.statusCode, 400);

  await app.close();
});

test("决策页路由：POST /shopping/compare 只读触发（缺服务 503 / 缺 query 400 / 正常透传）", async () => {
  // 缺服务 → 503（比价服务未装配）
  const appNoDeps = Fastify();
  registerShoppingDecisionRoutes(appNoDeps);
  await appNoDeps.ready();
  const s503 = await appNoDeps.inject({
    method: "POST",
    url: "/shopping/compare",
    payload: { query: "x" },
  });
  assert.equal(s503.statusCode, 503);
  await appNoDeps.close();

  // 带服务：透传 query/platforms 到 comparePrices，回执原样返回；
  // 身份（2026-12-12）从请求凭据裁决，body.actorId 不再参与。
  const calls: Array<{ query: string; opts: Record<string, unknown>; ctx: unknown }> = [];
  const stubService = {
    comparePrices: async (ctx: unknown, query: string, opts: Record<string, unknown>) => {
      calls.push({ query, opts, ctx });
      return { ok: true, query, decisionPageUrl: "/shopping/decision-page?id=t1" };
    },
  } as unknown as ShoppingCompareService;
  const app = Fastify();
  registerShoppingDecisionRoutes(app, { shoppingCompareService: stubService });
  installTestIdentity(app, "u1", "token");
  await app.ready();

  const missing = await app.inject({
    method: "POST",
    url: "/shopping/compare",
    payload: { noQuery: true },
  });
  assert.equal(missing.statusCode, 400);

  const okRes = await app.inject({
    method: "POST",
    url: "/shopping/compare",
    payload: { query: "iPhone 16 128G", platforms: ["jd", "taobao"], actorId: "someone-else", limit: 3 },
  });
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.json().ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.query, "iPhone 16 128G");
  const opts = calls[0]!.opts as { platforms?: string[]; limit?: number };
  assert.deepEqual(opts.platforms, ["jd", "taobao"]);
  assert.equal(opts.limit, 3);
  const ctx = calls[0]!.ctx as { userId?: string };
  assert.equal(ctx.userId, "u1", "归属恒为裁决身份，自报 actorId 被忽略");

  await app.close();
});

/* ─────────────── 2026-11-13 阶段化交付协议（P0-1/P0-3/P0-4） ─────────────── */

/**
 * 登录闸门（2026-11-13 P0-3）：预检探到需要登录的平台时，
 * **必须挂起任务、不产出任何报价**。
 *
 * 用户投诉原文：「说让我补京东的登录之后再补」+「要求把所有消息收齐再完成」——
 * 旧实现是边取边撞墙，免登录平台取完价就返回 ok:true，LLM 拿到数据直接
 * 总结输出，用户看到的是半成品答案 + 一句「京东之后补」。
 */
test("P0-3 登录闸门：预检命中登录墙 → 挂起任务，不产出任何报价", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "npc-gate-"));
  const fetched: string[] = [];
  const probed: string[] = [];
  const pushedQrs: string[][] = [];
  try {
    const service = new ShoppingCompareService({
      shoppingOrderService: {
        listSupportedPlatforms: () => ["jd", "pdd", "suning"],
        listPlatformsWithCookies: async () => [],
        canUseVisibleBrowser: () => false,
        // 预检：jd 需要登录，pdd 匿名可读
        probeLoginWall: async (_ctx: unknown, platform: string) => {
          probed.push(platform);
          return platform === "jd"
            ? { required: true, reason: "login" as const }
            : { required: false };
        },
        // 批量推码
        pushBatchLoginQrs: async (_ctx: unknown, platforms: string[]) => {
          pushedQrs.push([...platforms]);
          return new Map(platforms.map((p) => [p, `/agent/images/${p}-qr.png`]));
        },
        searchProduct: async (_ctx: unknown, platform: string) => {
          fetched.push(platform);
          return { ok: true, summary: "ok", products: [], platform };
        },
      } as unknown as ShoppingOrderService,
      dataDir,
    });

    const res = (await service.comparePrices(
      makeCtx(),
      "Sony WH-1000XM5",
      { platforms: ["jd", "pdd", "suning"] },
    )) as Record<string, unknown>;

    // 关键断言：本轮**不产出报价**（不是 ok:true 的半成品）
    assert.equal(res.ok, false, "命中登录墙时不得返回 ok:true");
    assert.equal(res.groups, undefined, "命中登录墙时不得产出报价分组");
    assert.equal(res.awaitingLogin, true, "应标记 awaitingLogin");
    assert.equal(res.summary, undefined);

    // 预检发生在取价**之前**
    assert.ok(probed.includes("jd"), `应预检 jd：${probed.join(",")}`);
    assert.ok(
      fetched.length === 0 || !fetched.includes("jd"),
      `命中登录墙的平台不应进入取价：${fetched.join(",")}`,
    );

    // 登录信息完整：平台名单 + handoff 指引
    const loginRequired = res.loginRequired as
      | { platforms?: string[]; platformLabels?: string[] }
      | undefined;
    assert.ok(loginRequired?.platforms?.includes("jd"), "应点名待登录平台");
    assert.ok(
      (loginRequired?.platformLabels ?? []).length >= 1,
      "应给出平台中文名",
    );
    const handoff = res.handoff as { instruction?: string; reason?: string } | undefined;
    assert.equal(handoff?.reason, "login");
    assert.ok(
      handoff?.instruction?.includes("二维码"),
      `handoff 指引应说明二维码已推：${handoff?.instruction}`,
    );
    await service.flush();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

/**
 * 事实清单（P0-4）：未取到报价的平台必须**显式**出现在清单里，
 * 模型才没有空间去编造「淘宝的价格」。
 */
test("P0-4 收齐闸门：事实清单分列已取到/未取到，模型只能复述", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "npc-facts-"));
  try {
    const service = new ShoppingCompareService({
      shoppingOrderService: {
        listSupportedPlatforms: () => ["pdd", "smzdm"],
        listPlatformsWithCookies: async () => ["pdd", "smzdm"],
        canUseVisibleBrowser: () => false,
        probeLoginWall: async () => ({ required: false }),
        searchProduct: async (_ctx: unknown, platform: string) => {
          if (platform === "pdd") {
            return {
              ok: true,
              summary: "ok",
              products: [
                { title: "Sony WH-1000XM5 头戴降噪耳机", price: 1869, url: "https://pdd.com/xm5" },
              ],
              platform,
            };
          }
          // smzdm：结构化取价失败（普通空结果，不是登录墙）
          return { ok: false, error: "读取失败", retryable: false };
        },
      } as unknown as ShoppingOrderService,
      dataDir,
    });

    const res = (await service.comparePrices(
      makeCtx(),
      "Sony WH-1000XM5",
      { platforms: ["pdd", "smzdm"] },
    )) as Record<string, unknown>;

    assert.equal(res.ok, true);
    const factSheet = String(res.factSheet ?? "");
    assert.ok(factSheet.includes("【已取到报价】"), `清单应分列：${factSheet}`);
    assert.ok(factSheet.includes("【未取到报价的平台】"), `清单应分列：${factSheet}`);
    assert.ok(factSheet.includes("拼多多"), `已取到清单应点名平台：${factSheet}`);
    assert.ok(factSheet.includes("¥1869"), `已取到清单应带价格：${factSheet}`);
    assert.ok(
      factSheet.includes("什么值得买"),
      `未取到清单必须点名缺价平台：${factSheet}`,
    );
    assert.ok(
      factSheet.includes("绝对不要给出价格"),
      `清单应带约束语句：${factSheet}`,
    );

    // 覆盖度：如实给出已比价家数
    const coverage = res.coverage as number | undefined;
    assert.ok(typeof coverage === "number" && coverage > 0 && coverage <= 1);
    await service.flush();
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

/**
 * 报价来源可追溯（P0-5）：每条报价必须带平台中文名 + 直达链接 + 抓取时刻，
 * 否则用户问不出「这价格是哪来的」。
 */
test("P0-5 来源绑定：比价卡每条报价带平台名/链接/抓取时刻", () => {
  const card = buildToolCard(
    "shopping.compare.prices",
    {
      ok: true,
      query: "Sony WH-1000XM5",
      groups: [
        {
          matchType: "exact",
          confidence: 1,
          minPriceCny: 1869,
          offers: [
            {
              platform: "jd",
              title: "Sony WH-1000XM5 头戴降噪耳机",
              priceCny: 1869,
              shop: "京东自营",
              url: "https://jd.com/xm5",
              fetchedAt: 1_700_000_000_000,
            },
          ],
        },
      ],
      bestIndex: 0,
    },
  );
  assert.ok(card);
  const groups = (card.priceCompare?.groups ?? []) as Array<Record<string, unknown>>;
  assert.equal(groups.length, 1);
  const g = groups[0]!;
  assert.equal(g.platformLabel, "京东", "平台中文名必须下发");
  assert.equal(g.sourceUrl, "https://jd.com/xm5", "直达链接必须下发");
  assert.equal(g.fetchedAt, 1_700_000_000_000, "抓取时刻必须下发");
  assert.equal(g.orderable, true, "京东应可下单");
});
