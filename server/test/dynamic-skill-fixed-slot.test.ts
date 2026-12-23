/**
 * P0-3 动态技能固定槽（2026-12-23）
 *
 * 约束：主 Agent 常驻面固定 24 槽，延迟目录恒 0、不得注入 tool_discover / tool_invoke 桥。
 * 用户自建/进化技能（procedural skills）以及技能型工具不得落进延迟目录把桥回流：
 *   - 主 Agent 语料里剔除全部技能型 chat tool；
 *   - 技能执行统一走常驻 memory 槽的 skill_run 动作（manifest.actionTools → skill.run）。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { skillManifestToChatTool } from "../src/skills/skill-openai-bridge.js";
import type { SkillManifest } from "../src/skills/types.js";
import { resolveChatToolPlanForStream } from "../src/external-model/resolve-chat-tools.js";
import { prepareToolsWithToolSearch } from "../src/tools/tool-search/index.js";
import { LOOP_META_TOOL_NAMES, residentToolNames } from "../src/tools/exposure/residency.js";
import { createDefaultAgentRegistry } from "../src/agents/registry.js";
import { registerExpertEntryTools } from "../src/agents/entry-tools.js";
import { createDelegationPlane } from "../src/delegation/bootstrap.js";

const DYNAMIC_SKILL: SkillManifest = {
  name: "my.promo_planner",
  displayName: "促销方案",
  description: "根据预算生成门店促销方案",
  category: "productivity",
  version: "1.0.0",
  parameters: [{ name: "budget", type: "number", description: "预算", required: true }],
} as SkillManifest;

test("动态技能工具不进主 Agent 可见面/可检索语料：延迟目录 0、不注入任何桥", () => {
  const dynamicTool = skillManifestToChatTool(DYNAMIC_SKILL);
  const plan = resolveChatToolPlanForStream("帮我用促销技能做个方案", {
    chatToolsExtra: [dynamicTool],
  });
  const names = (tools: typeof plan.visibleTools) =>
    tools.map((t) => (t.type === "function" ? t.function?.name : "")).filter(Boolean);
  assert.equal(names(plan.visibleTools).includes(DYNAMIC_SKILL.name), false, "动态技能不得出现在可见面");
  assert.equal(names(plan.searchableTools).includes(DYNAMIC_SKILL.name), false, "动态技能不得回流可检索语料（否则桥回流）");

  const prepared = prepareToolsWithToolSearch(plan.visibleTools, plan.searchableTools);
  assert.equal(prepared.toolSearchActive, false, "延迟目录为空时不得激活检索桥");
  assert.equal(prepared.deferredToolCount, 0);
  const visible = names(prepared.visibleTools);
  assert.equal(visible.includes("tool_discover"), false);
  assert.equal(visible.includes("tool_invoke"), false);
  // 可见面仍是 24 常驻槽的语料子集（不含任何技能工具）
  const resident = new Set(residentToolNames());
  assert.deepEqual(visible.filter((n) => !resident.has(n) && !LOOP_META_TOOL_NAMES.includes(n)), []);
});

test("技能固定槽：memory 槽提供 skill_run 动作并路由到 skill.run 私有工具", async () => {
  const memory = createDefaultAgentRegistry().get("memory");
  assert.ok(memory);
  assert.ok(memory!.entry.actions.includes("skill_run"), "memory 入口应含 skill_run");
  assert.equal(memory!.actionTools?.skill_run?.tool, "skill.run");
  assert.ok(memory!.tools.includes("skill.run"));
  assert.ok(memory!.approvals.autonomous.includes("skill_run"));

  // 直调入口执行器（AGENT_SUBAGENT=off/observe 路径）：参数与 name 正确落到 skill.run
  const executed: Array<{ tool: string; input: Record<string, unknown> }> = [];
  const handlers = new Map<string, (input: Record<string, unknown>, ctx: unknown) => Promise<unknown>>();
  const fakeRegistry = {
    register(name: string, handler: (input: Record<string, unknown>, ctx: unknown) => Promise<unknown>) {
      handlers.set(name, handler);
    },
    async execute(tool: string, input: Record<string, unknown>) {
      executed.push({ tool, input });
      return { ok: true, result: { ok: true, summary: "方案已生成" } };
    },
  };
  registerExpertEntryTools(fakeRegistry as never);
  const handler = handlers.get("memory");
  assert.ok(handler, "应注册 memory 入口执行器");

  const out = (await handler!({ action: "skill_run", name: "my.promo_planner", args: { budget: 5000 } }, {})) as { ok?: boolean };
  assert.equal(out.ok, true);
  assert.equal(executed[0]?.tool, "skill.run");
  assert.equal(executed[0]?.input.name, "my.promo_planner");
  assert.deepEqual(executed[0]?.input.args, { budget: 5000 });
  assert.equal("action" in executed[0]!.input, false, "action 不透传");

  // 缺必填 name：入口预检拦截，不触达底层
  const before = executed.length;
  const missing = (await handler!({ action: "skill_run" }, {})) as { ok?: boolean; error?: string };
  assert.equal(missing.ok, false);
  assert.match(String(missing.error), /name/);
  assert.equal(executed.length, before);
});

test("编排面路由：memory.skill_run 归到 skill.run（带 name/args），缺 name 不建工单", () => {
  const plane = createDelegationPlane({
    mode: "on",
    invokeTool: async () => ({ ok: true, result: { ok: true } }),
  });
  const base = { actorId: "actor-1", sessionId: "sess-1", userText: "用促销技能做方案", parentTurnId: "turn-1" };
  const plan = plane.planCall({
    toolName: "memory",
    action: "skill_run",
    args: { name: "my.promo_planner", args: { budget: 5000 } },
    base,
  });
  assert.ok(plan, "应匹配 memory 专家");
  assert.equal(plan!.privateTool, "skill.run");
  assert.equal(plan!.action, "skill_run");
  assert.equal(plan!.briefOk, true);
  assert.equal(plan!.params.name, "my.promo_planner");
  assert.deepEqual(plan!.params.args, { budget: 5000 });

  const bad = plane.planCall({ toolName: "memory", action: "skill_run", args: {}, base });
  assert.ok(bad);
  assert.equal(bad!.briefOk, false);
  assert.ok(bad!.briefErrors.some((e) => e.includes("name")));
});