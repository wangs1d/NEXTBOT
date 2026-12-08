/**
 * 邮箱订阅扫描服务单元测试。
 *
 * 覆盖：历史收据扫描 → 订阅台账 upsert + 账单续费流水；重复扫描按已处理键去重；
 * 未绑定邮箱如实失败；实时新邮件汇入只认订阅邮件。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { MailWatchFetchedMail, IncomingMail } from "../src/services/mail-watch-service.js";
import type { SubscriptionConfirmInput, SubscriptionRecord } from "../src/services/subscription-audit-service.js";
import {
  SubscriptionMailScanService,
  type SubscriptionScanBillLedger,
} from "../src/services/subscription-mail-scan-service.js";

function mail(uid: number, subject: string, text: string, date: string): MailWatchFetchedMail {
  return { uid, from: "Netflix <info@mail.netflix.com>", to: "me@qq.com", subject, textSnippet: text, date };
}

function fakeDeps(mails: MailWatchFetchedMail[] | null) {
  const records = new Map<string, SubscriptionRecord>();
  const bills: Array<Record<string, unknown>> = [];
  return {
    records,
    bills,
    deps: {
      mailWatch: {
        fetchRecentForScan: async () => mails,
      },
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
            source: "email",
            lastChargedAt: input.lastChargedAt,
            nextRenewalDate: input.nextRenewalDate,
            createdAt: existing?.createdAt ?? "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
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
      } satisfies SubscriptionScanBillLedger,
    },
  };
}

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "sub-scan-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("历史扫描：识别订阅并写一条订阅续费账单；重复扫描不翻倍", async () => {
  await withDir(async (stateDir) => {
    const mails = [
      mail(1, "Your Netflix receipt", "Your payment of $15.49 was charged successfully.", "2026-11-01"),
      mail(2, "Your Netflix receipt", "Your payment of $15.49 was charged successfully.", "2026-12-01"),
    ];
    const { deps, records, bills } = fakeDeps(mails);
    const svc = new SubscriptionMailScanService({
      ...deps,
      stateDir,
      logger: () => {},
      now: () => Date.parse("2026-12-08T00:00:00.000Z"),
    });

    const first = await svc.scanActor("me@qq.com", { force: true });
    assert.equal(first.ok, true);
    assert.equal(first.scanned, 2);
    assert.equal(first.matched, 2);
    assert.equal(first.imported, 1, "同一商户只算一个订阅");
    assert.equal(records.get("Netflix")?.amount, 15.49);
    assert.equal(records.get("Netflix")?.lastChargedAt, "2026-12-01", "后一期覆盖前一期的扣款日");
    assert.equal(bills.length, 2, "两期实际扣款都进账单台账");

    const second = await svc.scanActor("me@qq.com", { force: true });
    assert.equal(second.matched, 2, "仍能识别到两封");
    assert.equal(second.imported, 0, "已处理键拦住重复写入");
    assert.equal(bills.length, 2, "账单不翻倍");
  });
});

test("非 force 且 6 小时内扫过：直接复用上次结果", async () => {
  await withDir(async (stateDir) => {
    const mails = [mail(1, "Your Netflix receipt", "Total $15.49 charged.", "2026-12-01")];
    const { deps } = fakeDeps(mails);
    const now = Date.parse("2026-12-08T00:00:00.000Z");
    const svc = new SubscriptionMailScanService({ ...deps, stateDir, logger: () => {}, now: () => now });
    await svc.scanActor("me@qq.com", { force: true });
    const again = await svc.scanActor("me@qq.com");
    assert.equal(again.ok, true);
    assert.equal(again.skippedRecent, true);
    assert.equal(again.scanned, 0);
  });
});

test("未绑定邮箱：如实返回失败原因", async () => {
  await withDir(async (stateDir) => {
    const { deps } = fakeDeps(null);
    const svc = new SubscriptionMailScanService({ ...deps, stateDir, logger: () => {} });
    const r = await svc.scanActor("nobody@qq.com", { force: true });
    assert.equal(r.ok, false);
    assert.match(r.error ?? "", /还没绑定邮箱/);
  });
});

test("实时汇入：只认订阅邮件，普通邮件无副作用", async () => {
  await withDir(async (stateDir) => {
    const { deps, records, bills } = fakeDeps([]);
    const svc = new SubscriptionMailScanService({ ...deps, stateDir, logger: () => {} });

    const ordinary: IncomingMail = {
      actorId: "me@qq.com",
      from: "同事 <alice@example.com>",
      to: "me@qq.com",
      subject: "会议纪要",
      textSnippet: "附件是会议记录。",
    };
    await svc.ingestMail(ordinary);
    assert.equal(records.size, 0);
    assert.equal(bills.length, 0);

    const receipt: IncomingMail = {
      actorId: "me@qq.com",
      from: "Spotify <no-reply@spotify.com>",
      to: "me@qq.com",
      subject: "Your Spotify receipt",
      textSnippet: "Total ¥15.00 charged. 感谢订阅。",
      date: "2026-12-08",
      messageId: "mailwatch:me@qq.com:9",
    };
    await svc.ingestMail(receipt);
    assert.equal(records.get("Spotify")?.amount, 15);
    assert.equal(bills.length, 1);
    assert.match(
      String(bills[0]?.externalId ?? ""),
      /^subcharge:me@qq\.com:spotify:2026-12-08:15\.00$/,
      "扣款账单用跨渠道指纹（邮件/短信同一笔只记一次）",
    );
  });
});
