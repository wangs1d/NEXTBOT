import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildLayeredSystemPrompt } from "../src/agent/prompt-builder.js";
import { AgentMemorySyncService } from "../src/services/agent-memory-sync-service.js";
import { dropExpiredCommitmentLines } from "../src/services/memory-record-utils.js";

// 存储文件放进系统临时目录，避免测试数据散落到仓库（见项目记忆：测试文件统一管理）
const storePath = join(mkdtempSync(join(tmpdir(), "memory-slots-")), "test-agent-memory-sync.json");

test("旧摘要写入 API 已删除：KV 不再有摘要槽写入入口", async () => {
  const service = new AgentMemorySyncService(storePath);

  assert.equal(
    typeof (service as unknown as Record<string, unknown>).appendMemorySummaryLine,
    "undefined",
    "no-op 摘要 API 应已删除",
  );
  assert.equal(
    typeof (service as unknown as Record<string, unknown>).replaceSummaryLines,
    "undefined",
    "旧摘要替换 API 应已删除",
  );

  const { entries } = service.getSnapshot("actor-1", [
    "memory_summary",
    "memory_preferences",
    "memory_commitments",
    "memory_facts",
    "session_recap",
  ]);
  for (const key of Object.keys(entries)) {
    assert.equal(entries[key], undefined, `${key} 不应再有写入者`);
  }
});

test("待办类旧字段不再渲染任何 prompt 块", () => {
  // 2026-12-31：待办/承诺/在办/日程/提醒回执整体下线，即使调用方塞入旧字段也不渲染。
  const prompt = buildLayeredSystemPrompt("base", {
    memoryOpenLoops: "提醒：明天交房租",
    memoryCommitments: "答应周五前交合同",
    memoryPending: "【在办】\n- 旧在办",
    activeGoals: "【在办目标】\n· 三亚行程",
    scheduleSnapshot: "【待触发日程·参考资料】\n- 明天 14:00 开车",
    reminderDeliveryReceipt: "【提醒触达回执】\n- 已送达「生日」",
  });
  assert.doesNotMatch(prompt, /未完成事项|待兑现承诺|待办与承诺|【在办】|在办目标|待触发日程|提醒触达回执/);
  assert.doesNotMatch(prompt, /明天交房租|周五前交合同|旧在办|三亚行程|明天 14:00|已送达「生日」/);

  const empty = buildLayeredSystemPrompt("base", {});
  assert.doesNotMatch(empty, /待兑现承诺/);
  assert.doesNotMatch(empty, /未完成事项/);
});



test("dropExpiredCommitmentLines drops only stale-dated lines, keeps undated ones", () => {
  const now = Date.parse("2026-09-24T12:00:00Z");
  const lines = [
    "[2026-09-24T10:00:00Z] [topic:chat] 承诺：明早八点送早报",
    "[2026-09-07T17:43:38Z] [topic:consolidate] 承诺：我会在00:50睡觉",
    "无时间戳的行不冤枉",
    "[not-a-date] [topic:chat] 解析失败也不冤枉",
  ];
  const kept = dropExpiredCommitmentLines(lines, now);
  assert.deepEqual(kept, [
    "[2026-09-24T10:00:00Z] [topic:chat] 承诺：明早八点送早报",
    "无时间戳的行不冤枉",
    "[not-a-date] [topic:chat] 解析失败也不冤枉",
  ]);
});

test("僵尸承诺在注入前被过滤（槽位已停写，保留读取侧兜底）", () => {
  const now = Date.now();
  const iso = (agoMs: number) => new Date(now - agoMs).toISOString();
  const stale = `[${iso(30 * 24 * 60 * 60 * 1000)}] [topic:consolidate] 承诺：我会在00:50睡觉`;
  const fresh = `[${iso(60 * 60 * 1000)}] [topic:chat] 承诺：明早八点送早报`;
  const kept = dropExpiredCommitmentLines([stale, fresh], now);
  assert.deepEqual(kept, [fresh]);
});
