import type { ChatCompletionTool } from "openai/resources/chat/completions";

/** 延迟目录的唯一发现入口（搜索 + 加载 schema）。 */
export const TOOL_DISCOVER_NAME = "tool_discover";

/**
 * 延迟工具的执行通道（2026-12-01 P1-2）。
 *
 * 为什么不靠"把工具塞进 tools 数组"：tools 数组参与请求前缀，数组一变
 * （成员或顺序），前缀缓存从 tools 位置整段作废，分叉处还要多花一波。
 * 用一个**恒定存在**的调度器接收 `{name, arguments}`，让"发现"与"暴露"彻底解耦：
 * 数组整轮不变，被发现的工具照样能调用，严格校验 function name 的 provider 也不会拒。
 */
export const TOOL_INVOKE_NAME = "tool_invoke";

function bridgeTools(deferredCount: number): ChatCompletionTool[] {
  const countHint =
    deferredCount > 0
      ? `当前有 ${deferredCount} 个非核心工具在延迟目录中。`
      : "当前无延迟加载工具。";

  return [
    {
      type: "function",
      function: {
        name: TOOL_DISCOVER_NAME,
        description:
          `发现并加载延迟工具（合并 search+describe）。${countHint} 用法：① 仅 domain — 确定性拉取该能力域全部工具（见系统提示【能力域目录】）；② 仅 query — 语义检索；③ 仅 name — 直接拉取该工具 schema；④ query+name — 先搜索再校验 name。` +
          `拿到 schema 后：已在本轮工具列表里的按名直调；不在列表里的用 ${TOOL_INVOKE_NAME}({name, arguments}) 调用，别在正文里描述"我要调用"。`,
        parameters: {
          type: "object",
          properties: {
            domain: { type: "string", description: "能力域名或能力包名（skill，如 ride/travel/local_life/web_ops），拉取该域/该能力包全部工具" },
            query: { type: "string", description: "自然语言或关键词" },
            name: { type: "string", description: "已知注册名时直接加载 schema，可省略 query" },
            limit: { type: "integer", description: "搜索条数上限，默认 5" },
            include_schema: {
              type: "boolean",
              description: "为 true 时为所有匹配附带完整 parameters（更占 token）",
            },
          },
          additionalProperties: false,
        },
      },
    },
    {
      type: "function",
      function: {
        name: TOOL_INVOKE_NAME,
        description:
          "调用延迟目录里的工具（目标工具不在本轮工具列表时用这个）。" +
          "name = 工具注册名（点号或下划线写法都行，如 browser.session.list / browser_session_list）；" +
          "arguments = 该工具的参数对象（按 tool_discover 返回的 schema 填，必填字段不能省）。" +
          "执行结果与直接调用完全一致：同样过风险分级、幂等闸、超时与审计。",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "目标工具注册名" },
            arguments: {
              type: "object",
              description: "目标工具的参数对象（对象，不是 JSON 字符串）",
              additionalProperties: true,
            },
          },
          required: ["name"],
          additionalProperties: false,
        },
      },
    },
  ];
}

/**
 * 核心库之外的工具通过桥接按需披露：`tool_discover` 发现 →
 * `tool_invoke` 执行（已可见时按名直调）。
 */
export function buildToolSearchBridgeTools(deferredCount: number): ChatCompletionTool[] {
  return bridgeTools(deferredCount);
}

export type InvokeResolution =
  | { ok: true; name: string; args: Record<string, unknown> }
  | { ok: false; error: string; candidates?: string[] };

/**
 * 解析 `tool_invoke({name, arguments})`。
 *
 * 只允许调延迟目录里真实存在的工具：模型编一个名字就是幻觉，直接拒绝并给候选
 * （比"执行失败"更省一轮）。参数既接受对象，也接受被序列化成字符串的 JSON
 * （模型偶尔这么干），避免一次可自愈的格式问题变成任务失败。
 */
export function resolveInvokeTarget(
  raw: Record<string, unknown>,
  catalog: { byName: Map<string, unknown>; byApiName: Map<string, unknown>; entries: Array<{ registryName: string }> },
): InvokeResolution {
  const rawName = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!rawName) return { ok: false, error: "tool_invoke 缺少 name（要调用的工具注册名）" };

  const hit =
    catalog.byName.get(rawName) ??
    catalog.byApiName.get(rawName) ??
    catalog.byName.get(rawName.replace(/_/g, ".")) ??
    catalog.byApiName.get(rawName.replace(/\./g, "_"));
  if (!hit) {
    const needle = rawName.toLowerCase();
    const candidates = catalog.entries
      .map((entry) => entry.registryName)
      .filter((name) => name.toLowerCase().includes(needle) || needle.includes(name.toLowerCase()))
      .slice(0, 5);
    return {
      ok: false,
      error: `延迟目录里没有工具「${rawName}」。若不确定名字，先 tool_discover({query}) 检索。`,
      candidates: candidates.length > 0 ? candidates : catalog.entries.slice(0, 5).map((entry) => entry.registryName),
    };
  }

  const entry = hit as { registryName?: string };
  const name = entry.registryName ?? rawName;
  const rawArgs = raw.arguments;
  if (rawArgs === undefined || rawArgs === null) return { ok: true, name, args: {} };
  if (typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
    return { ok: true, name, args: rawArgs as Record<string, unknown> };
  }
  if (typeof rawArgs === "string") {
    try {
      const parsed = JSON.parse(rawArgs) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { ok: true, name, args: parsed as Record<string, unknown> };
      }
    } catch {
      // 落到下面的错误
    }
  }
  return { ok: false, error: `tool_invoke.arguments 必须是对象（工具 ${name} 的参数）` };
}
