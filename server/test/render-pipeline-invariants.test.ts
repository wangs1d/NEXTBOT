/**
 * 统一渲染端不变量门（2026-12-30 事故根修后续）：
 *
 * 线上曾出现 `## 标题\n- 项1。- 项2。## 下一节` 的结构塌缩：净化函数按句读切句后
 * 只保留 `trim()` 非空片段，把独立成段的换行符丢掉了。修复单点不够——从模型
 * delta 到客户端正文要经过「流式净化 → 分泡分段 → 标记 guard → 渲染出口」多道
 * 纯文本处理，任何一道新增/改动都可能再次吞换行、压空行、动代码块。
 *
 * 这里用真实 Markdown 语料做逐字节金样（golden）：
 *   1. 无协议标记的正常正文通过每条链路，必须逐字节不变（含 chunk 任意切分）；
 *   2. 含卡片块的正文在卡片归一化后，围栏代码块内的空行/行尾空格不得被改写；
 *   3. 渲染信封往返必须可逆。
 */

import test from "node:test";
import assert from "node:assert/strict";

import { createStreamTextPurifier, stripDsmlToolCallMarkup } from "../src/external-model/stream-chat-helpers.js";
import { createStreamMarkerGuard } from "../src/utils/stream-marker-guard.js";
import { StreamSegmenter } from "../src/agent/stream-segmenter.js";
import { extractNextUpSuggestions } from "../src/services/reply-envelope.js";
import {
  sanitizeModelCardBlocks,
  stripMediaCardMarker,
  ToolResultProcessor,
} from "../src/services/tool-result-processor.js";
import { decodeLegacyText, projectToText } from "../src/render/protocol.js";
import { stripRenderDeclarations } from "../src/utils/render-declaration.js";
import { stripContentSummaryBlock } from "../src/services/content-summary-service.js";
import { stripDisplayProtocol } from "../src/utils/stream-marker-guard.js";
import { stripInternalFrames } from "../src/external-model/internal-frames.js";

/** 真实线上形态：句号后紧跟换行、标题/列表/表格/代码/引用/链接/LaTeX 全都有。 */
const MARKDOWN_GOLDEN = [
  "我先说结论：这几部都值得等。",
  "",
  "## 正在播",
  "- **《美顺与长生》**：12月28日开播。",
  "- 热度不小，口碑也稳。",
  "",
  "## 接下来要播",
  "| 剧名 | 时间 | 平台 |",
  "| --- | --- | --- |",
  "| 《主角》 | 5月 | 央视 |",
  "| 《安康》 | 待定 | 网络 |",
  "",
  "> 引用里也要保留换行。",
  "> 第二行引用。",
  "",
  "```ts",
  "const rows = [",
  "  1,",
  "",
  "",
  "  2,   ",
  "];",
  "```",
  "",
  "参考 [链接](https://example.com/a?x=1&y=2) 和 `inline | code`，公式：\\(a^2+b^2=c^2\\)。",
  "",
  "\\[",
  "\\sum_{i=1}^{n} i = \\frac{n(n+1)}{2}",
  "\\]",
  "",
  "最后一句。",
].join("\n");

const CARD_JSON =
  '{"cardType":"weather","title":"天气","items":[{"type":"text","text":"晴"}]}';

function feedPurifierInChunks(text: string, size: number): string {
  const feed = createStreamTextPurifier();
  let out = "";
  for (let i = 0; i < text.length; i += size) out += feed(text.slice(i, i + size));
  out += feed.flush();
  return out;
}

function feedGuardInChunks(text: string, size: number): string {
  const guard = createStreamMarkerGuard();
  let out = "";
  for (let i = 0; i < text.length; i += size) out += guard.feed(text.slice(i, i + size));
  out += guard.flush();
  return out;
}

const CHUNK_SIZES = [1, 2, 3, 7, 19, 1000];

test("金样：可见正文净化器对 Markdown 逐字节无损（任意 chunk 切分）", () => {
  for (const size of CHUNK_SIZES) {
    assert.equal(
      feedPurifierInChunks(MARKDOWN_GOLDEN, size),
      MARKDOWN_GOLDEN,
      `chunk=${size}：createStreamTextPurifier 改动了正常 Markdown`,
    );
  }
});

test("金样：流式标记 guard 对 Markdown 逐字节无损（任意 chunk 切分）", () => {
  for (const size of CHUNK_SIZES) {
    assert.equal(
      feedGuardInChunks(MARKDOWN_GOLDEN, size),
      MARKDOWN_GOLDEN,
      `chunk=${size}：createStreamMarkerGuard 改动了正常 Markdown`,
    );
  }
});

test("金样：分泡模式 StreamSegmenter 无分隔符时输出与原文逐字节一致", async () => {
  for (const size of [1, 5, 37, 1000]) {
    const chunks: string[] = [];
    const seg = new StreamSegmenter(
      (segment) => {
        chunks.push(segment);
      },
      {
        bubbleMode: true,
        bubbleGapMinMs: 0,
        bubbleGapMaxMs: 0,
        bubbleGapPerCharMs: 0,
      },
    );
    for (let i = 0; i < MARKDOWN_GOLDEN.length; i += size) {
      seg.feed(MARKDOWN_GOLDEN.slice(i, i + size));
      // 逐 chunk 等待链上处理，模拟真实异步 emit 与后续 feed 交错
      await seg.awaitPending();
    }
    await seg.flushFinal();
    assert.equal(
      chunks.join(""),
      MARKDOWN_GOLDEN,
      `chunk=${size}：StreamSegmenter 改动了正常 Markdown`,
    );
  }
});

test("金样：NEXT_UP 提取在无建议块时零接触（不压空行/不 trim 代码块）", () => {
  const res = extractNextUpSuggestions(MARKDOWN_GOLDEN);
  assert.deepEqual(res.followups, []);
  assert.equal(res.text, MARKDOWN_GOLDEN, "无 NEXT_UP 标记时正文必须逐字节不变");
});

test("金样：卡片块归一化不破坏同条回复里的围栏代码块", () => {
  const input = [
    "## 代码",
    "",
    "```ts",
    "const a = 1;",
    "",
    "",
    "const b = 2;   ",
    "```",
    "",
    "[AGENT_RESULT_CARD_START]",
    CARD_JSON,
    "[AGENT_RESULT_CARD_END]",
    "",
    "尾句。",
  ].join("\n");
  const out = sanitizeModelCardBlocks(input);
  assert.ok(
    out.includes("```ts\nconst a = 1;\n\n\nconst b = 2;   \n```"),
    `代码块内容被改写：${JSON.stringify(out)}`,
  );
});

test("金样：渲染出口 bubble 通道（processAssistantText）不改写正常 Markdown", () => {
  const processor = new ToolResultProcessor();
  const out = processor.processAssistantText(MARKDOWN_GOLDEN, {
    textLane: "bubble",
  });
  assert.equal(out, MARKDOWN_GOLDEN, "processAssistantText bubble 通道改写了正常正文");
});

test("金样：渲染信封对包含代码空行的 Markdown 可逆", () => {
  const blocks = decodeLegacyText(MARKDOWN_GOLDEN);
  assert.equal(projectToText(blocks), MARKDOWN_GOLDEN);
  assert.equal(projectToText(decodeLegacyText(`[RENDER_AS:structured]\n${MARKDOWN_GOLDEN}`)), `[RENDER_AS:structured]\n${MARKDOWN_GOLDEN}`);
});

const CODE_WITH_BLANK_LINES = [
  "## 代码示例",
  "",
  "```js",
  "function render() {",
  "  const a = 1;",
  "",
  "",
  "  return a;   ",
  "}",
  "```",
  "",
  "结束。",
].join("\n");

test("金样：正文出现 render/DSML 等词但无协议标记时，出口清洗器零接触", () => {
  const dsmlSample = CODE_WITH_BLANK_LINES.replace("function render()", "function dsmlCall()");
  const toolCallSample = CODE_WITH_BLANK_LINES.replace("function render()", "function tool_call()");
  assert.equal(stripRenderDeclarations(CODE_WITH_BLANK_LINES), CODE_WITH_BLANK_LINES);
  assert.equal(stripMediaCardMarker(CODE_WITH_BLANK_LINES), CODE_WITH_BLANK_LINES);
  assert.equal(stripContentSummaryBlock(CODE_WITH_BLANK_LINES), CODE_WITH_BLANK_LINES);
  assert.equal(stripDisplayProtocol(CODE_WITH_BLANK_LINES), CODE_WITH_BLANK_LINES);
  assert.equal(
    stripDsmlToolCallMarkup(dsmlSample),
    dsmlSample,
    "含 dsml 字样的正常代码被 DSML 清洗器改写",
  );
  assert.equal(
    stripDsmlToolCallMarkup(toolCallSample),
    toolCallSample,
    "含 tool_call 字样的正常代码被 DSML 清洗器改写",
  );
});

test("金样：NEXT_UP 块剥离后仍保留同条正文里的代码块空行", () => {
  const input = `${CODE_WITH_BLANK_LINES}\n[NEXT_UP_START]\n下一步\n[NEXT_UP_END]`;
  const { text, followups } = extractNextUpSuggestions(input);
  assert.deepEqual(followups, ["下一步"]);
  assert.ok(
    text.includes("```js\nfunction render() {\n  const a = 1;\n\n\n  return a;   \n}\n```"),
    `代码块被改写：${JSON.stringify(text)}`,
  );
});

test("金样：剥离真实协议标记后，代码块内空行与行尾空格仍保留", () => {
  const withDecl = `[RENDER_HINT:chat]\n${CODE_WITH_BLANK_LINES}`;
  const out = stripRenderDeclarations(withDecl);
  assert.equal(out, CODE_WITH_BLANK_LINES);
});

test("流式：纯空白 chunk 不得被内部帧清洗吞掉，完整文本口径仍归一为空串", () => {
  assert.equal(stripInternalFrames("   \n\n "), "");
  for (const chunk of ["\n", "  ", "\n  ", "   \n"]) {
    assert.equal(
      stripInternalFrames(chunk, { preserveWhitespaceOnly: true }),
      chunk,
      `流式纯空白 chunk 被吞：${JSON.stringify(chunk)}`,
    );
  }
});
