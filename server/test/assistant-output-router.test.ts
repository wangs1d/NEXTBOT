import test from "node:test";
import assert from "node:assert/strict";

import {
  createStreamJsonToolCallSanitizer,
  detectToolProtocolResidue,
  extractJsonToolCalls,
  finalizeAssistantVisibleOutput,
  getProtocolViolationStats,
  resetProtocolViolationStatsForTest,
  sanitizeAssistantVisibleText,
} from "../src/external-model/stream-chat-helpers.js";
import { UserByokProvider } from "../src/external-model/providers/user-byok-provider.js";

/**
 * 2026-12-28 根修回归：BYOK 弱模型吐坏 JSON 工具调用（非法 \u 转义）漏成气泡，
 * 以及合法但首键为 type 的 JSON 工具调用在流式阶段 fail-open 漏出。
 * 单一判定核（routeAssistantOutput / finalizeAssistantVisibleOutput）一体化覆盖：
 * 提取、剥离、流式扣留、残渣检测、出口 fail-closed、统一埋点。
 */

/** 实测事故原文（用户 2282178194 22:48:58 漏成 102 字符气泡的那条） */
const INCIDENT_BAD_JSON =
  String.raw`{"type": "function", "name": "web_search", "parameters": {"action": "web", "query": "\u\uf\ue00\ueb"}}`;

/** 合法 JSON 工具调用（首键是 type —— 旧流式守卫键白名单不含 type，会直接放行） */
const VALID_TYPE_FIRST_JSON =
  '{"type": "function", "name": "web_search", "parameters": {"action": "web", "query": "天气"}}';

function streamThrough(chunks: string[], knownToolNames: string[] = ["web_search"]) {
  const s = createStreamJsonToolCallSanitizer({ knownToolNames });
  let out = "";
  for (const c of chunks) out += s.feed(c);
  out += s.flush();
  return { out, violations: s.getViolations() };
}

function chunkBy(text: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

test("事故回归：坏 JSON（非法 \\u 转义）工具调用绝不外显，且可容错修复用于提取执行", () => {
  resetProtocolViolationStatsForTest();
  // 旧逻辑下这里 detect=true 但 strip 是 no-op（parse 失败）→ 原文漏出；新核直接隔离
  assert.equal(detectToolProtocolResidue(INCIDENT_BAD_JSON, { knownToolNames: ["web_search"] }), true);
  const finalized = finalizeAssistantVisibleOutput(INCIDENT_BAD_JSON, {
    site: "test",
    knownToolNames: ["web_search"],
  });
  assert.equal(finalized.text, "");
  assert.ok(finalized.violations.length >= 1, "必须记 protocol_violation");
  assert.equal(finalized.violations[0]?.recoveredCallName, "web_search");
  assert.ok(finalized.violations.some((v) => v.kind === "tool_call_text" || v.kind === "malformed_tool_call_json"));
  assert.ok(getProtocolViolationStats().total >= 1);
  // 容错修复只用于提取执行：能拿到 web_search 调用（不把修复文本展示）
  const calls = extractJsonToolCalls(INCIDENT_BAD_JSON, { knownToolNames: ["web_search"] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.name, "web_search");
  assert.equal(JSON.parse(calls[0]!.argumentsChunk!).action, "web");
  // 剥离入口同样干净
  assert.equal(sanitizeAssistantVisibleText(INCIDENT_BAD_JSON), "");
});

test("事故回归：坏 JSON 流式逐字符分片到达也不泄漏（候选 { 一律先扣住，不看首键）", () => {
  const { out, violations } = streamThrough(chunkBy(INCIDENT_BAD_JSON, 1));
  assert.equal(out, "");
  assert.equal(violations.length, 1);
  assert.equal(violations[0]?.recoveredCallName, "web_search");
  // 多种切分点
  for (const size of [2, 5, 7, 13, 19]) {
    assert.equal(streamThrough(chunkBy(INCIDENT_BAD_JSON, size)).out, "", `size=${size}`);
  }
});

test("合法 JSON 工具调用（首键 type）：提取/剥离/流式全链路收口（旧守卫漏点）", () => {
  const calls = extractJsonToolCalls(VALID_TYPE_FIRST_JSON, { knownToolNames: ["web_search"] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.name, "web_search");
  assert.equal(sanitizeAssistantVisibleText(`我查一下。\n${VALID_TYPE_FIRST_JSON}`), "我查一下。");
  for (const size of [1, 3, 8, 17]) {
    const { out } = streamThrough(chunkBy(`我查一下。\n${VALID_TYPE_FIRST_JSON}`, size));
    assert.equal(out, "我查一下。\n", `size=${size} 流式漏出`);
  }
});

test("普通 JSON 不误杀：正文数据、代码讲解、普通示例保持原样", () => {
  const plain = '数据是 {"city":"北京","temp":3} 完毕';
  assert.equal(sanitizeAssistantVisibleText(plain), plain);
  assert.equal(
    finalizeAssistantVisibleOutput(plain, { site: "test" }).text,
    plain,
  );
  assert.deepEqual(streamThrough(chunkBy(plain, 1), ["web_search"]).out, plain);
  assert.deepEqual(streamThrough(chunkBy(plain, 4), ["web_search"]).out, plain);
  assert.equal(
    sanitizeAssistantVisibleText('示例：{"name":"张三","age":18}'),
    '示例：{"name":"张三","age":18}',
  );
  assert.equal(extractJsonToolCalls('示例：{"name":"张三","age":18}').length, 0);
  // 嵌套在正常 JSON 里的同形对象不执行（整块正常 JSON 跳过判定核）
  const nested = '{"data":{"name":"web_search","arguments":{"q":1}}}';
  assert.equal(extractJsonToolCalls(nested, { knownToolNames: ["web_search"] }).length, 0);
  // 嵌套普通数据（无工具键）原样保留
  const nestedPlain = '{"data":{"name":"张三","age":18}}';
  assert.equal(finalizeAssistantVisibleOutput(nestedPlain, { site: "test" }).text, nestedPlain);
  assert.equal(streamThrough(chunkBy(nestedPlain, 3)).out, nestedPlain);
});

test("坏掉但不是工具调用的花括号文本放行（不误杀用户可见内容）", () => {
  const prose = '写法像这样 {a: 1, } 就行';
  assert.equal(finalizeAssistantVisibleOutput(prose, { site: "test" }).text, prose);
  assert.equal(streamThrough(chunkBy(prose, 2)).out, prose);
  assert.equal(detectToolProtocolResidue(prose), false);
});

test("截断的工具调用残块（流末未闭合）被丢弃并记违规", () => {
  const truncated = '我先查一下 {"type":"function","name":"web_search","parameters":{"q":"天气';
  const finalized = finalizeAssistantVisibleOutput(truncated, {
    site: "test",
    knownToolNames: ["web_search"],
  });
  assert.equal(finalized.text, "我先查一下");
  assert.ok(finalized.violations.length >= 1);
  const streamed = streamThrough(chunkBy(truncated, 5));
  assert.ok(!streamed.out.includes("web_search"), `流式漏出：${streamed.out}`);
  assert.ok(streamed.violations.length >= 1);
});

test("前置语 + 坏 JSON：只保留前置正文，坏 JSON 整块隔离", () => {
  const raw = `我帮你查一下。\n${INCIDENT_BAD_JSON}\n稍等。`;
  const finalized = finalizeAssistantVisibleOutput(raw, {
    site: "test",
    knownToolNames: ["web_search"],
  });
  assert.ok(!finalized.text.includes("web_search"));
  assert.ok(!finalized.text.includes("function"));
  assert.ok(finalized.text.includes("我帮你查一下。"));
  assert.ok(finalized.violations.length >= 1);
});

test("弱模型 lite 档：探针实测 false → 温度压到 0.4 且标记 lite（强模型/未实测保持原样）", () => {
  class ProbeProvider extends UserByokProvider {
    public extra(opts: Parameters<UserByokProvider["resolveEffectiveStreamOpts"]>[0]) {
      return this.buildExtraBody(opts ?? {}, this.modelName());
    }
    public modelName(): string {
      return "weak-free-model";
    }
  }
  const base = { baseUrl: "https://api.example.com/v1", apiKey: "sk-test-0123456789", model: "weak-free-model" };
  const weak = new ProbeProvider({ ...base, supportsNativeTools: false });
  assert.equal(weak.liteToolProfile(), true);
  const weakExtra = weak.extra({ chatSamplingBoost: true } as never);
  assert.equal(weakExtra?.temperature, 0.4);

  const strong = new ProbeProvider({ ...base, supportsNativeTools: true });
  assert.equal(strong.liteToolProfile(), false);
  const strongExtra = strong.extra({ chatSamplingBoost: true } as never);
  assert.equal(strongExtra?.temperature, 0.85);

  const unknown = new ProbeProvider({ ...base });
  assert.equal(unknown.liteToolProfile(), false);
  // 能力位只进不退：后续测出 false 可生效，null 不覆盖已有结论
  unknown.setNativeToolsCapability(false);
  unknown.setNativeToolsCapability(null);
  assert.equal(unknown.liteToolProfile(), true);
});