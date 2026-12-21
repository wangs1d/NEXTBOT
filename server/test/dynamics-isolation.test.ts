/**
 * 动态页账号隔离回归：GET /api/dynamics 的所有数据源（账单/快递台账、邮件、
 * 短信、购物通知、订阅、价格监控）必须严格按周界裁决出的 actorId 取数，
 * 两个账号互相看不到对方的任何条目。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Fastify from "fastify";
import test from "node:test";

const { BillParcelLedger } = await import("../src/services/bill-parcel-ledger.js");
const { registerDynamicsRoutes } = await import("../src/routes/http/dynamics.js");
const { SourceStore } = await import("../src/proactivity/source-store.js");
const { installTestIdentity } = await import("./support/test-identity.js");

const ACTOR_A = "actor-a@example.com";
const ACTOR_B = "actor-b@example.com";

type AnyRecord = Record<string, any>;

test("动态页数据按账号隔离：A 的账单/包裹/邮件/短信/购物/订阅/价格监控对 B 不可见", async () => {
  const ledger = new BillParcelLedger({
    dataPath: mkdtempSync(join(tmpdir(), "dynamics-isolation-ledger-")),
  });
  ledger.load();
  const now = Date.now();

  ledger.add({
    id: "bill-a",
    category: "bill",
    source: "sms",
    actorId: ACTOR_A,
    title: "A专属账单",
    amount: 18,
    billType: "餐饮",
    trackingNo: null,
    pickupCode: null,
    carrier: null,
    occurredAt: now - 3_600_000,
    excerpt: "",
  });
  ledger.add({
    id: "parcel-a",
    category: "parcel",
    source: "notification",
    actorId: ACTOR_A,
    title: "A专属快递",
    amount: null,
    billType: null,
    trackingNo: "SF-A-ONLY-001",
    pickupCode: "A-1-101",
    carrier: "顺丰",
    occurredAt: now - 3_600_000,
    excerpt: "",
  });
  ledger.add({
    id: "bill-b",
    category: "bill",
    source: "sms",
    actorId: ACTOR_B,
    title: "B专属账单",
    amount: 28,
    billType: "餐饮",
    trackingNo: null,
    pickupCode: null,
    carrier: null,
    occurredAt: now - 3_600_000,
    excerpt: "",
  });

  const store = new SourceStore({
    dataPath: mkdtempSync(join(tmpdir(), "dynamics-isolation-store-")),
    disablePersist: true,
  });
  const feed = (
    actorId: string,
    stream: "mail" | "sms" | "shopping",
    tag: string,
    payload: AnyRecord,
  ): void => {
    store.feed({
      stream,
      actorId,
      at: now - 1_800_000,
      salience: "medium",
      fingerprint: `${stream}:${tag}`,
      delta: stream === "mail" ? `新邮件：${tag}邮件` : tag,
      payload,
    });
  };
  feed(ACTOR_A, "mail", "A专属", {
    importance: "normal",
    text: "A专属邮件正文",
    from: "a@example.com",
  });
  feed(ACTOR_A, "sms", "A专属短信正文", {
    recordType: "record",
    direction: "1",
    body: "A专属短信正文，明天上午十点开会",
    address: "10086-A",
  });
  feed(ACTOR_A, "shopping", "A专属购物通知", {
    platform: "美团-A",
    title: "A专属购物",
    text: "A专属购物通知正文",
  });
  feed(ACTOR_B, "mail", "B专属", {
    importance: "normal",
    text: "B专属邮件正文",
    from: "b@example.com",
  });
  feed(ACTOR_B, "sms", "B专属短信正文", {
    recordType: "record",
    direction: "1",
    body: "B专属短信正文，明天上午十点开会",
    address: "10086-B",
  });
  feed(ACTOR_B, "shopping", "B专属购物通知", {
    platform: "美团-B",
    title: "B专属购物",
    text: "B专属购物通知正文",
  });

  const subsByActor: Record<string, AnyRecord[]> = {
    [ACTOR_A]: [
      {
        id: "sub-a",
        merchant: "A专属订阅",
        amount: 9,
        periodDays: 30,
        status: "confirmed",
        source: "email",
        batchId: null,
        nextRenewalDate: "2027-01-01",
        lastChargedAt: "2026-12-01",
        note: null,
        updatedAt: new Date(now).toISOString(),
      },
    ],
    [ACTOR_B]: [
      {
        id: "sub-b",
        merchant: "B专属订阅",
        amount: 19,
        periodDays: 30,
        status: "confirmed",
        source: "email",
        batchId: null,
        nextRenewalDate: "2027-01-01",
        lastChargedAt: "2026-12-01",
        note: null,
        updatedAt: new Date(now).toISOString(),
      },
    ],
  };
  const subscriptionAudit = {
    async listSubscriptions(actorId: string, statuses?: string[]) {
      return (subsByActor[actorId] ?? []).filter(
        (r) => !statuses || statuses.includes(String(r.status)),
      );
    },
    async confirmSubscription() {
      return null;
    },
    async updateSubscription() {
      return null;
    },
    async importSubscriptions() {
      return { batchId: "", records: [], skipped: 0 };
    },
    async removeBatch() {
      return 0;
    },
  };
  const watchesByActor: Record<string, AnyRecord[]> = {
    [ACTOR_A]: [
      {
        id: "watch-a",
        query: "A专属监控",
        platform: "jd",
        targetPrice: 99,
        lastPriceCny: 120,
        lastCheckedAt: now,
        lastNotifiedPrice: null,
        createdAt: now,
        enabled: true,
      },
    ],
    [ACTOR_B]: [
      {
        id: "watch-b",
        query: "B专属监控",
        platform: "jd",
        targetPrice: 99,
        lastPriceCny: 120,
        lastCheckedAt: now,
        lastNotifiedPrice: null,
        createdAt: now,
        enabled: true,
      },
    ],
  };
  const shoppingCompare = {
    listWatches(actorId: string) {
      return watchesByActor[actorId] ?? [];
    },
  };

  const app = Fastify();
  registerDynamicsRoutes(app, {
    billParcelLedger: ledger,
    sourceStore: store,
    subscriptionAudit: subscriptionAudit as any,
    shoppingCompare,
  });
  let currentActor: string | null = ACTOR_A;
  installTestIdentity(app, () => currentActor, "token");

  const getDynamics = async (actor: string | null) => {
    currentActor = actor;
    const res = await app.inject({ method: "GET", url: "/api/dynamics" });
    return res;
  };

  try {
    const resA = await getDynamics(ACTOR_A);
    assert.equal(resA.statusCode, 200);
    const textA = resA.body;
    for (const marker of [
      "A专属账单",
      "A专属快递",
      "A专属邮件",
      "A专属短信",
      "A专属购物",
      "A专属订阅",
      "A专属监控",
    ]) {
      assert.ok(textA.includes(marker), `A 应能看到自己的${marker}`);
    }
    for (const marker of [
      "B专属账单",
      "B专属邮件",
      "B专属短信",
      "B专属购物",
      "B专属订阅",
      "B专属监控",
    ]) {
      assert.ok(!textA.includes(marker), `A 的动态页不得出现${marker}`);
    }

    const resB = await getDynamics(ACTOR_B);
    assert.equal(resB.statusCode, 200);
    const textB = resB.body;
    for (const marker of [
      "B专属账单",
      "B专属邮件",
      "B专属短信",
      "B专属购物",
      "B专属订阅",
      "B专属监控",
    ]) {
      assert.ok(textB.includes(marker), `B 应能看到自己的${marker}`);
    }
    const bodyB = resB.json() as AnyRecord;
    assert.equal(bodyB.parcels.recent.length, 0, "A 的快递条目不得到 B");
    assert.deepEqual(bodyB.parcels.tracked, [], "A 的追踪运单不得出现在 B");
    for (const marker of [
      "A专属账单",
      "A专属快递",
      "A专属邮件",
      "A专属短信",
      "A专属购物",
      "A专属订阅",
      "A专属监控",
      "SF-A-ONLY-001",
    ]) {
      assert.ok(!textB.includes(marker), `B 的动态页不得出现${marker}`);
    }

    const resAnon = await getDynamics(null);
    assert.ok(
      resAnon.statusCode === 401 || resAnon.statusCode === 403,
      `无身份请求不得读到任何账号数据（实际 ${resAnon.statusCode}）`,
    );
  } finally {
    await app.close();
  }
});
