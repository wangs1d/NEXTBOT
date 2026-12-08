/**
 * 手机本机会员短信扫描服务单元测试。
 *
 * 覆盖：历史短信扫描 → 订阅台账 + 订阅续费账单；重复扫描去重；
 * 手机离线/未授权如实失败；实时短信汇入。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SubscriptionConfirmInput, SubscriptionRecord } from "../src/services/subscription-audit-service.js";
import {
  SubscriptionDeviceScanService,
  type SubscriptionDeviceBillLedger,
  type SubscriptionDevicePhoneBridge,
} from "../src/services/subscription-device-scan-service.js";

function fakeDeps(items: Array<Record<string, unknown>> | null, opts: { granted?: boolean; online?: boolean } = {}) {
  const records = new Map<string, SubscriptionRecord>();
  const bills: Array<Record<string, unknown>> = [];
  let calls = 0;
  const phone: SubscriptionDevicePhoneBridge = {
    hasExecutor: () => opts.online !== false,
    getDeviceInfo: () => ({ smsReadGranted: opts.granted !== false }),
    invoke: async () => {
      calls += 1;
      return {
        ok: true,
        items: calls === 1 ? items ?? [] : [],
      };
    },
  };
  return {
    records,
    bills,
    get calls() {
      return calls;
    },
    deps: {
      phone,
      subscriptions: {
        confirmSubscription: async (_actorId: string, input: SubscriptionConfirmInput) => {
          const key = String(input.merchant ?? "");
          const existing = records.get(key);
          const record: SubscriptionRecord = {
            id: existing?.id ?? `sub-${key}`,
            merchant: key,
            amount: Number(input.amount),
            periodDays: Number(input.periodDays),
            status: "confirmed",
            source: "phone",
            lastChargedAt: input.lastChargedAt,
            nextRenewalDate: input.nextRenewalDate,
            createdAt: existing?.createdAt ?? "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-12-08T00:00:00.000Z",
          };
          records.set(key, record);
          return record;
        },
      },
      ledger: {
        add: (input) => {
          bills.push(input as unknown as Record<string, unknown>);
          return [];
        },
      } satisfies SubscriptionDeviceBillLedger,
    },
  };
}

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "sub-phone-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("历史短信扫描：识别会员续费并写订阅续费账单", async () => {
  await withDir(async (stateDir) => {
    const at = Date.parse("2026-12-08T10:00:00+08:00");
    const { deps, records, bills } = fakeDeps([
      { id: "1", address: "10690000", body: "【爱奇艺】您已成功续费黄金VIP会员，扣费25.00元。", dateMs: at, direction: "1" },
      { id: "2", address: "95588", body: "您尾号1234的卡消费25.00元，商户：爱奇艺。", dateMs: at, direction: "1" },
      { id: "3", address: "10690000", body: "【爱奇艺】开通会员首月9.9元，退订回T。", dateMs: at, direction: "1" },
      { id: "4", address: "10086", body: "您已发送短信，本条为发出短信。", dateMs: at, direction: "2" },
    ]);
    const svc = new SubscriptionDeviceScanService({ ...deps, stateDir, logger: () => {} });
    const r = await svc.scanActor("me@qq.com", { force: true });
    assert.equal(r.ok, true);
    assert.equal(r.scanned, 4);
    assert.equal(r.matched, 1);
    assert.equal(r.imported, 1);
    assert.equal(records.get("爱奇艺")?.amount, 25);
    assert.equal(records.get("爱奇艺")?.source, "phone");
    assert.equal(bills.length, 1);
    assert.match(String(bills[0]?.externalId ?? ""), /^subcharge:me@qq\.com:爱奇艺:2026-12-08:25\.00$/);
  });
});

test("非 force 且 6 小时内扫过：直接复用上次结果", async () => {
  await withDir(async (stateDir) => {
    const at = Date.parse("2026-12-08T10:00:00+08:00");
    const { deps } = fakeDeps([
      { id: "1", address: "10690000", body: "【爱奇艺】会员续费成功，扣费25.00元。", dateMs: at, direction: "1" },
    ]);
    const now = Date.parse("2026-12-08T12:00:00+08:00");
    const svc = new SubscriptionDeviceScanService({ ...deps, stateDir, logger: () => {}, now: () => now });
    await svc.scanActor("me@qq.com", { force: true });
    const again = await svc.scanActor("me@qq.com");
    assert.equal(again.ok, true);
    assert.equal(again.skippedRecent, true);
    assert.equal(again.scanned, 0);
  });
});

test("手机未连接：如实返回失败原因", async () => {
  await withDir(async (stateDir) => {
    const { deps } = fakeDeps([], { online: false });
    const svc = new SubscriptionDeviceScanService({ ...deps, stateDir, logger: () => {} });
    const r = await svc.scanActor("me@qq.com", { force: true });
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /手机未连接/);
  });
});

test("未授权短信：如实返回失败原因", async () => {
  await withDir(async (stateDir) => {
    const { deps } = fakeDeps([], { granted: false });
    const svc = new SubscriptionDeviceScanService({ ...deps, stateDir, logger: () => {} });
    const r = await svc.scanActor("me@qq.com", { force: true });
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /未授权/);
  });
});

test("实时短信汇入：只认订阅扣款短信", async () => {
  await withDir(async (stateDir) => {
    const { deps, records, bills } = fakeDeps([]);
    const svc = new SubscriptionDeviceScanService({ ...deps, stateDir, logger: () => {} });

    await svc.ingestSms("me@qq.com", {
      body: "您尾号1234的卡消费25.00元，商户：爱奇艺。",
      atMs: Date.parse("2026-12-08T10:00:00+08:00"),
      direction: "1",
    });
    assert.equal(records.size, 0);
    assert.equal(bills.length, 0);

    await svc.ingestSms("me@qq.com", {
      body: "【腾讯视频】会员续费成功，扣费30.00元。",
      atMs: Date.parse("2026-12-08T10:00:00+08:00"),
      direction: "1",
    });
    assert.equal(records.get("腾讯视频")?.amount, 30);
    assert.equal(bills.length, 1);
  });
});
