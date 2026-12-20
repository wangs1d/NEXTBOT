/**
 * 「进入对话线程的消息不被静默吞掉」回归（2026-12-19）：
 * - 历史落账 WAL 写失败后撤销幂等键，允许重试补写（此前会被永久判重跳过）；
 * - 无正文只有结构化卡/媒体的消息也能落账（此前 skipped_empty）；
 * - 同批合并的连发图片 visionFrames 取并集，不再只保留最后一条；
 * - 非 /agent/images 前缀的图片 URL、仅带转写没有 mediaUrl 的语音载荷都不被过滤丢弃。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const dataDir = mkdtempSync(join(tmpdir(), "nextbot-no-loss-"));
process.env.NEXTBOT_DATA_DIR = dataDir;
process.env.AGENT_TURN_WAL_ENABLED = "1";
process.env.AGENT_TURN_WAL_DIR = "turn-wal";

const { HistoryLanding } = await import("../src/proactivity/history-landing.js");
const { MessageBatchProcessor } = await import("../src/ws/message-batch-processor.js");
const { getTurnWalService } = await import("../src/services/turn-wal-service.js");
const { readActorTranscriptFromWal } = await import("../src/services/wal-transcript.js");
const { resolveDataPath } = await import("../src/config/data-dir.js");
const { getShortTermMemoryConfig } = await import("../src/services/short-term-memory-config.js");

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test("HistoryLanding：WAL 写失败撤销幂等键，重试可以补写", async () => {
  let attempts = 0;
  const wal: string[] = [];
  const landing = new HistoryLanding({
    appendWal: async (entry) => {
      attempts++;
      if (attempts === 1) throw new Error("disk busy");
      wal.push(entry.messageId ?? "");
    },
    log: () => {},
  });
  const input = {
    actorId: "u@example.com",
    messageId: "retry-1",
    text: "这句话不能丢",
    source: "spoken" as const,
  };
  assert.equal(landing.land(input), "landed");
  assert.equal(landing.land(input), "skipped_duplicate", "写盘期间并发重复仍被拦截");
  await tick();
  await tick();
  assert.equal(wal.length, 0, "首次写盘确实失败");
  // 写盘失败已撤销键 → 同 messageId 再次落账应放行并成功写入
  assert.equal(landing.land(input), "landed");
  await tick();
  assert.deepEqual(wal, ["retry-1"]);
});

test("HistoryLanding：无正文只有卡片的主动消息不被 skipped_empty", () => {
  const wal: Array<{ assistantText?: string; pushedCards?: unknown[] }> = [];
  const landing = new HistoryLanding({
    appendWal: (entry) => {
      wal.push({ assistantText: entry.assistantText, pushedCards: entry.pushedCards });
    },
    log: () => {},
  });
  const result = landing.land({
    actorId: "u@example.com",
    messageId: "card-only-1",
    text: "",
    source: "spoken",
    walExtra: { pushedCards: [{ type: "card", cardType: "shopping_login" }] },
  });
  assert.equal(result, "landed");
  assert.equal(wal.length, 1);
  assert.equal(wal[0]?.pushedCards?.length, 1);
});

test("批次合并：连发两条图消息，visionFrames 取并集不丢前一张", async () => {
  const processor = new MessageBatchProcessor();
  let got: { visionFrames?: unknown[] } | null = null;
  const frame = (tag: string) =>
    ({ dataBase64: tag, mimeType: "image/png" }) as unknown as {
      dataBase64: string;
      mimeType: string;
    };
  const onReady = async (merged: { visionFrames?: unknown[] }) => {
    got = merged;
  };
  processor.submit(
    "s-img",
    {
      text: "看这两张图",
      visionFrames: [frame("a")],
      originalMessageId: "m1",
      userId: "u1",
    },
    onReady,
  );
  processor.submit(
    "s-img",
    {
      text: "第二张",
      visionFrames: [frame("b")],
      originalMessageId: "m2",
      userId: "u1",
    },
    onReady,
  );
  await tick();
  await tick();
  assert.ok(got, "合并轮应被处理");
  assert.equal(got?.visionFrames?.length, 2, "两张图的帧都要在");
});

test("转史读取：非 /agent/images 的图片 URL 与仅转写语音都不被过滤丢弃", async () => {
  const wal = getTurnWalService();
  await wal.append({
    ts: new Date().toISOString(),
    actorId: "noloss@example.com",
    userText: "看图",
    assistantText: "",
    messageId: "img-turn",
    order: 5_000_001,
    userImageUrls: ["/agent/files/noloss@example.com/pic.webp"],
  });
  await wal.append({
    ts: new Date().toISOString(),
    actorId: "noloss@example.com",
    userText: "",
    assistantText: "",
    messageId: "voice-transcript-only",
    order: 5_000_002,
    voiceMessage: { messageId: "voice-transcript-only", mediaUrl: "", durationMs: 0, transcript: "语音转写" },
  });
  const turns = await readActorTranscriptFromWal(
    resolveDataPath(getShortTermMemoryConfig().walDir),
    "noloss@example.com",
  );
  const img = turns.find((t) => t.clientMessageId === "img-turn");
  assert.deepEqual(img?.userImageUrls, ["/agent/files/noloss@example.com/pic.webp"]);
  const voice = turns.find((t) => t.clientMessageId === "voice-transcript-only");
  assert.ok(voice, "仅转写的语音行不应被当作空轮丢掉");
  assert.equal(voice?.assistantText, "语音转写");
});