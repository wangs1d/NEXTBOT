/**
 * 会话面冻结 × 延迟目录流转（2026-12-13）。
 *
 * 背景：growNames 收窄为「仅用户显式意图」后，域预载/晋升常驻这类启发式
 * 候选会被冻结丢弃。若延迟目录仍按候选集去重，这些工具既不在最终 tools
 * 里、也不在目录里——模型彻底够不到（比多付 token 更糟的能力黑洞）。
 *
 * 这里锁定：冻结后丢掉的候选工具必须回流延迟目录，经 discover → tool_invoke
 * 仍可执行，且 tools 数组整轮不变。
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { streamCompletionWithTools } from "../src/external-model/openai-compatible-tool-loop.js";
import type { ChatToolExecutionContext } from "../src/external-model/types.js";

type FakeChunk = Record<string, unknown>;

function contentChunk(text: string, finish: string | null = null): FakeChunk {
  return { choices: [{ delta: { content: text }, finish_reason: finish }] };
}

function toolCallChunk(index: number, id: string, name: string, args: string): FakeChunk {
  return {
    choices: [
      {
        delta: {
          tool_calls: [{ index, id, type: "function", function: { name, arguments: args } }],
        },
        finish_reason: null,
      },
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
const SOURCE_TOOLS = [CORE_TOOL, BROWSER_TOOL];

function makeCtx(sink: Array<{ name: string; args: Record<string, unknown> }>): ChatToolExecutionContext {
  return {
    executeTool: async (name, args) => {
      sink.push({ name, args: (args ?? {}) as Record<string, unknown> });
      return { ok: true, result: { done: true, tool: name } };
    },
  };
}

describe("会话面冻结后丢失的候选工具回流延迟目录", () => {
  test("冻结丢弃的预载候选仍可 discover + tool_invoke，tools 数组不变", async () => {
    const sessionId = "test-freeze-fallthrough";
    const first = makeFakeClient([[contentChunk("你好。", "stop")]]);
    await streamCompletionWithTools(
      first.client as never,
      "test-model",
      [{ role: "user", content: "你好" }],
      () => {},
      makeCtx([]),
      {
        maxRounds: 1,
        tools: [CORE_TOOL],
        toolSearchSourceTools: SOURCE_TOOLS,
        audit: { stage: "main_chat_tools", sessionId },
      },
    );

    // 第二轮：候选集里出现域预载的 agent_browser，但未声明 growNames → 冻结吃掉。
    const second = makeFakeClient([
      [
        toolCallChunk(0, "d1", "tool_discover", JSON.stringify({ name: "agent_browser" })),
        chunkFinishToolCalls(),
      ],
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
      second.client as never,
      "test-model",
      [{ role: "user", content: "帮我打开这个网页看看" }],
      () => {},
      makeCtx(executed),
      {
        maxRounds: 3,
        tools: [CORE_TOOL, BROWSER_TOOL],
        toolSearchSourceTools: SOURCE_TOOLS,
        audit: { stage: "main_chat_tools", sessionId },
      },
    );

    for (const request of second.requests) {
      assert.ok(
        !toolNamesOf(request).includes("agent_browser"),
        `冻结后的 tools 数组不应含 agent_browser（实际 ${JSON.stringify(toolNamesOf(request))}）`,
      );
    }
    assert.equal(executed.at(-1)?.name, "agent_browser");
    assert.equal(executed.at(-1)?.args.action, "open");
  });
});
