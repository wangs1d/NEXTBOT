/**
 * 浏览器能力接线测试（执行与推理解耦的"面"是否正确）：
 *   - 默认（BROWSER_WORKER 未关）：模型工具面只有 browser_task，agent_browser 整族消失
 *     （含注册表——否则模型可以绕开闸门直接驱动原子动作）；
 *   - BROWSER_WORKER=off：完整回到旧形态（agent_browser 回来、browser_task 消失）；
 *   - 两个方向都必须真正把执行器注册/注销掉，而不只是改 schema。
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  buildCapabilityModules,
  getCapabilityModuleChatTools,
} from "../src/tools/capability-modules/index.js";
import type { ToolRegistry } from "../src/tools/tool-registry.js";

/**
 * 依赖桩：仓库里的能力模块在 build 期会摸若干 service 的方法
 * （如 phoneCallCoordinator.isEnabled()）。可调用递归代理能安全应答，避免为
 * 一个"接线断言"去造二十个真服务。
 */
const anyProxy: unknown = new Proxy(function () {}, {
  get: (_t, prop) => (prop === "then" ? undefined : anyProxy),
  apply: () => anyProxy,
  construct: () => anyProxy,
});

const deps = anyProxy as never;

function faceNames(): string[] {
  return getCapabilityModuleChatTools(deps)
    .map((t) => (t.type === "function" ? t.function.name : ""))
    .filter((n): n is string => Boolean(n));
}

function registeredNames(): string[] {
  const names: string[] = [];
  const fakeRegistry = {
    register: (name: string) => {
      names.push(name);
    },
  } as unknown as ToolRegistry;
  for (const mod of buildCapabilityModules(deps)) mod.register(fakeRegistry);
  return names;
}

test("默认形态：模型只看见 browser_task，agent_browser 退出工具面与注册表", () => {
  const before = process.env.BROWSER_WORKER;
  delete process.env.BROWSER_WORKER;
  try {
    const face = faceNames();
    assert.ok(face.includes("browser_task"), "browser_task 必须在工具面上");
    assert.ok(!face.includes("agent_browser"), "agent_browser 不得再出现在工具面");

    const registered = registeredNames();
    assert.ok(registered.includes("browser_task"), "执行器必须注册");
    assert.ok(!registered.includes("agent_browser"), "低层执行器不得可被模型直接调用（绕开闸门）");

    const browserModule = buildCapabilityModules(deps).find((m) => m.domain === "browser");
    assert.ok(browserModule, "browser 模块必须存在");
    assert.equal(browserModule?.category, undefined, "浏览器能力不得用关键词决定可见性（硬编码触发）");
  } finally {
    if (before === undefined) delete process.env.BROWSER_WORKER;
    else process.env.BROWSER_WORKER = before;
  }
});

test("回滚开关 BROWSER_WORKER=off：旧形态完整恢复", () => {
  const before = process.env.BROWSER_WORKER;
  process.env.BROWSER_WORKER = "off";
  try {
    const face = faceNames();
    assert.ok(face.includes("agent_browser"), "回滚后 agent_browser 必须回到工具面");
    assert.ok(!face.includes("browser_task"), "回滚后不应再暴露 browser_task");

    const registered = registeredNames();
    assert.ok(registered.includes("agent_browser"));
    assert.ok(!registered.includes("browser_task"));
  } finally {
    if (before === undefined) delete process.env.BROWSER_WORKER;
    else process.env.BROWSER_WORKER = before;
  }
});

test("browser_task 的 schema 只收目标，不收步骤（ref/selector 不在参数表里）", () => {
  const tool = getCapabilityModuleChatTools(deps).find(
    (t) => t.type === "function" && t.function.name === "browser_task",
  );
  assert.ok(tool);
  const props = Object.keys((tool.function.parameters as { properties?: Record<string, unknown> }).properties ?? {});
  assert.ok(props.includes("goal"));
  assert.ok(!props.some((p) => ["ref", "selector", "sessionId", "action"].includes(p)), `不应暴露低层定位参数: ${props.join(",")}`);
  // 必须能声明确认与禁令
  assert.ok(props.includes("confirmHighRisk"));
  assert.ok(props.includes("forbid"));
});
