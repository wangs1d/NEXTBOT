/**
 * A2（2026-12-14 重复根治）契约测试：done 帧只保留一种正文形态。
 *
 * 背景：done 帧长期同时携带两套正文——`bubbles`（分泡）与
 * `renderEnvelope.blocks` 的顶层 text 块（v2 客户端按块渲染）。多泡轮客户端会
 * 剥 text 块去重，但单泡轮保留完整序列，于是同一段正文被画两遍（用户实测
 * 「分泡的和整合的一起发出来」）。
 *
 * 出口契约：
 *   - 泡文本完整覆盖最终正文 → wire 上信封 text 块正文清空，正文只由泡承载；
 *   - 顶层 `finalText` / legacy `blocks` 原样保留（老客户端、通知、语音、WAL 读它）；
 *   - 泡不覆盖正文（泡是子集 / 纯卡轮）→ 不清空，宁可留冗余也不能让正文消失；
 *   - 单条轮（无 bubbles）→ 信封正文完整保留。
 */
import assert from "node:assert/strict";
import test from "node:test";

const { buildDoneFrame } = await import("../src/agent/assistant-turn-publisher.js");
const { buildRenderEnvelope } = await import("../src/render/protocol.js");
const { buildReplyBlocks } = await import("../src/services/reply-envelope.js");

type WireBlock = { type: string; text?: string };
type DonePayload = {
  finalText?: string;
  bubbles?: Array<{ id: string; text: string }>;
  renderEnvelope?: { blocks?: WireBlock[] };
  blocks?: WireBlock[];
};

function donePayloadOf(input: {
  finalText: string;
  bubbles?: Array<{ id: string; text: string }>;
  pushedCards?: Array<Record<string, unknown>>;
}): DonePayload {
  // 按真实链路构造：legacy blocks 由 buildReplyBlocks 算出（chat-user-message:2505）。
  const envelope = buildRenderEnvelope({
    finalText: input.finalText,
    legacyBlocks: buildReplyBlocks(input.finalText),
    ...(input.pushedCards ? { pushedCards: input.pushedCards } : {}),
  });
  const raw = buildDoneFrame({
    sessionId: "s1",
    traceId: "t1",
    envelope,
    messageId: "m1",
    ...(input.bubbles ? { bubbles: input.bubbles } : {}),
  });
  return (JSON.parse(raw) as { payload: DonePayload }).payload;
}

test("A2：泡文本完整覆盖正文 → wire 上 text 块移除，正文只由泡承载", () => {
  const body = "杭州三日：第一天西湖断桥，第二天灵隐寺，第三天西溪湿地。";
  const payload = donePayloadOf({ finalText: body, bubbles: [{ id: "b1", text: body }] });

  assert.equal(payload.finalText, body, "顶层 finalText 必须原样（老客户端/通知/语音/WAL 都读它）");

  const blocks = payload.renderEnvelope?.blocks ?? [];
  assert.equal(blocks.length, 0, "纯文本分泡轮：wire 上没有可渲染块，客户端回退顶层 finalText");
  assert.ok(
    blocks.every((b) => b.type !== "text"),
    // 关键：渲染层「序列里有 text 块 → 正文只按块渲染」，留空 text 块会让正文变空白
    "不能留下 text 块（哪怕 text 为空）",
  );
  assert.equal(payload.bubbles?.length, 1);
  // 纯文本轮 buildReplyBlocks 本来就返回 null（legacy 通道的兜底是顶层
  // finalText，上面已断言原样保留）；这里确认 legacy blocks 不会被清空成
  // 「有块但没字」的坏形态。
  if (payload.blocks) {
    assert.ok(
      payload.blocks.some((b) => b.type === "text" && (b.text ?? "").length > 0),
      "legacy blocks 若下发，必须保留正文：老客户端不认 bubbles，只能靠它",
    );
  }
});

test("A2：带卡的分泡轮只移除 text 块，卡片块必须保留", () => {
  const body = "行程已排好，看下面的行程卡。";
  const payload = donePayloadOf({
    finalText: body,
    bubbles: [{ id: "b1", text: body }],
    pushedCards: [{ cardType: "travel_plan", planId: "p1" }],
  });
  const blocks = payload.renderEnvelope?.blocks ?? [];
  assert.equal(
    blocks.filter((b) => b.type === "text").length,
    0,
    "正文由泡承载，信封里不留 text 块",
  );
  assert.equal(
    blocks.filter((b) => b.type === "card").length,
    1,
    "卡不能被正文收口一起吞掉（用户投诉过的「卡被吞」回归）",
  );
});

test("A2：泡不覆盖正文（泡是子集）→ 不清空，正文不能丢", () => {
  const body = "西溪湿地东区闭园改造，已按你的三天行程改到第三天上午。";
  const payload = donePayloadOf({ finalText: body, bubbles: [{ id: "b1", text: "好的" }] });

  const textBlocks = (payload.renderEnvelope?.blocks ?? []).filter((b) => b.type === "text");
  assert.ok(
    textBlocks.some((b) => (b.text ?? "").length > 0),
    "泡没承载正文时必须保留信封正文，否则用户看到空白回复",
  );
});

test("A2：单条轮（无 bubbles）→ 信封正文完整保留", () => {
  const body = "明天杭州有雨，带把伞。";
  const payload = donePayloadOf({ finalText: body });

  assert.equal(payload.bubbles, undefined);
  const textBlocks = (payload.renderEnvelope?.blocks ?? []).filter((b) => b.type === "text");
  assert.ok(textBlocks.some((b) => b.text === body), "单条轮的正文只能走信封");
});

test("空轮（2026-12-25 根因回归）：空正文无结构（语音投递轮）done 帧不带空 text 块、不带空信封", () => {
  const payload = donePayloadOf({ finalText: "" });
  assert.equal(payload.renderEnvelope, undefined, "没有任何可渲染块时 done 帧不上 wire 空信封");
  const raw = buildDoneFrame({
    sessionId: "s1",
    traceId: "t1",
    envelope: buildRenderEnvelope({ finalText: "" }),
    messageId: "assistant-t1",
  });
  const parsed = JSON.parse(raw) as { payload: { renderEnvelope?: unknown; blocks?: unknown; finalText?: string } };
  assert.equal(parsed.payload.renderEnvelope, undefined);
  assert.equal(parsed.payload.blocks, undefined, "legacy blocks 也不得凭空出现一个空 text 块");
  assert.equal(parsed.payload.finalText, "");
});
