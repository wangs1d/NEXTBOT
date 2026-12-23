/**
 * 购物统一复合入口 shopping（2026-12-23 用户定稿）回归锁。
 *
 * 收编范围：shopping.compare（prices/research/watch_*）+ shopping.order.* / shopping.pay.*。
 * 锁四件事：action → 真实执行器分流、action 字段不透传、敏感分级按 action、
 * 可视面常驻（RESIDENT_TOOLS 含 shopping）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  COMPOSITE_ABSORBED_TOOL_NAMES,
  COMPOSITE_CHAT_TOOLS,
  resolveCompositeCall,
  resolveEffectiveToolName,
} from "../src/external-model/composite-chat-tools.js";
import { classifyToolRisk, isSensitiveTool } from "../src/services/tool-risk.js";
import { RESIDENT_TOOLS, isResident } from "../src/tools/exposure/residency.js";

test("shopping 复合入口：schema 存在且动作清单覆盖比价/监控/下单/查单/支付", () => {
  const schema = COMPOSITE_CHAT_TOOLS.find((t) => t.type === "function" && t.function.name === "shopping");
  assert.ok(schema, "缺少 shopping 复合 schema");
  const params = schema!.function.parameters as { properties?: { action?: { enum?: string[] } } };
  const actions = params.properties?.action?.enum ?? [];
  for (const expected of [
    "prices", "research", "watch_add", "watch_remove", "watch_list",
    "order_search", "order_place", "order_track", "order_cancel", "order_list",
    "pay_submit", "pay_check",
  ]) {
    assert.ok(actions.includes(expected), `shopping 缺少 action: ${expected}`);
  }
  // 旧独立入口必须被收编（不再单独出现在模型可见工具面）
  for (const absorbed of [
    "shopping.compare", "shopping.order.search", "shopping.order.place", "shopping.order.track",
    "shopping.order.cancel", "shopping.order.list", "shopping.pay.submit", "shopping.pay.check",
  ]) {
    assert.ok(COMPOSITE_ABSORBED_TOOL_NAMES.has(absorbed), `旧入口未被收编: ${absorbed}`);
  }
});

test("shopping 复合入口：action 分流到真实执行器，且 action 字段不透传", () => {
  const prices = resolveCompositeCall("shopping", { action: "prices", query: "小米充电宝 10000mAh" });
  assert.equal(prices?.ok, true, "prices 应可路由");
  if (prices?.ok) {
    assert.equal(prices.capability.effectiveTool, "shopping.compare");
    assert.equal(prices.input.query, "小米充电宝 10000mAh");
    // 底层 shopping.compare handler 自己读 action 分流（prices/research/watch_*），由 forwardAction 注入
    assert.equal(prices.input.action, "prices");
  }

  const research = resolveCompositeCall("shopping", { action: "research", topic: "百万医疗险 对比" });
  assert.equal(research?.ok, true);
  if (research?.ok) {
    assert.equal(research.capability.effectiveTool, "shopping.compare");
    assert.equal(research.input.action, "research");
  }

  const place = resolveCompositeCall("shopping", { action: "order_place", platform: "jd", item: "小米充电宝 10000mAh" });
  assert.equal(place?.ok, true, "order_place 应可路由");
  if (place?.ok) {
    assert.equal(place.capability.effectiveTool, "shopping.order.place");
    assert.equal(place.input.platform, "jd");
    assert.equal(place.input.item, "小米充电宝 10000mAh");
    assert.ok(!("action" in place.input), "action 不应透传给底层执行器");
  }

  assert.equal(resolveEffectiveToolName("shopping", { action: "order_track" }), "shopping.order.track");
  assert.equal(resolveEffectiveToolName("shopping", { action: "pay_submit" }), "shopping.pay.submit");
});

test("shopping 复合入口：必填字段缺失 / 非法 action 必须明确报错，不落到执行器", () => {
  const badAction = resolveCompositeCall("shopping", { action: "nonsense" });
  assert.equal(badAction?.ok, false);
  if (badAction && !badAction.ok) assert.equal(badAction.errorCode, "INVALID_ACTION");

  const missing = resolveCompositeCall("shopping", { action: "order_place", platform: "jd" });
  assert.equal(missing?.ok, false, "order_place 缺 item 必须校验失败");
  if (missing && !missing.ok) assert.equal(missing.errorCode, "VALIDATION_ERROR");
});

test("shopping 复合入口：敏感分级按 action 走（只读不拦，下单/代付为 money 进幂等闸）", () => {
  assert.equal(classifyToolRisk("shopping", { action: "prices", query: "x" }), "read_only");
  assert.equal(classifyToolRisk("shopping", { action: "order_list" }), "read_only");
  assert.equal(classifyToolRisk("shopping", { action: "order_place", platform: "jd", item: "x" }), "money");
  assert.equal(classifyToolRisk("shopping", { action: "pay_submit", orderId: "so_1" }), "money");
  assert.equal(classifyToolRisk("shopping", { action: "order_cancel", platform: "jd", orderId: "1" }), "write");
  assert.equal(isSensitiveTool("shopping", { action: "order_place", platform: "jd", item: "x" }), true);
  assert.equal(isSensitiveTool("shopping", { action: "prices", query: "x" }), false);
});

test("shopping 复合入口：位于可视面常驻名单（RESIDENT_TOOLS）", () => {
  assert.ok(isResident("shopping"), "shopping 必须在 RESIDENT_TOOLS");
  assert.ok(RESIDENT_TOOLS.some((t) => t.name === "shopping" && t.note.length > 0));
});