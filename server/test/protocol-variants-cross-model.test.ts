import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalizeRenderDeclarations,
  extractLeadingRenderHint,
  partialRenderDeclarationTail,
  stripRenderDeclarations,
  stripRenderDeclarationsInline,
} from "../src/utils/render-declaration.js";
import {
  BUBBLE_SPLIT_LINE_RE,
  parseDeliveryEvents,
  stripBubbleSplitMarkers,
} from "../src/agent/delivery-form.js";
import { StreamSegmenter, type StreamSegmentEmitMeta } from "../src/agent/stream-segmenter.js";
import { createStreamMarkerGuard, stripDisplayProtocol } from "../src/utils/stream-marker-guard.js";
import { canonicalizeDisplayMarkers, isDisplayProtocolMarkerName } from "../src/utils/protocol-markers.js";
import { extractNextUpSuggestions } from "../src/services/reply-envelope.js";
import { getToolResultProcessor, promoteBareCardJson } from "../src/services/tool-result-processor.js";
import {
  consumeNormalizedStream,
  createStreamJsonToolCallSanitizer,
  detectToolProtocolResidue,
  extractAllTextualToolCalls,
  extractJsonToolCalls,
  sanitizeAssistantVisibleText,
  stripDsmlToolCallMarkup,
} from "../src/external-model/stream-chat-helpers.js";

/* ── 跨模型协议变体：模型 BYOK 接入后写法千奇百怪，服务端必须全口径兜住 ── */

test("展示标记归一：全角/小写/隔写变体统一成规范形", () => {
  assert.equal(canonicalizeDisplayMarkers("【agent_result_card_start】"), "[AGENT_RESULT_CARD_START]");
  assert.equal(canonicalizeDisplayMarkers("【next_up_end】"), "[NEXT_UP_END]");
  assert.equal(canonicalizeDisplayMarkers("[nextup_start]"), "[NEXT_UP_START]");
  assert.equal(canonicalizeDisplayMarkers("[DATA-BRIEF-END]"), "[DATA_BRIEF_END]");
  // 普通正文不动
  assert.equal(canonicalizeDisplayMarkers("[warning] 注意安全"), "[warning] 注意安全");
  assert.equal(isDisplayProtocolMarkerName("AGENT_RESULT_CARD_START"), true);
  assert.equal(isDisplayProtocolMarkerName("search_web"), false);
  assert.equal(isDisplayProtocolMarkerName("NEXT_UP_END"), true);
});

test("RENDER 声明变体：全角/小写/连字符/markdown 包裹/围栏都能识别与剥离", () => {
  const variants = [
    "[RENDER_HINT:chat]",
    "【RENDER_HINT：chat】",
    "[render_hint:chat]",
    "[RENDER-HINT: chat]",
    "**[RENDER_HINT:chat]**",
    "`[RENDER_HINT:chat]`",
    "```\n[RENDER_HINT:chat]\n```",
  ];
  for (const v of variants) {
    assert.equal(stripRenderDeclarations(`${v}\n你好`), "你好", `变体未剥离：${v}`);
    assert.equal(stripDisplayProtocol(`${v}\n你好`), "你好", `出口未剥离：${v}`);
  }
  const g = createStreamMarkerGuard();
  for (const v of variants) {
    const out = g.feed(`${v}\n你好`) + g.flush();
    assert.ok(!/RENDER_HINT/i.test(out), `流式泄漏：${v} → ${out}`);
    assert.ok(out.includes("你好"), `正文被误删：${v} → ${out}`);
  }
  assert.equal(extractLeadingRenderHint("【render_hint：structured】\n正文").rawHint, "structured");
  assert.equal(canonicalizeRenderDeclarations("【RENDER_HINT：Chat】"), "[RENDER_HINT:chat]");
  assert.equal(stripRenderDeclarationsInline("正文[RENDER_HINT]:brief 继续"), "正文 继续");
  assert.equal(partialRenderDeclarationTail("【RENDER_HINT：ch"), "【RENDER_HINT：ch");
});

test("分泡分隔符变体：行级识别 + 定稿剥离 + 流式不泄", () => {
  for (const line of ["<<<SPLIT>>>", "<<< SPLIT >>>", "<<<split>>>", "＜＜＜SPLIT＞＞＞", "`<<<SPLIT>>>`", "**<<<SPLIT>>>**"]) {
    assert.equal(BUBBLE_SPLIT_LINE_RE.test(line), true, `未识别：${line}`);
    assert.equal(stripBubbleSplitMarkers(`第一句。\n${line}\n第二句。`), "第一句。\n第二句。");
  }
  const g = createStreamMarkerGuard();
  const out = g.feed("第一句。\n<<< SPLIT >>>\n第二句。") + g.flush();
  assert.ok(!/SPLIT/i.test(out), `分隔符泄漏：${out}`);
});

test("分段器：变体分隔符也能正确切成两个气泡", async () => {
  const out: Array<{ text: string; bubble?: "new" | "continue" }> = [];
  const seg = new StreamSegmenter(
    (text, _phase, meta?: StreamSegmentEmitMeta) => {
      out.push({ text, bubble: meta?.bubble });
    },
    {
      bubbleMode: true,
      pauseMs: 0,
      minSegmentChars: 0,
      interimReplyGapMs: 0,
      segmentationEnabled: true,
      holdFirstSentence: false,
      bubbleGapMinMs: 0,
      bubbleGapMaxMs: 0,
      bubbleGapPerCharMs: 0,
    },
  );
  const raw = "第一句。\n<<< SPLIT >>>\n第二句。";
  for (let i = 0; i < raw.length; i += 2) seg.feed(raw.slice(i, i + 2));
  await seg.flushFinal();
  const bubbles: string[] = [];
  for (const e of out) {
    if (e.bubble === "new" || bubbles.length === 0) bubbles.push(e.text);
    else bubbles[bubbles.length - 1] += e.text;
  }
  assert.deepEqual(bubbles, ["第一句。", "第二句。"]);
});

test("卡片标记变体：流式整块扣下（含全角/小写/行内），定稿解析为规范块", () => {
  const json = '{"cardType":"steps","title":"步骤","items":[{"type":"num","text":"a"}]}';
  for (const [s, e] of [["[AGENT_RESULT_CARD_START]", "[AGENT_RESULT_CARD_END]"], ["【AGENT_RESULT_CARD_START】", "【agent_result_card_end】"], ["[agent_result_card_start]", "[AGENT_RESULT_CARD_END]"]]) {
    const g = createStreamMarkerGuard();
    const out = g.feed(`看这里\n${s}\n${json}\n${e}\n结束`) + g.flush();
    assert.ok(!out.includes("cardType"), `流式 JSON 泄漏（${s}）：${out}`);
    assert.ok(out.includes("看这里") && out.includes("结束"), `正文被误吞：${out}`);
    assert.equal(stripDisplayProtocol(`看这里\n${s}\n${json}\n${e}\n结束`), "看这里\n\n结束");
  }
  // 行内卡片块（同行 START…END）
  const g2 = createStreamMarkerGuard();
  const inline = g2.feed(`前文[AGENT_RESULT_CARD_START]${json}[AGENT_RESULT_CARD_END]后文`) + g2.flush();
  assert.ok(!inline.includes("cardType") && inline.includes("前文") && inline.includes("后文"), inline);
});

test("裸卡片 JSON 在流式阶段也不外泄（跨 chunk/多行）", () => {
  const json = '{"cardType":"steps","title":"步骤","items":[{"type":"num","text":"a"}]}';
  const raw = `看这里\n${json}\n结束`;
  const g = createStreamMarkerGuard();
  let out = "";
  for (let i = 0; i < raw.length; i += 5) out += g.feed(raw.slice(i, i + 5));
  out += g.flush();
  assert.ok(!out.includes("cardType"), `裸卡片 JSON 流式泄漏：${out}`);
  assert.ok(out.includes("看这里") && out.includes("结束"), out);

  const multi = JSON.stringify(
    { cardType: "steps", title: "步骤", items: [{ type: "num", text: "a" }] },
    null,
    2,
  );
  const g2 = createStreamMarkerGuard();
  let out2 = "";
  for (let i = 0; i < multi.length; i += 3) out2 += g2.feed(multi.slice(i, i + 3));
  out2 += g2.flush();
  assert.equal(out2.includes("cardType"), false, `多行裸卡片 JSON 泄漏：${out2}`);
});

test("流式正常 JSON 不被误扣：普通对象原样放行", () => {
  const g = createStreamMarkerGuard();
  const raw = '结果是 {"city":"北京","temp":3} 完毕';
  let out = "";
  for (let i = 0; i < raw.length; i += 2) out += g.feed(raw.slice(i, i + 2));
  out += g.flush();
  assert.equal(out, raw);
});

test("卡片块不再被方括号工具解析器误判为工具调用", () => {
  const json = '{"cardType":"steps","title":"步骤","items":[{"type":"num","text":"a"}]}';
  const text = `看这里\n[AGENT_RESULT_CARD_START]\n${json}\n[AGENT_RESULT_CARD_END]\n结束`;
  // 可见文本净化不能把卡片块和其后的正文吞掉
  const visible = sanitizeAssistantVisibleText(text);
  assert.ok(visible.includes("[AGENT_RESULT_CARD_START]"), visible);
  assert.ok(visible.includes("结束"), `卡片后的正文被吞：${visible}`);
  // 提取不到伪工具调用，也不报警告
  assert.equal(extractAllTextualToolCalls(text).length, 0);
  assert.equal(detectToolProtocolResidue(text), false);
});

test("裸卡片 JSON（漏写标记/围栏包裹）升格为规范卡片块，不 naked 透出", () => {
  const json = '{"cardType":"steps","title":"步骤","items":[{"type":"num","text":"a"}]}';
  const promoted = promoteBareCardJson(`看这里\n\`\`\`json\n${json}\n\`\`\`\n结束`);
  assert.ok(promoted && promoted.includes("[AGENT_RESULT_CARD_START]"), String(promoted));
  assert.ok(!promoted.includes("```"), String(promoted));
  const processed = getToolResultProcessor().processAssistantText(
    `看这里\n\`\`\`json\n${json}\n\`\`\`\n结束`,
    { userText: "帮我做步骤" },
  );
  // 已升格为规范卡片块（下游会转成卡片渲染），不再是裸 JSON / 代码围栏
  assert.ok(processed.includes("[AGENT_RESULT_CARD_START]"), `未升格：${processed}`);
  assert.ok(!processed.includes("```"), `空围栏残留：${processed}`);
});

test("NEXT_UP 变体与裸 JSON 建议：不泄漏、能取出 followups", () => {
  for (const token of ["[NEXT_UP_START]", "【next_up_start】", "[nextup_start]"]) {
    const end = token.replace(/START/i, "END");
    const res = extractNextUpSuggestions(`好的。\n${token}\n帮我设个提醒\n${end}`);
    assert.equal(res.text, "好的。");
    assert.deepEqual(res.followups, ["帮我设个提醒"]);
  }
  const json = extractNextUpSuggestions('好的。\n{"next_up":["帮我设个提醒","明天天气"]}');
  assert.equal(json.text, "好的。");
  assert.deepEqual(json.followups, ["帮我设个提醒", "明天天气"]);
});

test("JSON 文本形态工具调用：提取、剥离、流式拦截（跨模型不支持 function calling 的退路）", () => {
  const cases: Array<[string, string]> = [
    ['我查一下。\n{"tool_calls":[{"name":"search_web","arguments":{"query":"天气"}}]}', "search_web"],
    ['我查一下。\n{"name":"search_web","arguments":{"query":"天气"}}', "search_web"],
    ['我查一下。\n{"type":"function","function":{"name":"search_web","arguments":"{\\"query\\":\\"天气\\"}"}}', "search_web"],
  ];
  for (const [text, tool] of cases) {
    const calls = extractJsonToolCalls(text);
    assert.equal(calls.length, 1, text);
    assert.equal(calls[0]?.name, tool);
    const visible = sanitizeAssistantVisibleText(text);
    assert.equal(visible, "我查一下。");
  }
  // 普通 JSON 讲解不被误判
  assert.equal(extractJsonToolCalls('示例：{"name":"张三","age":18}').length, 0);
  assert.equal(
    stripDsmlToolCallMarkup('示例：{"name":"张三","age":18}'),
    '示例：{"name":"张三","age":18}',
  );
  // 流式：分多个 chunk 到达的工具调用 JSON 被整块扣住
  const s = createStreamJsonToolCallSanitizer({ knownToolNames: ["search_web"] });
  const chunks = ["我查", '一下。{"tool_', 'calls":[{"name":"search_web",', '"arguments":{"query":"天气"}}]}'];
  let out = "";
  for (const c of chunks) out += s.feed(c);
  out += s.flush();
  assert.equal(out, "我查一下。");
  // 普通 JSON 流式原样放行
  const s2 = createStreamJsonToolCallSanitizer({ knownToolNames: ["search_web"] });
  const plain = '数据是 {"city":"北京","temp":3} 完毕';
  let out2 = "";
  for (const ch of plain) out2 += s2.feed(ch);
  out2 += s2.flush();
  assert.equal(out2, plain);
});

test("consumeNormalizedStream：工具调用残留 JSON 在流式阶段即被扣住", async () => {
  async function* source() {
    const text = '稍等。\n{"tool_calls":[{"name":"search_web","arguments":{"query":"天气"}}]}';
    for (let i = 0; i < text.length; i += 7) {
      yield { content: text.slice(i, i + 7) };
    }
  }
  const deltas: string[] = [];
  const result = await consumeNormalizedStream(source(), {
    onContentDelta: (d) => deltas.push(d),
    knownToolNames: ["search_web"],
  });
  assert.equal(deltas.join(""), "稍等。\n");
  assert.equal(result.toolCalls[0]?.name, "search_web");
  assert.equal(result.finishReason, "tool_calls");
});

test("parseDeliveryEvents：混排变体声明 + 卡片块能解析出完整 JSON", () => {
  const json = '{"cardType":"steps","title":"步骤","items":[{"type":"num","text":"a"}]}';
  const raw = `【render_hint：chat】\n前言\n[AGENT_RESULT_CARD_START]\n${json}\n[AGENT_RESULT_CARD_END]\n**${"[RENDER_HINT:chat]"}**\n结尾`;
  const { events } = parseDeliveryEvents(raw);
  const text = events.filter((e) => e.kind === "text").map((e) => (e as { text: string }).text).join("");
  assert.ok(!/render_hint/i.test(text), text);
  assert.ok(text.includes("前言") && text.includes("结尾"), text);
});