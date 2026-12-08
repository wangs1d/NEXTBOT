/**
 * 订阅邮件抽取器单元测试（零 LLM，纯确定性规则）。
 *
 * 覆盖：已知服务商中英文收据、美元/人民币金额、月/季/年周期、显式续费日、
 * 营销邮件跳过、无金额跳过、非订阅邮件跳过。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { extractSubscriptionFromMail } from "../src/services/subscription-mail-extractor.js";

test("Netflix 美元月付收据：金额/周期/扣款日/显式续费日", () => {
  const r = extractSubscriptionFromMail({
    from: "Netflix <info@mail.netflix.com>",
    subject: "Your Netflix receipt",
    textSnippet: "Your payment of $15.49 was charged successfully. Next billing date: 2027-01-01.",
    date: "2026-12-01",
  });
  assert.ok(r);
  assert.equal(r.merchant, "Netflix");
  assert.equal(r.amount, 15.49);
  assert.equal(r.periodDays, 30);
  assert.equal(r.chargedAt, "2026-12-01");
  assert.equal(r.nextRenewalDate, "2027-01-01");
});

test("爱奇艺人民币月付：中文收据 + 显式续费日（年月日）", () => {
  const r = extractSubscriptionFromMail({
    from: "爱奇艺 <no-reply@iqiyi.com>",
    subject: "爱奇艺VIP会员续费成功",
    textSnippet: "您已成功续费黄金VIP会员，实付金额：¥25.00，下次续费日：2027年1月8日。",
    date: "2026-12-08",
  });
  assert.ok(r);
  assert.equal(r.merchant, "爱奇艺");
  assert.equal(r.amount, 25);
  assert.equal(r.periodDays, 30);
  assert.equal(r.chargedAt, "2026-12-08");
  assert.equal(r.nextRenewalDate, "2027-01-08");
});

test("年付订阅：识别 annual 并折算 365 天", () => {
  const r = extractSubscriptionFromMail({
    from: "Adobe <mail@adobe.com>",
    subject: "Creative Cloud 年度订阅收据",
    textSnippet: "总计 US$ 239.88 / year，感谢您的订阅。",
    date: "2026-12-01",
  });
  assert.ok(r);
  assert.equal(r.merchant, "Adobe");
  assert.equal(r.amount, 239.88);
  assert.equal(r.periodDays, 365);
  assert.equal(r.nextRenewalDate, "2027-12-01");
});

test("季付订阅：识别 quarterly", () => {
  const r = extractSubscriptionFromMail({
    from: "Spotify <no-reply@spotify.com>",
    subject: "Your Spotify receipt",
    textSnippet: "Total $29.97 USD billed quarterly. Thank you.",
    date: "2026-12-02",
  });
  assert.ok(r);
  assert.equal(r.merchant, "Spotify");
  assert.equal(r.periodDays, 90);
});

test("营销邮件（限时优惠）即使有金额也不生成订阅", () => {
  const r = extractSubscriptionFromMail({
    from: "Netflix <promo@mail.netflix.com>",
    subject: "限时优惠：Netflix 订阅 5 折",
    textSnippet: "仅需 $5.99/月，立即订阅。取消订阅请点此。",
    date: "2026-12-01",
  });
  assert.equal(r, null);
});

test("没有明确金额不生成订阅", () => {
  const r = extractSubscriptionFromMail({
    from: "Netflix <info@netflix.com>",
    subject: "Your Netflix subscription renews soon",
    textSnippet: "Your subscription will renew automatically. No action needed.",
    date: "2026-12-01",
  });
  assert.equal(r, null);
});

test("非订阅语境邮件直接跳过", () => {
  const r = extractSubscriptionFromMail({
    from: "同事 <alice@example.com>",
    subject: "会议纪要",
    textSnippet: "附件是今天会议的记录，请查收。",
    date: "2026-12-01",
  });
  assert.equal(r, null);
});

test("未知服务商但带订阅语境与金额：用发件人显示名作商户", () => {
  const r = extractSubscriptionFromMail({
    from: "某云服务 <billing@example-saas.com>",
    subject: "订阅续费收据",
    textSnippet: "您的订阅已续费，金额 ¥88.00。",
    date: "2026-12-03",
  });
  assert.ok(r);
  assert.equal(r.merchant, "某云服务");
  assert.equal(r.amount, 88);
  assert.equal(r.periodDays, 30);
  assert.equal(r.nextRenewalDate, "2027-01-02");
});
