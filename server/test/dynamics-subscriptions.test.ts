/**
 * 动态页订阅路由测试（2026-12-01 订阅卡/管理页）：
 *
 *  1. GET /api/dynamics/subscriptions：confirmed 清单 + 月总额 + 下笔扣款 + 最近批次
 *  2. POST /api/dynamics/subscriptions：手动添加（source=manual + 批次号）
 *  3. POST /api/dynamics/subscriptions/update：退订后不再出现在清单里
 *  4. POST /api/dynamics/subscriptions/import：CSV/邮件批量入库（坏条目跳过）
 *  5. POST /api/dynamics/subscriptions/batch/undo：整批撤销（物理删除，不进省钱统计）
 *  6. GET /api/dynamics：主聚合里 subscriptions 区块存在且形状正确
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";
import { afterEach, test } from "node:test";

import { FinanceDeepService } from "../src/services/finance-deep-service.js";
import { SubscriptionAuditService } from "../src/services/subscription-audit-service.js";
import { registerDynamicsRoutes } from "../src/routes/http/dynamics.js";
import { installTestIdentity } from "./support/test-identity.js";

const ACTOR = "actor-dynamics-sub-test";
const NOW = new Date("2026-12-01T12:00:00");
const now = () => new Date(NOW);

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true });
  }
});

async function makeApp() {
  const dir = await mkdtemp(join(tmpdir(), "dynamics-sub-test-"));
  dirs.push(dir);
  const finance = new FinanceDeepService(dir);
  await finance.load();
  const audit = new SubscriptionAuditService({ financeDeepService: finance, now });
  const app = Fastify();
  registerDynamicsRoutes(app, {
    billParcelLedger: null,
    sourceStore: null,
    subscriptionAudit: audit,
  });
  // 身份（2026-12-12）：路由不再读 body/query 自报值，改为从请求裁决结果取名。
  installTestIdentity(app, ACTOR, "token");
  await app.ready();
  return app;
}

/** 手动登记一条确认订阅（走服务层，等价于管理页「手动添加」的结果） */
async function seedSub(
  app: InstanceType<typeof Fastify>,
  merchant: string,
  amount: number,
  periodDays: number,
  nextRenewalDate?: string,
): Promise<string> {
  const res = await app.inject({
    method: "POST",
    url: "/api/dynamics/subscriptions",
    payload: { userId: ACTOR, merchant, amount, periodDays, nextRenewalDate },
  });
  const body = res.json() as Record<string, any>;
  assert.equal(body.ok, true, `seed 失败：${JSON.stringify(body)}`);
  return body.record.id as string;
}

test("手动添加 → GET 清单带来源/批次/月成本，月总额与下笔扣款正确", async () => {
  const app = await makeApp();
  try {
    const created = await app.inject({
      method: "POST",
      url: "/api/dynamics/subscriptions",
      payload: {
        userId: ACTOR,
        merchant: "Netflix",
        amount: 15.49,
        periodDays: 30,
        nextRenewalDate: "2026-12-05",
      },
    });
    const createdBody = created.json() as Record<string, any>;
    assert.equal(createdBody.ok, true);
    assert.equal(createdBody.record.source, "manual");
    assert.ok(String(createdBody.batchId).startsWith("manual-"));
    assert.equal(createdBody.record.monthlyCost, 15.49);

    const list = await app.inject({
      method: "GET",
      url: `/api/dynamics/subscriptions`,
    });
    const body = list.json() as Record<string, any>;
    assert.equal(body.ok, true);
    const sub = body.subscriptions as Record<string, any>;
    assert.equal(sub.count, 1);
    assert.equal(sub.monthlyTotal, 15.49);
    assert.equal(sub.annualTotal, 15.49 * 12);
    assert.equal(sub.next.merchant, "Netflix");
    assert.equal(sub.next.date, "2026-12-05");
    assert.equal(sub.items[0].period, "月");
    assert.equal(sub.items[0].source, "manual");

    // 主聚合也有同形状区块（订阅卡数据源）
    const all = await app.inject({
      method: "GET",
      url: `/api/dynamics`,
    });
    const allBody = all.json() as Record<string, any>;
    assert.equal(allBody.subscriptions.count, 1);
    assert.equal(allBody.subscriptions.next.date, "2026-12-05");
    assert.ok(allBody.subscriptions.latestBatch, "手动添加也应产出可撤销批次");
  } finally {
    await app.close();
  }
});

test("两条不同周期订阅：下次扣款近的排前，月总额按周期折算", async () => {
  const app = await makeApp();
  try {
    await seedSub(app, "爱奇艺 VIP", 248, 365, "2027-03-02");
    await seedSub(app, "iCloud+", 21, 30, "2026-12-14");

    const list = await app.inject({
      method: "GET",
      url: `/api/dynamics/subscriptions`,
    });
    const sub = (list.json() as Record<string, any>).subscriptions;
    assert.equal(sub.next.merchant, "iCloud+", "下次扣款近的排前");
    // 21 + 248×30/365 = 21 + 20.38 = 41.38
    assert.equal(sub.monthlyTotal, 41.38);
    // 周付折算口径：年付每条 248×30/365×12 = 244.6
    assert.equal(sub.items.find((i: any) => i.merchant === "爱奇艺 VIP").period, "年");
  } finally {
    await app.close();
  }
});

test("退订后从 confirmed 清单消失；update 对不存在的 id 404", async () => {
  const app = await makeApp();
  try {
    const id = await seedSub(app, "XX会员", 30, 30, "2026-12-10");
    const update = await app.inject({
      method: "POST",
      url: "/api/dynamics/subscriptions/update",
      payload: { userId: ACTOR, subscriptionId: id, action: "cancel" },
    });
    assert.equal((update.json() as Record<string, any>).ok, true);
    assert.equal((update.json() as Record<string, any>).record.status, "cancelled");

    const list = await app.inject({
      method: "GET",
      url: `/api/dynamics/subscriptions`,
    });
    assert.equal((list.json() as Record<string, any>).subscriptions.count, 0);

    const missing = await app.inject({
      method: "POST",
      url: "/api/dynamics/subscriptions/update",
      payload: { userId: ACTOR, subscriptionId: "no-such-id", action: "cancel" },
    });
    assert.equal(missing.statusCode, 404);

    const bad = await app.inject({
      method: "POST",
      url: "/api/dynamics/subscriptions/update",
      payload: { userId: ACTOR, subscriptionId: id, action: "boom" },
    });
    assert.equal(bad.statusCode, 400);
  } finally {
    await app.close();
  }
});

test("批量导入：坏条目跳过不失败；同商户 upsert 不重复", async () => {
  const app = await makeApp();
  try {
    const res = await app.inject({
      method: "POST",
      url: "/api/dynamics/subscriptions/import",
      payload: {
        userId: ACTOR,
        source: "csv",
        items: [
          { merchant: "Spotify", amount: 9.99, periodDays: 30, nextRenewalDate: "2026-12-08" },
          { merchant: "坏数据", amount: -1, periodDays: 30 },
          { merchant: "Spotify", amount: 10.99, periodDays: 30 },
        ],
      },
    });
    const body = res.json() as Record<string, any>;
    assert.equal(body.ok, true);
    assert.equal(body.imported, 2, "Spotify 首次入库 + 同商户 upsert 一次");
    assert.equal(body.skipped, 1, "负金额条目被跳过");
    assert.ok(String(body.batchId).startsWith("csv-"));
    assert.equal(body.records[0].source, "csv");

    const list = await app.inject({
      method: "GET",
      url: `/api/dynamics/subscriptions`,
    });
    assert.equal((list.json() as Record<string, any>).subscriptions.count, 1);

    // 非法 source 兜底为 csv；空 items 400
    const empty = await app.inject({
      method: "POST",
      url: "/api/dynamics/subscriptions/import",
      payload: { userId: ACTOR, source: "email", items: [] },
    });
    assert.equal(empty.statusCode, 400);
  } finally {
    await app.close();
  }
});

test("整批撤销：按 batchId 物理删除；重复撤销 404", async () => {
  const app = await makeApp();
  try {
    const res = await app.inject({
      method: "POST",
      url: "/api/dynamics/subscriptions/import",
      payload: {
        userId: ACTOR,
        source: "email",
        items: [
          { merchant: "Netflix", amount: 15.49, periodDays: 30 },
          { merchant: "iCloud+", amount: 21, periodDays: 30 },
        ],
      },
    });
    const batchId = (res.json() as Record<string, any>).batchId as string;

    const undo = await app.inject({
      method: "POST",
      url: "/api/dynamics/subscriptions/batch/undo",
      payload: { userId: ACTOR, batchId },
    });
    assert.equal((undo.json() as Record<string, any>).ok, true);
    assert.equal((undo.json() as Record<string, any>).removed, 2);

    const list = await app.inject({
      method: "GET",
      url: `/api/dynamics/subscriptions`,
    });
    assert.equal((list.json() as Record<string, any>).subscriptions.count, 0);

    const again = await app.inject({
      method: "POST",
      url: "/api/dynamics/subscriptions/batch/undo",
      payload: { userId: ACTOR, batchId },
    });
    assert.equal(again.statusCode, 404, "批次已空，重复撤销 404");
  } finally {
    await app.close();
  }
});

test("手动添加对非法输入 400；台账未注入时订阅区块给空结构不整体失败", async () => {
  const app = await makeApp();
  try {
    const bad = await app.inject({
      method: "POST",
      url: "/api/dynamics/subscriptions",
      payload: { merchant: "", amount: 10, periodDays: 30 },
    });
    assert.equal(bad.statusCode, 400);

    const dir2 = await mkdtemp(join(tmpdir(), "dynamics-sub-empty-"));
    dirs.push(dir2);
    const bare = Fastify();
    registerDynamicsRoutes(bare, { billParcelLedger: null, sourceStore: null });
    installTestIdentity(bare, ACTOR, "token");
    await bare.ready();
    try {
      const res = await bare.inject({
        method: "GET",
        url: "/api/dynamics",
      });
      const body = res.json() as Record<string, any>;
      assert.equal(body.ok, true);
      assert.equal(body.subscriptions.count, 0);
      assert.deepEqual(body.subscriptions.items, []);
      assert.deepEqual(body.subscriptions.candidates, []);
    } finally {
      await bare.close();
    }
  } finally {
    await app.close();
  }
});

test("update action=confirm：手动加的记录走确认也是幂等 ok", async () => {
  const app = await makeApp();
  try {
    const id = await seedSub(app, "Spotify", 9.99, 30);
    const res = await app.inject({
      method: "POST",
      url: "/api/dynamics/subscriptions/update",
      payload: { userId: ACTOR, subscriptionId: id, action: "confirm" },
    });
    assert.equal((res.json() as Record<string, any>).ok, true);
    assert.equal((res.json() as Record<string, any>).record.merchant, "Spotify");
  } finally {
    await app.close();
  }
});

test("parse-csv：微信格式账单 → 规律扣款出建议，2 笔的标疑似", async () => {
  const app = await makeApp();
  try {
    // 微信账单列：交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态
    const rows = [
      "微信支付账单明细,,,",
      "交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态",
      "2026-09-05 10:00:00,商户消费,Spotify,会员/收款方:Spotify,支出,¥9.99,/零钱,支付成功",
      "2026-10-05 10:00:00,商户消费,Spotify,会员/收款方:Spotify,支出,¥9.99,/零钱,支付成功",
      "2026-11-05 10:00:00,商户消费,Spotify,会员/收款方:Spotify,支出,¥9.99,/零钱,支付成功",
      "2026-11-20 18:00:00,商户消费,楼下便利店,午餐,支出,¥22.50,/零钱,支付成功",
      "2026-11-01 09:00:00,商户消费,某网盘,年费会员,支出,¥128.00,/零钱,支付成功",
      "2026-12-01 09:00:00,商户消费,某网盘,年费会员,支出,¥128.00,/零钱,支付成功",
    ];
    const res = await app.inject({
      method: "POST",
      url: "/api/dynamics/subscriptions/parse-csv",
      payload: { userId: ACTOR, filename: "微信支付账单.csv", base64: Buffer.from(rows.join("\n"), "utf8").toString("base64") },
    });
    const body = res.json() as Record<string, any>;
    assert.equal(body.ok, true);
    assert.equal(body.platform, "wechat");
    assert.equal(body.transactionsCount, 6, "全是支出，说明行/表头不计");
    const suggestions = body.suggestions as Array<Record<string, unknown>>;
    assert.equal(suggestions.length, 2, "便利店无规律不成订阅");
    const spotify = suggestions.find((s) => s.merchant === "Spotify");
    assert.ok(spotify);
    assert.equal(spotify.periodDays, 30);
    assert.equal(spotify.tentative, false, "3 笔扣款 = 2 个间隔，可直接确认");
    const disk = suggestions.find((s) => s.merchant === "某网盘");
    assert.ok(disk);
    assert.equal(disk.tentative, true, "只有 2 笔（1 个间隔）标疑似");

    const bad = await app.inject({
      method: "POST",
      url: "/api/dynamics/subscriptions/parse-csv",
      payload: { userId: ACTOR, base64: Buffer.from("不是账单", "utf8").toString("base64") },
    });
    const badBody = bad.json() as Record<string, any>;
    assert.equal(badBody.ok, true, "非账单文件返回空建议而不是报错");
    assert.equal(badBody.platform, "unknown");
    assert.deepEqual(badBody.suggestions, []);
  } finally {
    await app.close();
  }
});

test("DELETE /subscriptions/:id：单条彻底删除，清单/月总额同步，重删 404", async () => {
  const app = await makeApp();
  try {
    const keepId = await seedSub(app, "iCloud+", 21, 30, "2026-12-14");
    const delId = await seedSub(app, "Netflix", 15.49, 30, "2026-12-05");

    const del = await app.inject({
      method: "DELETE",
      url: `/api/dynamics/subscriptions/${encodeURIComponent(delId)}`,
    });
    const delBody = del.json() as Record<string, any>;
    assert.equal(del.statusCode, 200);
    assert.equal(delBody.ok, true);
    assert.equal(delBody.removed, 1);
    assert.equal(delBody.record.merchant, "Netflix");

    const list = await app.inject({
      method: "GET",
      url: `/api/dynamics/subscriptions`,
    });
    const sub = (list.json() as Record<string, any>).subscriptions;
    assert.equal(sub.count, 1, "删掉的那条不在清单里了");
    assert.equal(sub.items[0].id, keepId);
    assert.equal(sub.monthlyTotal, 21, "月总额跟着回落");
    assert.equal(sub.upcoming.length, 1);
    assert.equal(sub.upcoming[0].merchant, "iCloud+");

    // 动态页主聚合也是同一份数据
    const all = await app.inject({
      method: "GET",
      url: `/api/dynamics`,
    });
    assert.equal((all.json() as Record<string, any>).subscriptions.count, 1);

    // 再删一次：已经没了 → 404（客户端据此提示）
    const again = await app.inject({
      method: "DELETE",
      url: `/api/dynamics/subscriptions/${encodeURIComponent(delId)}`,
    });
    assert.equal(again.statusCode, 404, "重复删除 404");

    // 不该误伤 batch/undo 这类静态路由
    const undo = await app.inject({
      method: "POST",
      url: "/api/dynamics/subscriptions/batch/undo",
      payload: { userId: ACTOR, batchId: "no-such-batch" },
    });
    assert.equal(undo.statusCode, 404);
  } finally {
    await app.close();
  }
});

test("DELETE /subscriptions/:id：台账未注入 503；坏 id 400", async () => {
  const bare = Fastify();
  registerDynamicsRoutes(bare, { billParcelLedger: null, sourceStore: null });
  await bare.ready();
  try {
    const res = await bare.inject({
      method: "DELETE",
      url: `/api/dynamics/subscriptions/abc`,
    });
    assert.equal(res.statusCode, 503);
  } finally {
    await bare.close();
  }

  const app = await makeApp();
  try {
    const blank = await app.inject({
      method: "DELETE",
      url: `/api/dynamics/subscriptions/%20`,
    });
    assert.equal(blank.statusCode, 400, "空白 id 400");
  } finally {
    await app.close();
  }
});
