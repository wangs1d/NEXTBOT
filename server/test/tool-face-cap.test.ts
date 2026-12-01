/**
 * 可见面容量裁决（2026-12-01）。
 *
 * 背景：`applyVisibleToolBudget` 的 cap 只在解析期生效；进入工具循环后，discover
 * 转正只受 `SESSION_TOOLS_UNION_MAX=48` 约束，会话中后期可见面单调上涨。
 * 这里锁定两件事：
 *   1. 纯裁决函数的行为（装得下 / 可淘汰 / 无可淘汰）；
 *   2. 端到端不变量——任何一波请求的 tools 数量都不得超过 cap。
 */
import assert from "node:assert/strict";
import { describe, test, afterEach } from "node:test";

import { streamCompletionWithTools } from "../src/external-model/openai-compatible-tool-loop.js";
import {
  chooseFaceEviction,
  resolveVisibleToolCap,
  visibleFaceGrowthStats,
} from "../src/external-model/visible-tool-stabilizer.js";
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
const DEFERRED = [
  fnSchema("shopping_compare", "比价", { sku: { type: "string" } }),
  fnSchema("agent_browser", "打开网页", { url: { type: "string" } }),
  fnSchema("code_run", "执行代码", { code: { type: "string" } }),
  fnSchema("shopping_order", "下单", { sku: { type: "string" } }),
  fnSchema("mail_watch", "盯邮箱", { query: { type: "string" } }),
];

function makeCtx(): ChatToolExecutionContext {
  return {
    executeTool: async (name) => ({ ok: true, result: { done: true, tool: name } }),
  };
}

const ORIGINAL_CAP = process.env.AGENT_TOOL_VISIBLE_CAP;
const ORIGINAL_PROMOTE = process.env.AGENT_TOOL_DISCOVER_PROMOTE;

afterEach(() => {
  if (ORIGINAL_CAP === undefined) delete process.env.AGENT_TOOL_VISIBLE_CAP;
  else process.env.AGENT_TOOL_VISIBLE_CAP = ORIGINAL_CAP;
  if (ORIGINAL_PROMOTE === undefined) delete process.env.AGENT_TOOL_DISCOVER_PROMOTE;
  else process.env.AGENT_TOOL_DISCOVER_PROMOTE = ORIGINAL_PROMOTE;
});

/**
 * 容量裁决只在"转正通道"下才有意义（P1-2 后默认走 tool_invoke，不动 tools 数组）。
 * 这里显式打开回滚开关，专门守这条路径的 cap 不变量。
 */
function enablePromotion(): void {
  process.env.AGENT_TOOL_DISCOVER_PROMOTE = "1";
}

describe("chooseFaceEviction 纯裁决", () => {
  test("装得下时不动任何人", () => {
    const verdict = chooseFaceEviction({ faceSize: 5, cap: 10, promotedOrder: ["a"], isProtected: () => false, isCalled: () => false });
    assert.deepEqual(verdict, { needed: false, victim: null });
  });

  test("超限时淘汰最久转正且本轮未调用的工具", () => {
    const verdict = chooseFaceEviction({
      faceSize: 10,
      cap: 10,
      promotedOrder: ["oldest", "second"],
      isProtected: () => false,
      isCalled: (name) => name === "oldest",
    });
    assert.deepEqual(verdict, { needed: true, victim: "second" });
  });

  test("没有可淘汰对象时明确拒绝（不啃常驻工具）", () => {
    const verdict = chooseFaceEviction({
      faceSize: 10,
      cap: 10,
      promotedOrder: ["resident", "used"],
      isProtected: (name) => name === "resident",
      isCalled: (name) => name === "used",
    });
    assert.deepEqual(verdict, { needed: true, victim: null });
  });
});

describe("工具循环内的可见面不变量", () => {
  test("cap 收紧后，任何一波请求的 tools 都不超过 cap", async () => {
    process.env.AGENT_TOOL_VISIBLE_CAP = "4";
    enablePromotion();
    const cap = resolveVisibleToolCap();
    assert.equal(cap, 4);

    const { client, requests } = makeFakeClient([
      [toolCallChunk(0, "c1", "tool_discover", JSON.stringify({ name: "shopping_compare" })), chunkFinishToolCalls()],
      [toolCallChunk(0, "c2", "tool_discover", JSON.stringify({ name: "agent_browser" })), chunkFinishToolCalls()],
      [toolCallChunk(0, "c3", "tool_discover", JSON.stringify({ name: "code_run" })), chunkFinishToolCalls()],
      [toolCallChunk(0, "c4", "tool_discover", JSON.stringify({ name: "shopping_order" })), chunkFinishToolCalls()],
      [contentChunk("好。", "stop")],
    ]);

    await streamCompletionWithTools(
      client as never,
      "test-model",
      [{ role: "user", content: "帮我比价" }],
      () => {},
      makeCtx(),
      {
        maxRounds: 5,
        tools: [CORE_TOOL],
        toolSearchSourceTools: [CORE_TOOL, ...DEFERRED],
        audit: { stage: "main_chat_tools", sessionId: "test-face-cap" },
      },
    );

    for (const [index, request] of requests.entries()) {
      assert.ok(
        toolNamesOf(request).length <= cap,
        `第 ${index + 1} 波 tools=${toolNamesOf(request).length} 超过 cap=${cap}：${JSON.stringify(toolNamesOf(request))}`,
      );
    }
    assert.ok(visibleFaceGrowthStats().rejected + visibleFaceGrowthStats().evicted > 0, "应记录到容量裁决事件");
  });

  test("cap 宽松时转正照常生效", async () => {
    process.env.AGENT_TOOL_VISIBLE_CAP = "30";
    enablePromotion();
    const { client, requests } = makeFakeClient([
      [toolCallChunk(0, "c1", "tool_discover", JSON.stringify({ name: "agent_browser" })), chunkFinishToolCalls()],
      [contentChunk("好。", "stop")],
    ]);

    await streamCompletionWithTools(
      client as never,
      "test-model",
      [{ role: "user", content: "打开网页" }],
      () => {},
      makeCtx(),
      {
        maxRounds: 2,
        tools: [CORE_TOOL],
        toolSearchSourceTools: [CORE_TOOL, ...DEFERRED],
        audit: { stage: "main_chat_tools", sessionId: "test-face-cap-roomy" },
      },
    );

    assert.ok(
      toolNamesOf(requests[1]).includes("agent_browser"),
      `cap 宽松时 discover 应正常转正（实际 ${JSON.stringify(toolNamesOf(requests[1]))}）`,
    );
  });
});
