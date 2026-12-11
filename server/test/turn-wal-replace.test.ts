/**
 * WAL 定稿回写（2026-10-24）：聊天记录回放要能看到行程卡。
 *
 * 病根：turn-finalizer 落 WAL 的是模型原文，行程卡与协议标记剥离发生在
 * WS 出口更晚一步。回放（/api/chat-data/history?full=1）因此既丢卡、又把
 * [RENDER_HINT]/[NEXT_UP_START] 当正文渲染。这里钉住「按 messageId 覆盖
 * assistantText、其余行/字段不动」的契约。
 */
import test from "node:test";
import assert from "node:assert/strict";

import { replaceAssistantTextInJsonl } from "../src/services/turn-wal-service.js";

const CARD_TEXT =
  '正文\n[AGENT_RESULT_CARD_START]\n{"cardType":"travel_itinerary"}\n[AGENT_RESULT_CARD_END]';

function line(overrides: Record<string, unknown>): string {
  return JSON.stringify({
    ts: "2026-10-24T05:00:00.000Z",
    actorId: "a@x.com",
    userText: "帮我规划三亚2天",
    assistantText: "模型原文",
    messageId: "msg-1",
    highSignal: true,
    ...overrides,
  });
}

test("命中 (actorId, messageId)：只换 assistantText，其余字段与行原样保留", () => {
  const other = line({ messageId: "msg-0", assistantText: "上一轮" });
  const raw = `${other}\n${line({})}\n`;
  const out = replaceAssistantTextInJsonl(raw, {
    actorId: "a@x.com",
    messageId: "msg-1",
    assistantText: CARD_TEXT,
  });
  assert.ok(out, "应命中有一次替换");
  const lines = (out ?? "").trimEnd().split("\n");
  assert.equal(lines.length, 2);
  assert.equal(lines[0], other, "无关行必须逐字保留");

  const replaced = JSON.parse(lines[1]);
  assert.equal(replaced.assistantText, CARD_TEXT);
  assert.equal(replaced.highSignal, true, "记忆侧字段不能被回写抹掉");
  assert.equal(replaced.userText, "帮我规划三亚2天");
});

test("同 messageId 但 actor 不同：不覆盖", () => {
  const raw = line({ actorId: "b@x.com" });
  assert.equal(
    replaceAssistantTextInJsonl(raw, {
      actorId: "a@x.com",
      messageId: "msg-1",
      assistantText: CARD_TEXT,
    }),
    null,
  );
});

test("未命中 / 空输入：返回 null（调用方跳过重写）", () => {
  assert.equal(
    replaceAssistantTextInJsonl(line({ messageId: "msg-9" }), {
      actorId: "a@x.com",
      messageId: "msg-1",
      assistantText: CARD_TEXT,
    }),
    null,
  );
  assert.equal(
    replaceAssistantTextInJsonl("", { actorId: "a@x.com", messageId: "msg-1", assistantText: CARD_TEXT }),
    null,
  );
});

test("半截行（进程被杀）不阻断其余行解析", () => {
  const raw = `{"actorId":"a@x.com","messageId":"msg-1","assistantText":"旧","userText":"x"\n${line({})}`;
  const out = replaceAssistantTextInJsonl(raw, {
    actorId: "a@x.com",
    messageId: "msg-1",
    assistantText: CARD_TEXT,
  });
  const lines = (out ?? "").trimEnd().split("\n");
  assert.equal(lines.length, 2);
  assert.ok(lines[0].startsWith('{"actorId":"a@x.com","messageId":"msg-1","assistantText":"旧"'));
  assert.equal(JSON.parse(lines[1]).assistantText, CARD_TEXT);
});

test("mediaCards 一并补写（2026-11-09）：无卡轮不添字段，有卡轮原样落行", () => {
  // 无卡：行里不得出现 mediaCards 字段
  const noCard = replaceAssistantTextInJsonl(raw0(), {
    actorId: "a@x.com",
    messageId: "msg-1",
    assistantText: CARD_TEXT,
  });
  assert.ok(noCard);
  assert.ok(!(JSON.parse((noCard ?? "").trimEnd().split("\n")[1]) as Record<string, unknown>).mediaCards);

  // 有卡：原样补写，供 /api/chat-data/history?full=1 透传
  const cards = [
    { type: "image", mediaUrl: "/agent/images/demo.png", thumbnailUrl: "/agent/images/demo.png" },
  ];
  const withCard = replaceAssistantTextInJsonl(raw0(), {
    actorId: "a@x.com",
    messageId: "msg-1",
    assistantText: CARD_TEXT,
    mediaCards: cards,
  });
  assert.ok(withCard);
  const replaced = JSON.parse((withCard ?? "").trimEnd().split("\n")[1]) as Record<string, unknown>;
  assert.deepEqual(replaced.mediaCards, cards);
  assert.equal(replaced.userText, "帮我规划三亚2天", "其余字段不能被回写抹掉");
});

function raw0(): string {
  return `${line({ messageId: "msg-0", assistantText: "上一轮" })}\n${line({})}\n`;
}

test("userImageUrls 一并补写（2026-11-18）：无图轮不添字段，有图轮原样落行", () => {
  const noImage = replaceAssistantTextInJsonl(raw0(), {
    actorId: "a@x.com",
    messageId: "msg-1",
    assistantText: CARD_TEXT,
  });
  assert.ok(noImage);
  assert.ok(
    !("userImageUrls" in (JSON.parse((noImage ?? "").trimEnd().split("\n")[1]) as Record<string, unknown>)),
  );

  const urls = [
    "/agent/images/a_x_com/1-a1b2c3d4.png",
    "/agent/images/a_x_com/2-e5f6a7b8.png",
  ];
  const withImages = replaceAssistantTextInJsonl(raw0(), {
    actorId: "a@x.com",
    messageId: "msg-1",
    assistantText: CARD_TEXT,
    userImageUrls: urls,
  });
  assert.ok(withImages);
  const replaced = JSON.parse((withImages ?? "").trimEnd().split("\n")[1]) as Record<string, unknown>;
  assert.deepEqual(replaced.userImageUrls, urls);
  assert.equal(replaced.userText, "帮我规划三亚2天", "其余字段不能被回写抹掉");
});

test("出口补写 summaryCard / pushedCards：随行落盘，历史可重建 side-channel 卡", () => {
  const raw = line({});
  const out = replaceAssistantTextInJsonl(raw, {
    actorId: "a@x.com",
    messageId: "msg-1",
    assistantText: "定稿",
    summaryCard: { title: "今日速览", items: ["a"] },
    pushedCards: [{ type: "card", cardType: "shopping_login", cardId: "c-1" }],
  });
  assert.ok(out);
  const replaced = JSON.parse((out ?? "").trim());
  assert.equal(replaced.summaryCard.title, "今日速览");
  assert.equal(replaced.pushedCards.length, 1);
  assert.equal(replaced.pushedCards[0].cardType, "shopping_login");
});
