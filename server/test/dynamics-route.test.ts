/**
 * 「动态」tab 聚合路由（2026-11-30 改造）锁两件事：
 *
 * ① **账单明细与月报同窗**：`bills.recent` 必须是 `monthly` 那个自然月里的账单。
 *    旧实现复用 30 天滚动窗里的 summary.recent，月中打开明细页会把上月末的账单
 *    混进「X月小结」，1 号（切上月完整版）又会混进本月 1 号当天的——标题与列表
 *    各说各话。
 * ② **提醒不进这一页**：响应里不再有 alerts（attentionStore / activityStore 那段
 *    两端都没有消费者，展示面在日程页）。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Fastify from "fastify";
import test from "node:test";

const { BillParcelLedger } = await import("../src/services/bill-parcel-ledger.js");
const { registerDynamicsRoutes } = await import("../src/routes/http/dynamics.js");
const { resolveMonthlyWindow } = await import("../src/services/monthly-bill-summary.js");

const ACTOR = "u-dynamics";

function makeApp(ledger: InstanceType<typeof BillParcelLedger>) {
  const app = Fastify();
  registerDynamicsRoutes(app, {
    billParcelLedger: ledger,
    sourceStore: null,
    subscriptionAudit: null,
  });
  return app;
}

function makeLedger(): InstanceType<typeof BillParcelLedger> {
  const ledger = new BillParcelLedger({
    dataPath: mkdtempSync(join(tmpdir(), "dynamics-route-")),
  });
  ledger.load();
  return ledger;
}

/** 一条账单（必填字段按台账形状给全，id 由调用方固定，便于断言） */
function addBill(
  ledger: InstanceType<typeof BillParcelLedger>,
  id: string,
  title: string,
  occurredAt: number,
  amount = 12,
): void {
  ledger.add({
    id,
    category: "bill",
    source: "sms",
    actorId: ACTOR,
    title,
    amount,
    billType: "餐饮",
    trackingNo: null,
    pickupCode: null,
    carrier: null,
    occurredAt,
    excerpt: "",
  });
}

test("账单明细与月报同一个自然月窗口：30 天窗里的上月末账单不混进来", async () => {
  const ledger = makeLedger();
  // 窗口直接用服务端自己的口径算：平时=本月进行中，**每月 1 号锚定到上一整月
  // 完整版**。此前硬编码「本月=当前月」，测试在 1 号必挂（窗口其实是上月）。
  const w = resolveMonthlyWindow(new Date());
  // 窗口内条目：窗口首 +1h（永远落在窗口内）
  const inWindow = w.from + 60 * 60 * 1000;
  // 窗口前一毫秒：绝不属于月报窗口（在非 1 号还正好是「上月末」）
  const beforeWindow = w.from - 1;

  addBill(ledger, "bill-this-month", "本月 · 咖啡", inWindow);
  addBill(ledger, "bill-last-month", "上月 · 外卖", beforeWindow);

  const app = makeApp(ledger);
  try {
    const res = await app.inject({
      method: "GET",
      url: `/api/dynamics?userId=${encodeURIComponent(ACTOR)}`,
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as Record<string, any>;

    const titles = (body.bills.recent as Array<Record<string, unknown>>).map((e) => e.title);
    assert.deepEqual(titles, ["本月 · 咖啡"], "明细只应含月报窗口内的账单");
    assert.ok(
      !(body.bills.recent as Array<Record<string, unknown>>).some((e) => e.id === "bill-last-month"),
      "窗口外的账单不得进入「X月小结」的明细",
    );

    // 明细窗口 = 月报窗口（客户端据此渲染标题，两边必须同一个 from/to）
    assert.equal(body.monthly.from, w.from);
    assert.ok(
      (body.bills.recent as Array<Record<string, unknown>>).every((e) => {
        const at = Number(e.occurredAt);
        return at >= body.monthly.from && at <= body.monthly.to;
      }),
      "每一条明细都要落在 monthly 的窗口内",
    );
    // 合计也只算本月：口径与明细一致，不会出现「N 笔」比列表多
    assert.equal(body.monthly.totals.count, 1);
    assert.equal(body.monthly.totals.totalAmount, 12);
  } finally {
    await app.close();
  }
});

test("响应里没有 alerts：提醒归日程页，动态页只放账单/快递/邮件要事", async () => {
  const ledger = makeLedger();
  const app = makeApp(ledger);
  try {
    const res = await app.inject({
      method: "GET",
      url: `/api/dynamics?userId=${encodeURIComponent(ACTOR)}`,
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as Record<string, unknown>;
    assert.equal("alerts" in body, false);
    // 三类真数据源仍在（空台账时给空数组/零值，不整体失败）
    assert.equal(body.ok, true);
    for (const key of ["bills", "parcels", "mail"] as const) {
      assert.ok(key in body, `${key} 区块必须存在`);
    }
    assert.equal((body.mail as Record<string, unknown>).recent instanceof Array, true);
  } finally {
    await app.close();
  }
});
