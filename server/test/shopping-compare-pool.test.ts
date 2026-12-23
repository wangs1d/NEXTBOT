/**
 * shopping-compare 平台池准入策略测试（2026-11-12 改版回归锁）。
 *
 * 背景：手机端比价曾被投诉「只有苏宁、淘宝连登录二维码都不推」。根因：
 *   1. 缺省池只放 authMode=anonymous 平台；
 *   2. 用户显式点名全是登录平台时整体回退到免登录平台，登录墙永远碰不到。
 *
 * 本文件锁定改版后的行为：
 *   - 缺省轮 = 免登录平台 + 已有 Cookie 平台 + 无登录态的主流登录平台探测
 *     （tmall 与淘宝同 SSO 不重复探测，短等待 SHOPPING_COMPARE_LOGIN_PROBE_WAIT_MS）；
 *   - **推码预算：一轮只推一张二维码**（2026-11-12 用户拍板）——登录族平台
 *     串行取数，首个撞墙/验证平台用掉预算，其余登录平台延后不取数；
 *   - 显式点名全 login 且无 Cookie：**不再回退**——点名平台照常尝试（推码），
 *     同时并入免登录平台保底出价；
 *   - 回执如实透传 loginRequired / loginQrImage / handoff / retryHint。
 *
 * 只测服务层编排逻辑：searchProduct 打桩，不触网、不开浏览器。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ShoppingCompareService,
} from "../src/services/shopping-compare-service.js";
import type { ShoppingOrderService } from "../src/services/shopping-order-service.js";
import type { ToolContext } from "../src/tools/tool-registry.js";

/** searchProduct 调用记录（用于断言平台池与 innerOpts）。 */
interface SearchCall {
  platform: string;
  innerOpts?: { preferHeadless?: boolean; loginWaitMs?: number; suppressHandoff?: boolean };
}

interface StubProduct {
  title: string;
  price: number;
}

interface StubBehavior {
  /** 正常出价的平台 → 商品（标题需含 query 才能过同款闸） */
  okPlatforms?: Record<string, StubProduct[]>;
  /** 登录墙平台 → 回执（默认带 imageUrl 模拟推码成功） */
  loginPlatforms?: string[];
  /** 空结果平台（reason=no_data 路径） */
  emptyPlatforms?: string[];
}

function makeStubOrderService(
  supported: string[],
  behavior: StubBehavior,
  calls: SearchCall[],
  cookiePlatforms: string[] = [],
): ShoppingOrderService {
  return {
    listSupportedPlatforms: () => supported,
    listPlatformsWithCookies: async (_actorId: string, platforms: string[]) =>
      platforms.filter((p) => cookiePlatforms.includes(p)),
    canUseVisibleBrowser: () => false,
    searchProduct: async (
      _ctx: ToolContext,
      platform: string,
      _query: string,
      _filters?: unknown,
      innerOpts?: { preferHeadless?: boolean; loginWaitMs?: number; suppressHandoff?: boolean },
    ) => {
      calls.push({ platform, innerOpts });
      if (behavior.loginPlatforms?.includes(platform)) {
        return {
          ok: false,
          error: "登录超时。已把登录二维码推送到聊天。",
          retryable: true,
          loginRequired: { platform, imageUrl: `/agent/images/${platform}-qr.png` },
        };
      }
      if (behavior.emptyPlatforms?.includes(platform)) {
        return { ok: true, summary: "未找到商品", products: [], platform };
      }
      const products = behavior.okPlatforms?.[platform];
      if (products) {
        return { ok: true, summary: `找到 ${products.length} 个商品`, products, platform };
      }
      return { ok: false, error: `平台 ${platform} 无 mock 行为`, retryable: false };
    },
  } as unknown as ShoppingOrderService;
}

function makeCtx(): ToolContext {
  return { sessionId: "test-session-pool", userId: "test-user-pool" } as ToolContext;
}

async function makeService(stub: ShoppingOrderService) {
  const dir = await mkdtemp(join(tmpdir(), "shopping-compare-pool-"));
  const service = new ShoppingCompareService({ shoppingOrderService: stub, dataDir: dir });
  return { service, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

const SUPPORTED = ["taobao", "suning", "smzdm"];
const QUERY = "伊利纯牛奶";
const okProduct = (platform: string): StubProduct => ({
  title: `伊利纯牛奶250ml*24盒 整箱（${platform}）`,
  price: 55,
});

test("缺省轮（2026-12-23 改版）：未登录也先出免登录源真实价，无 Cookie 登录平台不推码不等待、标 login 待补价", async () => {
  const calls: SearchCall[] = [];
  const stub = makeStubOrderService(SUPPORTED, {
    okPlatforms: { suning: [okProduct("suning")], smzdm: [okProduct("smzdm")] },
    loginPlatforms: ["taobao"],
  }, calls);
  const { service, cleanup } = await makeService(stub);
  try {
    const res = (await service.comparePrices(makeCtx(), QUERY, {})) as Record<string, unknown>;
    const platforms = calls.map((c) => c.platform).sort();
    // 缺省轮只取缺省免登录源（suning；smzdm 因 WAF 202 已降级出缺省池），
    // 且并行无头取价；登录探测平台（taobao）不进浏览器、不占 30s 扫码等待
    assert.deepEqual(platforms, ["suning"], `缺省轮只取免登录源：${platforms.join(",")}`);
    const suningCall = calls.find((c) => c.platform === "suning");
    assert.equal(suningCall?.innerOpts?.loginWaitMs, 20_000);

    // 候选卡先出真实价：ok=true + groups
    assert.equal(res.ok, true, "缺省轮未登录也要先出候选卡");
    const groups = res.groups as Array<{ offers: Array<{ platform: string }> }>;
    assert.ok(groups.length >= 1, "免登录平台应有报价组");
    assert.ok(groups.some((g) => g.offers.some((o) => o.platform === "suning")));

    // 登录平台如实进 missingPlatforms（reason=login → 客户端 V5 渲染「登录后补价」占位卡），
    // 首轮不再推码、不合成 handoff 挡路
    const missing = (res.missingPlatforms as Array<{ platform: string; reason: string }>) ?? [];
    assert.equal(missing.find((u) => u.platform === "taobao")?.reason, "login");
    assert.equal(res.handoff, undefined, "缺省轮不应合成登录 handoff（候选卡先出）");
    assert.equal(res.loginRequired, undefined);
  } finally {
    await cleanup();
  }
});

test("缺省轮：已有 Cookie 的登录平台自动并入并行取价，无 Cookie 的探测平台标 login", async () => {
  const calls: SearchCall[] = [];
  // jd 有 Cookie、taobao 没有 → 池 = suning + smzdm + jd(Cookie) + taobao(探测占位)
  const stub = makeStubOrderService(
    [...SUPPORTED, "jd"],
    {
      okPlatforms: {
        suning: [okProduct("suning")],
        smzdm: [okProduct("smzdm")],
        jd: [okProduct("jd")],
      },
      loginPlatforms: ["taobao"],
    },
    calls,
    ["jd"],
  );
  const { service, cleanup } = await makeService(stub);
  try {
    const res = (await service.comparePrices(makeCtx(), QUERY, {})) as Record<string, unknown>;
    const platforms = calls.map((c) => c.platform).sort();
    assert.deepEqual(
      platforms,
      ["jd", "suning"],
      `Cookie 平台并入取价；无 Cookie 的探测平台不进浏览器：${platforms.join(",")}`,
    );
    const missing = (res.missingPlatforms as Array<{ platform: string; reason: string }>) ?? [];
    assert.equal(missing.find((u) => u.platform === "taobao")?.reason, "login");
  } finally {
    await cleanup();
  }
});

test("显式点名全登录平台且无 Cookie：不再回退，点名平台照试推码 + 免登录保底", async () => {
  const calls: SearchCall[] = [];
  const stub = makeStubOrderService(SUPPORTED, {
    okPlatforms: { suning: [okProduct("suning")], smzdm: [okProduct("smzdm")] },
    loginPlatforms: ["taobao"],
  }, calls);
  const { service, cleanup } = await makeService(stub);
  try {
    const res = (await service.comparePrices(makeCtx(), QUERY, { platforms: ["taobao"] })) as Record<string, unknown>;
    const platforms = calls.map((c) => c.platform).sort();
    // 旧实现此处只有 suning/smzdm（taobao 被整体替换掉）——回归锁：taobao 必须被尝试
    assert.deepEqual(platforms, ["suning", "taobao"], `点名平台不得被替换 + 免登录保底(suning)：${platforms.join(",")}`);

    const unavailable = (res.unavailablePlatforms as Array<{ platform: string; reason: string }>) ?? [];
    assert.equal(unavailable.find((u) => u.platform === "taobao")?.reason, "login");
    const handoff = res.handoff as { instruction?: string } | undefined;
    assert.ok(handoff?.instruction?.includes("二维码已推到聊天"));
    // 保底出价仍在
    const groups = res.groups as Array<{ offers: Array<{ platform: string }> }>;
    assert.ok(groups.some((g) => g.offers.some((o) => o.platform === "suning")));
  } finally {
    await cleanup();
  }
});

test("显式点名登录平台且已有 Cookie：只查点名平台，不并免登录保底", async () => {
  const calls: SearchCall[] = [];
  const stub = makeStubOrderService(SUPPORTED, {
    okPlatforms: { taobao: [okProduct("taobao")] },
  }, calls, ["taobao"]);
  const { service, cleanup } = await makeService(stub);
  try {
    const res = (await service.comparePrices(makeCtx(), QUERY, { platforms: ["taobao"] })) as Record<string, unknown>;
    assert.deepEqual(calls.map((c) => c.platform), ["taobao"]);
    const groups = res.groups as Array<{ offers: Array<{ platform: string }> }>;
    assert.equal(groups.length, 1);
    assert.equal(groups[0]?.offers[0]?.platform, "taobao");
  } finally {
    await cleanup();
  }
});

test("登录批量模式（2026-11-13 P0-2）：登录族平台不再「首个撞墙即停」，一次全部尝试", async () => {
  const calls: SearchCall[] = [];
  const stub = makeStubOrderService(
    ["taobao", "tmall", "jd", "pdd", "suning", "smzdm"],
    {
      okPlatforms: { suning: [okProduct("suning")], smzdm: [okProduct("smzdm")] },
      loginPlatforms: ["taobao", "jd", "pdd"],
    },
    calls,
  );
  const { service, cleanup } = await makeService(stub);
  try {
    // 用户显式点名多家登录平台（缺省轮已不自动取登录平台，推码批量模式走显式点名路径）
    const res = (await service.comparePrices(makeCtx(), QUERY, {
      platforms: ["taobao", "jd", "pdd"],
    })) as Record<string, unknown>;

    // 2026-11-13 改版：登录族平台**全部**尝试（不再首个撞墙就停）。
    // 用户投诉「说让我补京东的登录之后再补」——一次一张的预算让用户要扫三轮
    // 才能比完；批量模式下三家登录平台都会被走到，一次把码推齐。
    const loginCalls = calls.filter((c) => ["taobao", "jd", "pdd", "tmall"].includes(c.platform));
    assert.ok(
      ["taobao", "jd", "pdd"].every((p) => loginCalls.some((c) => c.platform === p)),
      `批量模式下所有登录平台都应被尝试：${loginCalls.map((c) => c.platform).join(",")}`,
    );
    assert.equal(
      calls.find((c) => c.platform === "taobao")?.innerOpts?.loginWaitMs,
      20_000,
      "显式点名登录平台的取价等待走常规档（无推送通道 20s）",
    );
    // tmall 与淘宝同 SSO：不单独探测；点名全登录平台时免登录保底（suning）照常并入
    assert.ok(!calls.some((c) => c.platform === "tmall"), "tmall 不应单独探测");
    assert.ok(calls.some((c) => c.platform === "suning"));

    // 三家撞登录墙 → 合并成**一次** handoff，三家都在名单里
    const handoff = res.handoff as { labels?: string[]; reason?: string } | undefined;
    assert.ok(handoff, "登录墙应合成一次统一 handoff");
    assert.equal(handoff?.reason, "login");
    assert.ok(
      handoff?.labels?.includes("淘宝") &&
        handoff?.labels?.includes("京东") &&
        handoff?.labels?.includes("拼多多"),
      `handoff 应一次含全部撞墙平台：${handoff?.labels?.join("、")}`,
    );

    // 免登录平台的报价仍要正常产出（批量模式不影响保底出价）
    const groups = res.groups as Array<{ offers: Array<{ platform: string }> }>;
    assert.ok(groups.some((g) => g.offers.some((o) => o.platform === "suning")));
  } finally {
    await cleanup();
  }
});

test("旧的一次一张模式可回退：SHOPPING_COMPARE_LOGIN_BATCH=0 时首个撞墙即停", async () => {
  const calls: SearchCall[] = [];
  const stub = makeStubOrderService(
    ["taobao", "tmall", "jd", "pdd", "suning", "smzdm"],
    {
      okPlatforms: { suning: [okProduct("suning")], smzdm: [okProduct("smzdm")] },
      loginPlatforms: ["taobao", "jd", "pdd"],
    },
    calls,
  );
  // env 必须在**构造 service 之前**设好（loginBatchMode 是构造期读取的字段）
  const prev = process.env.SHOPPING_COMPARE_LOGIN_BATCH;
  process.env.SHOPPING_COMPARE_LOGIN_BATCH = "0";
  const dir = await mkdtemp(join(tmpdir(), "shopping-compare-batch0-"));
  try {
    const svc = new ShoppingCompareService({ shoppingOrderService: stub, dataDir: dir });
    await svc.comparePrices(makeCtx(), QUERY, { platforms: ["taobao", "jd", "pdd"] });
    const loginCalls = calls.filter((c) => ["taobao", "jd", "pdd", "tmall"].includes(c.platform));
    assert.deepEqual(
      loginCalls.map((c) => c.platform),
      ["taobao"],
      `回退模式下首个撞墙平台后应停止登录队列：${loginCalls.map((c) => c.platform).join(",")}`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
    if (prev == null) delete process.env.SHOPPING_COMPARE_LOGIN_BATCH;
    else process.env.SHOPPING_COMPARE_LOGIN_BATCH = prev;
  }
});

test("普通空结果平台：回执带 retryHint 指引通用浏览器自主兜底", async () => {
  const calls: SearchCall[] = [];
  const stub = makeStubOrderService(SUPPORTED, {
    okPlatforms: { suning: [okProduct("suning")] },
    emptyPlatforms: ["smzdm"],
  }, calls);
  const { service, cleanup } = await makeService(stub);
  try {
    // 用户显式点名 smzdm（已降级出缺省池的匿名源仍可点名尝试）
    const res = (await service.comparePrices(makeCtx(), QUERY, {
      platforms: ["suning", "smzdm"],
    })) as Record<string, unknown>;
    const hint = res.retryHint as string | undefined;
    assert.ok(hint, "空结果平台应触发 retryHint");
    assert.ok(hint.includes("什么值得买"), `hint 应点名失败平台：${hint}`);
    assert.ok(hint.includes("通用多步浏览器"), `hint 应指明自主兜底路径：${hint}`);
    // 缺省轮不再自动取登录探测平台：只标 login 待补价，不白等扫码
    assert.ok(!calls.some((c) => c.platform === "taobao"), "未进登录平台浏览器");
  } finally {
    await cleanup();
  }
});
