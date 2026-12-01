import test from "node:test";
import assert from "node:assert/strict";
import type { ChatCompletionTool } from "openai/resources/chat/completions";

const SEARCH_WEB_TOOL: ChatCompletionTool = {
  type: "function",
  function: {
    name: "search_web",
    description: "Search the web",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
      },
      required: ["query"],
    },
  },
};

// ── escalate 哨兵退役（2026-09-05 双面架构）回归 ──
// 旧契约：对话链路每轮必带 agent.escalate_to_complex，模型调用后返回哨兵、
// agent-core 删线程整轮重放任务面。新契约：对话面零工具、任务面全量工具，
// 轨道内出口自检承担纠错，哨兵机制整体删除。

test("builtin toolset no longer carries the escalation escape hatch", async () => {
  const { getBuiltinAgentChatTools } = await import(
    "../src/external-model/openai-compatible-tool-loop.js"
  );
  const names = getBuiltinAgentChatTools().map((t) => ("function" in t ? t.function?.name : undefined));
  assert.equal(names.includes("agent.escalate_to_complex"), false);
});

