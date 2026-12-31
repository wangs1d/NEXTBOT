/**
 * 专家入口协议（2026-12-23 全量收编 + P1 统一入口/瘦身）。
 *
 * 所有常驻专家槽共享同一套入口契约（schema + 执行语义）：
 *   1. schema：`{ action: string(enum 覆盖 manifest.entry.actions), ...参数平铺 }`，
 *      必填数组恒为 `["action"]`，`additionalProperties: true` 放行各动作私有参数；
 *   2. 描述统一为 `【名称·专家入口】一句话定位。\n动作：a(必填参数)=短说明｜b=…`
 *      （与现役复合工具 `动作：…` 同形，出站瘦身 slimDescription 会原样保留动作清单）；
 *   3. 执行：非法 action 回显非法值 + 列出可用动作；缺必填参数点名缺失字段 + 动作说明；
 *      底层 ok:false 透传不伪装成功。
 *
 * 无现役复合入口的专家（code/picture/memory/plan/local_service）由本模块生成 schema 并把
 * 同名执行器注册进 ToolRegistry：
 *   - `AGENT_SUBAGENT=off|observe`：主 Agent 直调槽位 → 执行器按 manifest.actionTools 路由私有工具；
 *   - `AGENT_SUBAGENT=on`：编排面在 ToolContextFactory.tryDelegated 先拦截交专家执行；async 移交后台任务面时按槽位名直调本执行器。
 *
 * 单一事实源仍是 agents/registry.ts 的 AgentManifest（entry/actionTools/actionDescriptions/requiredParams）。
 */
import type { ChatCompletionTool } from "openai/resources/chat/completions";

import type { ToolHandler, ToolRegistry } from "../tools/tool-registry.js";
import type { AgentManifest } from "./protocol.js";
import { builtinAgentManifests } from "./registry.js";

/** 由本模块生成入口 schema 的专家槽（其余专家走现役复合工具）。 */
const GENERATED_ENTRY_SLOTS = new Set(["code", "picture", "memory", "plan", "local_service"]);

/** 单个动作说明在 schema 里的最大字符数（同族复合动作需要列出 op 取值，留 64 字）。 */
const COMPACT_ACTION_DESC_MAX_CHARS = 32;
const SUBACTION_ACTION_DESC_MAX_CHARS = 64;
/** 整个动作清单上限（出站瘦身 schema-slim 的 ACTION_CLAUSE_MAX_CHARS 与之匹配）。 */
const ACTION_CLAUSE_MAX_CHARS = 1500;
/** 定位句上限。 */
const SUMMARY_MAX_CHARS = 44;

export function isExpertEntryToolSlot(slot: string): boolean {
  return GENERATED_ENTRY_SLOTS.has(slot);
}

function clipBoundary(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  const slice = normalized.slice(0, maxChars);
  const cut = Math.max(slice.lastIndexOf("，"), slice.lastIndexOf(","), slice.lastIndexOf("；"), slice.lastIndexOf(" "));
  return `${(cut > maxChars * 0.55 ? slice.slice(0, cut) : slice).trim()}…`;
}

/** 图片路径参数归一（保留导出兼容）。 */
export function normalizePictureInput(value: unknown): unknown {
  return normalizePathValue(value);
}

function normalizePathValue(value: unknown): unknown {
  let v: unknown = value;
  if (typeof v === "string") {
    const s = v.trim();
    if (s.startsWith("{") && s.endsWith("}")) {
      try {
        v = JSON.parse(s);
      } catch {
        return value;
      }
    } else {
      return value;
    }
  }
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const obj = v as Record<string, unknown>;
    const p = obj.path ?? obj.filePath ?? obj.file_path ?? obj.input;
    if (typeof p === "string" && p.trim()) return p.trim();
  }
  return value;
}

/** 按 manifest.pathParams 声明归一路径参数（替代按专家 id 硬编码）。 */
export function normalizePathParams(params: Record<string, unknown>, pathParams?: string[]): Record<string, unknown> {
  if (!pathParams?.length) return params;
  let out: Record<string, unknown> | undefined;
  for (const key of pathParams) {
    if (params[key] === undefined) continue;
    const next = normalizePathValue(params[key]);
    if (next !== params[key]) {
      out = out ?? { ...params };
      out[key] = next;
    }
  }
  return out ?? params;
}

/** 统一入口：非法 action 错误（回显非法值 + 可用动作清单）。 */
export function expertEntryInvalidActionError(manifest: AgentManifest, rawAction: string): string {
  const brand = manifest.displayName.trim() || manifest.id;
  return `未知动作「${rawAction || "(缺少 action)"}」，${brand}可用动作：${manifest.entry.actions.join(" / ")}`;
}

/** 统一入口：缺必填参数错误（点名缺失字段 + 动作说明）。 */
export function expertEntryMissingParamsError(manifest: AgentManifest, action: string, missing: string[]): string {
  const desc = manifest.actionDescriptions?.[action] ?? action;
  return `动作「${action}」缺少必填参数：${missing.join(", ")}。参数说明：${desc}`;
}

/** 统一入口：子操作缺失/非法错误（同族复合动作的 op 参数校验）。 */
export function expertEntryInvalidSubactionError(
  manifest: AgentManifest,
  action: string,
  field: string,
  raw: string,
  allowed: string[],
): string {
  const desc = manifest.actionDescriptions?.[action] ?? action;
  if (!raw) return `动作「${action}」缺少必填子操作参数：${field}。参数说明：${desc}`;
  return `动作「${action}」不支持 ${field}=${raw}，可用：${allowed.join(" / ")}。参数说明：${desc}`;
}

/** 统一入口描述：定位句 + 与复合工具同形的 `动作：a(必填)=短说明｜…` 清单。 */
export function buildExpertEntryDescription(manifest: AgentManifest): string {
  const summarySource = manifest.whenToUse?.[0] ?? manifest.displayName;
  // whenToUse[0] 常见 `a/b/c=说明` 的枚举写法：取 `=` 后的说明更紧凑
  const summaryRaw = summarySource.includes("=") ? summarySource.slice(summarySource.indexOf("=") + 1) : summarySource;
  const summary = clipBoundary(summaryRaw, SUMMARY_MAX_CHARS);
  const actionLines = manifest.entry.actions.map((action) => {
    const required = manifest.requiredParams?.[action] ?? [];
    const desc = manifest.actionDescriptions?.[action] ?? action;
    const route = manifest.actionTools?.[action];
    const maxChars = route?.subactionFrom ? SUBACTION_ACTION_DESC_MAX_CHARS : COMPACT_ACTION_DESC_MAX_CHARS;
    return `${action}${required.length ? `(${required.join(",")})` : ""}=${clipBoundary(desc, maxChars)}`;
  });
  const clause = clipBoundary(actionLines.join("｜"), ACTION_CLAUSE_MAX_CHARS);
  // 2026-12-29：模型可见描述不再出现「专家/专家入口」称谓（主模型会照抄进用户文案）。
  const brand = manifest.displayName.trim() || manifest.id;
  return `【${brand}】${summary}。\n动作：${clause}`;
}

function buildToolSchema(manifest: AgentManifest): ChatCompletionTool {
  const hasSubaction = Object.values(manifest.actionTools ?? {}).some((r) => r.subactionFrom);
  const properties: Record<string, unknown> = {
    action: {
      type: "string",
      enum: manifest.entry.actions,
      description: "必填：要执行的动作（见描述里的动作清单；括号内为该动作必填参数，其余参数平铺传入）",
    },
  };
  if (hasSubaction) {
    properties.op = {
      type: "string",
      description: "部分动作的子操作（见对应动作说明里的 op=…）；该动作没有子操作时不要传",
    };
  }
  // 参数约束编码在动作清单的 `action(必填)=参数说明` 与 tryDelegated 缺参 paramSpec 中，
  // 不往主 Agent 常驻 schema 平铺 properties（避免 14 槽 schema 膨胀推高每轮 prompt token）。
  return {
    type: "function",
    function: {
      name: manifest.entry.slot,
      description: buildExpertEntryDescription(manifest),
      parameters: {
        type: "object",
        properties,
        required: ["action"],
        additionalProperties: true,
      } as never,
    },
  };
}

/** 需要生成入口工具的清单：带 actionTools 且属于生成槽的内置专家。 */
export function manifestsNeedingEntryTools(): AgentManifest[] {
  return builtinAgentManifests().filter(
    (m) => m.actionTools && Object.keys(m.actionTools).length > 0 && isExpertEntryToolSlot(m.entry.slot),
  );
}

/** 生成全部专家入口工具的 chat schema（供 getBuiltinAgentChatTools 并入主 Agent 语料）。 */
export function buildExpertEntryChatTools(): ChatCompletionTool[] {
  return manifestsNeedingEntryTools().map(buildToolSchema);
}

/** 把专家入口工具执行器注册进 ToolRegistry（bootstrap 在 registerCompositeTools 之后调用）。 */
export function registerExpertEntryTools(registry: ToolRegistry): void {
  for (const manifest of manifestsNeedingEntryTools()) {
    const slot = manifest.entry.slot;
    const handler: ToolHandler = async (input, context) => {
      const action = typeof input.action === "string" ? input.action.trim().toLowerCase() : "";
      const route = manifest.actionTools?.[action];
      if (!route) {
        return { ok: false, error: expertEntryInvalidActionError(manifest, action) };
      }
      // 必填参数预检（AGENT_SUBAGENT=off/observe 直调本执行器时与编排面同口径）。
      const required = manifest.requiredParams?.[action] ?? [];
      const missing = required.filter((k) => input[k] === undefined || input[k] === null || input[k] === "");
      if (missing.length > 0) {
        return { ok: false, error: expertEntryMissingParamsError(manifest, action, missing) };
      }
      const args: Record<string, unknown> = { ...input };
      delete args.action;
      for (const key of manifest.pathParams ?? []) {
        if (args[key] !== undefined) args[key] = normalizePictureInput(args[key]);
      }
      if (route.subactionFrom) {
        const field = route.subactionFrom;
        const raw = input[field];
        const sub = typeof raw === "string" ? raw.trim().toLowerCase() : "";
        if (!sub || (route.subactions && !route.subactions.includes(sub))) {
          return {
            ok: false,
            error: expertEntryInvalidSubactionError(manifest, action, field, sub, route.subactions ?? []),
          };
        }
        args.action = sub;
        delete args[field];
      } else if (route.forwardAction) args.action = route.forwardAction;
      const out = await registry.execute(route.tool, args, context);
      if (out.ok !== false) return out.result;
      const payload =
        out.result && typeof out.result === "object" && !Array.isArray(out.result)
          ? out.result
          : { error: String(out.result ?? "工具执行失败") };
      return { ...payload, ok: false };
    };
    registry.register(slot, handler);
  }
}