/**
 * 消息排列 / 撤回 / 历史拉回根修回归（2026-12-19）：
 * - 删轮墓碑按 turnId 连带过滤语音条等独立成行消息（不再复活）；
 * - replaceAssistantText 找不到入口行时补写完整行（回复不再丢）；
 * - 同 messageId 多行合并时 replyTs 取更早值（与单行回写口径一致，文字/语音顺序不回翻）。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const dataDir = mkdtempSync(join(tmpdir(), "nextbot-wal-fixes-"));
process.env.NEXTBOT_DATA_DIR = dataDir;
process.env.AGENT_TURN_WAL_ENABLED = "1";
process.env.AGENT_TURN_WAL_DIR = "turn-wal";

const { getTurnWalService } = await import("../src/services/turn-wal-service.js");
const { readActorTranscriptFromWal, deleteActorTranscriptTurns } = await import(
  "../src/services/wal-transcript.js"
);
const { resolveDataPath } = await import("../src/config/data-dir.js");
const { getShortTermMemoryConfig } = await import("../src/services/short-term-memory-config.js");

const ACTOR = "fixes@example.com";
const ISO = () => new Date().toISOString();
const readTurns = () =>
  readActorTranscriptFromWal(resolveDataPath(getShortTermMemoryConfig().walDir), ACTOR);

test("删除一轮时按 turnId 连带过滤语音条等派生行", async () => {
  const wal = getTurnWalService();
  await wal.append({
    ts: ISO(),
    actorId: ACTOR,
    userText: "在吗",
    assistantText: "",
    messageId: "turn-u1",
    order: 1_000_000,
  });
  await wal.append({
    ts: ISO(),
    actorId: ACTOR,
    userText: "",
    assistantText: "",
    messageId: "voice-1",
    turnId: "turn-u1",
    order: 1_000_001,
    voiceMessage: {
      messageId: "voice-1",
      url: "/voice/1.mp3",
      durationMs: 1200,
    } as never,
  });
  await wal.append({
    ts: ISO(),
    actorId: ACTOR,
    userText: "另一轮",
    assistantText: "保留",
    messageId: "turn-u2",
    order: 1_000_002,
  });

  await deleteActorTranscriptTurns(ACTOR, ["turn-u1"]);
  const turns = await readTurns();
  const ids = turns.map((t) => t.clientMessageId);
  assert.ok(!ids.includes("turn-u1"), "用户锚行应被墓碑过滤");
  assert.ok(!ids.includes("voice-1"), "挂在被删轮下的语音条必须一并过滤");
  assert.ok(ids.includes("turn-u2"), "其他轮不受影响");
});

test("replaceAssistantText 找不到入口行时补写完整行，不丢已定稿回复", async () => {
  const wal = getTurnWalService();
  const ok = await wal.replaceAssistantText({
    actorId: ACTOR,
    messageId: "ghost-turn",
    assistantText: "补写回复",
    replyTs: Date.now(),
    replyOrder: 2_000_000,
  });
  assert.equal(ok, true);
  const turns = await readTurns();
  const hit = turns.find((t) => t.clientMessageId === "ghost-turn");
  assert.ok(hit, "缺失入口行的回复也应出现在历史里");
  assert.equal(hit?.assistantText, "补写回复");
});

test("同 messageId 多行合并时 replyTs / replyOrder 取更早值", async () => {
  const wal = getTurnWalService();
  const base = {
    actorId: ACTOR,
    userText: "",
    messageId: "dup-1",
    order: 3_000_000,
  };
  await wal.append({
    ...base,
    ts: ISO(),
    assistantText: "晚到版本",
    replyTs: 5_000,
    replyOrder: 3_000_050,
  });
  await wal.append({
    ...base,
    userText: "问题",
    ts: ISO(),
    assistantText: "早到版本",
    replyTs: 3_000,
    replyOrder: 3_000_010,
  });
  const turns = await readTurns();
  const hit = turns.find((t) => t.clientMessageId === "dup-1");
  assert.ok(hit);
  assert.equal(hit?.replyTs, 3_000);
  assert.equal(hit?.replyOrder, 3_000_010);
});