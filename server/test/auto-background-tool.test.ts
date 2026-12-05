/**
 * 工具级后台配置 + 自动转后台（2026-12-05）。
 *
 * 契约：
 *   1. chat 面（main_chat_*）命中 browser_task / 长 code.run 时，不内联执行，
 *      直接把原始调用交给 dispatchBackgroundTool，工具回执 queued + taskId；
 *   2. task_plane（后台执行器）不二次转后台，避免递归；
 *   3. 快 code.run 仍内联，只有显式长超时/大段代码/longRunning 才转后台。
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  shouldAutoBackgroundTool,
  streamCompletionWithTools,
} from "../src/external-model/openai-compatible-tool-loop.js";
import type { ChatToolExecutionContext } from "../src/external-model/types.js";

type FakeChunk = Record<string, unknown>;

function contentChunk(text: string, finish: string | null = null): FakeChunk {
  return { choices: [{ delta: { content: text }, finish_reason: finish }] };
}

function toolCallChunk(index: number, id: string, name: string, args: unknown): FakeChunk {
  return {
    choices: [{
      delta: { tool_calls: [{ index, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] },
      finish_reason: null,
    }],
  };
}

function finishToolCallsChunk(): FakeChunk {
  return { choices: [{ delta: {}, finish_reason: "tool_calls" }] };
}

function makeFakeClient(requestLog: Array<Record<string, unknown>>) {
  let call = 0;
  return {
    chat: {
      completions: {
        async create(request: Record<string, unknown>) {
          requestLog.push(request);
          const chunks = call === 0
            ? [toolCallChunk(0, "call-1", "browser_task", { goal: "查一下机票价格" }), finishToolCallsChunk()]
            : [contentChunk("已转后台。", "stop")];
          call += 1;
          return (async function* () {
            for (const c of chunks) yield c;
          })();
        },
      },
    },
  };
}

function browserTaskTool() {
  return {
    type: "function" as const,
    function: {
      name: "browser_task",
      description: "浏览器任务",
      parameters: { type: "object", properties: { goal: { type: "string" } }, required: ["goal"] },
    },
  };
}

async function run(stage: string) {
  const requests: Array<Record<string, unknown>> = [];
  const executed: Array<{ name: string; args: Record<string, unknown> }> = [];
  const dispatched: Array<{ toolName: string; args: Record<string, unknown> }> = [];
  const ctx: ChatToolExecutionContext = {
    executeTool: async (name, args) => {
      executed.push({ name, args: (args ?? {}) as Record<string, unknown> });
      return { ok: true, result: { inline: true } };
    },
    dispatchBackgroundTool: (input) => {
      dispatched.push(input);
      return { taskId: "task-auto-1" };
    },
  };
  await streamCompletionWithTools(
    makeFakeClient(requests) as never,
    "mock-model",
    [{ role: "user", content: "帮我查一下下个月的机票，慢慢办" }],
    () => {},
    ctx,
    {
      maxRounds: 2,
      tools: [browserTaskTool()],
      toolSearchSourceTools: [browserTaskTool()],
      audit: { stage, sessionId: `auto-bg-${stage}` },
    },
  );
  return { requests, executed, dispatched };
}

describe("工具级后台配置", () => {
  test("chat 面 browser_task 自动转后台：不内联执行，回执 queued + taskId", async () => {
    const { requests, executed, dispatched } = await run("main_chat_tools");
    assert.equal(executed.length, 0, "不应内联执行长工具");
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0]?.toolName, "browser_task");
    assert.equal(dispatched[0]?.args.goal, "查一下机票价格");
    // 第二波请求里应带 queued 回执
    const second = JSON.stringify(requests[1] ?? {});
    assert.ok(second.includes("task-auto-1"), `回执应带 taskId：${second.slice(0, 500)}`);
    assert.ok(second.includes("queued"), "回执应标记 queued");
  });

  test("task_plane 面不二次转后台（避免递归），按原逻辑内联执行", async () => {
    const { executed, dispatched } = await run("task_plane_fast");
    assert.equal(dispatched.length, 0, "后台执行器不得再次转后台");
    assert.equal(executed.length, 1);
    assert.equal(executed[0]?.name, "browser_task");
  });

  test("策略：快 code.run 内联，长超时/大段代码/longRunning 转后台", () => {
    assert.equal(shouldAutoBackgroundTool("browser_task", {}, "main_chat_tools"), true);
    assert.equal(shouldAutoBackgroundTool("browser_task", {}, "task_plane_fast"), false);
    assert.equal(shouldAutoBackgroundTool("code_run", { code: "print(1)" }, "main_chat_tools"), false);
    assert.equal(shouldAutoBackgroundTool("code_run", { code: "print(1)", timeoutMs: 30_000 }, "main_chat_tools"), true);
    assert.equal(shouldAutoBackgroundTool("code_run", { code: "x".repeat(1200) }, "main_chat_tools"), true);
    assert.equal(shouldAutoBackgroundTool("code_run", { code: "print(1)", longRunning: true }, "main_chat_tools"), true);
    assert.equal(shouldAutoBackgroundTool("web_search", {}, "main_chat_tools"), false);
  });
});
