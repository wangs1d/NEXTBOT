// 语音条持久化回归（2026-12-16）：
// 语音条进入对话线程后必须写入 WAL 并可按线程拉出，不能只活在 WS 事件与本地库里。
//  1. 在线发送成功：先落账（voiceMessage 结构化载荷 + threadId，正文留空）再推 WS；
//  2. TTS 失败降级：按文本行留底（客户端当轮显示的就是 transcript 文字泡）；
//  3. WAL 转史：无正文但有 voiceMessage 的行不被判空丢弃，且按线程隔离；
//  4. 落账管线：正文为空但带 voiceMessage 的结构化载荷允许落账。
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { HistoryLanding } from "../src/proactivity/history-landing.js";
import { VoiceCapabilityService } from "../src/services/voice-capability-service.js";
import { readActorTranscriptFromWal, resolveAssistantHistoryTs } from "../src/services/wal-transcript.js";
import { replaceAssistantTextInJsonl, type TurnWalEntry } from "../src/services/turn-wal-service.js";

type LandedInput = Parameters<HistoryLanding["land"]>[0];

function harness(storedOk: boolean) {
  const landed: LandedInput[] = [];
  const pushed: string[] = [];
  const svc = new VoiceCapabilityService({
    ttsService: {} as never,
    voiceDialogueService: {} as never,
    voiceMessageService: {
      composeAndStore: async () =>
        storedOk
          ? {
              ok: true as const,
              mediaUrl: "/agent/voice/messages/u1/m1.mp3",
              durationMs: 4200,
              provider: "breeze",
            }
          : { ok: false as const, reason: "tts disabled" },
    } as never,
    wsRegistry: {
      trySend: (_userId: string, frame: string) => {
        pushed.push(frame);
        return true;
      },
    } as never,
    historyLanding: {
      land: (input: LandedInput) => {
        landed.push(input);
        return "landed" as const;
      },
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  });
  return { svc, landed, pushed };
}

test("语音条发送成功：先落 WAL（voiceMessage + threadId，正文留空）再推 WS", async () => {
  const h = harness(true);
  const result = await h.svc.sendMessage({
    toUserId: "u1",
    text: "晚安，早点睡",
    threadId: "side:u1:chat1",
  });
  assert.equal(result.ok, true);
  assert.equal(h.landed.length, 1, "语音条必须写入历史落账管线");
  const input = h.landed[0]!;
  assert.equal(input.actorId, "u1");
  assert.equal(input.threadId, "side:u1:chat1", "旁聊语音条必须带线程键");
  assert.equal(input.text, "", "正文留空，避免历史回放再冒一条重复文字泡");
  assert.equal(input.source, "voice_message");
  const vm = input.walExtra?.voiceMessage;
  assert.ok(vm, "必须带 voiceMessage 结构化载荷");
  if (!result.ok) return;
  assert.equal(vm.messageId, result.messageId);
  assert.equal(vm.mediaUrl, "/agent/voice/messages/u1/m1.mp3");
  assert.equal(vm.durationMs, 4200);
  assert.equal(vm.transcript, "晚安，早点睡");
  assert.equal(h.pushed.length, 1, "推送仍然照常发出");
  const frame = JSON.parse(h.pushed[0]!) as { type: string; payload: Record<string, unknown> };
  assert.equal(frame.type, "agent.voice.message");
  assert.equal(frame.payload.threadId, "side:u1:chat1");
});

test("TTS 失败降级：按 transcript 文本行留底，历史回填与当轮文字泡一致", async () => {
  const h = harness(false);
  const result = await h.svc.sendMessage({ toUserId: "u1", text: "晚安", threadId: "u1" });
  assert.equal(result.ok, false);
  assert.equal(h.landed.length, 1);
  assert.equal(h.landed[0]?.text, "晚安");
  assert.equal(h.landed[0]?.walExtra, undefined, "降级轮没有语音载荷，按文本泡回填");
  assert.equal(h.landed[0]?.threadId, "u1");
});

test("WAL 转史：空正文但有 voiceMessage 的行保留，并按线程隔离", async () => {
  const dir = mkdtempSync(join(tmpdir(), "voice-wal-"));
  try {
    const actorDir = join(dir, "actors", "u1");
    mkdirSync(actorDir, { recursive: true });
    const row: TurnWalEntry = {
      ts: "2026-12-16T10:00:00.000Z",
      actorId: "u1",
      threadId: "u1",
      userText: "",
      assistantText: "",
      messageId: "voice-1",
      seq: 7,
      voiceMessage: {
        messageId: "voice-1",
        mediaUrl: "/agent/voice/messages/u1/voice-1.mp3",
        durationMs: 3200,
        transcript: "晚安",
      },
    };
    const sideRow: TurnWalEntry = {
      ...row,
      threadId: "side:u1:abc",
      messageId: "voice-2",
      seq: 8,
      voiceMessage: {
        messageId: "voice-2",
        mediaUrl: "/agent/voice/messages/u1/voice-2.mp3",
        durationMs: 1500,
        transcript: "旁聊语音",
      },
    };
    writeFileSync(
      join(actorDir, "2026-12-16.jsonl"),
      `${JSON.stringify(row)}\n${JSON.stringify(sideRow)}\n`,
      "utf8",
    );

    const main = await readActorTranscriptFromWal(dir, "u1");
    assert.equal(main.length, 1, "主会话只看到主线程语音条");
    assert.equal(main[0]?.assistantText, "");
    assert.deepEqual(main[0]?.voiceMessage, {
      messageId: "voice-1",
      mediaUrl: "/agent/voice/messages/u1/voice-1.mp3",
      durationMs: 3200,
      transcript: "晚安",
    });

    const side = await readActorTranscriptFromWal(dir, "u1", 90, "side:u1:abc");
    assert.equal(side.length, 1);
    assert.equal(side[0]?.voiceMessage?.messageId, "voice-2");
    assert.equal(side[0]?.voiceMessage?.transcript, "旁聊语音");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("正文回填落盘保留 replyTs（先语音后文字的历史排序依据）", () => {
  const raw = `${JSON.stringify({
    ts: "2026-12-16T10:00:00.000Z",
    actorId: "u1",
    threadId: "u1",
    userText: "发两条语音",
    assistantText: "",
    messageId: "u1",
    seq: 1,
  })}\n`;
  const replaced = replaceAssistantTextInJsonl(raw, {
    actorId: "u1",
    messageId: "u1",
    assistantText: "好，发你啦",
    updatedSeq: 4,
    replyTs: 1799900005000,
  });
  assert.ok(replaced);
  const row = JSON.parse(replaced.trim()) as TurnWalEntry;
  assert.equal(row.assistantText, "好，发你啦");
  assert.equal(row.updatedSeq, 4);
  assert.equal(row.replyTs, 1799900005000);
  assert.equal(row.ts, "2026-12-16T10:00:00.000Z", "入口行 ts 不动");
});

test("历史回填时间戳：正文按 replyTs 排在先发出的语音条之后", () => {
  const userTurn = {
    ts: 1000,
    seq: 1,
    updatedSeq: 4,
    replyTs: 5000,
    userText: "发两条语音",
    assistantText: "好，发你啦",
  };
  const voice1 = { ts: 2000, seq: 2, userText: "", assistantText: "", voiceMessage: { messageId: "v1" } };
  const voice2 = { ts: 3000, seq: 3, userText: "", assistantText: "", voiceMessage: { messageId: "v2" } };
  const all = [userTurn, voice1, voice2];
  const ordered = [
    { id: "user", ts: userTurn.ts },
    { id: "v1", ts: resolveAssistantHistoryTs(voice1, all) ?? 0 },
    { id: "v2", ts: resolveAssistantHistoryTs(voice2, all) ?? 0 },
    { id: "text", ts: resolveAssistantHistoryTs(userTurn, all) ?? 0 },
  ].sort((a, b) => a.ts - b.ts);
  assert.deepEqual(ordered.map((m) => m.id), ["user", "v1", "v2", "text"]);
});

test("历史回填时间戳：存量无 replyTs 行按穿插的语音条 ts 兜底排到其后", () => {
  const legacyTurn = { ts: 1000, seq: 1, updatedSeq: 4, userText: "发语音", assistantText: "发啦" };
  const voice = { ts: 2600, seq: 2, userText: "", assistantText: "", voiceMessage: { messageId: "v1" } };
  const all = [legacyTurn, voice];
  assert.equal(resolveAssistantHistoryTs(legacyTurn, all), 2601);
  assert.equal(resolveAssistantHistoryTs(voice, all), 2601);
  // 没有穿插行的普通轮保持原口径 ts+1
  assert.equal(resolveAssistantHistoryTs({ ts: 1000, seq: 1, updatedSeq: 2 }, all), 1001);
});

test("落账管线：正文为空但带 voiceMessage 的结构化载荷允许落账并带 threadId", () => {
  const wal: TurnWalEntry[] = [];
  const landing = new HistoryLanding({
    appendWal: (entry) => {
      wal.push(entry);
    },
    now: () => Date.parse("2026-12-16T10:00:00.000Z"),
    log: () => {},
  });
  const res = landing.land({
    actorId: "u1",
    messageId: "voice-1",
    text: "",
    source: "voice_message",
    threadId: "u1",
    walExtra: {
      voiceMessage: {
        messageId: "voice-1",
        mediaUrl: "/agent/voice/messages/u1/voice-1.mp3",
        durationMs: 1000,
        transcript: "hi",
      },
    },
  });
  assert.equal(res, "landed");
  assert.equal(wal[0]?.threadId, "u1");
  assert.equal(wal[0]?.assistantText, "");
  assert.equal(wal[0]?.voiceMessage?.mediaUrl, "/agent/voice/messages/u1/voice-1.mp3");
});

test("统一时间线排序键：正文回填落盘保留 replyOrder 与分泡 order，并发回写取更早值", () => {
  const raw = `${JSON.stringify({
    ts: "2026-12-16T10:00:00.000Z",
    actorId: "u1",
    threadId: "u1",
    userText: "先发两条语音再文字",
    assistantText: "",
    messageId: "u1",
    order: 1000,
    seq: 1,
  })}\n`;
  const first = replaceAssistantTextInJsonl(raw, {
    actorId: "u1",
    messageId: "u1",
    assistantText: "先这样",
    updatedSeq: 4,
    replyOrder: 1200,
    bubbles: [{ id: "b1", text: "先这样", order: 1200 }],
  });
  assert.ok(first);
  const second = replaceAssistantTextInJsonl(first, {
    actorId: "u1",
    messageId: "u1",
    assistantText: "最终正文",
    updatedSeq: 5,
    replyOrder: 1100,
  });
  assert.ok(second);
  const row = JSON.parse(second.trim()) as TurnWalEntry;
  assert.equal(row.order, 1000, "入口行 order 不动");
  assert.equal(row.replyOrder, 1100, "取更早的 replyOrder");
  assert.deepEqual(row.bubbles, [{ id: "b1", text: "先这样", order: 1200 }]);
});

test("统一时间线排序键：落账预分配 order 与实时事件共用同一值", () => {
  const wal: TurnWalEntry[] = [];
  let seq = 0;
  const landing = new HistoryLanding({
    appendWal: (entry) => {
      wal.push(entry);
    },
    reserveOrder: () => 5000 + ++seq,
    now: () => Date.parse("2026-12-16T10:00:00.000Z"),
    log: () => {},
  });
  const order = landing.reserveOrder("u1");
  assert.equal(order, 5001);
  landing.land({
    actorId: "u1",
    messageId: "v1",
    text: "",
    source: "voice_message",
    threadId: "u1",
    walExtra: { order: order!, voiceMessage: { messageId: "v1", mediaUrl: "/x.mp3" } },
  });
  assert.equal(wal[0]?.order, order);
});
