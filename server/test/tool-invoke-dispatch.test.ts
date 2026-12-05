/**
 * P1-2：延迟工具经 `tool_invoke` 执行（2026-12-01）。
 *
 * 旧路径：discover 命中后把工具塞进 tools 数组（转正），数组一变、前缀整段失效，
 * 严格校验 function name 的 provider 还要求它必须在数组里。
 * 新路径：`tool_invoke({name, arguments})` 作为恒定存在的调度器改派执行，
 * **tools 数组整轮不变**，执行仍走同一条管线（超时/幂等/风险/审计）。
 *
 * 这里锁定四条：
 *   1. 发现不再改数组；调度器能真正执行目标工具；
 *   2. 目标名不存在 → 拒绝并给候选（不执行任何东西）；
 *   3. 资金/下单类目标在前台车道 → 要求确认，不静默执行；
 *   4. arguments 被序列化成字符串时仍能解析（可自愈，不失败）。
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { streamCompletionWithTools } from "../src/external-model/openai-compatible-tool-loop.js";
import { buildToolSearchBridgeTools } from "../src/tools/tool-search/bridge-tools.js";
import type { ChatToolExecutionContext } from "../src/external-model/types.js";

type FakeChunk = Record<string, unknown>;

function contentChunk(text: string, finish: string | null = null): FakeChunk {
  return { choices: [{ delta: { content: text }, finish_reason: finish }] };
}

function toolCallChunk(index: number, id: string, name: string, args: string): FakeChunk {
  return {
    choices: [
      { delta: { tool_calls: [{ index, id, type: "function", function: { name, arguments: args } }] }, finish_reason: null },
    ],
  };
}

function chunkFinishToolCalls(): FakeChunk {
  return { choices: [{ delta: {}, finish_reason: "tool_calls" }] };
}

function makeFakeClient(script: FakeChunk[][]) {
  let callIndex = 0;
  const requests: Array<Record<string, unknown>> = [];
  const client = {
    chat: {
      completions: {
        async create(request: Record<string, unknown>) {
          requests.push(request);
          const chunks = script[Math.min(callIndex, script.length - 1)];
          callIndex += 1;
          return (async function* () {
            for (const c of chunks) yield c;
          })();
        },
      },
    },
  };
  return { client, requests };
}

function fnSchema(name: string, description: string, properties: Record<string, unknown> = {}) {
  return {
    type: "function" as const,
    function: {
      name,
      description,
      parameters: { type: "object", properties: { ...properties, action: { type: "string" } } },
    },
  };
}

function toolNamesOf(request: Record<string, unknown> | undefined): string[] {
  const tools = request?.tools;
  if (!Array.isArray(tools)) return [];
  return tools
    .map((t) => (t as { function?: { name?: unknown } })?.function?.name)
    .filter((n): n is string => typeof n === "string");
}

const CORE_TOOL = fnSchema("clock_get_current_time", "当前时间");
const BROWSER_TOOL = fnSchema("agent_browser", "打开网页并读取正文", { url: { type: "string" } });
const ORDER_TOOL = fnSchema("shopping.order.place", "提交订单（真实下单）", { sku: { type: "string" } });
const SOURCE_TOOLS = [CORE_TOOL, BROWSER_TOOL, ORDER_TOOL];

function makeCtx(sink: Array<{ name: string; args: Record<string, unknown> }>): ChatToolExecutionContext {
  return {
    executeTool: async (name, args) => {
      sink.push({ name, args: (args ?? {}) as Record<string, unknown> });
      return { ok: true, result: { done: true, tool: name } };
    },
  };
}

describe("tool_invoke 调度器", () => {
  test("发现不改 tools 数组，调度器执行目标工具", async () => {
    const { client, requests } = makeFakeClient([
      [toolCallChunk(0, "d1", "tool_discover", JSON.stringify({ name: "agent_browser" })), chunkFinishToolCalls()],
      [
        toolCallChunk(
          0,
          "i1",
          "tool_invoke",
          JSON.stringify({ name: "agent_browser", arguments: { action: "open", url: "https://example.com" } }),
        ),
        chunkFinishToolCalls(),
      ],
      [contentChunk("已打开。", "stop")],
    ]);
    const executed: Array<{ name: string; args: Record<string, unknown> }> = [];

    await streamCompletionWithTools(
      client as never,
      "test-model",
      [{ role: "user", content: "帮我打开这个网页" }],
      () => {},
      makeCtx(executed),
      {
        maxRounds: 3,
        tools: [CORE_TOOL],
        toolSearchSourceTools: SOURCE_TOOLS,
        audit: { stage: "main_chat_tools", sessionId: "test-tool-invoke-ok" },
      },
    );

    assert.equal(executed[0]?.name, "agent_browser", `应执行目标工具（实际 ${executed[0]?.name}）`);
    assert.equal(executed[0]?.args.url, "https://example.com");
    assert.deepEqual(
      toolNamesOf(requests[1]),
      toolNamesOf(requests[0]),
      "discover 之后 tools 数组必须保持不变（否则前缀缓存整段失效）",
    );
  });

  test("可见工具经 tool_invoke 也能执行（延迟目录外的目标不假失败）", async () => {
    const { client } = makeFakeClient([
      [
        toolCallChunk(0, "i1", "tool_invoke", JSON.stringify({ name: "clock_get_current_time", arguments: {} })),
        chunkFinishToolCalls(),
      ],
      [contentChunk("好的。", "stop")],
    ]);
    const executed: Array<{ name: string; args: Record<string, unknown> }> = [];

    await streamCompletionWithTools(
      client as never,
      "test-model",
      [{ role: "user", content: "现在几点" }],
      () => {},
      makeCtx(executed),
      {
        maxRounds: 2,
        tools: [CORE_TOOL],
        toolSearchSourceTools: SOURCE_TOOLS,
        audit: { stage: "main_chat_tools", sessionId: "test-tool-invoke-visible-target" },
      },
    );

    assert.equal(executed[0]?.name, "clock_get_current_time", `可见工具应可经调度器执行（实际 ${executed[0]?.name}）`);
  });

  test("调度器与发现桥一起注入可见面", () => {
    const names = buildToolSearchBridgeTools(10).map((tool) => tool.function.name);
    assert.deepEqual(names.sort(), ["tool_discover", "tool_invoke"]);
  });

  test("目标名不存在 → 拒绝并给候选，不执行任何工具", async () => {
    const { client, requests } = makeFakeClient([
      [
        toolCallChunk(0, "i1", "tool_invoke", JSON.stringify({ name: "no_such_tool", arguments: {} })),
        chunkFinishToolCalls(),
      ],
      [contentChunk("没找到这个工具。", "stop")],
    ]);
    const executed: Array<{ name: string; args: Record<string, unknown> }> = [];

    await streamCompletionWithTools(
      client as never,
      "test-model",
      [{ role: "user", content: "随便干点什么" }],
      () => {},
      makeCtx(executed),
      {
        maxRounds: 2,
        tools: [CORE_TOOL],
        toolSearchSourceTools: SOURCE_TOOLS,
        audit: { stage: "main_chat_tools", sessionId: "test-tool-invoke-unknown" },
      },
    );

    assert.equal(executed.length, 0, "非法目标不得触达执行器");
    const second = JSON.stringify(requests[1] ?? {});
    assert.ok(second.includes("延迟目录里没有工具"), `第二波应回填"没有该工具"（实际 ${second.slice(0, 400)}）`);
  });

  test("资金/下单类目标在前台车道要求确认，不静默执行", async () => {
    const { client, requests } = makeFakeClient([
      [
        toolCallChunk(
          0,
          "i1",
          "tool_invoke",
          JSON.stringify({ name: "shopping.order.place", arguments: { sku: "x" } }),
        ),
        chunkFinishToolCalls(),
      ],
      [contentChunk("需要你确认后下单。", "stop")],
    ]);
    const executed: Array<{ name: string; args: Record<string, unknown> }> = [];

    await streamCompletionWithTools(
      client as never,
      "test-model",
      [{ role: "user", content: "帮我下单" }],
      () => {},
      makeCtx(executed),
      {
        maxRounds: 2,
        tools: [CORE_TOOL],
        toolSearchSourceTools: SOURCE_TOOLS,
        audit: { stage: "main_chat_tools", sessionId: "test-tool-invoke-high-risk" },
      },
    );

    assert.equal(executed.length, 0, "高危目标不得静默执行");
    assert.ok(
      JSON.stringify(requests[1] ?? {}).includes("需要用户在前台确认"),
      "应回填确认要求",
    );
  });

  test("arguments 被序列化成 JSON 字符串时仍能解析", async () => {
    const { client } = makeFakeClient([
      [
        toolCallChunk(
          0,
          "i1",
          "tool_invoke",
          JSON.stringify({
            name: "agent_browser",
            arguments: JSON.stringify({ action: "open", url: "https://example.org" }),
          }),
        ),
        chunkFinishToolCalls(),
      ],
      [contentChunk("好。", "stop")],
    ]);
    const executed: Array<{ name: string; args: Record<string, unknown> }> = [];

    await streamCompletionWithTools(
      client as never,
      "test-model",
      [{ role: "user", content: "打开网页" }],
      () => {},
      makeCtx(executed),
      {
        maxRounds: 2,
        tools: [CORE_TOOL],
        toolSearchSourceTools: SOURCE_TOOLS,
        audit: { stage: "main_chat_tools", sessionId: "test-tool-invoke-string-args" },
      },
    );

    assert.equal(executed[0]?.name, "agent_browser");
    assert.equal(executed[0]?.args.url, "https://example.org");
  });
});
