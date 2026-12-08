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
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
/** Node Buffer 不认 gbk，测试里用 iconv-lite 编（与解析器同一依赖） */
const iconv = require("iconv-lite") as {
  encode: (text: string, encoding: string) => Buffer;
};

const { BillParcelLedger } = await import("../src/services/bill-parcel-ledger.js");
const { registerDynamicsRoutes } = await import("../src/routes/http/dynamics.js");
const { resolveMonthlyWindow } = await import("../src/services/monthly-bill-summary.js");
const { SourceStore } = await import("../src/proactivity/source-store.js");

const ACTOR = "u-dynamics";

function makeApp(
  ledger: InstanceType<typeof BillParcelLedger>,
  sourceStore: InstanceType<typeof SourceStore> | null = null,
) {
  const app = Fastify();
  registerDynamicsRoutes(app, {
    billParcelLedger: ledger,
    sourceStore,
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
    for (const key of ["bills", "parcels", "mail", "sms"] as const) {
      assert.ok(key in body, `${key} 区块必须存在`);
    }
    assert.equal((body.mail as Record<string, unknown>).recent instanceof Array, true);
  } finally {
    await app.close();
  }
});

test("动态页邮件要事：持久查询按 7 天窗口取数，8 天前的邮件不再展示", async () => {
  const ledger = makeLedger();
  const store = new SourceStore({
    dataPath: mkdtempSync(join(tmpdir(), "dynamics-mail-")),
    disablePersist: true,
  });
  const now = Date.now();
  const feedMail = (id: string, at: number): void => {
    store.feed({
      stream: "mail",
      actorId: ACTOR,
      at,
      salience: "medium",
      fingerprint: `mail:test:${id}`,
      delta: `新邮件：主题${id}`,
      payload: { importance: "normal", text: "正文", from: "sender@example.com" },
    });
  };
  feedMail("recent", now - 2 * 86_400_000);
  feedMail("old", now - 8 * 86_400_000);

  const app = makeApp(ledger, store);
  try {
    const res = await app.inject({
      method: "GET",
      url: `/api/dynamics?userId=${encodeURIComponent(ACTOR)}`,
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as Record<string, any>;
    const titles = (body.mail.recent as Array<Record<string, unknown>>).map(
      (e) => e.title,
    );
    assert.deepEqual(titles, ["主题recent"], "只保留 7 天窗口内的邮件");
  } finally {
    await app.close();
  }
});

test("动态页购物/物流：shopping 流入卡，与快递卡按取件码去重", async () => {
  const ledger = makeLedger();
  const now = Date.now();
  ledger.add({
    id: "parcel-1",
    category: "parcel",
    source: "notification",
    actorId: ACTOR,
    title: "顺丰包裹",
    amount: null,
    billType: null,
    trackingNo: "SF123",
    pickupCode: "8-2-3041",
    carrier: "顺丰",
    occurredAt: now - 3_600_000,
    excerpt: "",
  });
  const store = new SourceStore({
    dataPath: mkdtempSync(join(tmpdir(), "dynamics-shopping-")),
    disablePersist: true,
  });
  store.feed({
    stream: "shopping",
    actorId: ACTOR,
    at: now - 60_000,
    salience: "medium",
    fingerprint: "order:test:1",
    delta: "【美团外卖】订单已送达",
    payload: {
      platform: "美团外卖",
      title: "美团外卖",
      text: "您的订单已送达，请及时取餐",
    },
  });
  store.feed({
    stream: "shopping",
    actorId: ACTOR,
    at: now - 30_000,
    salience: "medium",
    fingerprint: "order:test:2",
    delta: "【顺丰】包裹到达",
    payload: {
      platform: "顺丰",
      title: "顺丰",
      text: "您的包裹已到驿站，取件码 8-2-3041",
    },
  });

  const app = makeApp(ledger, store);
  try {
    const res = await app.inject({
      method: "GET",
      url: `/api/dynamics?userId=${encodeURIComponent(ACTOR)}`,
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as Record<string, any>;
    assert.equal(body.shopping.count, 1);
    assert.deepEqual(
      (body.shopping.recent as Array<Record<string, unknown>>).map(
        (e) => e.platform,
      ),
      ["美团外卖"],
      "已由快递卡承载的取件码通知不重复展示",
    );
  } finally {
    await app.close();
  }
});

test("动态页短信要事：有用短信捕捉，验证码/广告/寒暄挡掉，账单快递不重复", async () => {
  const ledger = makeLedger();
  const store = new SourceStore({
    dataPath: mkdtempSync(join(tmpdir(), "dynamics-sms-")),
    disablePersist: true,
  });
  const now = Date.now();
  const feedSms = (id: string, body: string, direction = "inbox"): void => {
    store.feed({
      stream: "sms",
      actorId: ACTOR,
      at: now - 60_000,
      salience: "low",
      fingerprint: `sms:test:${id}`,
      payload: { recordType: "record", id, address: "95588", body, direction },
    });
  };
  feedSms("1", "您预订的航班 MU5101 将于明日 09:30 起飞，请提前值机");
  feedSms("2", "【某应用】验证码 482913，5 分钟内有效");
  feedSms("3", "限时特惠，会员日全场折扣，回复TD退订");
  feedSms("4", "【顺丰】您的包裹已到驿站，取件码 8-2-3041");
  feedSms("5", "好的 收到 谢谢");
  feedSms("6", "我自己发出的一条短信", "sent");

  const app = makeApp(ledger, store);
  try {
    const res = await app.inject({
      method: "GET",
      url: `/api/dynamics?userId=${encodeURIComponent(ACTOR)}`,
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as Record<string, any>;
    const texts = (body.sms.recent as Array<Record<string, unknown>>).map(
      (e) => e.text,
    );
    assert.deepEqual(
      texts,
      ["您预订的航班 MU5101 将于明日 09:30 起飞，请提前值机"],
      "只保留非垃圾、非账单快递的其他有用短信",
    );
    assert.equal(body.sms.count, 1);
  } finally {
    await app.close();
  }
});

// ─── 账单 CSV 自助导入（2026-12-02「用户自己接入」）──────────────────

/** n 天前 → 「YYYY-MM-DD HH:00:00」（parseCsvTime 只取日期部分，本地时区；
 *  用相对日期是因为 bills 合计走 30 天滚动窗，写死月份过阵子就滚出窗外） */
function csvDaysAgo(n: number, hour = 10): string {
  const d = new Date();
  d.setDate(d.getDate() - n);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day} ${String(hour).padStart(2, "0")}:00:00`;
}

/** 造一份支付宝形状的账单 CSV（UTF-8 直给；解析器自行探测编码）。
 *  交易号每行唯一：parseBillStatement 按交易号做文件内幂等去重，
 *  重复交易号会被当作同一笔跳过（真实账单里交易号本就唯一）。 */
function alipayCsvBase64(
  rows: Array<[string, string, string, string?]>,
): string {
  const lines = [
    "支付宝交易记录明细查询",
    "账号: someone@example.com",
    "起始日期: 2026-11-01 终止日期: 2026-11-30",
    "交易号,商家订单号,交易时间,交易来源地,类型,交易对方,商品名称,金额（元）,收/支,交易状态",
    ...rows.map(
      ([time, merchant, amount, direction], i) =>
        `T${1000 + i},PO${1000 + i},${time},上海市,交易,${merchant},商品,${amount},${direction ?? "支出"},交易成功`,
    ),
  ];
  return Buffer.from(lines.join("\n"), "utf8").toString("base64");
}

test("账单 CSV：parse-csv 预览支出交易，import 落台账且重复导入幂等", async () => {
  const ledger = makeLedger();
  const app = makeApp(ledger);
  const base64 = alipayCsvBase64([
    [csvDaysAgo(3), "美团外卖", "35.50"],
    [csvDaysAgo(5), "中国移动", "59.00"],
    [csvDaysAgo(7), "某转账对方", "200.00"],
  ]);
  try {
    const parseRes = await app.inject({
      method: "POST",
      url: "/api/dynamics/bills/parse-csv",
      payload: { userId: ACTOR, filename: "alipay.csv", base64 },
    });
    assert.equal(parseRes.statusCode, 200);
    const parsed = parseRes.json() as Record<string, any>;
    assert.equal(parsed.ok, true);
    assert.equal(parsed.platform, "alipay");
    assert.equal(parsed.transactionsCount, 3, "三笔支出都应被读到");
    assert.equal((parsed.transactions as unknown[]).length, 3);

    const importRes = await app.inject({
      method: "POST",
      url: "/api/dynamics/bills/import",
      payload: { userId: ACTOR, filename: "alipay.csv", base64 },
    });
    assert.equal(importRes.statusCode, 200);
    const imported = importRes.json() as Record<string, any>;
    assert.equal(imported.ok, true);
    assert.equal(imported.total, 3);
    assert.equal(imported.imported, 3, "三笔全部入台账");

    // 台账里确实有了，GET 动态页 bills 区块能看见（金额合计 294.50）
    const getRes = await app.inject({
      method: "GET",
      url: `/api/dynamics?userId=${encodeURIComponent(ACTOR)}`,
    });
    const body = getRes.json() as Record<string, any>;
    assert.equal(body.bills.count, 3);
    assert.equal(body.bills.totalAmount, 294.5);

    // 同一文件再导一遍：指纹（来源|归属|商户|日|金额）相同 → 全部跳过
    const againRes = await app.inject({
      method: "POST",
      url: "/api/dynamics/bills/import",
      payload: { userId: ACTOR, filename: "alipay.csv", base64 },
    });
    const again = againRes.json() as Record<string, any>;
    assert.equal(again.imported, 0, "重复导入不得翻倍");
    assert.equal(again.skipped, 3);
  } finally {
    await app.close();
  }
});

test("账单 CSV：缺 base64 / 无支出交易 / 超 300 笔 各自拒绝", async () => {
  const ledger = makeLedger();
  const app = makeApp(ledger);
  try {
    const missing = await app.inject({
      method: "POST",
      url: "/api/dynamics/bills/import",
      payload: { userId: ACTOR },
    });
    assert.equal(missing.statusCode, 400);

    // 只有收入的文件：收入行被过滤后无交易可导
    const incomeOnly = await app.inject({
      method: "POST",
      url: "/api/dynamics/bills/import",
      payload: {
        userId: ACTOR,
        base64: alipayCsvBase64([[csvDaysAgo(5), "某人", "100.00", "收入"]]),
      },
    });
    assert.equal(incomeOnly.statusCode, 400, "无可导入支出必须拒绝而不是静默成功");

    const tooMany = await app.inject({
      method: "POST",
      url: "/api/dynamics/bills/import",
      payload: {
        userId: ACTOR,
        base64: alipayCsvBase64(
          Array.from({ length: 301 }, (_, i) => [
            csvDaysAgo(1),
            `商户${i}`,
            "1.00",
          ]) as Array<[string, string, string]>,
        ),
      },
    });
    assert.equal(tooMany.statusCode, 400);
    assert.match((tooMany.json() as Record<string, unknown>).error as string, /300/);
  } finally {
    await app.close();
  }
});

test("账单 CSV：GBK 编码（支付宝官网导出默认）路由侧自动解码", async () => {
  const ledger = makeLedger();
  const app = makeApp(ledger);
  const lines = [
    "支付宝交易记录明细查询",
    "账号: someone@example.com",
    "起始日期: 2026-11-01 终止日期: 2026-11-30",
    "交易号,商家订单号,交易时间,交易来源地,类型,交易对方,商品名称,金额（元）,收/支,交易状态",
    `T2001,PO2001,${csvDaysAgo(2)},上海市,交易,美团外卖,商品,42.00,支出,交易成功`,
  ];
  const base64 = iconv.encode(lines.join("\n"), "gbk").toString("base64");
  try {
    const res = await app.inject({
      method: "POST",
      url: "/api/dynamics/bills/parse-csv",
      payload: { userId: ACTOR, filename: "alipay-gbk.csv", base64 },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as Record<string, any>;
    assert.equal(body.ok, true);
    assert.equal(body.platform, "alipay");
    assert.equal(body.transactionsCount, 1, "GBK 字节必须解码成功再解析");

    // 选错文件（zip 压缩包）→ 如实报错且文案可读
    const zip = await app.inject({
      method: "POST",
      url: "/api/dynamics/bills/parse-csv",
      payload: {
        userId: ACTOR,
        filename: "账单.zip",
        base64: Buffer.from("PK\x03\x04 fake zip").toString("base64"),
      },
    });
    assert.equal(zip.statusCode, 400);
    assert.match((zip.json() as Record<string, unknown>).error as string, /无法识别|账单/);
  } finally {
    await app.close();
  }
});
