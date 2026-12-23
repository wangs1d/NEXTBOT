/**
 * 本轮已完成台账注入测试（2026-12-19 防返工）。
 *
 * 背景：模型能力有限时，第 3 波容易把第 1 波查过的东西再查一遍——ToolCallGuard
 * 只拦「重复执行」，那一次 LLM 往返和等待已经花掉了。台账把「调了什么、拿到什么」
 * 压成一行事实贴进下一波请求，让模型自己能看见已办过的事。
 *
 * 契约：
 *   1. 第 ≥1 波的请求最后一条 user 消息里出现 [本轮已完成]；
 *   2. 台账带工具名与结论片段（不是只有计数）；
 *   3. 第 0 波不注入（尚无「已完成」可言，纯占 token）；
 *   4. 台账只给事实，不给「不要再查」这类指令。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PA_DATA_DIR = mkdtempSync(join(tmpdir(), "turn-ledger-"));
process.env.AGENT_TOKENJUICE_ENABLED = "0";
process.env.AGENT_TOOL_ARCH = "legacy";

const { streamCompletionWithTools } = await import(
  "../src/external-model/openai-compatible-tool-loop.js"
);

type AnyChunk = Record<string, unknown>;

function textChunks(text: string): AnyChunk[] {
  const mid = Math.ceil(text.length / 2);
  return [
    { choices: [{ delta: { content: text.slice(0, mid) }, finish_reason: null }] },
    { choices: [{ delta: { content: text.slice(mid) }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: "stop" }] },
  ];
}

function toolCallChunks(calls: Array<{ id: string; name: string; args: object }>): AnyChunk[] {
  const chunks: AnyChunk[] = [];
  calls.forEach((c, i) => {
    chunks.push({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: i,
                id: c.id,
                type: "function",
                function: { name: c.name, arguments: JSON.stringify(c.args) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    });
  });
  chunks.push({ choices: [{ delta: {}, finish_reason: "tool_calls" }] });
  return chunks;
}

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

function fakeTool(name: string) {
  return {
    type: "function" as const,
    function: {
      name,
      description: `测试工具 ${name}`,
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "查询关键词" } },
        required: ["query"],
      },
    },
  };
}

const FAKE_TOOLS = [fakeTool("bench_search"), fakeTool("bench_weather")];

function makeCtx(outcomes: Record<string, string>) {
  const executed: Array<{ name: string; args: Record<string, unknown> }> = [];
  return {
    ctx: {
      executeTool: async (name: string, args: Record<string, unknown>) => {
        executed.push({ name, args });
        const text = outcomes[name] ?? `结果 ${JSON.stringify(args)}`;
        return { ok: true, result: { content: text } };
      },
    },
    executed,
  };
}

// 2026-12-24 前缀缓存治理后，进度/台账行作为尾部独立 system 消息注入（不改写 u_last），
// 因此这里取最后一条 system 消息校验其内容与措辞契约。
function progressTailMessage(requests: Array<Record<string, unknown>>, index: number) {
  const msgs = requests[index]!.messages as Array<{ role: string; content: unknown }>;
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    if (msgs[i]!.role === "system") return msgs[i]!.content as string;
  }
  return "";
}

test("第 1 波注入台账：含工具名与结论，且不带指令性措辞", async () => {
  const { client, requests } = makeFakeClient([
    toolCallChunks([
      { id: "c1", name: "bench_search", args: { query: "特斯拉交付" } },
      { id: "c2", name: "bench_weather", args: { query: "杭州天气" } },
    ]),
    toolCallChunks([{ id: "c3", name: "bench_search", args: { query: "特斯拉股价" } }]),
    textChunks("都查到了，交付 46.6 万辆、杭州 12℃ 多云。"),
  ]);

  const { ctx } = makeCtx({
    bench_search: "特斯拉 Q2 交付 46.6 万辆",
    bench_weather: "杭州 12℃ 多云",
  });

  await streamCompletionWithTools(
    client,
    "deepseek-chat",
    [
      { role: "system", content: "你是助理" },
      { role: "user", content: "查交付和天气" },
    ] as never,
    () => {},
    ctx,
    { tools: FAKE_TOOLS as never, maxRounds: 4, audit: { sessionId: "ledger-1" } },
  );

  assert.equal(requests.length, 3, "应为 3 次请求（wave0 / wave1 / 收尾）");
  assert.ok(
    !progressTailMessage(requests, 0).includes("[本轮已完成]"),
    "第 0 波不应注入台账（尚无已完成项）",
  );

  const wave1User = progressTailMessage(requests, 1);
  assert.match(wave1User, /\[本轮进度\]/, "第 1 波应带进度行");
  assert.match(wave1User, /\[本轮已完成\]/, "第 1 波应带已完成台账");
  assert.match(wave1User, /bench_search.*特斯拉 Q2 交付 46\.6 万辆/, "台账要带工具名与结论片段");
  assert.match(wave1User, /bench_weather.*杭州 12℃ 多云/, "台账要覆盖同波其它工具");

  // 只给事实，不给行为指令（那属于替模型判断）
  assert.ok(!/不要再查|别重复|不需要重新/.test(wave1User), "台账不得夹带指令性措辞");
});
