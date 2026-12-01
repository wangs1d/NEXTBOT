/**
 * 浏览器风险分级（通道无关）测试。
 *
 * 这组用例锁的是「headless 点支付无人确认」那个断口：
 * 同一个「提交订单」动作，走内置浏览器还是走无头浏览器，必须得到同一个 high。
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyBrowserAction,
  isHighRiskDomain,
  matchesForbidden,
} from "../src/services/browser/risk-policy.js";
import { classifySharedBrowserInvoke } from "../src/services/shared-browser/risk.js";

test("只读动作永不设门", () => {
  for (const action of ["navigate", "read", "scroll", "screenshot", "wait"]) {
    const r = classifyBrowserAction({ action, label: "提交订单", url: "https://www.jd.com/" });
    assert.equal(r.level, "low", `${action} 不应被拦`);
    assert.equal(r.category, "none");
  }
});

test("提交/支付类文案在任何站点都是 high", () => {
  const cases: Array<[string, string]> = [
    ["提交订单", "submit"],
    ["确认支付", "payment"],
    ["立即购买", "submit"],
    ["删除收货地址", "destructive"],
    ["修改密码", "account"],
  ];
  for (const [label, category] of cases) {
    const r = classifyBrowserAction({ action: "click", label, url: "https://example.com/" });
    assert.equal(r.level, "high", `${label} 应为 high`);
    assert.equal(r.category, category, `${label} 归类错误`);
    assert.ok(r.reason && r.reason.length > 0);
  }
});

test("高风险站点上的普通点击也是 high（登录态+资金相关）", () => {
  const r = classifyBrowserAction({ action: "click", label: "下一页", url: "https://item.jd.com/100.html" });
  assert.equal(r.level, "high");
  assert.equal(r.category, "high_risk_site");
});

test("普通站点普通点击不打扰用户", () => {
  const r = classifyBrowserAction({ action: "click", label: "下一页", url: "https://example.com/list" });
  assert.equal(r.level, "low");
});

test("高风险站点上的回车提交是 high，普通填表不是", () => {
  const submit = classifyBrowserAction({ action: "type", text: "iPhone", submit: true, url: "https://www.taobao.com/" });
  assert.equal(submit.level, "high");
  const fill = classifyBrowserAction({ action: "type", text: "iPhone", url: "https://www.taobao.com/" });
  assert.equal(fill.level, "low", "普通填表不应打扰");
});

test("域名判定按 host 后缀，仿冒域不算高风险站点", () => {
  assert.equal(isHighRiskDomain("https://www.taobao.com/item"), true);
  assert.equal(isHighRiskDomain("https://taobao.com.evil.cn/"), false);
  assert.equal(isHighRiskDomain("not a url"), false);
});

test("旧入口 classifySharedBrowserInvoke 与新分级同语义（通道无关）", () => {
  const viaOld = classifySharedBrowserInvoke("click", { text: "提交订单" }, { url: "https://example.com/" });
  const viaNew = classifyBrowserAction({ action: "click", label: "提交订单", url: "https://example.com/" });
  assert.deepEqual(viaOld, viaNew);
});

test("forbid 禁令按包含匹配，命中返回原始规则", () => {
  assert.equal(matchesForbidden("立即支付订单", ["支付"]), "支付");
  assert.equal(matchesForbidden("下一步", ["支付", "提交订单"]), null);
  assert.equal(matchesForbidden("任意", undefined), null);
});
