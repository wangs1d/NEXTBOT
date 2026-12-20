/**
 * forcedSkills 细分技能名 → 复合工具别名（2026-12-19）。
 *
 * 背景：travel.plan-itinerary 等 travel.* 已被收编进复合工具 travel（action=plan），
 * 模型可视面只有 travel；若 forcedSkills 仍按细分名精确匹配工具名，强制可见是空操作。
 * 本测试锁住「细分名能反查到宿主复合工具与 action」这一归一契约。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { compositeInvocationForAbsorbedTool } from "../src/external-model/composite-chat-tools.js";
import {
  TRAVEL_ACTION_SKILLS,
  TRAVEL_CHAT_TOOLS,
  TRAVEL_TOOL_NAME,
} from "../src/tools/capability-modules/travel/chat-tools.js";
import { isResident } from "../src/tools/exposure/residency.js";

test("travel.plan-itinerary 归一到复合工具 travel(action=plan)", () => {
  assert.deepEqual(compositeInvocationForAbsorbedTool("travel.plan-itinerary"), {
    tool: "travel",
    action: "plan",
  });
});

test("全部被收编的 travel.* 动作技能名都能反查到宿主复合工具与对应 action", () => {
  const exposedToolNames = new Set(
    TRAVEL_CHAT_TOOLS.map((t) => (t.type === "function" ? t.function?.name ?? "" : "")).filter(Boolean),
  );
  for (const [action, skill] of Object.entries(TRAVEL_ACTION_SKILLS)) {
    if (exposedToolNames.has(skill)) {
      // 独立暴露的工具（travel.navigate）按自身工具名命中，不折成复合 action。
      assert.equal(compositeInvocationForAbsorbedTool(skill), undefined, `${skill} 是独立工具名`);
      continue;
    }
    assert.deepEqual(
      compositeInvocationForAbsorbedTool(skill),
      { tool: TRAVEL_TOOL_NAME, action },
      `${skill} 应归属 ${TRAVEL_TOOL_NAME}(action=${action})`,
    );
  }
});

test("travel 复合工具在常驻可视面，且 schema 的 action 枚举含 plan", () => {
  assert.ok(isResident(TRAVEL_TOOL_NAME), "travel 必须在 residency 常驻面");
  const travelTool = TRAVEL_CHAT_TOOLS.find(
    (t) => t.type === "function" && t.function.name === TRAVEL_TOOL_NAME,
  );
  assert.ok(travelTool && travelTool.type === "function");
  const props = (travelTool.function.parameters as { properties?: Record<string, unknown> })
    ?.properties;
  const action = props?.action as { enum?: unknown[] } | undefined;
  assert.ok(Array.isArray(action?.enum) && action.enum.includes("plan"));
});

test("复合工具自身名与未知技能名不做别名化", () => {
  assert.equal(compositeInvocationForAbsorbedTool("travel"), undefined);
  assert.equal(compositeInvocationForAbsorbedTool("not.a.tool"), undefined);
});
