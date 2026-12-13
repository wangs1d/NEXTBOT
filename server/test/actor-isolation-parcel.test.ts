/**
 * 账号隔离（跨用户）回归测试（2026-12-13）。
 *
 * 硬性原则：所有按用户绑定的数据一律绑定在 User ID（actorId）上。
 * 本文件点名「跨用户」规则，覆盖本轮落地到的几处：
 *   1. actorScopedKey / splitActorScopedKey —— 复合键的第一段永远是 actorId；
 *   2. 台账去重键带 actorId —— 两个用户用同一个单号互不顶掉；旧键（同用户）仍判重；
 *   3. 每用户上限 —— 活跃账号挤不掉别人的条目；
 *   4. 汇报器 —— 冷却、提案 id、dedupKey 全部带 actorId。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  actorScopedKey,
  isActorScopedKey,
  splitActorScopedKey,
} from "../src/agent/actor-scope.js";
import { makeTestActorId } from "../src/agent/actor-id.js";
import {
  BillParcelLedger,
  makeEntryId,
  makeLegacyEntryId,
} from "../src/services/bill-parcel-ledger.js";
import { BillParcelReactiveReporter } from "../src/services/bill-parcel-reporter.js";
import type { BillParcelMatchedInfo } from "../src/services/bill-parcel-ingest-service.js";

const BASE_AT = Date.parse("2026-12-13T10:00:00Z");
const ALICE = makeTestActorId("alice");
const BOB = makeTestActorId("bob");

function tempLedger(opts: { now?: () => number; maxEntriesPerActor?: number } = {}): {
  ledger: BillParcelLedger;
  dir: string;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), "actor-isolation-"));
  const ledger = new BillParcelLedger({
    dataPath: dir,
    now: opts.now ?? (() => BASE_AT),
    ...(opts.maxEntriesPerActor != null ? { maxEntriesPerActor: opts.maxEntriesPerActor } : {}),
  });
  ledger.load();
  return { ledger, dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function parcelBy(actorId: string, trackingNo: string, at: number, extra: Record<string, unknown> = {}) {
  return {
    category: "parcel" as const,
    source: "sms" as const,
    actorId,
    title: `快递 ${trackingNo}`,
    amount: null,
    billType: null,
    trackingNo,
    pickupCode: null,
    carrier: "顺丰",
    occurredAt: at,
    excerpt: `运单号 ${trackingNo}`,
    ...extra,
  };
}

// ------------------------------------------------------------------ //
// 1. 复合键
// ------------------------------------------------------------------ //

test("跨用户：actorScopedKey 第一段永远是 actorId，空身份直接拒绝", () => {
  assert.equal(actorScopedKey(ALICE, "SF1", "out_for_delivery"), `${ALICE}|SF1|out_for_delivery`);
  // 空段被丢掉，不会拼出 "a||b"
  assert.equal(actorScopedKey(ALICE, "", "x"), `${ALICE}|x`);
  // 无身份 → 抛错（否则会落进所有匿名请求共享的桶）
  assert.throws(() => actorScopedKey("  ", "SF1"), /actorId 不能为空/);
  assert.equal(splitActorScopedKey(`${ALICE}|SF1`).actorId, ALICE);
  assert.equal(splitActorScopedKey("SF1").actorId, "", "旧格式没有用户前缀，不属于任何账号");
  assert.ok(isActorScopedKey(`${ALICE}|SF1`, ALICE));
  assert.ok(!isActorScopedKey(`${BOB}|SF1`, ALICE), "别人的键不能被认成本人的");
  // 前缀相似但不是本人（alice vs alice2）
  assert.ok(!isActorScopedKey(`${ALICE}2|SF1`, ALICE));
});

// ------------------------------------------------------------------ //
// 2. 台账去重键
// ------------------------------------------------------------------ //

test("跨用户：同一单号在两个账号下各存一条，后到的不会被当成重复丢掉", () => {
  const { ledger, cleanup } = tempLedger();
  try {
    const a = ledger.add(parcelBy(ALICE, "SF1000000001", BASE_AT));
    const b = ledger.add(parcelBy(BOB, "SF1000000001", BASE_AT + 1000));
    assert.equal(a.length, 1);
    assert.equal(b.length, 1, "另一个账号的同号快递必须能入库（旧实现会在这里返回空）");
    assert.notEqual(a[0]!.id, b[0]!.id, "去重键必须带 actorId，两个账号的条目 id 不能相同");

    // 各自只看得到自己的
    const aliceList = ledger.list({ category: "parcel", actorId: ALICE, limit: 10 });
    assert.equal(aliceList.length, 1);
    assert.equal(aliceList[0]!.actorId, ALICE);
    const bobList = ledger.list({ category: "parcel", actorId: BOB, limit: 10 });
    assert.equal(bobList.length, 1);
    assert.equal(bobList[0]!.actorId, BOB);

    // 同一账号重复收到同一单号 → 仍然判重
    const again = ledger.add(parcelBy(ALICE, "SF1000000001", BASE_AT + 2000));
    assert.equal(again.length, 0, "同一账号的同一单号不应重复入库");
  } finally {
    cleanup();
  }
});

test("跨用户：旧格式条目（键不含用户）只在同账号时判重，不影响别人入库", () => {
  const { ledger, cleanup } = tempLedger();
  try {
    const legacyId = makeLegacyEntryId(
      { source: "sms", title: "旧条目", trackingNo: "YT7483920184" },
      "parcel",
      BASE_AT,
    );
    // 模拟历史数据：旧键的条目属于 alice
    ledger.add({
      id: legacyId,
      category: "parcel",
      source: "sms",
      actorId: ALICE,
      title: "旧条目",
      amount: null,
      billType: null,
      trackingNo: "YT7483920184",
      pickupCode: null,
      carrier: "圆通",
      occurredAt: BASE_AT,
      excerpt: "旧条目",
    });

    // alice 再进同一单号（新键）→ 旧的已存在，不再重复入库
    assert.equal(ledger.add(parcelBy(ALICE, "YT7483920184", BASE_AT + 500)).length, 0);

    // bob 用同一单号 → 必须入库
    assert.equal(
      ledger.add(parcelBy(BOB, "YT7483920184", BASE_AT + 900)).length,
      1,
      "旧条目的兼容判重必须核对归属，不能把别人的单号当成 bob 的重复",
    );
  } finally {
    cleanup();
  }
});

test("跨用户：makeEntryId 的键含 actorId，且不再等于旧键", () => {
  const base = { actorId: ALICE, source: "sms", title: "t", trackingNo: "SF9" };
  const fresh = makeEntryId(base, "parcel", BASE_AT);
  const legacy = makeLegacyEntryId(base, "parcel", BASE_AT);
  assert.notEqual(fresh, legacy);
  assert.equal(fresh, makeEntryId({ ...base, actorId: ALICE }, "parcel", BASE_AT), "同用户同业务键稳定");
  assert.notEqual(fresh, makeEntryId({ ...base, actorId: BOB }, "parcel", BASE_AT), "不同用户不得共用指纹");
});

// ------------------------------------------------------------------ //
// 3. 每用户上限
// ------------------------------------------------------------------ //

test("跨用户：上限按用户算，活跃账号挤不掉别人的条目", () => {
  const { ledger, cleanup } = tempLedger({ maxEntriesPerActor: 3 });
  try {
    // alice 先写一条
    ledger.add(parcelBy(ALICE, "ALICE-1", BASE_AT));
    // bob 写 10 条（超过每用户上限）
    for (let i = 0; i < 10; i += 1) {
      ledger.add(parcelBy(BOB, `BOB-${i}`, BASE_AT + i * 1000));
    }
    const alice = ledger.list({ category: "parcel", actorId: ALICE, limit: 10 });
    assert.equal(alice.length, 1, "bob 的规模不能把 alice 的条目挤出旧实现里共用的 500 条上限");
    const bob = ledger.list({ category: "parcel", actorId: BOB, limit: 20 });
    assert.equal(bob.length, 3, "bob 自己被封顶在自己的 3 条");
    // 留下的是最新的三条
    assert.deepEqual(
      bob.map((e) => e.trackingNo),
      ["BOB-9", "BOB-8", "BOB-7"],
    );
  } finally {
    cleanup();
  }
});

// ------------------------------------------------------------------ //
// 4. 汇报器
// ------------------------------------------------------------------ //

function info(actorId: string, overrides: Partial<BillParcelMatchedInfo> = {}): BillParcelMatchedInfo {
  const id = makeEntryId(
    { actorId, source: "sms", title: "快递到了", trackingNo: "SF1234567890" },
    "parcel",
    BASE_AT,
  );
  return {
    actorId,
    source: "sms",
    match: {
      categories: ["parcel"],
      isOtpOnly: false,
    } as BillParcelMatchedInfo["match"],
    entries: [
      {
        id,
        category: "parcel",
        source: "sms",
        actorId,
        title: "顺丰：包裹已到丰巢",
        amount: null,
        billType: null,
        trackingNo: "SF1234567890",
        pickupCode: "8-2-3010",
        carrier: "顺丰",
        occurredAt: BASE_AT,
        excerpt: "包裹已到丰巢",
      },
    ],
    ...overrides,
  };
}

test("跨用户：两个账号的快递汇报互不占用冷却，提案 id / dedupKey 都带 actorId", () => {
  const submitted: Array<Record<string, unknown>> = [];
  const reporter = new BillParcelReactiveReporter({
    now: () => BASE_AT,
    submit: (p) => submitted.push(p as unknown as Record<string, unknown>),
  });
  reporter.report(info(ALICE));
  reporter.report(info(BOB));
  assert.equal(submitted.length, 2, "alice 先报过不能让 bob 的同类快递被冷却挡掉");
  const [a, b] = submitted as Array<{ proposalId: string; dedupKey: string }>;
  assert.notEqual(a!.proposalId, b!.proposalId);
  assert.notEqual(a!.dedupKey, b!.dedupKey);
  assert.ok(a!.dedupKey.includes(ALICE), "dedupKey 必须带 actorId");
  assert.ok(b!.dedupKey.includes(BOB));

  // 同一账号再来一次 → 冷却期内不重复报
  reporter.report(info(ALICE));
  assert.equal(submitted.length, 2);
});

test("跨用户：快递由追踪链路接手时，本汇报器不再发快递通知（账单照常）", () => {
  const submitted: Array<Record<string, unknown>> = [];
  const reporter = new BillParcelReactiveReporter({
    now: () => BASE_AT,
    submit: (p) => submitted.push(p as unknown as Record<string, unknown>),
    parcelHandledByTracking: ({ actorId }) => actorId === ALICE,
  });
  reporter.report(info(ALICE));
  assert.equal(submitted.length, 0, "alice 的快递已由追踪链路负责");
  reporter.report(info(BOB));
  assert.equal(submitted.length, 1, "bob 没被追踪接手，照旧兜底通知");
});
