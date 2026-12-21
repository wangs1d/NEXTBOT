/**
 * 第二阶段收尾（2026-12-20）：夜间 T2 不再对实时路径已成功抽取画像的轮次全量重扫。
 *
 * 覆盖：
 *   1. profile-extraction-status 账本：done 记账 + 文本指纹一致才跳过（多句消息指纹不一致仍交 T2 补抽）；
 *   2. readWalTurns 折叠：同一 messageId 的入口行 + 收尾 patch 行 + 定稿 patch 行折叠成一轮（不再一轮喂两遍）；
 *   3. readWalTurns / consolidateProfileFromWal：实时已 done 的轮次被跳过，只消费未处理/失败 backlog。
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  isProfileExtractionDone,
  markProfileExtractionDone,
  resetProfileExtractionStatusCacheForTests,
} from "../src/agentic-memory/profile-extraction-status.js";
import { consolidateProfileFromWal, readWalTurns } from "../src/services/profile-write-scheduler.js";
import type { UnifiedExtraction } from "../src/agentic-memory/unified-extractor.js";

test("画像抽取状态账本：done 记账后按 eventId + 全文指纹判定是否可跳过", () => {
  resetProfileExtractionStatusCacheForTests();
  const actor = `test:status-${Date.now()}`;
  const eventId = "evt-status-1";

  assert.equal(isProfileExtractionDone(actor, eventId, "我住在兴义。"), false, "未记账不跳过");

  markProfileExtractionDone(actor, eventId, "test-rev", "我住在兴义");
  assert.equal(isProfileExtractionDone(actor, eventId), true, "已记账（不比对全文）应跳过");
  assert.equal(
    isProfileExtractionDone(actor, eventId, "我住在兴义。"),
    true,
    "全文一致（尾随标点归一化后）应跳过",
  );
  assert.equal(
    isProfileExtractionDone(actor, eventId, "我住在兴义。另外我对花生过敏。"),
    false,
    "实时只抽了首句、WAL 是多句全文 → 不跳过，仍交 T2 补抽",
  );
  assert.equal(isProfileExtractionDone(actor, "other-event", "我住在兴义。"), false, "eventId 不匹配不跳过");
});

test("readWalTurns 折叠：同一 messageId 的入口行 + 收尾 patch + 定稿 patch 只算一轮", async () => {
  resetProfileExtractionStatusCacheForTests();
  const walDir = await mkdtemp(join(tmpdir(), "wal-fold-test-"));
  await mkdir(walDir, { recursive: true });
  const actor = `test:fold-${Date.now()}`;
  const lines = [
    // 入口行：用户消息先落盘，无助手正文、无 eventId
    { ts: "2026-12-20T01:00:00.000Z", actorId: actor, userText: "我住在兴义", assistantText: "", messageId: "m1" },
    // 收尾 patch 行：补助手正文 + 事件 id
    {
      ts: "2026-12-20T01:00:05.000Z",
      actorId: actor,
      userText: "我住在兴义",
      assistantText: "记下了",
      messageId: "m1",
      walOp: "patch",
      profileCandidate: true,
      eventId: "evt-fold-1",
    },
    // 出口定稿 patch 行：userText 为空，只改 assistantText
    {
      ts: "2026-12-20T01:00:09.000Z",
      actorId: actor,
      userText: "",
      assistantText: "好的，记下了。",
      messageId: "m1",
      walOp: "patch",
    },
    // 另一轮
    { ts: "2026-12-20T02:00:00.000Z", actorId: actor, userText: "今天天气不错", messageId: "m2" },
  ];
  await writeFile(
    join(walDir, "2026-12-20.jsonl"),
    `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
    "utf8",
  );

  const turns = await readWalTurns(actor, "", { walDir });
  assert.equal(turns.length, 2, "同一 messageId 的三行应折叠为 1 轮，另一轮独立");
  const first = turns[0]!;
  assert.equal(first.userText, "我住在兴义");
  assert.equal(first.assistantText, "好的，记下了。", "取最新非空助手正文");
  assert.equal(first.eventId, "evt-fold-1");
  assert.equal(first.candidate, true, "任意一行命中候选标记即候选");
  assert.equal(first.ts, "2026-12-20T01:00:09.000Z", "ts 取最新行，保证 checkpoint 只增不减");
});

test("readWalTurns：实时 T1 已完成的轮次在夜间 T2 被跳过，未处理轮次保留", async () => {
  resetProfileExtractionStatusCacheForTests();
  const walDir = await mkdtemp(join(tmpdir(), "wal-skip-test-"));
  await mkdir(walDir, { recursive: true });
  const actor = `test:skip-${Date.now()}`;
  const lines = [
    {
      ts: "2026-12-20T01:00:00.000Z",
      actorId: actor,
      userText: "我住在兴义。",
      assistantText: "记下了",
      messageId: "m-done",
      profileCandidate: true,
      eventId: "evt-done",
    },
    {
      ts: "2026-12-20T02:00:00.000Z",
      actorId: actor,
      userText: "我不吃香菜。",
      assistantText: "好的",
      messageId: "m-pending",
      profileCandidate: true,
      eventId: "evt-pending",
    },
  ];
  await writeFile(
    join(walDir, "2026-12-20.jsonl"),
    `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
    "utf8",
  );

  // 模拟 T1 已经在实时路径带着画像完成了「我住在兴义」的抽取（覆盖文本与 WAL 全文一致）
  markProfileExtractionDone(actor, "evt-done", "test-rev", "我住在兴义");

  const turns = await readWalTurns(actor, "", { walDir });
  assert.deepEqual(turns.map((t) => t.userText), ["我不吃香菜。"], "已 done 的轮次跳过，未完成的保留");

  // consolidateProfileFromWal：只把未完成的那轮送给 LLM
  const seen: string[] = [];
  const stats = await consolidateProfileFromWal(
    actor,
    {
      readProfile: () => "",
      applyOps: async () => true,
      extractFn: async (text) => {
        seen.push(text);
        return {
          decision: "decay",
          memories: [],
          commitments: [],
          corrections: [],
          understandings: [],
          facts: [],
          forget: [],
          referents: [],
          importance: 0.3,
        } as UnifiedExtraction;
      },
    },
    { walDir, checkpointFile: join(walDir, "ckpt.json") },
  );
  assert.equal(stats.candidates, 1, "T2 只消费未处理 backlog");
  assert.ok(seen.join("\n").includes("我不吃香菜"), "未处理轮次进 LLM");
  assert.ok(!seen.join("\n").includes("我住在兴义"), "已完成轮次不再重抽");
});