/**
 * 工具 schema ↔ 执行器 注册漂移检测（阶段1 单一事实源守卫）。
 *
 * 背景：LLM schema（builtin-chat-tools / capability-modules / MCP / Brain / Body 注入）
 * 与执行器（ToolRegistry.register）此前是两套手工维护的清单，漂移只能等运行期暴露：
 *  - schema 有、执行器无 → 模型一调用就报「未知工具」；
 *  - 执行器有、schema 无 → 工具对 LLM 永久不可见（延迟目录里也无 schema 可加载）。
 *
 * 本模块在 bootstrap 完成「全部注册 + schema 注入」后做一次双向 diff，漂移以
 * warn 级别输出（不阻断启动——部分缺位是有意为之，见豁免表）。
 */
import type { ChatCompletionTool } from "openai/resources/chat/completions";

import { resolveRegistryToolName } from "./tool-registry.js";
import { COMPOSITE_ABSORBED_TOOL_NAMES, COMPOSITE_CAPABILITIES, COMPOSITE_SPECS } from "../external-model/composite-chat-tools.js";

export interface ChatToolDriftReport {
  /** 有 LLM schema 但注册表无执行器（模型一调用就报未知工具的故障类） */
  schemaOnly: string[];
  /** 有执行器但无任何 LLM schema（对 LLM 永久不可见） */
  executorOnly: string[];
  /** Exposed action routes with missing executors or invalid policy/schema contracts. */
  actionDrift: string[];
}

/**
 * schema-only 豁免：别名归一后仍不在注册表的 schema 名。
 * tool_discover 桥接元工具的执行在 executeToolSearchBridge（不进 ToolRegistry）。
 */
const SCHEMA_ONLY_ALLOWLIST = new Set<string>([
  "tool_discover",
  // obs_recall 在 openai-compatible-tool-loop 循环层直接服务（ObservationPack 读回），不进 ToolRegistry
  "obs_recall",
]);

/**
 * executor-only 豁免前缀：由运行时动态获得 schema 的执行器
 * （SkillManager 按会话合并 function 列表、BodyGateway 预路由等）。
 */
const EXECUTOR_ONLY_ALLOWLIST_PREFIXES = ["skill.", "world."];

function apiSideName(schemaName: string): string {
  return schemaName.replace(/\./g, "_");
}

export function reportChatToolDrift(opts: {
  /** 全量 builtin LLM schema（getBuiltinAgentChatTools 的产出） */
  schemas: ChatCompletionTool[];
  /** ToolRegistry.list() 的执行器名（含 skill 动态注入时调用方自行附加） */
  registeredToolNames: string[];
}): ChatToolDriftReport {
  const registryNames = new Set(opts.registeredToolNames);

  const schemaNames = new Set<string>();
  for (const tool of opts.schemas) {
    if (tool.type !== "function" || !tool.function?.name) continue;
    schemaNames.add(tool.function.name);
  }

  const schemaOnly: string[] = [];
  for (const name of schemaNames) {
    if (SCHEMA_ONLY_ALLOWLIST.has(name)) continue;
    if (registryNames.has(name)) continue;
    // 别名归一后命中
    if (registryNames.has(resolveRegistryToolName(name))) continue;
    // API 侧下划线名 → 注册名点号（仅首个下划线作命名空间分隔：camera_take_photo → camera.take_photo）
    if (registryNames.has(name.replace(/^([a-z0-9]+)_/i, "$1."))) continue;
    // API 侧下划线名注册的场景（历史路径）
    if (registryNames.has(apiSideName(name))) continue;
    schemaOnly.push(name);
  }

  const executorOnly: string[] = [];
  for (const name of registryNames) {
    if (schemaNames.has(name)) continue;
    // 注册名换算成 API 下划线名后命中（等价可见）
    if (schemaNames.has(name.replace(/\./g, "_"))) continue;
    // 复合工具收编的细分执行器：仅由复合 handler 内部转发，不再需要独立 schema。
    if (COMPOSITE_ABSORBED_TOOL_NAMES.has(name)) continue;
    if (EXECUTOR_ONLY_ALLOWLIST_PREFIXES.some((p) => name.startsWith(p))) continue;
    executorOnly.push(name);
  }

  const actionDrift: string[] = [];
  for (const tool of opts.schemas) {
    if (tool.type !== "function") continue;
    const spec = COMPOSITE_SPECS.find((item) => item.name === tool.function.name);
    if (!spec) continue;
    const parameters = tool.function.parameters;
    const properties = parameters?.properties as Record<string, unknown> | undefined;
    const action = properties?.action as { type?: unknown; enum?: unknown } | undefined;
    if (action?.type !== "string" || !Array.isArray(action.enum) || action.enum.some((value) => typeof value !== "string")) {
      actionDrift.push(`${spec.name}: schema action must declare a string enum`);
    } else {
      const actions = new Set(action.enum);
      if (actions.size !== action.enum.length) actionDrift.push(`${spec.name}: duplicate schema actions`);
      for (const expected of Object.keys(spec.actions)) {
        if (!actions.has(expected)) actionDrift.push(`${spec.name}.${expected}: missing schema action`);
      }
      for (const exposed of actions) {
        if (!Object.hasOwn(spec.actions, exposed)) actionDrift.push(`${spec.name}.${exposed}: unknown schema action`);
      }
    }
    if (!Array.isArray(parameters?.required) || !parameters.required.includes("action")) {
      actionDrift.push(`${spec.name}: schema must require action`);
    }
    for (const capability of COMPOSITE_CAPABILITIES.filter((item) => item.exposedTool === spec.name)) {
      for (const required of capability.inputSchema.required as string[]) {
        if (!properties || !Object.hasOwn(properties, required)) {
          actionDrift.push(`${spec.name}.${capability.action}: required field not in exposed schema: ${required}`);
        }
      }
    }
  }
  for (const capability of COMPOSITE_CAPABILITIES) {
    if (!schemaNames.has(capability.exposedTool)) continue;
    const key = `${capability.exposedTool}.${capability.action}`;
    if (!registryNames.has(capability.effectiveTool)) actionDrift.push(`${key}: missing executor ${capability.effectiveTool}`);
    if (!capability.risk) actionDrift.push(`${key}: missing risk`);
    if ((capability.risk === "money" || capability.risk === "irreversible") && capability.idempotency !== "required") actionDrift.push(`${key}: missing idempotency`);
    const properties = capability.inputSchema.properties as Record<string, unknown>;
    for (const required of capability.inputSchema.required as string[]) {
      if (!Object.hasOwn(properties, required)) actionDrift.push(`${key}: required field not in schema: ${required}`);
    }
    const spec = COMPOSITE_SPECS.find((item) => item.name === capability.exposedTool)!;
    if (!Object.hasOwn(spec.actions, spec.defaultAction)) actionDrift.push(`${key}: invalid default action`);
  }
  return { schemaOnly: schemaOnly.sort(), executorOnly: executorOnly.sort(), actionDrift: actionDrift.sort() };
}

/** bootstrap 调用：执行 diff 并输出告警日志。 */
export function warnOnChatToolDrift(opts: {
  schemas: ChatCompletionTool[];
  registeredToolNames: string[];
}): ChatToolDriftReport {
  const report = reportChatToolDrift(opts);
  if (report.actionDrift.length) console.error(`[chat-tool-drift] action contract drift:\n${report.actionDrift.join("\n")}`);
  if (process.env.TOOL_CONTRACT_STRICT === "1" && (report.schemaOnly.length || report.actionDrift.length)) {
    throw new Error("Critical tool capability contract drift; refusing startup (TOOL_CONTRACT_STRICT=1)");
  }
  if (report.schemaOnly.length > 0) {
    console.warn(
      `[chat-tool-drift] ${report.schemaOnly.length} 个 schema 无对应执行器（模型调用将报"未知工具"，请补注册或删除 schema）:\n  ` +
        report.schemaOnly.join("\n  "),
    );
  }
  if (report.executorOnly.length > 0) {
    console.warn(
      `[chat-tool-drift] ${report.executorOnly.length} 个执行器无任何 LLM schema（对模型不可见，请补 schema 或确认豁免）:\n  ` +
        report.executorOnly.join("\n  "),
    );
  }
  if (report.schemaOnly.length === 0 && report.executorOnly.length === 0) {
    console.info("[chat-tool-drift] schema ↔ 执行器 双向对齐，无漂移");
  }
  return report;
}

/** Startup may tolerate diagnostic errors only when strict enforcement is disabled. */
export function checkChatToolDriftAtStartup(opts: Parameters<typeof warnOnChatToolDrift>[0]): ChatToolDriftReport | undefined {
  try {
    return warnOnChatToolDrift(opts);
  } catch (error) {
    if (process.env.TOOL_CONTRACT_STRICT === "1") throw error;
    console.warn("[chat-tool-drift] diagnostic failed (strict enforcement disabled):", error);
    return undefined;
  }
}
