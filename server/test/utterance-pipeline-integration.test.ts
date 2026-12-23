/**
 * 发言模型链路集成测试（2026-10-09 重复回复根源修复）。
 *
 * 用**真实模块**按 WS handler 的装配顺序跑一遍轮次：
 *   StreamSegmenter（分段）→ UtteranceAssembler（发言结算）
 * 分泡 id 与 done 对账由 BubbleTracker 在出口一次性生成，见 bubble-tracker.test.ts。
 * 覆盖三类轮次，断言用户可见的发言条目数与塌缩裁决：
 *   1. 记账轮（事故形态）：前导话 + 结论 → 塌缩为一条
 *   2. 检索轮：前导话 + 结论 → 同一条发言的两个分段（保留节奏，不丢内容）
 *   3. 单波直答：只有一个分段
 */
import test from "node:test";
import assert from "node:assert/strict";

import { StreamSegmenter } from "../src/agent/stream-segmenter.js";
import { UtteranceAssembler } from "../src/agent/utterance-assembler.js";

interface EmittedSegment {
  text: string;
}

/** 按 handler 的接线方式跑一轮：分段器出站 → 发言记账。 */
function buildTurn(trace: string) {
  const utterance = new UtteranceAssembler({ utteranceId: trace });
  const emitted: EmittedSegment[] = [];
  // 停顿档位清零：只验证身份与结算，不睡真实节奏。
  // bubbleMode: true 与 handler 同款（统一管道：所有轮次恒气泡分段）。
  const segmenter = new StreamSegmenter(
    (segment) => {
      utterance.noteEmitted(segment);
      emitted.push({ text: segment });
    },
    {
      pauseMs: 0,
      bubbleGapMinMs: 0,
      bubbleGapMaxMs: 0,
      interimReplyGapMs: 0,
      bubbleMode: true,
    },
  );

  // 形态契约：本组用例模拟闲聊轮，首次 feed 前注入显式 chat 声明。
  let declared = false;
  return {
    utterance,
    emitted,
    feed: (text: string) => {
      if (!declared) {
        declared = true;
        segmenter.feed("[RENDER_HINT:chat]\n");
      }
      segmenter.feed(text);
    },
    /** 与 handler 同款边界屏障：等已喂入内容出站后再打工具边界标记 */
    pending: () => segmenter.awaitPending(),
    flush: () => segmenter.flushFinal(),
  };
}

test("记账轮（王爷事故形态）：前导话 + 结论 → 塌缩为一条发言", async () => {
  const turn = buildTurn("turn-accident");

  // 分泡协议 v2：<<<SPLIT>>> 才是消息边界；前导话独立成条
  turn.feed("好的王爷，记下了。\n<<<SPLIT>>>\n");
  await turn.pending();
  turn.utterance.noteToolStart("profile.update");
  turn.utterance.noteToolExecuted("profile.update");
  turn.feed("好的王爷，已经记上啦。👍");
  await turn.flush();

  // 出站了两个分段
  assert.equal(turn.emitted.length, 2);
  // 但它们是**同一条发言**
  assert.equal(turn.utterance.utteranceId, "turn-accident");
  const settlement = turn.utterance.settle();
  assert.equal(settlement.bookkeepingOnly, true);
  assert.equal(settlement.collapse, true);
  assert.equal(settlement.collapseReason, "preamble_non_substantive_in_bookkeeping");
  assert.equal(settlement.kept.length, 1);
  assert.match(settlement.kept[0].text, /已经记上啦/);
});

test("检索轮：前导话 + 结论 → 同一条发言的两个分段（节奏与内容都保留）", async () => {
  const turn = buildTurn("turn-search");

  turn.feed("我帮您查一下。\n<<<SPLIT>>>\n");
  await turn.pending();
  turn.utterance.noteToolStart("search_web");
  turn.utterance.noteToolExecuted("search_web");
  turn.feed("今天兴义晴，25 度，风不大。");
  await turn.flush();

  const settlement = turn.utterance.settle();
  assert.equal(settlement.bookkeepingOnly, false);
  assert.equal(settlement.collapse, false);
  assert.equal(settlement.collapseReason, "none");
  // 两段都保留（客户端按同发言归组渲染为一条消息的多个泡）
  assert.equal(settlement.kept.length, settlement.segments.length);
});

test("单波直答：只有一个分段，不塌缩", async () => {
  const turn = buildTurn("turn-simple");

  turn.feed("在呢，你说。");
  await turn.flush();

  assert.equal(turn.emitted.length, 1);
  const settlement = turn.utterance.settle();
  assert.equal(settlement.collapse, false);
  assert.equal(settlement.segments.length, 1);
});

test("I1/I4 集成：一轮内所有分段共享同一个发言身份", async () => {
  const turn = buildTurn("turn-identity");

  turn.feed("好的，我看下。\n<<<SPLIT>>>\n");
  await turn.pending();
  turn.utterance.noteToolStart("search_web");
  turn.feed("第一条。\n<<<SPLIT>>>\n");
  turn.feed("第二条。");
  await turn.flush();

  assert.ok(turn.emitted.length >= 2);
  assert.equal(turn.utterance.utteranceId, "turn-identity");
});
