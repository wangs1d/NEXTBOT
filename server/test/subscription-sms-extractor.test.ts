/**
 * 订阅短信抽取器单元测试。
 *
 * 覆盖：平台续费、银行代扣、营销/开通短信跳过、验证码跳过、非订阅消费跳过。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { extractSubscriptionFromSms } from "../src/services/subscription-sms-extractor.js";

test("平台会员续费短信：商户/金额/扣款日", () => {
  const r = extractSubscriptionFromSms({
    address: "10690000",
    body: "【爱奇艺】您已成功续费黄金VIP会员，扣费25.00元，有效期至2027-01-08。",
    atMs: Date.parse("2026-12-08T10:00:00+08:00"),
  });
  assert.ok(r);
  assert.equal(r.merchant, "爱奇艺");
  assert.equal(r.amount, 25);
  assert.equal(r.periodDays, 30);
  assert.equal(r.chargedAt, "2026-12-08");
});

test("银行代扣短信：命中已知服务商 + 已发生扣款", () => {
  const r = extractSubscriptionFromSms({
    address: "95588",
    body: "您尾号1234的储蓄卡12月8日代扣腾讯视频会员费30.00元。",
    atMs: Date.parse("2026-12-08T09:00:00+08:00"),
  });
  assert.ok(r);
  assert.equal(r.merchant, "腾讯视频");
  assert.equal(r.amount, 30);
});

test("年付会员短信：识别年度周期", () => {
  const r = extractSubscriptionFromSms({
    address: "10690000",
    body: "【百度网盘】超级会员年卡续费成功，已扣款￥198.00。",
    atMs: Date.parse("2026-12-08T09:00:00+08:00"),
  });
  assert.ok(r);
  assert.equal(r.merchant, "百度网盘");
  assert.equal(r.periodDays, 365);
  assert.equal(r.amount, 198);
});

test("营销/开通短信：即使有金额也不生成", () => {
  const r = extractSubscriptionFromSms({
    address: "10690000",
    body: "【爱奇艺】开通黄金VIP会员首月仅需9.9元，限时优惠，退订回T。",
    atMs: Date.parse("2026-12-08T09:00:00+08:00"),
  });
  assert.equal(r, null);
});

test("验证码短信跳过", () => {
  const r = extractSubscriptionFromSms({
    address: "10690000",
    body: "【爱奇艺】您的验证码为1234，5分钟内有效，用于开通会员。",
    atMs: Date.parse("2026-12-08T09:00:00+08:00"),
  });
  assert.equal(r, null);
});

test("一次性消费短信（无订阅语境）跳过", () => {
  const r = extractSubscriptionFromSms({
    address: "95588",
    body: "您尾号1234的卡消费25.00元，商户：爱奇艺。",
    atMs: Date.parse("2026-12-08T09:00:00+08:00"),
  });
  assert.equal(r, null);
});

test("未知商户短信跳过（号码不能当商户名）", () => {
  const r = extractSubscriptionFromSms({
    address: "10690000",
    body: "您已成功续费会员，扣费15.00元。",
    atMs: Date.parse("2026-12-08T09:00:00+08:00"),
  });
  assert.equal(r, null);
});
