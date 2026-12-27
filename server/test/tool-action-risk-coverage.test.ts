/**
 * action 级风险覆盖契约（2026-12-01）。
 *
 * 背景：`calendar` 是「单入口 + action 分流」的复合形状，
 * 但它们不在 `COMPOSITE_SPECS`（没有 CapabilityManifest），风险只能靠
 * `services/tool-risk.ts` 的手写表 + 按名正则兜底。手写表漏登记时不会报错，
 * 只会静默落回 `write`（或更糟：落回 read_only）。本测试用工具 schema 的
 * `action` enum 反查，任何新 action 没登记就直接失败。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { CALENDAR_CHAT_TOOLS } from "../src/external-model/builtin-chat-tools.js";
import { BLUETOOTH_CHAT_TOOLS } from "../src/tools/capability-modules/bluetooth/chat-tools.js";
import { HOME_CHAT_TOOLS } from "../src/tools/capability-modules/home/chat-tools.js";
import { classifyToolRisk, hasInToolApproval, listActionRiskOverrides } from "../src/services/tool-risk.js";

type ActionSchema = {
  function?: {
    name?: string;
    parameters?: { properties?: { action?: { enum?: unknown[] } } };
  };
};

function actionEnumOf(tools: ActionSchema[], name: string): string[] {
  const tool = tools.find((item) => item.function?.name === name);
  assert.ok(tool, `缺少工具 schema: ${name}`);
  const values = tool!.function?.parameters?.properties?.action?.enum ?? [];
  return values.filter((value): value is string => typeof value === "string");
}

const CASES: Array<{ name: string; actions: string[] }> = [
  { name: "calendar", actions: actionEnumOf(CALENDAR_CHAT_TOOLS as ActionSchema[], "calendar") },
  { name: "bluetooth", actions: actionEnumOf(BLUETOOTH_CHAT_TOOLS as ActionSchema[], "bluetooth") },
  { name: "home", actions: actionEnumOf(HOME_CHAT_TOOLS as ActionSchema[], "home") },
];

test("每个声明的 action 都必须在风险表里显式登记", () => {
  const overrides = listActionRiskOverrides();
  const missing: string[] = [];
  for (const { name, actions } of CASES) {
    assert.ok(actions.length > 0, `${name} 的 action enum 不应为空`);
    for (const action of actions) {
      if (!overrides[name]?.[action]) missing.push(`${name}.${action}`);
    }
  }
  assert.deepEqual(missing, [], `未登记风险的 action：${missing.join(", ")}`);
});

test("风险表不残留 schema 里已删除的 action", () => {
  const overrides = listActionRiskOverrides();
  const declared = new Map(CASES.map((item) => [item.name, new Set(item.actions)]));
  const stale: string[] = [];
  for (const [tool, actions] of Object.entries(overrides)) {
    const known = declared.get(tool);
    if (!known) continue; // 仅校验本测试覆盖到的工具
    for (const action of Object.keys(actions)) {
      if (!known.has(action)) stale.push(`${tool}.${action}`);
    }
  }
  assert.deepEqual(stale, [], `风险表里有 schema 未声明的 action：${stale.join(", ")}`);
});

test("关键 action 的分级符合语义（写操作不得被判成只读）", () => {
  assert.equal(classifyToolRisk("calendar", { action: "list_tasks" }), "read_only");
  // 2026-12-25：删除日程是本应用内可逆写，与 create/update_task 同档（不再是 irreversible）
  assert.equal(classifyToolRisk("calendar", { action: "delete_task" }), "write");
  // 2026-12-01 补登记：这两个此前落到按名兜底，靠默认值侥幸算 write。
  assert.equal(classifyToolRisk("calendar", { action: "skip_occurrence" }), "write");
  assert.equal(classifyToolRisk("calendar", { action: "reschedule_occurrence" }), "write");
  // 蓝牙复合工具（2026-12-22）：扫描/读取只读；写入/配对/串口收发是写操作
  assert.equal(classifyToolRisk("bluetooth", { action: "scan" }), "read_only");
  assert.equal(classifyToolRisk("bluetooth", { action: "info" }), "read_only");
  assert.equal(classifyToolRisk("bluetooth", { action: "write" }), "write");
  assert.equal(classifyToolRisk("bluetooth", { action: "rfcomm" }), "write");
  // 智能家居复合工具（2026-12-22，Home Assistant）：查询只读；控制设备/执行场景/写配置是写操作
  assert.equal(classifyToolRisk("home", { action: "status" }), "read_only");
  assert.equal(classifyToolRisk("home", { action: "entities" }), "read_only");
  assert.equal(classifyToolRisk("home", { action: "state" }), "read_only");
  assert.equal(classifyToolRisk("home", { action: "link" }), "read_only");
  assert.equal(classifyToolRisk("home", { action: "control" }), "write");
  assert.equal(classifyToolRisk("home", { action: "run_scene" }), "write");
  assert.equal(classifyToolRisk("home", { action: "configure" }), "write");
});

test("未登记的 action 不会静默升级为只读", () => {
  // 兜底口径：未知 action 一律按 write（保守），不得回落 read_only。
  const risk = classifyToolRisk("calendar", { action: "not_a_real_action" });
  assert.equal(risk, "write");
});

test("自带确认流程的支付/下单动作可放行到工具自己的确认卡", () => {
  assert.equal(hasInToolApproval("payment", { action: "pay" }), true);
  assert.equal(hasInToolApproval("payment", { action: "confirm" }), true);
  assert.equal(hasInToolApproval("shopping", { action: "order_place" }), true);
  assert.equal(hasInToolApproval("ride_hailing", { action: "book" }), true);
  assert.equal(hasInToolApproval("finance", { action: "pay_bill" }), true);
  assert.equal(hasInToolApproval("alipay.submit-payment"), true);
  assert.equal(hasInToolApproval("booking.travel-pay"), true);
  // 仅依赖外部审批（approval=required）或普通工具不在此列
  assert.equal(hasInToolApproval("payment", { action: "refund" }), false);
  assert.equal(hasInToolApproval("calendar", { action: "delete_task" }), false);
  assert.equal(hasInToolApproval("payment", { action: "authorization_status" }), false);
});
