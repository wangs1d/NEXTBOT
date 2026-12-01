/**
 * P1-2 前后对比：发现/转正 vs 发现/调度（2026-12-01）。
 *
 * 同一段脚本（discover → 执行 ×3），分别跑：
 *   - promote 模式（旧）：discover 命中后把工具追加进 tools 数组；
 *   - invoke 模式（默认）：数组不变，执行走 tool_invoke。
 * 观察 tools 数组在波间是否变化（= 前缀缓存是否整段失效）与可见面 token。
 *
 * 运行：node --import tsx scripts/bench-tool-invoke.ts
 */
import { createHash } from "node:crypto";

import type { ChatCompletionTool } from "openai/resources/chat/completions";

import { streamCompletionWithTools } from "../server/src/external-model/openai-compatible-tool-loop.js";

type Chunk = Record<string, unknown>;

function content(text: string): Chunk {
  return { choices: [{ delta: { content: text }, finish_reason: "stop" }] };
}

function call(id: string, name: string, args: Record<string, unknown>): Chunk[] {
  return [
    {
      choices: [
        {
          delta: { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] },
          finish_reason: null,
        },
      ],
    },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
  ];
}

function tool(name: string, description: string, properties: Record<string, unknown> = {}): ChatCompletionTool {
  return {
    type: "function",
    function: { name, description, parameters: { type: "object", properties } },
  };
}

const CORE = tool("clock_get_current_time", "当前时间");
const DEFERRED = [
  tool("agent_browser", "打开网页并读取正文。".repeat(6), { url: { type: "string" }, action: { type: "string" } }),
  tool("shopping_compare", "跨平台比价。".repeat(6), { sku: { type: "string" }, action: { type: "string" } }),
  tool("code_run", "执行代码片段。".repeat(6), { code: { type: "string" }, action: { type: "string" } }),
];

function fingerprint(tools: unknown): string {
  const list = Array.isArray(tools) ? tools : [];
  return createHash("sha1").update(JSON.stringify(list)).digest("hex").slice(0, 10);
}

function toolTokens(tools: unknown): number {
  const list = Array.isArray(tools) ? tools : [];
  return Math.round(JSON.stringify(list).length / 3.2);
}

async function run(mode: "promote" | "invoke") {
  if (mode === "promote") process.env.AGENT_TOOL_DISCOVER_PROMOTE = "1";
  else delete process.env.AGENT_TOOL_DISCOVER_PROMOTE;

  // 只跑一轮「发现 → 执行」：足够体现数组是否变化，又不把汇总/replan 波次混进来。
  const name = "agent_browser";
  const script: Chunk[][] = [
    call("d0", "tool_discover", { name }),
    mode === "promote"
      ? call("c0", name, { action: "open" })
      : call("c0", "tool_invoke", { name, arguments: { action: "open" } }),
    [content("完成。")],
  ];

  let cursor = 0;
  const requests: Array<Record<string, unknown>> = [];
  const client = {
    chat: {
      completions: {
        async create(request: Record<string, unknown>) {
          requests.push(request);
          const chunks = script[Math.min(cursor, script.length - 1)];
          cursor += 1;
          return (async function* () {
            for (const chunk of chunks) yield chunk;
          })();
        },
      },
    },
  };

  await streamCompletionWithTools(
    client as never,
    "bench-model",
    [{ role: "user", content: "开浏览器、比价、跑段代码" }],
    () => {},
    { executeTool: async (name: string) => ({ ok: true, result: { tool: name } }) },
    {
      maxRounds: 3,
      tools: [CORE],
      toolSearchSourceTools: [CORE, ...DEFERRED],
      audit: { stage: "main_chat_tools", sessionId: `bench-${mode}` },
    } as never,
  );

  const prints = requests.map((request) => fingerprint(request.tools));
  const unique = new Set(prints);
  return {
    mode,
    waves: requests.length,
    tool_array_variants: unique.size,
    tool_array_changed_across_waves: unique.size > 1,
    face_tokens_first: toolTokens(requests[0]?.tools),
    face_tokens_last: toolTokens(requests[requests.length - 1]?.tools),
    wave_prints: prints,
  };
}

const result = {
  promote: await run("promote"),
  invoke: await run("invoke"),
};
console.log(JSON.stringify(result, null, 2));
