/**
 * 终态回执短路（2026-12-19 工程调优）回归：
 * 工具回执声明 terminal=true 时，工具环必须直接收尾——
 * 不再发起充分性探测、不再带 schema 的 replan、不再生成汇总正文（这些调用
 * 对成稿型工具是纯浪费，产出会被上层成稿直出覆盖）。整轮 LLM 只有选择工具 1 次。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PA_DATA_DIR = mkdtempSync(join(tmpdir(), "tool-loop-terminal-"));
process.env.AGENT_TOKENJUICE_ENABLED = "0";
process.env.AGENT_TOOL_ARCH = "legacy";

const { streamCompletionWithTools } = await import(
  "../src/external-model/openai-compatible-tool-loop.js"
);

type AnyChunk = Record<string, unknown>;

const MARKDOWN = "### 看冰雪\n\n#### [冰雪大世界](https://example.invalid/ice)\n冰雕夜景震撼\n";

const TOOLS = [
  {
    type: "function" as const,
    function: {
      name: "travel_plan",
      description: "一次出成稿的行程规划工具",
      parameters: {
        type: "object",
        properties: { input: { type: "string" } },
        required: ["input"],
      },
    },
  },
];

function makeFakeClient(script: AnyChunk[][]) {
  let i = 0;
  const requests: Array<Record<string, unknown>> = [];
  const client = {
    chat: {
      completions: {
        create: async (req: Record<string, unknown>) => {
          requests.push(req);
          const chunks = script[Math.min(i, script.length - 1)];
          i += 1;
          return (async function* () {
            for (const c of chunks) yield c;
          })();
        },
      },
    },
  };
  return { client: client as never, requests };
}

function toolCallChunks(): AnyChunk[] {
  return [
    {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_terminal_1",
                type: "function",
                function: { name: "travel_plan", arguments: JSON.stringify({ input: "去哈尔滨玩7天" }) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
  ];
}

function textChunks(text: string): AnyChunk[] {
  return [
    { choices: [{ delta: { content: text }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: "stop" }] },
  ];
}

test("终态回执：工具返回 terminal=true → 1 次 LLM 调用直接收尾，不探测不 replan", async () => {
  const { client, requests } = makeFakeClient([
    toolCallChunks(),
    // 若短路失效，探测/replan 会拿到这段文本并产生第 2 次请求
    textChunks("这条不该被生成"),
  ]);

  let streamed = "";
  let executed = 0;
  const out = await streamCompletionWithTools(
    client,
    "deepseek-chat",
    [
      { role: "system", content: "你是助理。" },
      { role: "user", content: "帮我规划去哈尔滨玩一个星期" },
    ] as never,
    (d: string) => {
      streamed += d;
    },
    {
      executeTool: async () => {
        executed += 1;
        return {
          ok: true,
          result: { terminal: true, source: "flyai-ai-search", markdown: MARKDOWN },
        };
      },
    } as never,
    {
      tools: TOOLS as never,
      maxRounds: 6,
      audit: { sessionId: "terminal-receipt" },
    },
  );

  assert.equal(executed, 1, "工具只真实执行 1 次");
  assert.equal(requests.length, 1, "整轮只应发 1 次 LLM 请求（选择工具），不再探测/replan");
  assert.equal(out, MARKDOWN.trim(), "终态回执正文即本轮定稿");
  assert.equal(streamed, "", "终态正文不在工具环内重复流式（由上层成稿直出单泡下发）");
});
