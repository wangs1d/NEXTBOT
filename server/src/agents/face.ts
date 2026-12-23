/**
 * 主 Agent 可见面过滤（全量收编：延迟目录 → 专家私有工具面）。
 *
 * `AGENT_SUBAGENT=on` 时生效：
 *   - 全部内置专家的私有工具（manifest.tools）从主 Agent 语料（builtin/技能/延迟目录/域预载）
 *     整体撤出，主 Agent 只保留 24 个常驻槽位（含专家复合槽位）；
 *   - 专家私有工具仍留在 ToolRegistry 里，只由所属专家的
 *     `toolContextFactory.execute(tool, args, { source: "subagent" })` 调用；
 *   - 用户显式点名技能（forcedSkills）经 `subagentSlotForPrivateTool` 映射回所属专家的入口槽。
 *
 * `AGENT_SUBAGENT=off|observe`：不改变原工具面（观察档必须保持原路径才能观测真实调用）。
 */
import type { ChatCompletionTool } from "openai/resources/chat/completions";

import { resolveSubagentMode } from "../delegation/plane.js";
import { isResident } from "../tools/exposure/residency.js";
import { isRegisteredSkillChatToolName } from "../skills/skill-openai-bridge.js";
import { subagentOwnedToolNames } from "./registry.js";

export function isSubagentFaceActive(env: NodeJS.ProcessEnv = process.env): boolean {
  return resolveSubagentMode(env) === "on";
}

export function chatToolNameOf(tool: ChatCompletionTool): string {
  return tool.type === "function" ? tool.function?.name ?? "" : "";
}

/** 全量收编过滤：剔除已划归专家私有的工具；常驻槽位工具一律保留。 */
export function filterSubagentOwnedTools<T extends ChatCompletionTool>(
  tools: T[],
  env: NodeJS.ProcessEnv = process.env,
): T[] {
  if (!isSubagentFaceActive(env)) return tools;
  const owned = subagentOwnedToolNames();
  return tools.filter((tool) => {
    const name = chatToolNameOf(tool);
    if (!name) return true;
    // P0-3 动态技能固定槽（2026-12-23）：所有技能型工具（内置/用户自建 procedural 技能）
    // 一律不直接进主 Agent 工具面——避免动态技能落入延迟目录把 tool_discover/tool_invoke
    // 桥回流；统一经常驻 memory 槽的 skill_run 动作执行（技能索引仍由 prompt 注入）。
    if (isRegisteredSkillChatToolName(name)) return false;
    return !owned.has(name) || isResident(name);
  });
}

/** 同样口径按名字判断（用于 set 运算场景）。 */
export function filterSubagentOwnedToolNames(names: Iterable<string>, env: NodeJS.ProcessEnv = process.env): string[] {
  if (!isSubagentFaceActive(env)) return [...names];
  const owned = subagentOwnedToolNames();
  return [...names].filter((name) => {
    if (!name) return true;
    if (isRegisteredSkillChatToolName(name)) return false;
    return !owned.has(name) || isResident(name);
  });
}