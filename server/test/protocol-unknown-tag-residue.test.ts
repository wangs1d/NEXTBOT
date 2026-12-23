import test from "node:test";
import assert from "node:assert/strict";

import { createStreamMarkerGuard, stripDisplayProtocol } from "../src/utils/stream-marker-guard.js";
import {
  couldBecomeProtocolTagTail,
  stripUnknownProtocolTags,
} from "../src/utils/protocol-markers.js";
import { sanitizeAssistantVisibleText } from "../src/external-model/stream-chat-helpers.js";
import { stripProtocolMarkersForDirectOut } from "../src/services/reply-envelope.js";
import {
  buildAssistantTurnFrames,
  buildChunkFrame,
  buildDoneFrame,
} from "../src/agent/assistant-turn-publisher.js";
import { buildRenderEnvelope } from "../src/render/protocol.js";

/**
 * 2026-12-22 线上 [REMEDY] 泄漏回归：
 * deepseek-flash 在定提醒轮自行输出 `[REMEDY] 定了，明天零点提醒你睡觉。`
 * ——它不在任何已知协议家族里，流式/终稿/记忆各层都必须按「形态」兜底剥掉。
 */

const LEAKED = "[REMEDY] 定了，明天零点提醒你睡觉。";

test("stripUnknownProtocolTags：行首自造标签被剥，正文逐字保留", () => {
  assert.equal(stripUnknownProtocolTags(LEAKED), "定了，明天零点提醒你睡觉。");
  assert.equal(stripUnknownProtocolTags("[REMINDER]: 已设好。"), "已设好。");
  assert.equal(stripUnknownProtocolTags("**[SCHEDULE_OK]** 搞定"), "搞定");
  assert.equal(stripUnknownProtocolTags("[remedy] 小写变体也剥"), "小写变体也剥");
  assert.equal(stripUnknownProtocolTags("第一行\n[REMEDY] 第二行"), "第一行\n第二行");
  // 记忆/摘要里带角色前缀的行内泄漏也要清掉（防止注回 prompt 继续被模仿）
  assert.ok(
    !stripUnknownProtocolTags("[23:08] 用户: 提醒我 | Agent: [REMEDY] 定了，明天零点提醒你睡觉。").includes("REMEDY"),
  );
  assert.equal(
    stripUnknownProtocolTags("- recent-context: assistant: [REMEDY] 定了，明天零点提醒你睡觉。").includes("REMEDY"),
    false,
  );
  // 括号内带冒号载荷 / 下划线数字协议词同样按形态清掉
  assert.equal(stripUnknownProtocolTags('[REMEDY: {"title":"睡觉"}] 定了。'), "定了。");
  assert.equal(stripUnknownProtocolTags("[REMIND_1] 定了。"), "定了。");
});

test("stripUnknownProtocolTags：正常正文方括号/链接/白名单标签不误杀", () => {
  for (const keep of [
    "[warning] 注意安全",
    "[FAQ] 常见问题",
    "[Weekend] 计划",
    "[1] 第一条",
    "[附录A] 资料",
    "[官网](https://example.com) 点这里",
    "参考 [UE5] 的说明",
    "[UE5] 很好用",
    "这个 [PBR] 材质不错",
    "[Note] 备注",
  ]) {
    assert.equal(stripUnknownProtocolTags(keep), keep, `误杀正常文本：${keep}`);
  }
});

test("stripDisplayProtocol：自造标签 + 已知展示标记一并清除", () => {
  assert.equal(stripDisplayProtocol("[RENDER_HINT:chat] [REMEDY] 定了，明天零点提醒你睡觉。"), "定了，明天零点提醒你睡觉。");
  assert.equal(
    stripDisplayProtocol("今天不错。\n[REMEDY]\n明天见。"),
    "今天不错。\n明天见。",
  );
});

test("流式 guard：逐字/碎片 chunk 下 [REMEDY] 不闪现在气泡，正文完整", () => {
  for (const chunkSize of [1, 2, 3, 5]) {
    const g = createStreamMarkerGuard();
    let out = "";
    for (let i = 0; i < LEAKED.length; i += chunkSize) {
      out += g.feed(LEAKED.slice(i, i + chunkSize));
    }
    out += g.flush();
    assert.ok(!/REMEDY/i.test(out), `chunkSize=${chunkSize} 泄漏标签：${out}`);
    assert.ok(out.includes("定了，明天零点提醒你睡觉。"), `chunkSize=${chunkSize} 正文丢失：${out}`);
  }
});

test("流式 guard：正文后换行再自造标签也不泄漏", () => {
  const g = createStreamMarkerGuard();
  const a = g.feed("今天天气不错。\n[REME");
  const b = g.feed("DY] 定了，明天零点提醒你睡觉。");
  const c = g.flush();
  const all = a + b + c;
  assert.ok(!/REMEDY/i.test(all), `泄漏标签：${all}`);
  assert.ok(all.includes("今天天气不错。"));
  assert.ok(all.includes("定了，明天零点提醒你睡觉。"));
});

test("流式 guard：未闭合自造标签尾部被识别为可扣留残段", () => {
  assert.equal(couldBecomeProtocolTagTail("[REME"), true);
  assert.equal(couldBecomeProtocolTagTail("前文\n[REMEDY"), true);
  assert.equal(couldBecomeProtocolTagTail("[附录"), false);
  assert.equal(couldBecomeProtocolTagTail("参考 [1]"), false);
});

test("统一 wire 出口：chunk/done/主动回合帧都不可能带自造协议标签", () => {
  const chunk = JSON.parse(
    buildChunkFrame({
      sessionId: "s1",
      messageId: "m1",
      blockId: "b1",
      index: 0,
      traceId: "t1",
      chunk: "[REMEDY] 定了，明天零点提醒你睡觉。",
      sequence: 1,
      phase: "stream",
    }),
  );
  assert.ok(!String(chunk.payload.chunk).includes("REMEDY"));
  assert.ok(String(chunk.payload.chunk).includes("定了"));

  const envelope = buildRenderEnvelope({ finalText: "[REMEDY] 定了，明天零点提醒你睡觉。" });
  const done = JSON.parse(
    buildDoneFrame({ sessionId: "s1", traceId: "t1", envelope, messageId: "m1" }),
  );
  assert.ok(!JSON.stringify(done).includes("REMEDY"));
  assert.ok(String(done.payload.finalText).includes("定了"));

  const proactive = buildAssistantTurnFrames({
    sessionId: "s1",
    traceId: "t2",
    finalText: "[RENDER_HINT:chat] [REMEDY] 定了，明天零点提醒你睡觉。",
    proactive: { deliveryId: "d1" },
  });
  assert.ok(!JSON.stringify(proactive.frames).includes("REMEDY"));
  assert.ok(!JSON.stringify(proactive.frames).includes("RENDER_HINT"));
  assert.ok(JSON.stringify(proactive.frames).includes("定了"));
});

test("终稿出口：sanitizeAssistantVisibleText / direct-out 都清掉 [REMEDY]", () => {
  assert.equal(sanitizeAssistantVisibleText(LEAKED), "定了，明天零点提醒你睡觉。");
  assert.equal(stripProtocolMarkersForDirectOut(LEAKED), "定了，明天零点提醒你睡觉。");
  assert.ok(!sanitizeAssistantVisibleText("[RENDER_HINT:chat] [REMEDY] 定了。").includes("REMEDY"));
  assert.ok(sanitizeAssistantVisibleText("[RENDER_HINT:chat] 正常正文").includes("[RENDER_HINT:chat]"));
});