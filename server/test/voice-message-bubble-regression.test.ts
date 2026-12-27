/**
 * 语音条三连故障回归（2026-11-21 真机「用语音和我说晚安 → 54 秒 + 没有气泡」）。
 *
 * 锁定三条根因不再复发：
 *   1. 时长：TtsService 逐帧解出的真实 durationS 必须胜过「文件大小 ÷ 固定码率」，
 *      旧实现把 13 秒音频按 4000 B/s 粗估成 54 秒。
 *   2. 可见性：voice.send_message 必须直接暴露给 LLM；无气泡的 voice.speak 已按
 *      2026-12-16 用户定调删除，不得再回到工具面；
 *   3. 回执：语音工具回执只留结构化字段，不喂任何「已发送/已落入对话流」人话，
 *      否则模型会补一句「刚用语音背给你听了，听见没」这类口头回执。
 */
process.env.AGENT_TOOL_SEARCH_ENABLED = "on";
process.env.AGENT_NEURAL_EMBED_ENABLED = "off";
process.env.AGENT_NEURAL_RERANK_ENABLED = "off";
process.env.AGENT_NEURAL_INTENT_ENABLED = "off";

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const { VoiceMessageService } = await import("../src/services/voice-message-service.js");
const { getBuiltinAgentChatTools } = await import(
  "../src/external-model/openai-compatible-tool-loop.js"
);

/** 用假的 TtsService 驱动 composeAndStore，只关心它上报的 durationMs。 */
function fakeTts(durationS: number, bytes: number, bitrateKbps: number) {
  return {
    synthesizeMp3Buffer: async () => ({
      ok: true as const,
      format: "mp3" as const,
      provider: "breeze",
      buffer: Buffer.alloc(bytes, 1),
      quality: {
        score: 100,
        degraded: false,
        warnings: [],
        metrics: { durationS, bitrateKbps },
      },
    }),
  };
}

test("时长：用逐帧真实 durationS，不再按固定码率把 13s 虚报成 54s", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-msg-dur-"));
  try {
    const svc = new VoiceMessageService(dir);
    svc.setTtsService(fakeTts(13.5, 216_000, 128) as never);
    const r = await svc.composeAndStore("晚安", "u1");
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.durationMs, 13_500, "应使用 inspectMp3 解出的真实 13.5s");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("时长：无真实时长时按质量报告的 bitrateKbps 估算，不用固定 4000 B/s", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-msg-dur-"));
  try {
    const svc = new VoiceMessageService(dir);
    // 无 durationS，128kbps → 16000 B/s；216000B → 13.5s（旧逻辑会算成 54s）
    svc.setTtsService(fakeTts(0, 216_000, 128) as never);
    const r = await svc.composeAndStore("晚安", "u1");
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.durationMs, 13_500);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("可见性：语音输出只暴露语音条入口，不存在的「只出声」播报不再给模型", () => {
  const names = new Set(
    getBuiltinAgentChatTools()
      .filter((t) => t.type === "function")
      .map((t) => t.function.name),
  );
  assert.ok(names.has("voice.send_message"), "发气泡工具必须对模型可见");
  assert.ok(
    !names.has("voice.speak"),
    "2026-12-16 用户定调：语音只由语音条承载，禁止暴露无气泡的即时播报工具",
  );
});

test("语音入口收口：voice 复合工具已删除，只保留常驻的 voice.send_message", async () => {
  const { COMPOSITE_ACTION_SPECS, DIRECTLY_EXPOSED_COMPOSITE_TOOLS } = await import(
    "../src/external-model/composite-chat-tools.js"
  );
  assert.equal(
    COMPOSITE_ACTION_SPECS.find((s) => s.name === "voice"),
    undefined,
    "voice 复合工具与常驻 voice.send_message 重复，不得再暴露",
  );
  assert.equal(
    DIRECTLY_EXPOSED_COMPOSITE_TOOLS.has("voice.send_message"),
    false,
    "voice.send_message 不再被复合收编，无需白名单",
  );
});

test("线程归属：voice.send_message 把工具上下文 sessionId 作为 threadId 交给推送层", async () => {
  const { registerAgentVoiceTools } = await import("../src/tools/agent-voice-tools.js");
  const { ToolRegistry } = await import("../src/tools/tool-registry.js");
  const seen: Array<Record<string, unknown>> = [];
  const registry = new ToolRegistry();
  registerAgentVoiceTools(registry, {
    sendMessage: async (params: Record<string, unknown>) => {
      seen.push(params);
      return {
        ok: true,
        messageId: "m1",
        mediaUrl: "/agent/voice/messages/u1/m1.mp3",
        durationMs: 1000,
        transcript: "晚安",
        pushed: true,
        provider: "breeze",
      };
    },
  } as never);
  await registry.execute(
    "voice.send_message",
    { text: "晚安" },
    { actorId: "u1", sessionId: "side:u1:abc", userId: "u1" },
  );
  assert.equal(
    seen[0]?.threadId,
    "side:u1:abc",
    "旁聊里发起的语音条必须带线程键，客户端才能落回旁聊而不是固定塞主线程",
  );
});

test("回执：不向模型喂「已发送/已落入对话流」的自然语言，避免转述成口头回执", async () => {
  const { registerAgentVoiceTools } = await import("../src/tools/agent-voice-tools.js");
  const { ToolRegistry } = await import("../src/tools/tool-registry.js");
  const registry = new ToolRegistry();
  registerAgentVoiceTools(registry, {
    sendMessage: async () => ({
      ok: true,
      messageId: "m1",
      mediaUrl: "/agent/voice/messages/u1/m1.mp3",
      durationMs: 13_500,
      transcript: "晚安",
      pushed: true,
      provider: "breeze",
    }),
  } as never);
  const out = await registry.execute(
    "voice.send_message",
    { text: "晚安" },
    { actorId: "u1", sessionId: "u1", userId: "u1" },
  );
  const result = out.result ?? {};
  assert.equal(
    result.summary,
    undefined,
    `回执不应带可被模型转述的自然语言：${String(result.summary ?? "")}`,
  );
  const serialized = JSON.stringify(result);
  assert.ok(
    !serialized.includes("已发送") && !serialized.includes("对话流"),
    `回执只能有结构化字段，不得出现「已发送/对话流」这类人话：${serialized}`,
  );
});

test("语音轮禁止垫话：schema 明确要求调用语音条时不要另出正文/垫话，服务端按统一口径识别语音投递工具", async () => {
  const { isVoiceDeliveryToolName } = await import(
    "../src/external-model/openai-compatible-tool-loop.js"
  );
  assert.equal(isVoiceDeliveryToolName("voice.send_message"), true);
  assert.equal(isVoiceDeliveryToolName("voice_send_message"), true);
  assert.equal(isVoiceDeliveryToolName("web_search"), false);
  const tools = getBuiltinAgentChatTools();
  const voiceTool = tools.find((t) => t.function?.name === "voice.send_message");
  const desc = String(voiceTool?.function?.description ?? "");
  assert.ok(
    desc.includes("不要在本轮另外输出任何正文"),
    `voice.send_message 描述必须明示禁止给语音轮加垫话（否则模型在 tool_calls 前写开场白，客户端多出一条无逻辑文字泡）：${desc}`,
  );
});

test("语音垫话根除：prompt 不再诱导调用工具前先写一句开场话/短确认", async () => {
  const { buildAgentBehaviorPrompt } = await import(
    "../src/agent/prompt-context-builder.js"
  );
  const {
    FOREGROUND_ROLE_GUIDANCE,
    CHAT_PLANE_ROLE_GUIDANCE,
    TASK_PLANE_ROLE_GUIDANCE,
  } = await import("../src/agent/role-guidance.js");
  const { RENDER_PROTOCOL_PROMPT } = await import(
    "../src/services/render-protocol-prompt.js"
  );
  const behavior = buildAgentBehaviorPrompt();
  assert.ok(
    !behavior.includes("行动宣告") && !behavior.includes("先用一句口语化的短话"),
    `行为约束禁止再要求调工具前先宣告一句话（模型会把它当垫话吐成文字泡）：${behavior}`,
  );
  for (const [name, text] of [
    ["FOREGROUND", FOREGROUND_ROLE_GUIDANCE],
    ["CHAT_PLANE", CHAT_PLANE_ROLE_GUIDANCE],
    ["TASK_PLANE", TASK_PLANE_ROLE_GUIDANCE],
  ] as Array<[string, string]>) {
    assert.ok(
      !text.includes("至多一句短确认") && !text.includes("可以短确认"),
      `${name} 不得再允许/要求调用前写短确认（垫话诱因）：${text}`,
    );
    assert.ok(
      !/必须|不许|禁止|绝不|不得|不要/.test(text),
      `${name} 不再堆硬约束（只保留场景说明，语气交给 SOUL）：${text}`,
    );
  }
  assert.ok(
    !RENDER_PROTOCOL_PROMPT.includes("调用工具前的确认语"),
    "展示协议不得再把「调用工具前的确认语」当常态预设",
  );
});
