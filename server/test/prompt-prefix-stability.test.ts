/**
 * 稳定前缀契约测试（2026-12-31）。
 *
 * 目标：确认「进入固定 prompt 的内容」在同一会话内必须逐字节稳定，不会因为这些
 * 优化/清理在每轮改出分叉，导致隐式前缀缓存（DeepSeek/Kimi）或显式缓存 key
 * （OpenAI）每轮失效：
 *  1. 同会话相邻两轮、动态块不同：stable system 与 prompt_cache_key 必须一致；
 *  2. 工具面只受「显式集合 / 媒体意图」影响，用户原话变化不得改变可见工具集与顺序；
 *  3. 对话历史前缀跨轮可匹配到「上一轮最新 user」边界（尾巴沉底不遮挡前缀）；
 *  4. minimal 模式（对话面默认）必须保留 memoryRecall（统一回忆证据）/ taskPlan / 强制技能指令。
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ChatCompletionMessageParam, ChatCompletionTool } from "openai/resources/chat/completions";

import {
  applyPromptCacheMessages,
  applyToolWaveCacheMessages,
  preparePromptCachePlan,
  resetStablePromptSnapshotForTest,
} from "../src/external-model/prefix-cache.js";
import { resolveChatToolPlanForStream } from "../src/external-model/resolve-chat-tools.js";
import { RuntimeKernel } from "../src/agent/runtime-kernel.js";
import { assembleSystemPrompt } from "../src/agent/prompt-assembler.js";
import type { AgentPromptMemoryContext, AgentStreamOptions } from "../src/external-model/types.js";

const stableOf = (plan: ReturnType<typeof preparePromptCachePlan>): string =>
  String((plan.requestSystemMessages[0] as { content: string | Array<{ text: string }> }).content);

const tool = (name: string): ChatCompletionTool => ({
  type: "function",
  function: { name, description: name, parameters: { type: "object", properties: {} } },
});

describe("稳定前缀：同会话跨轮字节一致", () => {
  it("动态块逐轮变化时，stable system 与 prompt_cache_key 全同", () => {
    resetStablePromptSnapshotForTest();
    const base: AgentPromptMemoryContext = {
      persona: "【人格】\n你是用户的私人管家。",
      residentProfile: "【常驻画像】\n- 称呼：大哥",
    };
    const turn = (n: number): AgentPromptMemoryContext => ({
      ...base,
      currentTime: `2026-12-31 10:0${n} 周四`,
      memoryRecall: `【回忆证据】\n[epi#${n} · 12-30 10:00] 用户：第 ${n} 条原话`,
      taskPlan: `【当前计划】\n- 步骤 ${n}`,
    });
    const mk = (memory: AgentPromptMemoryContext) =>
      preparePromptCachePlan({
        providerId: "openai",
        model: "deepseek-flash",
        baseSystemPrompt: "你是私人管家。",
        memory,
        variant: "chat-tools",
        sessionId: "sess-prefix-stable",
      });
    const p1 = mk(turn(1));
    const p2 = mk(turn(2));
    assert.equal(stableOf(p1), stableOf(p2), "stable system 必须逐字节一致");
    assert.equal(p1.promptCache?.prompt_cache_key, p2.promptCache?.prompt_cache_key, "prompt_cache_key 必须一致");
    assert.notEqual(p1.tailDynamicContext, p2.tailDynamicContext, "动态尾巴应逐轮新鲜（断言有效性）");
  });
});

describe("工具面前缀稳定：用户原话不改变可见工具集与顺序", () => {
  const builtin: ChatCompletionTool[] = [
    tool("device"),
    tool("calendar"),
    tool("web_search"),
    tool("search_images"),
    tool("search_videos"),
    tool("phone"),
    tool("todo"),
  ];
  const names = (opts: AgentStreamOptions, text: string): string[] =>
    resolveChatToolPlanForStream(text, opts).visibleTools.map((t) =>
      t.type === "function" ? (t.function?.name ?? "") : "",
    );

  it("explicit 档：不同用户原话 → 可见工具集与顺序完全相同", () => {
    const opts: AgentStreamOptions = {
      toolExposureProfile: "explicit",
      chatToolsBuiltin: builtin,
    };
    const a = names(opts, "今天天气怎么样");
    const b = names(opts, "帮我看看明天的日程");
    assert.deepEqual(a, b);
    assert.deepEqual(a, ["device", "calendar", "web_search", "search_images", "search_videos", "phone", "todo"]);
  });

  it("contextual 档：普通轮不同原话结果相同；纯媒体轮才按模态收敛（唯一合法文本依赖）", () => {
    const opts: AgentStreamOptions = {
      toolExposureProfile: "contextual",
      chatToolsBuiltin: builtin,
    };
    // 普通轮：文本对工具面零影响
    assert.deepEqual(names(opts, "今天天气怎么样"), names(opts, "帮我写一段文案"));
    // 纯媒体轮：模态收敛发生在延迟目录语料（searchableTools）——另一模态族被剥离，
    // 可见面（resident 交集）本身保持不变（原话对可见面零影响）。
    const plan = (text: string) => resolveChatToolPlanForStream(text, opts);
    const deferred = (text: string): string[] =>
      plan(text).searchableTools.map((t) => (t.type === "function" ? (t.function?.name ?? "") : ""));
    const image = deferred("来几张猫咪照片");
    const video = deferred("来几个猫咪视频");
    assert.ok(image.includes("search_images") && !image.includes("search_videos"));
    assert.ok(video.includes("search_videos") && !video.includes("search_images"));
    assert.deepEqual(names(opts, "来几张猫咪照片"), names(opts, "来几个猫咪视频"), "可见面不随模态抖动");
  });
});

describe("消息历史前缀：跨轮可匹配到上一轮最新 user", () => {
  const sys = { role: "system", content: "stable-system" } as ChatCompletionMessageParam;
  const u = (t: string): ChatCompletionMessageParam => ({ role: "user", content: t });
  const a = (t: string): ChatCompletionMessageParam => ({ role: "assistant", content: t });

  it("applyPromptCacheMessages：尾巴 append 在末尾，不遮挡历史区", () => {
    const turn1 = applyPromptCacheMessages([sys, u("u1"), a("a1"), u("u2")], [sys], "tail-2");
    const turn2 = applyPromptCacheMessages([sys, u("u1"), a("a1"), u("u2"), a("a2"), u("u3")], [sys], "tail-3");
    // turn2 中 u1/a1/u2 的历史区（索引 0..3）必须与 turn1 的开头逐字节一致
    assert.deepEqual(turn2.slice(0, 4), turn1.slice(0, 4));
    // 上一轮的尾块位于「最新 user 之后」，属于未来区域，不遮挡本轮前缀
    assert.equal(turn1[turn1.length - 1]?.role, "system");
    assert.deepEqual(turn2.slice(4, 6), [a("a2"), u("u3")]);
  });

  it("explicit-breakpoint：历史区最后一条 user 追加第二断点，tail 保持末尾未标记", () => {
    const out = applyPromptCacheMessages(
      [sys, u("u1"), a("a1"), u("u2")],
      [sys],
      "tail",
      { cacheBreakpointOnHistory: true },
    );
    assert.equal(out[out.length - 1]?.role, "system", "tail 仍在末尾");
    const lastUser = out[out.length - 2] as { content: unknown };
    assert.ok(Array.isArray(lastUser.content), "历史最后一条 user 转为块状带 cache_control");
    const parts = lastUser.content as Array<{ text: string; cache_control?: { type: string } }>;
    assert.equal(parts[0]?.text, "u2");
    assert.deepEqual(parts[0]?.cache_control, { type: "ephemeral" });
    // 未开启时保持字符串，不影响其他 provider
    const plain = applyPromptCacheMessages([sys, u("u1"), a("a1"), u("u2")], [sys], "tail");
    assert.equal(typeof (plain[plain.length - 2] as { content: unknown }).content, "string");
  });

  it("applyToolWaveCacheMessages：同轮 wave0 是 wave1 的逐字节前缀", () => {
    const wave0 = applyToolWaveCacheMessages([sys, u("u1")], [sys], "tail", undefined);
    const wave1 = applyToolWaveCacheMessages(
      [sys, u("u1"), a("tool_calls"), { role: "tool", content: "[]" } as ChatCompletionMessageParam],
      [sys],
      "tail",
      "progress-line",
    );
    assert.deepEqual(wave1.slice(0, wave0.length), wave0);
    assert.equal(wave1[wave1.length - 1]?.role, "system");
    // 跨轮：上一轮 wave0 的历史部分（sys+u1）仍是下一轮前缀的开头
    const nextTurn = applyToolWaveCacheMessages([sys, u("u1"), a("a1"), u("u2")], [sys], "tail-2", undefined);
    assert.deepEqual(nextTurn.slice(0, 2), [sys, u("u1")]);
  });
});

describe("minimal 模式（对话面默认）保留的注入位", () => {
  it("memoryRecall / taskPlan / forcedSkillDirective 不被剥离；追问锚点已删除", () => {
    const savedMode = process.env.AGENT_RUNTIME_KERNEL_PROMPT_MODE;
    const savedEnabled = process.env.AGENT_RUNTIME_KERNEL;
    process.env.AGENT_RUNTIME_KERNEL_PROMPT_MODE = "minimal";
    delete process.env.AGENT_RUNTIME_KERNEL;
    try {
      const kernel = new RuntimeKernel();
      const memory = {
        currentTime: "2026-12-31 10:00 周四",
        memoryRecall: "【回忆证据】\n[epi#3 · 12-30] 用户：那家酒店叫云栖",
        taskPlan: "【当前计划】\n1. 查天气",
        forcedSkillDirective: "【本轮指定技能·最高优先级】",
        followUpAnchor: "【追问锚点】旧字段残留",
      } as unknown as AgentPromptMemoryContext;
      const plan = kernel.planTurn("帮我查一下天气", memory);
      const sanitized = kernel.sanitizePromptMemory(memory, plan) ?? {};
      assert.equal(sanitized.currentTime, memory.currentTime);
      assert.equal(sanitized.memoryRecall, memory.memoryRecall, "统一回忆证据必须能进对话面 prompt");
      assert.equal(sanitized.taskPlan, memory.taskPlan, "计划页步骤必须能进对话面 prompt");
      assert.equal(sanitized.forcedSkillDirective, memory.forcedSkillDirective);
      assert.equal(
        (sanitized as Record<string, unknown>).followUpAnchor,
        undefined,
        "追问锚点字段已删除，不得再被保留",
      );
    } finally {
      if (savedMode === undefined) delete process.env.AGENT_RUNTIME_KERNEL_PROMPT_MODE;
      else process.env.AGENT_RUNTIME_KERNEL_PROMPT_MODE = savedMode;
      if (savedEnabled === undefined) delete process.env.AGENT_RUNTIME_KERNEL;
      else process.env.AGENT_RUNTIME_KERNEL = savedEnabled;
    }
  });

  it("assembleSystemPrompt 不再渲染追问锚点 / 自由文本工作记忆", () => {
    const legacy = {
      persona: "【人格】\n稳定。",
      followUpAnchor: "【追问锚点】模型判定：用户这句话在承接你上一条回复。",
      workingMemorySummary: "活跃目标：旧工作记忆",
    } as unknown as AgentPromptMemoryContext;
    const out = assembleSystemPrompt("你是助理。", legacy);
    assert.ok(!out.fullSystemPrompt.includes("追问锚点"));
    assert.ok(!out.fullSystemPrompt.includes("旧工作记忆"));
    assert.ok(out.stableSystemPrompt.includes("【人格】"));
  });
});
