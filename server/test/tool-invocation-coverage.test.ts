/**
 * 全量工具调用覆盖（mock 端到端）。
 *
 * 目标：回答「当前模型可见的每一个工具是否都能被正确调用」——
 *   1. 直接调用：schema 名（下划线 API 形态）→ 注册表名 → 执行器，逐个走通；
 *   2. tool_invoke 调用：延迟目录目标 → 调度器改派 → 执行器，逐个走通；
 *   3. 复合 action：每个声明 action 都能落到它声明的 effectiveTool。
 *
 * 这里用 fake client + fake executeTool 模拟 LLM 与执行层，不触外部服务；
 * 业务 handler 的正确性由各自的领域测试覆盖，本文件只锁「调用链不漏工具」。
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { streamCompletionWithTools } from "../src/external-model/openai-compatible-tool-loop.js";
import { getBuiltinAgentChatTools } from "../src/external-model/openai-compatible-tool-loop.js";
import {
  COMPOSITE_CAPABILITIES,
  resolveCompositeCall,
} from "../src/external-model/composite-chat-tools.js";
import { BRAIN_TOOLS, registerBrainTools } from "../src/tools/brain-tools.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import type { ChatToolExecutionContext } from "../src/external-model/types.js";

type FakeChunk = Record<string, unknown>;

function contentChunk(text: string, finish: string | null = null): FakeChunk {
  return { choices: [{ delta: { content: text }, finish_reason: finish }] };
}

function toolCallChunk(index: number, id: string, name: string, args: unknown): FakeChunk {
  return {
    choices: [
      {
        delta: {
          tool_calls: [{ index, id, type: "function", function: { name, arguments: JSON.stringify(args) } }],
        },
        finish_reason: null,
      },
    ],
  };
}

function finishToolCallsChunk(): FakeChunk {
  return { choices: [{ delta: {}, finish_reason: "tool_calls" }] };
}

function makeFakeClient(wave: FakeChunk[]): Record<string, unknown> {
  let calls = 0;
  return {
    chat: {
      completions: {
        async create() {
          const chunks = calls === 0 ? wave : [contentChunk("自检完成。", "stop")];
          calls += 1;
          return (async function* () {
            for (const c of chunks) yield c;
          })();
        },
      },
    },
  };
}

function apiNameOf(registryName: string): string {
  return registryName.replace(/\./g, "_");
}

/** 模型可见的工具（含复合入口）；obs_recall 由工具循环内部直接服务，不经过 executeTool。 */
function visibleRegistryNames(): string[] {
  return getBuiltinAgentChatTools()
    .filter((t) => t.type === "function" && Boolean(t.function?.name))
    .map((t) => t.function!.name!)
    .filter((name) => name !== "obs_recall");
}

function makeCtx(sink: (name: string, args: Record<string, unknown>) => void): ChatToolExecutionContext {
  return {
    executeTool: async (name, args) => {
      sink(name, (args ?? {}) as Record<string, unknown>);
      return { ok: true, result: { ok: true, tool: name } };
    },
  };
}

async function runWave(
  toolCalls: Array<{ id: string; name: string; args: unknown }>,
  ctx: ChatToolExecutionContext,
  sessionId: string,
  visibleTools: ReturnType<typeof getBuiltinAgentChatTools>,
  sourceTools: ReturnType<typeof getBuiltinAgentChatTools> = visibleTools,
): Promise<void> {
  const wave: FakeChunk[] = [
    ...toolCalls.map((call, index) => toolCallChunk(index, call.id, call.name, call.args)),
    finishToolCallsChunk(),
  ];
  await streamCompletionWithTools(
    makeFakeClient(wave) as never,
    "mock-model",
    [{ role: "user", content: "跑一下工具自检" }],
    () => {},
    ctx,
    {
      maxRounds: 2,
      tools: visibleTools,
      toolSearchSourceTools: sourceTools,
      // task 面避免 main_chat 对资金类 tool_invoke 的前台确认闸干扰调度覆盖
      audit: { stage: "task_plane_fast", sessionId },
    },
  );
}

describe("全量工具调用覆盖（mock）", () => {
  test("background_task：schema 带长任务触发语义与 start/status/cancel 分支", () => {
    const tool = getBuiltinAgentChatTools().find(
      (t) => t.type === "function" && t.function?.name === "background_task",
    );
    assert.ok(tool && tool.type === "function", "background_task 应在模型可见工具集中");
    const description = tool.function.description ?? "";
    assert.match(description, /1 分钟|多步|浏览器|代码|外部等待/, `缺少长任务触发语义：${description}`);
    assert.ok(description.includes("动作："), "缺少 action 清单");
    for (const action of ["start", "status", "cancel"]) {
      assert.ok(description.includes(`${action}=`), `缺少 action=${action}`);
    }
    const required = (tool.function.parameters as { required?: string[] }).required ?? [];
    assert.ok(required.includes("action"));
  });

  test("brain.*：每个 schema 都有对应执行器（防空 schema 调用失败）", () => {
    const registry = new ToolRegistry();
    // 注册阶段只闭包 brainCenter、不调用其方法；空对象足够做 schema↔handler 对齐检查。
    registerBrainTools(registry, {} as never);
    const registered = new Set(registry.list());
    const missing = BRAIN_TOOLS
      .map((tool) => (tool.type === "function" ? tool.function.name : ""))
      .filter((name) => name && !registered.has(name));
    assert.deepEqual(missing, [], `brain schema 缺少执行器：${missing.join(", ")}`);
  });

  test("模型可见工具：直接调用全部到达执行器", async () => {
    const tools = getBuiltinAgentChatTools();
    const expected = visibleRegistryNames();
    const seen = new Set<string>();
    const ctx = makeCtx((name) => seen.add(name));

    await runWave(
      expected.map((name, i) => ({ id: `direct-${i}`, name: apiNameOf(name), args: {} })),
      ctx,
      "tool-coverage-direct",
      tools,
    );

    const missing = expected.filter((name) => !seen.has(name));
    assert.deepEqual(missing, [], `以下工具直接调用未到达执行器：${missing.join(", ")}`);
  });

  test("模型可见工具：经 tool_invoke 调度全部到达执行器", async () => {
    const tools = getBuiltinAgentChatTools();
    const expected = visibleRegistryNames();
    const seen = new Set<string>();
    const ctx = makeCtx((name) => seen.add(name));

    await runWave(
      expected.map((name, i) => ({
        id: `invoke-${i}`,
        name: "tool_invoke",
        args: { name, arguments: {} },
      })),
      ctx,
      "tool-coverage-invoke",
      [],
      tools,
    );

    const missing = expected.filter((name) => !seen.has(name));
    assert.deepEqual(missing, [], `以下工具经 tool_invoke 未到达执行器：${missing.join(", ")}`);
  });

  test("复合工具：每个声明的 action 都能落到声明的 effectiveTool", async () => {
    const tools = getBuiltinAgentChatTools();
    const compositeNames = new Set(
      tools
        .filter((t) => t.type === "function")
        .map((t) => t.function!.name)
        .filter((name) => COMPOSITE_CAPABILITIES.some((c) => c.exposedTool === name)),
    );
    assert.ok(compositeNames.size > 0, "应存在复合工具");

    const sample = (schema: Record<string, unknown>): unknown => {
      if (Array.isArray(schema.enum)) return schema.enum[0];
      const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
      if (type === "number" || type === "integer") return Math.max(1, Number(schema.minimum ?? 0));
      if (type === "boolean") return true;
      if (type === "array") return [];
      if (type === "object") return {};
      return "mock";
    };

    const calls: Array<{ id: string; name: string; args: unknown }> = [];
    const expectedEffective = new Set<string>();
    for (const capability of COMPOSITE_CAPABILITIES) {
      if (!compositeNames.has(capability.exposedTool)) continue;
      const properties = capability.inputSchema.properties as Record<string, Record<string, unknown>>;
      const input: Record<string, unknown> = { action: capability.action };
      for (const field of capability.inputSchema.required as string[]) {
        input[field] = sample(properties[field] ?? {});
      }
      calls.push({ id: `composite-${capability.exposedTool}-${capability.action}`, name: capability.exposedTool, args: input });
      expectedEffective.add(capability.effectiveTool);
    }

    const routed = new Set<string>();
    const invalid: string[] = [];
    const ctx = makeCtx(() => {});
    ctx.executeTool = async (name, args) => {
      const resolved = resolveCompositeCall(name, (args ?? {}) as Record<string, unknown>);
      if (!resolved) {
        routed.add(name);
        return { ok: true, result: { ok: true, tool: name } };
      }
      if (!resolved.ok) {
        invalid.push(`${name}: ${resolved.errorCode} ${resolved.error}`);
        return { ok: false, result: { ...resolved } };
      }
      routed.add(resolved.capability.effectiveTool);
      return { ok: true, result: { ok: true, action: resolved.resolution.action } };
    };

    await runWave(calls, ctx, "tool-coverage-composite", tools);

    assert.deepEqual(invalid, [], `复合 action 解析失败：\n${invalid.join("\n")}`);
    const missing = [...expectedEffective].filter((name) => !routed.has(name));
    assert.deepEqual(missing, [], `以下 effectiveTool 未被任何 action 路由到：${missing.join(", ")}`);
  });
});
