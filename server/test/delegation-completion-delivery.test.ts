/**
 * 委派终态结果交付（2026-12-29 禾木民宿价格事故根修）。
 *
 * 事故链：search_hotel 内联等待 3s 超时 → 主轮回 accepted「已经交给 XX 去查了」，
 * 工单后台跑完只打日志，结果永不返回用户；且飞猪列表结果没有注册卡片 builder。
 * 本测试锁住：正文清单、卡片、旁聊线程归属、先落库再直投、幂等去重。
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  composeDelegationResultText,
  deliverDelegationResult,
  formatDiscoverResultMessage,
} from "../src/delegation/completion-delivery.js";
import type { JobRecord } from "../src/delegation/job-store.js";
import type { HistoryLandingInput } from "../src/proactivity/history-landing.js";

function hotelJob(overrides: Partial<JobRecord> = {}): JobRecord {
  const job = {
    jobId: "job-1",
    dedupeKey: "k",
    agentId: "flyai",
    manifestVersion: "1.0",
    sessionId: "side:u1:cf9e",
    actorId: "u1",
    parentTurnId: "turn-1",
    brief: {
      jobId: "job-1",
      parentTurnId: "turn-1",
      sessionId: "side:u1:cf9e",
      agent: "flyai",
      intent: "查禾木酒店",
      action: "search_hotel",
      params: { city: "阿勒泰", keyword: "禾木", checkInDate: "2026-12-30", checkOutDate: "2026-12-31" },
      context: { userUtterance: "帮我看下禾木的民宿价格", facts: [] },
      delegation: { mode: "inline", idempotencyKey: "k" },
      budget: { wallMs: 90000, llmCalls: 6, toolCalls: 10 },
      expected: { delivery: "card" },
    },
    status: "completed",
    mode: "inline",
    attempt: 1,
    action: "search_hotel",
    artifacts: [],
    trace: [],
    budgetUsed: { ms: 4900, llmCalls: 0, tokensIn: 0, tokensOut: 0, toolCalls: 1 },
    traceId: "sub-job-1",
    createdAt: 1,
    updatedAt: 1,
    expiresAt: 2,
    resultPending: true,
    envelope: {
      jobId: "job-1",
      agent: "flyai",
      manifestVersion: "1.0",
      status: "completed",
      delivery: "card",
      digest: "阿勒泰 禾木 酒店：查到 2 条",
      facts: [],
      artifacts: [],
      cost: { ms: 4900, llmCalls: 0, tokensIn: 0, tokensOut: 0, toolCalls: 1 },
      traceId: "sub-job-1",
    },
    uiReceipt: {
      tool: "flyai",
      result: {
        ok: true,
        scene: "hotel",
        sceneLabel: "酒店",
        count: 2,
        city: "阿勒泰",
        keyword: "禾木",
        checkInDate: "2026-12-30",
        checkOutDate: "2026-12-31",
        items: [
          { name: "禾木山庄", price: 680, rating: 4.8, image: "https://example.com/a.jpg" },
          { name: "禾木民宿", price: 320, rating: 4.6 },
        ],
      },
    },
  } as unknown as JobRecord;
  return { ...job, ...overrides } as JobRecord;
}

test("列表回执：生成含名称/价格/评分/入住日期的用户可读清单", () => {
  const job = hotelJob();
  const text = composeDelegationResultText(job);
  assert.match(text, /阿勒泰 禾木的酒店查到 2 条（2026-12-30 入住，2026-12-31 退房）/);
  assert.match(text, /禾木山庄 · ¥680 起 · 4\.8 分/);
  assert.match(text, /禾木民宿 · ¥320 起 · 4\.6 分/);
  assert.match(text, /以页面为准/);
  // 不得把内部形态漏进用户正文
  assert.equal(/专家|子任务|jobId|已接手/.test(text), false);
});

test("非列表结果回退信封摘要；失败态给不丢原因的说明", () => {
  const plain = hotelJob({
    uiReceipt: undefined,
    envelope: { ...hotelJob().envelope!, status: "completed", digest: "已经把结果整理好了" },
  });
  assert.equal(composeDelegationResultText(plain), "已经把结果整理好了");

  const failed = hotelJob({
    uiReceipt: undefined,
    envelope: {
      ...hotelJob().envelope!,
      status: "failed",
      error: { code: "TOOL_FAIL", message: "飞猪检索超时" },
    },
  });
  assert.match(composeDelegationResultText(failed), /没拿到：飞猪检索超时/);
  assert.equal(formatDiscoverResultMessage({ ok: false, sceneLabel: "酒店", items: [{ name: "x" }] }, {}), null);
});

test("交付：先落历史（带 threadId/卡片）再 WS 直投；旁聊帧投 actor + 载荷 threadId", () => {
  const job = hotelJob();
  const events: string[] = [];
  const landed: HistoryLandingInput[] = [];
  const frames: Array<{ actorId: string; frame: string }> = [];
  const pushed: Array<{ actorId: string; onlineDelivered: boolean }> = [];

  const res = deliverDelegationResult(job, {
    land: (input) => {
      events.push("land");
      landed.push(input);
      return "landed";
    },
    send: (actorId, frame) => {
      events.push("send");
      frames.push({ actorId, frame });
      return true;
    },
    push: (input) => {
      pushed.push({ actorId: input.actorId, onlineDelivered: input.onlineDelivered });
    },
    reserveOrder: () => 456,
  });

  assert.equal(res.delivered, true);
  assert.equal(res.messageId, "assistant-delegation-job-1");
  assert.deepEqual(events, ["land", "send"], "必须先落库再投递");

  assert.equal(landed.length, 1);
  const entry = landed[0]!;
  assert.equal(entry.actorId, "u1");
  assert.equal(entry.threadId, "side:u1:cf9e");
  assert.equal(entry.thread, true);
  assert.equal(entry.source, "delegation_result");
  assert.equal(entry.messageId, "assistant-delegation-job-1");
  const cards = (entry.walExtra as { pushedCards?: unknown[] } | undefined)?.pushedCards ?? [];
  assert.equal(cards.length, 1, "酒店结果应出结构化住宿卡");
  const hotelCard = cards[0] as {
    title?: string;
    cardType?: string;
    extra?: { hotelSelect?: { selectable?: boolean; hotels?: Array<{ image?: string }> } };
  };
  assert.equal(hotelCard.cardType, "travel_hotel_select", "酒店结果走带主图的住宿卡");
  assert.match(String(hotelCard.title), /住哪 · 阿勒泰 禾木/);
  assert.equal(hotelCard.extra?.hotelSelect?.selectable, false, "查价结果卡为只读浏览态");
  assert.equal(
    hotelCard.extra?.hotelSelect?.hotels?.[0]?.image,
    "https://example.com/a.jpg",
    "酒店主图必须随卡下发",
  );

  assert.equal(frames.length, 1);
  assert.equal(frames[0]!.actorId, "u1", "WS 连接注册表键是 actor（不是 side:… 线程键）");
  const frame = JSON.parse(frames[0]!.frame) as { type: string; payload: Record<string, unknown> };
  assert.equal(frame.type, "chat.assistant_done");
  assert.equal(frame.payload.sessionId, "u1");
  assert.equal(frame.payload.threadId, "side:u1:cf9e");
  assert.equal(frame.payload.messageId, "assistant-delegation-job-1");
  assert.equal(frame.payload.order, 456);
  assert.equal((frame.payload.pushedCards as unknown[]).length, 1);
  const blocks = (frame.payload.renderEnvelope as { blocks: Array<{ type: string }> }).blocks;
  assert.deepEqual(blocks.map((b) => b.type), ["text", "card"]);
  assert.equal(String(frame.payload.finalText).includes("[AGENT_RESULT_CARD_START]"), false, "正文通道不得残留卡片标记");
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0]!.onlineDelivered, true, "在线已送达不得重复弹系统通知");
});

test("交付守卫：handoff 工单/取消/需确认不重复交付；幂等账本命中不重推", () => {
  const base = hotelJob();
  let sends = 0;
  const deps = {
    land: () => "landed",
    send: () => {
      sends += 1;
      return true;
    },
  };
  assert.equal(deliverDelegationResult(hotelJob({ handoffTaskId: "task-1" }), deps).delivered, false);
  assert.equal(
    deliverDelegationResult(hotelJob({ envelope: { ...base.envelope!, status: "cancelled" } }), deps).delivered,
    false,
  );
  assert.equal(
    deliverDelegationResult(hotelJob({ envelope: { ...base.envelope!, status: "needs_confirm" } }), deps).delivered,
    false,
  );
  assert.equal(sends, 0);

  const dup = deliverDelegationResult(hotelJob(), { land: () => "skipped_duplicate", send: () => ((sends += 1), true) });
  assert.equal(dup.delivered, false);
  assert.equal(sends, 0, "历史已落过账（重复终态）不再推送第二条 WS 帧");
});

test("跨域并行：两个不同域子 Agent 同时完成，各自落库+D投递（messageId/order/卡片互不覆盖）", () => {
  const hotel = hotelJob({ jobId: "job-hotel" });
  const flight = hotelJob({
    jobId: "job-flight",
    action: "search_flight",
    brief: { ...hotelJob().brief!, action: "search_flight" } as JobRecord["brief"],
    envelope: { ...hotelJob().envelope!, jobId: "job-flight", digest: "机票 1 条" },
    uiReceipt: {
      tool: "flyai",
      result: {
        ok: true,
        scene: "flight",
        sceneLabel: "机票",
        count: 1,
        items: [{ name: "阿勒泰-乌鲁木齐", price: 480, departTime: "10:20" }],
      },
    },
  });
  const landed: HistoryLandingInput[] = [];
  const frames: Array<{ actorId: string; frame: string }> = [];
  let order = 100;
  const deps = {
    land: (input: HistoryLandingInput) => {
      landed.push(input);
      // 模拟真实 HistoryLanding 的幂等账本：同 messageId 第二次落账返回 skipped_duplicate
      return landed.filter((x) => x.messageId === input.messageId).length > 1 ? "skipped_duplicate" : "landed";
    },
    send: (actorId: string, frame: string) => {
      frames.push({ actorId, frame });
      return true;
    },
    reserveOrder: () => (order += 1),
  };
  const r1 = deliverDelegationResult(hotel, deps);
  const r2 = deliverDelegationResult(flight, deps);
  assert.equal(r1.delivered, true);
  assert.equal(r2.delivered, true);
  assert.notEqual(r1.messageId, r2.messageId, "两个工单的 messageId 必须不同");
  assert.equal(landed.length, 2, "两条结果都要落库，不能互相覆盖");
  assert.equal(frames.length, 2, "两条结果都要推送");
  const p1 = JSON.parse(frames[0]!.frame).payload as Record<string, unknown>;
  const p2 = JSON.parse(frames[1]!.frame).payload as Record<string, unknown>;
  assert.equal(p1.messageId, "assistant-delegation-job-hotel");
  assert.equal(p2.messageId, "assistant-delegation-job-flight");
  assert.notEqual(p1.order, p2.order);
  assert.equal((p1.pushedCards as unknown[]).length, 1);
  assert.equal((p2.pushedCards as unknown[]).length, 1);
  assert.notEqual(
    (p1.pushedCards as Array<{ title?: string }>)[0]?.title,
    (p2.pushedCards as Array<{ title?: string }>)[0]?.title,
    "两个域各出各的卡，不覆盖",
  );
});
