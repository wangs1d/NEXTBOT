import assert from "node:assert/strict";
import test from "node:test";

import {
  assessSmsUsefulness,
  isJunkSms,
  redactOtp,
} from "../src/services/sms-usefulness.js";

test("无用：纯验证码不进上下文", () => {
  const verdict = assessSmsUsefulness("【某应用】验证码 482913，5 分钟内有效。");
  assert.equal(verdict.useful, false);
  assert.equal(verdict.reason, "otp");
});

test("无用：广告/营销短信被挡掉", () => {
  const verdict = assessSmsUsefulness("限时特惠，会员日全场折扣，回复TD退订。戳链接领取优惠券！");
  assert.equal(verdict.useful, false);
  assert.equal(verdict.reason, "spam");
});

test("无用：运营商套餐促销不进上下文", () => {
  const verdict = assessSmsUsefulness("尊敬的客户，您可办理5G流量包，套餐升级享特惠，回复TD退订。");
  assert.equal(verdict.useful, false);
  assert.equal(verdict.reason, "spam");
});

test("有用：快递取件码归入业务内容", () => {
  const verdict = assessSmsUsefulness("【菜鸟驿站】您的包裹已到站，取件码 8-2-3041，请及时领取。");
  assert.equal(verdict.useful, true);
  assert.equal(verdict.reason, "bill_parcel");
});

test("有用：账单短信归入业务内容", () => {
  const verdict = assessSmsUsefulness("【银行】您尾号1234的储蓄卡消费支出 12.34 元。");
  assert.equal(verdict.useful, true);
  assert.equal(verdict.reason, "bill_parcel");
});

test("有用：航班等生活信号保留", () => {
  const verdict = assessSmsUsefulness("您预订的航班 MU5101 将于明日 09:30 起飞，请提前办理登机。");
  assert.equal(verdict.useful, true);
  assert.equal(verdict.reason, "life_signal");
});

test("无用：普通寒暄/无信息量内容", () => {
  const verdict = assessSmsUsefulness("好的，收到，谢谢。");
  assert.equal(verdict.useful, false);
  assert.equal(verdict.reason, "no_signal");
});

test("动态捕捉闸：验证码/广告/寒暄是垃圾", () => {
  assert.equal(isJunkSms("【某应用】验证码 482913，5 分钟内有效。"), true);
  assert.equal(isJunkSms("限时特惠，会员日全场折扣，回复TD退订。"), true);
  assert.equal(isJunkSms("办理5G流量包，套餐升级享特惠"), true);
  assert.equal(isJunkSms("好的 收到 谢谢"), true);
  assert.equal(isJunkSms(""), true);
});

test("动态捕捉闸：快递/航班/到账/个人消息都放行", () => {
  assert.equal(isJunkSms("【菜鸟驿站】包裹已到站，取件码 8-2-3041"), false);
  assert.equal(isJunkSms("您预订的航班 MU5101 明日 09:30 起飞，请提前值机"), false);
  assert.equal(isJunkSms("【银行】您尾号1234账户收入 5,000.00 元"), false);
  assert.equal(isJunkSms("明天下午有空吗？想约你吃饭"), false);
});

test("脱敏：复合账单里的验证码数字被替换，金额保留", () => {
  const body = "【银行】验证码 123456，您尾号1234的卡消费 12.34 元。";
  const safe = redactOtp(body);
  assert.ok(!safe.includes("123456"));
  assert.ok(safe.includes("12.34"));
});
