/**
 * 工具 schema 瘦身（2026-12-01）：**同一套纪律作用于所有出站工具**。
 *
 * 目标只有一个：让模型"看得懂、填得对"，其余全是上下文税。
 *
 * 保留什么（缺了模型就会错）：
 *   - name / type / required / enum / items / 数值边界
 *   - 一句定位描述（这是什么、什么时候用）
 *   - 复合工具的 action 清单（否则不知道能干什么）
 *   - 参数名 + 类型 + 极短说明（≤24 字符）
 *
 * 砍掉什么：
 *   - 触发语瀑布、示例枚举、"原工具 xxx"、口径解释、多段规则
 *   - **行为硬约束句**（必须/禁止/不要/否则…）：2026-12-02 起全部不进展示面，
 *     交由 Agent 自主判断。完整原文仍在检索旁路，需要找回时看语料即可。
 *   - 参数级长说明、default/examples/$schema/title/additionalProperties
 *
 * 与检索的关系：description 同时是召回语料，所以**瘦身只作用于出站副本**，
 * 语料侧走 `search-text-registry` 的原文旁路（见 buildDeferredCatalog）。
 * 同一输入恒同输出（无随机、无时间），可安全用于缓存键。
 */

import type { ChatCompletionTool } from "openai/resources/chat/completions";

import { getRegisteredDisplayParameters } from "./schema-display-registry.js";
import { actionClauseOf } from "./schema-slim.js";

const MAX_DESCRIPTION_CHARS = 100;
/** 复合/专家入口工具动作清单保留上限（2026-12-23：统一入口协议动作清单 ≤1100 字，完整保留全部分支）。 */
const MAX_ACTION_CLAUSE_CHARS = 1100;
/** 分行式动作说明的单支上限：只留一句定位语义。 */
const MAX_ACTION_LINE_CHARS = 40;
/**
 * 参数说明上限。
 *
 * 24 字是实测折中：复合工具（calendar 60+ 个参数）里参数说明占 schema 的 60% 以上，
 * 而参数名的语义大多自解释（text/runAt/title/url）——说明只需要点出"填什么"，
 * 不需要写规则。行为约束同样不写进参数说明。
 */
const MAX_PARAM_DESCRIPTION_CHARS = 24;
/**
 * 行为指令特征：命中即整条丢弃（不截断保留），避免"指令的前半句"留在展示面里
 * 反而更歧义。注意不含"必填"——那是结构信息（与 required 数组同义），要保留。
 */
const BEHAVIORAL_RE = /(不要|禁止|必须|否则|先问|停止本轮|别把|别为|千万别)/;

/** 句子切分（中英文句末 + 换行）；丢弃空段。 */
function sentences(text: string): string[] {
  return text
    .replace(/\s+/g, " ")
    .split(/(?<=[。！？!?；;])\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function clampAtBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars);
  const cut = Math.max(
    slice.lastIndexOf("，"),
    slice.lastIndexOf(","),
    slice.lastIndexOf("；"),
    slice.lastIndexOf(" "),
  );
  return `${(cut > maxChars * 0.6 ? slice.slice(0, cut) : slice).trim()}…`;
}

/**
 * 描述瘦身：只留首句（≤100 字）。
 *
 * 2026-12-02：行为硬约束句（必须/禁止/不要/否则…）**一律不进展示面**，
 * 交由 Agent 自主判断——描述只回答"这是什么、什么时候用"，不替 Agent 做决策。
 * 完整原文仍在检索旁路（search-text-registry），审计与找回不受影响。
 */
export function slimDescription(
  text: string | undefined,
  actionNames?: ReadonlySet<string>,
): string | undefined {
  if (!text) return undefined;
  const normalized = text
    // 去掉"触发语：a、b、c"这类瀑布（检索靠意图元数据，展示不需要）
    .replace(/触发语：[^；。\n]*/g, "")
    // 去掉"原工具 xxx"（复合工具分支里的溯源信息）
    .replace(/；?原工具\s*[a-z0-9_.]+/gi, "")
    .replace(/（\s*）/g, "")
    .trim();
  if (!normalized) return undefined;

  const parts = sentences(normalized);
  if (parts.length === 0) return undefined;
  const base = clampAtBoundary(parts[0]!, MAX_DESCRIPTION_CHARS);
  // 复合工具的动作清单是第二行（不是首句），只取首句会把分支语义整段丢掉。
  const actions: string[] = [];
  const declared = actionClauseOf(text);
  if (declared) actions.push(declared.replace(/^动作[：:]\s*/, ""));
  // 另一类入口（如 calendar）把分支写成分行 `action：说明`——只保留
  // 「分支=一句话」语义，行为约束句仍在下面被丢弃。
  if (actionNames?.size) actions.push(...actionLinesOf(text, actionNames));
  if (actions.length === 0 || base.includes("动作：") || base.includes("动作:")) return base;
  const clause = clampAtBoundary(actions.join("｜"), MAX_ACTION_CLAUSE_CHARS);
  return `${base}\n动作：${clause}`;
}

/** 分行式动作说明（`create：创建提醒…`）→ `create=创建提醒…`，每支只留首句。 */
function actionLinesOf(text: string, actionNames: ReadonlySet<string>): string[] {
  const out: string[] = [];
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    const match = /^([a-z][a-z0-9_]*)[：:]\s*(.+)$/.exec(line);
    if (!match || !actionNames.has(match[1]!)) continue;
    const first = sentences(match[2]!)[0];
    if (!first) continue;
    out.push(`${match[1]}=${clampAtBoundary(first, MAX_ACTION_LINE_CHARS).replace(/[。；;]$/, "")}`);
  }
  return out;
}

type SchemaLike = { [key: string]: unknown };

/** 参数 schema 瘦身：保留形状信息，压参数说明，剥纯装饰键。 */
export function slimParameters(params: unknown, depth = 0): unknown {
  if (!params || typeof params !== "object" || Array.isArray(params)) return params;
  const schema = params as SchemaLike;
  const out: SchemaLike = {};
  for (const [key, value] of Object.entries(schema)) {
    if (
      key === "$schema" ||
      key === "title" ||
      key === "examples" ||
      key === "default"
    ) {
      continue;
    }
    // additionalProperties 不剥：复合工具的裁参方案依赖它透传被裁掉的长尾字段，
    // 显式保留（true/false 语义都尊重），防 provider 按缺省值做出相反解释。
    if (key === "description" && typeof value === "string") {
      if (depth === 0) continue; // 顶层 description 由 slimDescription 统一处理
      const text = value.trim();
      // 行为指令不进展示面（2026-12-02）：参数说明只描述"填什么"，
      // "不要调用/必须先问/否则会…"这类行为规则交由 Agent 自主判断。
      // "必填/单位/格式"是结构信息，保留。
      if (BEHAVIORAL_RE.test(text)) continue;
      out.description = clampAtBoundary(text, MAX_PARAM_DESCRIPTION_CHARS);
      continue;
    }
    if (key === "properties" && value && typeof value === "object") {
      const properties: Record<string, unknown> = {};
      for (const [prop, propSchema] of Object.entries(value as Record<string, unknown>)) {
        properties[prop] = slimParameters(propSchema, depth + 1);
      }
      out.properties = properties;
      continue;
    }
    if (key === "items" && value && typeof value === "object") {
      out.items = slimParameters(value, depth + 1);
      continue;
    }
    out[key] = value;
  }
  return out;
}

type FunctionTool = Extract<ChatCompletionTool, { type: "function" }>;
type FunctionParameters = FunctionTool["function"]["parameters"];

/**
 * 工具级瘦身（出站副本）。不修改入参对象。
 *
 * @param tool 原始工具
 * @param opts.description 覆盖描述（复合工具用短版动作清单）
 */
export function slimToolForModel(
  tool: ChatCompletionTool,
  opts: { description?: string } = {},
): ChatCompletionTool {
  if (tool.type !== "function") return tool;
  const source = tool as FunctionTool;
  // P1-3：复合工具注册了「展示参数表」（可选参数去描述）时优先取用；
  // 原始参数表不动——检索语料与测试按原文工作。
  const rawParams =
    getRegisteredDisplayParameters(source) ?? source.function.parameters;
  const actionEnum = ((rawParams as { properties?: Record<string, unknown> } | undefined)
    ?.properties?.action as { enum?: unknown[] } | undefined)?.enum;
  const actionNames = new Set(
    (actionEnum ?? []).filter((value): value is string => typeof value === "string"),
  );
  const description = opts.description ?? slimDescription(source.function.description, actionNames);
  return {
    ...source,
    function: {
      ...source.function,
      ...(description ? { description } : {}),
      parameters: slimParameters(rawParams) as FunctionParameters,
    },
  };
}

/** 批量瘦身（保持顺序与身份映射；无变化时返回原数组，便于缓存判断）。 */
export function slimToolsForModel(tools: ChatCompletionTool[]): ChatCompletionTool[] {
  let changed = false;
  const out = tools.map((tool) => {
    const slim = slimToolForModel(tool);
    if (slim !== tool) changed = true;
    return slim;
  });
  return changed ? out : tools;
}

/** 估算工具 schema 的 token（字符数 / 3.2，与项目其他估算同口径）。 */
export function estimateToolSchemaTokens(tools: ChatCompletionTool[]): number {
  let chars = 0;
  for (const tool of tools) {
    try {
      chars += JSON.stringify(tool.type === "function" ? tool.function : tool).length;
    } catch {
      // 循环引用等异常结构跳过
    }
  }
  return Math.ceil(chars / 3.2);
}
