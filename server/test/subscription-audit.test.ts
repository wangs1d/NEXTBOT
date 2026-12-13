// 订阅盘点服务测试（财务管家 P0）：
//  1. 候选检测：同商户 + 金额 ±10% + 月付周期 ±3 天连续 ≥2 期 → candidate
//  2. 非订阅不误报（金额波动过大 / 周期不规律 / 商户分散）
//  3. 确认候选 → confirmed；手动登记新订阅
//  4. 更新操作：used（使用率）/ cancel / ignore / reactivate / set_renewal
//  5. 盘点摘要：月成本折算 + 低使用率名单 + 候选段
//  6. 台账写入钩子：任何一处写入都通知装配层（续费提醒已改由 SubscriptionSensor
//     事件驱动接管，见 subscription-renewal.test.ts）
//  7. 月报集成：ConsumptionLedgerListener 月报末尾追加订阅盘点段
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { FinanceDeepService } from "../src/services/finance-deep-service.js";
import {
  SubscriptionAuditService,
  detectRecurringChain,
  monthlyCost,
  normalizeMerchant,
} from "../src/services/subscription-audit-service.js";
import { ConsumptionLedgerListener } from "../src/services/consumption-ledger-listener.js";

const ACTOR = "actor-subscription-test";

/** 固定时钟：2026-09-03 10:00 */
const NOW = new Date("2026-09-03T10:00:00");
const now = () => new Date(NOW);

function dayOffset(daysAgo: number): string {
  return new Date(NOW.getTime() - daysAgo * 86_400_000).toISOString();
}

async function makeFixture() {
  const dir = await mkdtemp(join(tmpdir(), "subscription-audit-test-"));
  const finance = new FinanceDeepService(dir);
  await finance.load();
  const audit = new SubscriptionAuditService({ financeDeepService: finance, now });
  return { dir, finance, audit };
}

test("normalizeMerchant：大小写/空白归一化", () => {
  assert.equal(normalizeMerchant("  Netflix  "), "netflix");
  assert.equal(normalizeMerchant("iCloud   云盘"), "icloud 云盘");
  assert.equal(normalizeMerchant("NETFLIX"), normalizeMerchant("netflix"));
});

test("monthlyCost：周付/月付/年付折算", () => {
  assert.equal(monthlyCost(25, 30), 25);
  assert.equal(monthlyCost(15, 7), 64.29);
  assert.equal(monthlyCost(388, 365), 31.89);
});

test("detectRecurringChain：三笔规律月扣款 → 命中 2 期", () => {
  const chain = detectRecurringChain([
    { date: Date.parse("2026-07-01"), amount: 25, id: "t1" },
    { date: Date.parse("2026-08-01"), amount: 25, id: "t2" },
    { date: Date.parse("2026-09-01"), amount: 25, id: "t3" },
  ]);
  assert.ok(chain);
  assert.equal(chain.periodDays, 30);
  assert.equal(chain.occurrences, 2);
  assert.deepEqual(chain.transactionIds, ["t1", "t2", "t3"]);
});

test("detectRecurringChain：金额波动超 ±10% → 不命中", () => {
  const chain = detectRecurringChain([
    { date: Date.parse("2026-07-01"), amount: 25, id: "t1" },
    { date: Date.parse("2026-08-01"), amount: 60, id: "t2" },
    { date: Date.parse("2026-09-01"), amount: 25, id: "t3" },
  ]);
  assert.equal(chain, null);
});

test("refreshCandidates：规律扣款出候选，已确认商户不再出", async () => {
  const { finance, audit } = await makeFixture();
  await finance.importTransactions(ACTOR, [
    { id: "a1", date: dayOffset(62), amount: 25, type: "expense", category: "娱乐", merchant: "B站大会员" },
    { id: "a2", date: dayOffset(32), amount: 25, type: "expense", category: "娱乐", merchant: "B站大会员" },
    { id: "a3", date: dayOffset(2), amount: 25, type: "expense", category: "娱乐", merchant: "B站大会员" },
    // 非订阅：商户相同但金额/周期无规律
    { id: "b1", date: dayOffset(50), amount: 120, type: "expense", category: "购物", merchant: "淘宝" },
    { id: "b2", date: dayOffset(10), amount: 45, type: "expense", category: "购物", merchant: "淘宝" },
  ]);

  const changed = await audit.refreshCandidates(ACTOR);
  assert.equal(changed, 1);
  let list = await audit.listSubscriptions(ACTOR);
  assert.equal(list.length, 1);
  assert.equal(list[0].status, "candidate");
  assert.equal(list[0].merchant, "B站大会员");
  assert.equal(list[0].periodDays, 30);
  assert.equal(list[0].evidence?.occurrences, 2);

  // 确认后不再出候选
  const confirmed = await audit.confirmSubscription(ACTOR, {
    subscriptionId: list[0].id,
    merchant: "B站大会员",
    amount: 25,
    periodDays: 30,
    nextRenewalDate: "2026-10-01",
  });
  assert.ok(confirmed);
  assert.equal(confirmed.status, "confirmed");
  assert.equal(await audit.refreshCandidates(ACTOR), 0);
  list = await audit.listSubscriptions(ACTOR);
  assert.equal(list.length, 1);
  assert.equal(list[0].status, "confirmed");
});

test("confirmSubscription：手动登记新订阅（无候选时新建）", async () => {
  const { audit } = await makeFixture();
  const record = await audit.confirmSubscription(ACTOR, {
    merchant: "iCloud",
    amount: 6,
    periodDays: 30,
  });
  assert.ok(record);
  assert.equal(record.status, "confirmed");
  assert.equal(record.merchant, "iCloud");
});

test("confirmSubscription：只带 subscriptionId 确认候选，字段沿用识别现值", async () => {
  const { finance, audit } = await makeFixture();
  await finance.importTransactions(ACTOR, [
    { id: "c1", date: dayOffset(62), amount: 25, type: "expense", category: "娱乐", merchant: "B站大会员" },
    { id: "c2", date: dayOffset(32), amount: 25, type: "expense", category: "娱乐", merchant: "B站大会员" },
    { id: "c3", date: dayOffset(2), amount: 25, type: "expense", category: "娱乐", merchant: "B站大会员" },
  ]);
  await audit.refreshCandidates(ACTOR);
  const list = await audit.listSubscriptions(ACTOR);
  assert.equal(list[0].status, "candidate");

  // 动态页确认弹窗的形态：不传 merchant/amount/periodDays
  const confirmed = await audit.confirmSubscription(ACTOR, {
    subscriptionId: list[0].id,
  });
  assert.ok(confirmed);
  assert.equal(confirmed.status, "confirmed");
  assert.equal(confirmed.merchant, "B站大会员");
  assert.equal(confirmed.amount, 25);
  assert.equal(confirmed.periodDays, 30);
});

test("updateSubscription：used/cancel/reactivate/set_renewal", async () => {
  const { audit } = await makeFixture();
  const sub = await audit.confirmSubscription(ACTOR, {
    merchant: "Netflix",
    amount: 45,
    periodDays: 30,
    nextRenewalDate: "2026-09-20",
  });
  assert.ok(sub);

  const used = await audit.updateSubscription(ACTOR, {
    subscriptionId: sub.id,
    action: "used",
  });
  assert.equal(used?.lastUsedAt, "2026-09-03");

  const cancelled = await audit.updateSubscription(ACTOR, {
    subscriptionId: sub.id,
    action: "cancel",
  });
  assert.equal(cancelled?.status, "cancelled");

  const reactivated = await audit.updateSubscription(ACTOR, {
    subscriptionId: sub.id,
    action: "reactivate",
  });
  assert.equal(reactivated?.status, "confirmed");

  const renewed = await audit.updateSubscription(ACTOR, {
    subscriptionId: sub.id,
    action: "set_renewal",
    nextRenewalDate: "2026-09-05",
  });
  assert.equal(renewed?.nextRenewalDate, "2026-09-05");

  assert.equal(
    await audit.updateSubscription(ACTOR, { subscriptionId: "nope", action: "used" }),
    null,
  );
});

test("buildAuditSummary：月成本 + 低使用率 + 候选段", async () => {
  const { finance, audit } = await makeFixture();
  await audit.confirmSubscription(ACTOR, {
    merchant: "Netflix",
    amount: 45,
    periodDays: 30,
  });
  // 高使用率订阅：3 天前用过
  const active = await audit.confirmSubscription(ACTOR, {
    merchant: "iCloud",
    amount: 6,
    periodDays: 30,
  });
  await audit.updateSubscription(ACTOR, {
    subscriptionId: active!.id,
    action: "used",
    lastUsedAt: "2026-08-31",
  });
  // 疑似候选：规律扣款
  await finance.importTransactions(ACTOR, [
    { id: "c1", date: dayOffset(62), amount: 15, type: "expense", category: "娱乐", merchant: "Spotify" },
    { id: "c2", date: dayOffset(32), amount: 15, type: "expense", category: "娱乐", merchant: "Spotify" },
    { id: "c3", date: dayOffset(2), amount: 15, type: "expense", category: "娱乐", merchant: "Spotify" },
  ]);

  const summary = await audit.buildAuditSummary(ACTOR);
  assert.ok(summary.includes("确认 2 个"));
  assert.ok(summary.includes("¥51.00")); // 45 + 6
  assert.ok(summary.includes("Netflix")); // 从未记录使用 → 低使用名单
  assert.ok(!summary.includes("iCloud：¥6.00/月（从未记录使用）"));
  assert.ok(summary.includes("Spotify"));
  assert.ok(summary.includes("疑似订阅"));

  // 无订阅 → 空串（月报不追加）
  const empty = await audit.buildAuditSummary("actor-with-nothing");
  assert.equal(empty, "");
});

test("台账写入钩子：确认/更新/删除都通知装配层；钩子抛错不影响写入", async () => {
  const { dir, audit } = await makeFixture();
  try {
    const events: string[] = [];
    audit.setChangeHandler(() => events.push("changed"));

    const record = await audit.confirmSubscription(ACTOR, {
      merchant: "Netflix",
      amount: 45,
      periodDays: 30,
      nextRenewalDate: "2026-09-05",
    });
    assert.ok(record);
    await audit.updateSubscription(ACTOR, { subscriptionId: record.id, action: "used" });
    await audit.removeSubscription(ACTOR, record.id);
    assert.deepEqual(events, ["changed", "changed", "changed"]);

    // 钩子自身出错：台账照常落盘，主链路不受影响
    const noisy: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => noisy.push(String(args[0]));
    try {
      audit.setChangeHandler(() => {
        throw new Error("hook boom");
      });
      const again = await audit.confirmSubscription(ACTOR, {
        merchant: "iCloud",
        amount: 6,
        periodDays: 30,
      });
      assert.ok(again, "钩子抛错也要写入成功");
    } finally {
      console.error = originalError;
    }
    assert.equal((await audit.listSubscriptions(ACTOR, ["confirmed"])).length, 1);
    assert.ok(noisy.some((line) => line.includes("change handler failed")));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("findConfirmed：按 id 取已确认订阅；退订后或跨账号查不到", async () => {
  const { dir, audit } = await makeFixture();
  try {
    const record = await audit.confirmSubscription(ACTOR, {
      merchant: "Netflix",
      amount: 45,
      periodDays: 30,
    });
    assert.ok(record);
    assert.equal((await audit.findConfirmed(ACTOR, record.id))?.merchant, "Netflix");
    assert.equal(await audit.findConfirmed("someone-else", record.id), null);
    assert.equal(await audit.findConfirmed(ACTOR, ""), null);

    await audit.updateSubscription(ACTOR, { subscriptionId: record.id, action: "cancel" });
    assert.equal(await audit.findConfirmed(ACTOR, record.id), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("月报集成：ConsumptionLedgerListener 月报末尾追加订阅盘点段", async () => {
  const { dir, finance, audit } = await makeFixture();
  await audit.confirmSubscription(ACTOR, {
    merchant: "Netflix",
    amount: 45,
    periodDays: 30,
  });

  const listener = new ConsumptionLedgerListener({
    financeDeepService: finance,
    subscriptionAudit: audit,
    now,
  });
  // 每月 1 日：NOW 是 9 月 3 日，手动传 9 月 1 日触发上月（8 月）月报
  const report = await listener.generateMonthlyReport(ACTOR, new Date("2026-09-01T10:00:00"));
  assert.ok(report.includes("消费月报"));
  assert.ok(report.includes("订阅盘点"));
  assert.ok(report.includes("Netflix"));

  // 未注入 subscriptionAudit：月报不含订阅段
  const listenerNoAudit = new ConsumptionLedgerListener({ financeDeepService: finance, now });
  const plain = await listenerNoAudit.generateMonthlyReport(
    ACTOR,
    new Date("2026-09-01T10:00:00"),
  );
  assert.ok(!plain.includes("订阅盘点"));

  await rm(dir, { recursive: true, force: true });
});

// ── 自动取消订阅 + 省钱统计（订阅与财务清理） ─────────────────

test("findCancelCandidates：低使用率 confirmed 命中，按月成本降序", async () => {
  const { audit } = await makeFixture();
  await audit.confirmSubscription(ACTOR, { merchant: "Netflix", amount: 45, periodDays: 30 });
  // 周付 15 → 月成本 64.29，排最前
  await audit.confirmSubscription(ACTOR, { merchant: "Spotify", amount: 15, periodDays: 7 });
  const active = await audit.confirmSubscription(ACTOR, { merchant: "iCloud", amount: 6, periodDays: 30 });
  await audit.updateSubscription(ACTOR, { subscriptionId: active!.id, action: "used", lastUsedAt: "2026-08-31" });

  const candidates = await audit.findCancelCandidates(ACTOR);
  assert.deepEqual(candidates.map((c) => c.merchant), ["Spotify", "Netflix"]);
  assert.ok(!candidates.some((c) => c.id === active!.id));
});

test("cancelSubscription：商户模糊匹配退订 + 省钱元数据 + 指引 + 续费警告", async () => {
  const { audit } = await makeFixture();
  const sub = await audit.confirmSubscription(ACTOR, {
    merchant: "Netflix 高级版",
    amount: 45,
    periodDays: 30,
    nextRenewalDate: "2026-09-05", // 距 NOW 2 天
  });

  const r = await audit.cancelSubscription(ACTOR, { merchant: "netflix", reason: "太久没用" });
  assert.ok(r.ok);
  assert.equal(r.cancelled, true);
  assert.equal(r.record?.id, sub!.id);
  assert.equal(r.record?.status, "cancelled");
  assert.equal(r.method, "guide"); // 未注入执行器 → 指引回退
  assert.equal(r.savedPerPeriod, 45);
  assert.equal(r.savedMonthly, 45);
  assert.equal(r.savedAnnual, 540);
  assert.equal(r.record?.cancellation?.reason, "太久没用");
  assert.ok((r.guide?.length ?? 0) > 0);
  assert.ok(r.renewalWarning?.includes("2026-09-05"));
});

test("cancelSubscription：不传目标 → 返回建议名单不动记录；未知商户报错", async () => {
  const { audit } = await makeFixture();
  const sub = await audit.confirmSubscription(ACTOR, { merchant: "Netflix", amount: 45, periodDays: 30 });
  assert.ok(sub);

  const listed = await audit.cancelSubscription(ACTOR, {});
  assert.ok(listed.ok);
  assert.equal(listed.cancelled, false);
  assert.equal(listed.candidates?.length, 1);
  // 名单返回不改变状态
  assert.equal((await audit.listSubscriptions(ACTOR))[0].status, "confirmed");

  const miss = await audit.cancelSubscription(ACTOR, { merchant: "不存在的服务" });
  assert.equal(miss.ok, false);
  assert.ok(miss.error?.includes("找不到"));
});

test("cancelSubscription：执行器成功 → method=agent；执行器失败 → guide 回退", async () => {
  const dirOk = await mkdtemp(join(tmpdir(), "subscription-cancel-ok-"));
  const financeOk = new FinanceDeepService(dirOk);
  await financeOk.load();
  const auditOk = new SubscriptionAuditService({
    financeDeepService: financeOk,
    now,
    executeCancellation: async () => ({ ok: true, detail: "已在官网关闭自动续费" }),
  });
  await auditOk.confirmSubscription(ACTOR, { merchant: "Netflix", amount: 45, periodDays: 30 });
  const ok = await auditOk.cancelSubscription(ACTOR, { merchant: "netflix" });
  assert.equal(ok.method, "agent");
  assert.equal(ok.detail, "已在官网关闭自动续费");
  assert.equal(ok.guide, undefined);
  await rm(dirOk, { recursive: true, force: true });

  const dirFail = await mkdtemp(join(tmpdir(), "subscription-cancel-fail-"));
  const financeFail = new FinanceDeepService(dirFail);
  await financeFail.load();
  const auditFail = new SubscriptionAuditService({
    financeDeepService: financeFail,
    now,
    executeCancellation: async () => ({ ok: false, detail: "页面超时" }),
  });
  await auditFail.confirmSubscription(ACTOR, { merchant: "Netflix", amount: 45, periodDays: 30 });
  const fail = await auditFail.cancelSubscription(ACTOR, { merchant: "netflix" });
  assert.equal(fail.method, "guide");
  assert.equal(fail.detail, "页面超时");
  assert.ok((fail.guide?.length ?? 0) > 0);
  await rm(dirFail, { recursive: true, force: true });
});

test("getSavingsSummary：多笔退订累计 + update action=cancel 也计入 + reactivate 清除", async () => {
  const { audit } = await makeFixture();
  const a = await audit.confirmSubscription(ACTOR, { merchant: "Netflix", amount: 45, periodDays: 30 });
  const b = await audit.confirmSubscription(ACTOR, { merchant: "iCloud", amount: 6, periodDays: 30 });
  const c = await audit.confirmSubscription(ACTOR, { merchant: "Spotify", amount: 15, periodDays: 7 });

  await audit.cancelSubscription(ACTOR, { subscriptionId: a!.id });
  await audit.cancelSubscription(ACTOR, { subscriptionId: b!.id });
  // 用户口头反馈「已退订」：走 update 也计入省钱
  await audit.updateSubscription(ACTOR, { subscriptionId: c!.id, action: "cancel", note: "切到QQ音乐了" });

  let summary = await audit.getSavingsSummary(ACTOR);
  assert.equal(summary.cancelledCount, 3);
  // 45 + 6 + 64.29 = 115.29
  assert.equal(summary.savedMonthly, 115.29);
  assert.equal(summary.savedAnnual, Number((115.29 * 12).toFixed(2)));

  // Spotify 反悔重订 → 清除退订元数据，省钱统计回落
  await audit.updateSubscription(ACTOR, { subscriptionId: c!.id, action: "reactivate" });
  summary = await audit.getSavingsSummary(ACTOR);
  assert.equal(summary.cancelledCount, 2);
  assert.equal(summary.savedMonthly, 51);

  // 月报盘点段带省钱行
  const auditSummary = await audit.buildAuditSummary(ACTOR);
  assert.ok(auditSummary.includes("已退订 2 个订阅"));
  assert.ok(auditSummary.includes("¥51.00"));
});

test("取消订阅持久化：新实例从磁盘读回退订元数据与省钱统计", async () => {
  const { dir, finance, audit } = await makeFixture();
  const sub = await audit.confirmSubscription(ACTOR, { merchant: "Netflix", amount: 45, periodDays: 30 });
  await audit.cancelSubscription(ACTOR, { subscriptionId: sub!.id });

  // 同一数据根的新实例（模拟进程重启）
  const audit2 = new SubscriptionAuditService({ financeDeepService: finance, now });
  const summary = await audit2.getSavingsSummary(ACTOR);
  assert.equal(summary.cancelledCount, 1);
  assert.equal(summary.savedMonthly, 45);
  assert.equal(summary.items[0].method, "guide");
  await rm(dir, { recursive: true, force: true });
});

// ─── 单条彻底删除（订阅管理页左滑删除，2026-12-12）───────────────

test("removeSubscription：物理删除、不进省钱统计，id 不存在返回 null", async () => {
  const { finance, audit } = await makeFixture();
  const keep = await audit.confirmSubscription(ACTOR, {
    merchant: "iCloud",
    amount: 6,
    periodDays: 30,
  });
  const del = await audit.confirmSubscription(ACTOR, {
    merchant: "Netflix",
    amount: 45,
    periodDays: 30,
  });

  const removed = await audit.removeSubscription(ACTOR, del!.id);
  assert.equal(removed?.merchant, "Netflix");

  const list = await audit.listSubscriptions(ACTOR);
  assert.equal(list.length, 1);
  assert.equal(list[0].id, keep!.id, "只删目标那条");

  // 与「已退订」区分：删除不是退订，不能进省钱统计
  const summary = await audit.getSavingsSummary(ACTOR);
  assert.equal(summary.cancelledCount, 0);
  assert.equal(summary.savedMonthly, 0);

  assert.equal(await audit.removeSubscription(ACTOR, "no-such-id"), null);
  assert.equal(await audit.removeSubscription(ACTOR, "   "), null);

  // 落盘：同一个数据根的新实例读不到这条
  const audit2 = new SubscriptionAuditService({ financeDeepService: finance, now });
  const list2 = await audit2.listSubscriptions(ACTOR);
  assert.equal(list2.length, 1);
  assert.equal(list2[0].id, keep!.id);
});

test("removeSubscription：删过的商户不会被账本规律扫描重新识别出来", async () => {
  const { finance, audit } = await makeFixture();
  await finance.importTransactions(ACTOR, [
    { id: "d1", date: dayOffset(62), amount: 25, type: "expense", category: "娱乐", merchant: "B站大会员" },
    { id: "d2", date: dayOffset(32), amount: 25, type: "expense", category: "娱乐", merchant: "B站大会员" },
    { id: "d3", date: dayOffset(2), amount: 25, type: "expense", category: "娱乐", merchant: "B站大会员" },
  ]);
  await audit.refreshCandidates(ACTOR);
  const [candidate] = await audit.listSubscriptions(ACTOR);
  const confirmed = await audit.confirmSubscription(ACTOR, { subscriptionId: candidate!.id });
  assert.equal(confirmed?.status, "confirmed");

  await audit.removeSubscription(ACTOR, confirmed!.id);
  assert.equal(await audit.refreshCandidates(ACTOR), 0, "账本里的规律扣款还在，但不再出候选");
  assert.equal((await audit.listSubscriptions(ACTOR)).length, 0);
  assert.equal(await audit.isMerchantDeleted(ACTOR, "b站大会员"), true, "归一化后仍命中");

  // 用户重新登记同商户 → 墓碑解除，自动扫描可以再认回来
  await audit.confirmSubscription(ACTOR, { merchant: "B站大会员", amount: 25, periodDays: 30 });
  assert.equal(await audit.isMerchantDeleted(ACTOR, "B站大会员"), false);

  // 墓碑落盘：新实例照样拦得住
  await audit.removeSubscription(ACTOR, (await audit.listSubscriptions(ACTOR))[0].id);
  const fresh = new SubscriptionAuditService({ financeDeepService: finance, now });
  assert.equal(await fresh.isMerchantDeleted(ACTOR, "B站大会员"), true);
  assert.equal(await fresh.refreshCandidates(ACTOR), 0);
});

test("recordDiscoveredCandidate：邮箱/短信后台自动发现只记疑似，确认后才计入台账", async () => {
  const { finance, audit } = await makeFixture();

  // ① 自动发现 → candidate（不提醒、不计月成本）
  const found = await audit.recordDiscoveredCandidate(ACTOR, {
    merchant: "爱奇艺 黄金VIP",
    amount: 25,
    periodDays: 30,
    source: "email",
    lastChargedAt: "2026-09-01",
    note: "邮箱自动识别",
  });
  assert.equal(found?.status, "candidate");
  assert.equal(found?.source, "email");
  assert.equal(found?.evidence?.origin, "email");
  assert.equal(found?.evidence?.occurrences, 1);
  assert.equal((await audit.listSubscriptions(ACTOR, ["confirmed"])).length, 0, "没确认就不进台账");
  const summary = await audit.buildAuditSummary(ACTOR);
  assert.match(summary, /确认 0 个/, "月成本只算已确认的");
  assert.match(summary, /另有 1 个疑似订阅待确认/, "候选只出现在待确认里");
  assert.match(summary, /邮箱收据自动发现/, "证据描述按来源说，不冒称规律期数");
  assert.doesNotMatch(summary, /近 1 期规律扣款/, "1 期谈不上规律");

  // ② 同一笔扣款的另一渠道（短信晚一天）→ 不重复累加期数，只补来源
  const same = await audit.recordDiscoveredCandidate(ACTOR, {
    merchant: "爱奇艺",
    amount: 25,
    periodDays: 30,
    source: "phone",
    lastChargedAt: "2026-09-02",
  });
  assert.equal(same?.id, found?.id, "同一家沿用同一条候选");
  assert.equal(same?.evidence?.occurrences, 1, "同一期扣款不重复计数");
  assert.equal(same?.lastChargedAt, "2026-09-02", "取更晚的扣款日");
  assert.equal((await audit.listSubscriptions(ACTOR)).length, 1);

  // ③ 下一期又扣了 → 期数 +1
  await audit.recordDiscoveredCandidate(ACTOR, {
    merchant: "爱奇艺",
    amount: 25,
    periodDays: 30,
    source: "email",
    lastChargedAt: "2026-10-01",
  });
  assert.equal((await audit.listSubscriptions(ACTOR))[0].evidence?.occurrences, 2);

  // ④ 用户确认 → confirmed，之后自动发现不再改动它
  const confirmed = await audit.confirmSubscription(ACTOR, { subscriptionId: found!.id });
  assert.equal(confirmed?.status, "confirmed");
  const blocked = await audit.recordDiscoveredCandidate(ACTOR, {
    merchant: "爱奇艺",
    amount: 30,
    periodDays: 30,
    source: "phone",
    lastChargedAt: "2026-11-01",
  });
  assert.equal(blocked, null, "已确认的不被自动发现改回去");
  assert.equal((await audit.listSubscriptions(ACTOR, ["confirmed"]))[0].amount, 25);

  // ⑤ 用户删过的商户 → 不再冒出来（墓碑）
  await audit.removeSubscription(ACTOR, confirmed!.id);
  assert.equal(
    await audit.recordDiscoveredCandidate(ACTOR, {
      merchant: "爱奇艺",
      amount: 25,
      periodDays: 30,
      source: "email",
      lastChargedAt: "2026-11-01",
    }),
    null,
    "删过的商户不再被自动发现拉回台账",
  );

  // ⑥ 金额/周期没识别出来 → 不生成候选（算不出月成本）
  assert.equal(
    await audit.recordDiscoveredCandidate(ACTOR, { merchant: "某网盘", amount: 0, periodDays: 30 }),
    null,
  );

  // ⑦ 落盘：新实例照样只看到候选，看不到被确认过的状态
  const fresh = new SubscriptionAuditService({ financeDeepService: finance, now });
  assert.equal((await fresh.listSubscriptions(ACTOR)).length, 0);
});
