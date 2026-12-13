// 离线事件统一降级（2026-11-26 P3 验收）：白名单、静默标记、稳定键去重、
// registry 的 mobileDelivered 判定都在这里固定口径。
import assert from "node:assert/strict";
import { test } from "node:test";

import { ServerEventType } from "@nextbot/agent-protocol";

import { createOfflineEventPusher } from "../src/proactivity/offline-event-pusher.js";
import type { PushInput } from "../src/proactivity/mobile-push-service.js";
import { WsConnectionRegistry } from "../src/services/ws-connection-registry.js";
import { readActorTranscript } from "../src/services/wal-transcript.js";

function harness(nowRef: { value: number }) {
  const pushed: PushInput[] = [];
  const pusher = createOfflineEventPusher({
    push: async (input) => {
      pushed.push(input);
      return { ok: true, provider: "huawei" };
    },
    hasChannel: () => true,
    now: () => nowRef.value,
  });
  return { pushed, pusher };
}

function doneFrame(): string {
  return JSON.stringify({
    type: ServerEventType.ChatAssistantDone,
    payload: {
      sessionId: "u@example.com",
      messageId: "assistant-t1",
      traceId: "t1",
      finalText: "行程已经订好了",
      deliveryId: "d_1",
      importance: "high",
    },
  });
}

function eveningDigestFrame(): string {
  return JSON.stringify({
    type: ServerEventType.EveningDigest,
    payload: {
      sessionId: "u@example.com",
      messageId: "evening-digest-2026-11-28",
      narrationText: "明天有小雨，记得带伞。",
      digest: {
        date: "2026-11-28",
        tomorrowWeather: { text: "小雨", minC: 15, maxC: 19, alerts: [] },
        narrationText: "明天有小雨，记得带伞。",
      },
    },
  });
}

test("聊天收口离线时走 push，重复稳定键只推一次", () => {
  const nowRef = { value: 1_000_000 };
  const { pushed, pusher } = harness(nowRef);
  pusher.handle({ actorId: "u@example.com", data: doneFrame(), mobileDelivered: false });
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0]?.stableKey, "d_1");
  assert.equal(pushed[0]?.silent, false);
  assert.equal(pushed[0]?.event, ServerEventType.ChatAssistantDone);
  assert.ok(pushed[0]?.wire?.includes("assistant-t1"));

  pusher.handle({ actorId: "u@example.com", data: doneFrame(), mobileDelivered: false });
  assert.equal(pushed.length, 1, "10 分钟内同一 stableKey 不再重复推");

  nowRef.value += 11 * 60_000;
  pusher.handle({ actorId: "u@example.com", data: doneFrame(), mobileDelivered: false });
  assert.equal(pushed.length, 2, "TTL 过后允许再推");
});

test("手机端已收到时不镜像；卡片与看板只写穿不弹通知", () => {
  const { pushed, pusher } = harness({ value: 1_000_000 });
  pusher.handle({ actorId: "u@example.com", data: doneFrame(), mobileDelivered: true });
  assert.equal(pushed.length, 0);

  // 主动消息已由 proactive-pipeline 自带离线必达，镜像必须让路，避免双通知。
  pusher.handle({
    actorId: "u@example.com",
    data: JSON.stringify({
      type: ServerEventType.ChatAssistantDone,
      payload: { messageId: "assistant-p", finalText: "到点提醒", proactive: { deliveryId: "dp_1" } },
    }),
    mobileDelivered: false,
  });
  assert.equal(pushed.length, 0);

  pusher.handle({
    actorId: "u@example.com",
    data: JSON.stringify({
      type: ServerEventType.CardUpdate,
      payload: { messageId: "assistant-t1", card: { cardType: "booking", ok: true } },
    }),
    mobileDelivered: false,
  });
  assert.equal(pushed[0]?.silent, true);
  assert.equal(pushed[0]?.event, ServerEventType.CardUpdate);

  pusher.handle({
    actorId: "u@example.com",
    data: JSON.stringify({
      type: "agent.today_board",
      payload: { ok: true, title: "今天没什么要操心的", text: "管家在", updatedAt: 123 },
    }),
    mobileDelivered: false,
  });
  assert.equal(pushed[1]?.silent, true);
  assert.equal(pushed[1]?.kind, "reminder");
});

test("registry 只有桌面端在线时也触发镜像，手机端在线则标记已送达", () => {
  const registry = new WsConnectionRegistry();
  const seen: Array<{ actorId: string; mobileDelivered: boolean }> = [];
  registry.onOfflineEvent = (actorId, _data, mobileDelivered) =>
    seen.push({ actorId, mobileDelivered });

  const desktop = { send: () => undefined };
  registry.register("u@example.com", desktop, { deviceClass: "desktop" });
  assert.equal(registry.trySend("u@example.com", doneFrame()), true);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]?.mobileDelivered, false);

  const mobile = { send: () => undefined };
  registry.register("u@example.com", mobile, { deviceClass: "mobile" });
  seen.length = 0;
  assert.equal(registry.trySend("u@example.com", doneFrame()), true);
  assert.equal(seen.length, 0, "手机端已收到：不触发离线镜像");
});

test("语音消息 / 站内信 / 比价结果 / 定时天气 离线时都弹系统通知", () => {
  const { pushed, pusher } = harness({ value: 1_000_000 });
  const handle = (type: string, payload: Record<string, unknown>) =>
    pusher.handle({
      actorId: "u@example.com",
      data: JSON.stringify({ type, payload }),
      mobileDelivered: false,
    });

  handle(ServerEventType.AgentVoiceMessage, {
    messageId: "voice-1",
    text: "开会要迟到了",
    transcript: "开会要迟到了",
  });
  handle(ServerEventType.InboxMessage, {
    messageId: "inbox-1",
    title: "系统通知",
    body: "你的账号已在新设备登录",
    importance: "normal",
  });
  handle("agent.shopping_auto_ready", {
    messageId: "shop-1",
    title: "比价好了",
    text: "三个平台都查完了",
  });
  handle(ServerEventType.WeatherBrief, {
    taskId: "task-weather-1",
    message: "今天小雨，记得带伞。",
  });

  assert.equal(pushed.length, 4);
  assert.deepEqual(
    pushed.map((p) => p.event),
    [
      ServerEventType.AgentVoiceMessage,
      ServerEventType.InboxMessage,
      "agent.shopping_auto_ready",
      ServerEventType.WeatherBrief,
    ],
  );
  assert.equal(pushed[0]?.title, "语音消息");
  assert.equal(pushed[0]?.body, "开会要迟到了");
  assert.equal(pushed[1]?.body, "你的账号已在新设备登录");
  assert.equal(pushed[2]?.title, "比价好了");
  assert.equal(pushed[3]?.body, "今天小雨，记得带伞。");
  assert.ok(pushed.every((p) => p.silent === false));
});

test("明日预览离线时推送完整卡片帧，并弹系统通知", () => {
  const { pushed, pusher } = harness({ value: 1_000_000 });
  const frame = eveningDigestFrame();
  pusher.handle({ actorId: "u@example.com", data: frame, mobileDelivered: false });
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0]?.event, ServerEventType.EveningDigest);
  assert.equal(pushed[0]?.wire, frame);
  assert.equal(pushed[0]?.title, "明日速览");
  assert.equal(pushed[0]?.body, "明天有小雨，记得带伞。");
  assert.equal(pushed[0]?.kind, "evening_digest");
  assert.equal(pushed[0]?.silent, false);
  assert.equal(pushed[0]?.stableKey, "evening-digest-2026-11-28");
});

test("明日预览手机优先：桌面在线不吞手机推送，手机在线后不重复推", () => {
  const registry = new WsConnectionRegistry();
  const { pushed, pusher } = harness({ value: 1_000_000 });
  registry.onOfflineEvent = (actorId, data, mobileDelivered) =>
    pusher.handle({ actorId, data, mobileDelivered });
  const desktopFrames: string[] = [];
  const mobileFrames: string[] = [];
  registry.register(
    "u@example.com",
    { send: (data: string) => desktopFrames.push(data) },
    { deviceClass: "desktop" },
  );

  assert.equal(
    registry.trySendToDeviceClassOrder("u@example.com", eveningDigestFrame(), ["mobile", "desktop"]),
    true,
  );
  assert.equal(desktopFrames.length, 1, "桌面只作在线兜底");
  assert.equal(mobileFrames.length, 0);
  assert.equal(pushed.length, 1, "桌面在线也必须给离线手机完整透传");

  registry.register(
    "u@example.com",
    { send: (data: string) => mobileFrames.push(data) },
    { deviceClass: "mobile" },
  );
  assert.equal(
    registry.trySendToDeviceClassOrder("u@example.com", eveningDigestFrame(), ["mobile", "desktop"]),
    true,
  );
  assert.equal(mobileFrames.length, 1, "手机在线时独占接收");
  assert.equal(desktopFrames.length, 1, "不再向桌面重复投递");
  assert.equal(pushed.length, 1, "手机已收到，不再触发系统推送");
});

// ── 自声明收录（2026-12-07）：新工具/新内容类型带 offlinePush 元数据自动镜像 ──

function inlineFrame(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "tool.recipe_ready",
    payload: {
      title: "新菜谱已就绪",
      text: "今晚的红烧肉步骤已经整理好了",
      offlinePush: { surface: "banner", importance: "high", dedupeKey: "recipe-101" },
      ...overrides,
    },
  });
}

test("自声明 banner 帧自动镜像，dedupeKey 生效", () => {
  const nowRef = { value: 1_000_000 };
  const { pushed, pusher } = harness(nowRef);
  pusher.handle({ actorId: "u@example.com", data: inlineFrame(), mobileDelivered: false });
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0]?.title, "新菜谱已就绪");
  assert.equal(pushed[0]?.importance, "high");
  assert.equal(pushed[0]?.silent, false);
  assert.equal(pushed[0]?.stableKey, "inline-recipe-101");
  // 同 dedupeKey 重发不重复弹
  pusher.handle({ actorId: "u@example.com", data: inlineFrame(), mobileDelivered: false });
  assert.equal(pushed.length, 1);
});

test("自声明 silent 帧写穿不弹横幅", () => {
  const nowRef = { value: 1_000_000 };
  const { pushed, pusher } = harness(nowRef);
  pusher.handle({
    actorId: "u@example.com",
    data: inlineFrame({
      offlinePush: { surface: "silent", dedupeKey: "sync-7" },
      title: "周报数据已更新",
    }),
    mobileDelivered: false,
  });
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0]?.silent, true);
  assert.equal(pushed[0]?.importance, "medium", "未声明 importance 回落 medium");
});

test("非法自声明（surface 乱写 / 带 proactive）整帧拒绝", () => {
  const nowRef = { value: 1_000_000 };
  const { pushed, pusher } = harness(nowRef);
  pusher.handle({
    actorId: "u@example.com",
    data: inlineFrame({ offlinePush: { surface: "loudest" } }),
    mobileDelivered: false,
  });
  pusher.handle({
    actorId: "u@example.com",
    data: inlineFrame({ proactive: { deliveryId: "pipe-1" } }),
    mobileDelivered: false,
  });
  assert.equal(pushed.length, 0, "宁可不推，不放垃圾进厂商通道");
});

test("目录外且无自声明的帧仍然丢弃（回归）", () => {
  const nowRef = { value: 1_000_000 };
  const { pushed, pusher } = harness(nowRef);
  pusher.handle({
    actorId: "u@example.com",
    data: JSON.stringify({ type: "agent.heartbeat", payload: { ts: 1 } }),
    mobileDelivered: false,
  });
  assert.equal(pushed.length, 0, "心跳/遥测永远不进厂商通道");
});

// ─── 没有推送通道（非华为设备未接入 HMS）：不弹窗，但消息进对话历史 ───

test("无推送通道 → 不推送，有正文的离线事件写入对话历史（打开 App 拉历史可见）", async () => {
  // 唯一账号：历史读取走真实 turn WAL，不能被别的用例留下的同名记录干扰
  const actor = "no-hms-push@example.com";
  const pushed: PushInput[] = [];
  const pusher = createOfflineEventPusher({
    push: async (input) => {
      pushed.push(input);
      return { ok: true, provider: "huawei" };
    },
    hasChannel: (actorId) => actorId !== actor,
    now: () => 1_000_000,
  });
  const handle = (type: string, payload: Record<string, unknown>) =>
    pusher.handle({
      actorId: actor,
      data: JSON.stringify({ type, payload }),
      mobileDelivered: false,
    });

  // 语音消息：有正文 → 进历史
  handle(ServerEventType.AgentVoiceMessage, {
    messageId: "voice-no-hms-1",
    text: "开会要迟到了",
    transcript: "开会要迟到了",
  });
  // 天气简报：有正文 → 进历史
  handle(ServerEventType.WeatherBrief, {
    taskId: "task-weather-no-hms-1",
    message: "今天小雨，记得带伞。",
  });
  // 卡片更新：纯状态同步，没有可展示正文 → 不进历史
  handle(ServerEventType.CardUpdate, {
    messageId: "assistant-no-hms-1",
    card: { cardType: "booking", ok: true },
  });
  // 同一事件 10 分钟内重复到达 → 历史里不重复
  handle(ServerEventType.AgentVoiceMessage, {
    messageId: "voice-no-hms-1",
    text: "开会要迟到了",
    transcript: "开会要迟到了",
  });

  assert.equal(pushed.length, 0, "没有推送通道，不打厂商通道");

  // WAL 落盘是异步的，等它写完；readActorTranscript 就是
  // /api/chat-data/history?full=1 路由读取历史用的函数
  await new Promise((r) => setTimeout(r, 100));
  const turns = await readActorTranscript(actor);
  assert.equal(turns.length, 2, "聊天记录里有语音消息和天气简报两条");
  assert.deepEqual(
    turns.map((t) => t.assistantText),
    ["开会要迟到了", "今天小雨，记得带伞。"],
  );
  assert.ok(turns.every((t) => t.userText === ""));
});
