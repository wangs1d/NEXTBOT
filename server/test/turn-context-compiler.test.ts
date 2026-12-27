import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { compileMemoryContext } from "../src/agent/memory-context-compiler.js";
import {
  buildConversationCoverage,
  compileTurnShortTermContext,
  conversationFingerprint,
} from "../src/agent/turn-context-compiler.js";
import type { MemoryContextCandidate } from "../src/agent/memory-context-candidate.js";

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

test("同一近期事件在原文、工作记忆与 STM 中只保留一种 Prompt 表示", () => {
  const walk = "我出来散步了";
  const coverage = buildConversationCoverage([
    { role: "user", content: walk, metadata: { clientMessageId: "turn-walk" } },
    { role: "assistant", content: "好，散步时也可以顺手记录想法。" },
  ]);
  const compiled = compileTurnShortTermContext({
    coverage,
    workingMemorySummary: `${walk}\n活跃目标：记录散步时的想法`,
    sessionTaskContext: `${walk}\ncurrent-focus: 记录散步时的想法`,
  });

  const finalText = [
    coverage.text,
    compiled.workingMemorySummary,
    compiled.sessionTaskContext,
  ].filter(Boolean).join("\n");
  assert.equal(occurrences(finalText, walk), 1);
  assert.ok(finalText.includes("活跃目标：记录散步时的想法"));
  assert.deepEqual(compiled.trace.coveredTurnIds, ["turn-walk"]);
  assert.ok(compiled.trace.coveredLinesDropped >= 2);
});

test("rolling recap 与长期候选使用同一覆盖账本，不把窗口外事件再次召回", () => {
  const walk = "我出来散步了";
  const coverage = buildConversationCoverage([
    {
      role: "system",
      content: `[session-recap]\nEarlier conversation recap:\n- [2026/12/25 周四 20:07] 用户：${walk}`,
    },
    { role: "user", content: "倒是挺想有一个机器人的" },
  ]);
  const candidate: MemoryContextCandidate = {
    id: "episode:walk",
    source: "recall",
    section: "recall",
    text: walk,
    relevance: 0.9,
    reason: "test",
  };
  const compiled = compileMemoryContext({}, Date.now(), 1200, {
    candidates: [candidate],
    conversationFingerprints: coverage.fingerprints,
  });
  assert.equal(compiled.memory.memoryRecall, undefined);
  assert.equal(compiled.trace.decisions[0]?.reason, "covered_by_thread");
});

test("覆盖去重只处理同源副本，不吞掉新的有效工作状态", () => {
  const coverage = buildConversationCoverage([{ role: "user", content: "我出来散步了" }]);
  const compiled = compileTurnShortTermContext({
    coverage,
    workingMemorySummary: "活跃目标：完成记忆架构根修",
    sessionTaskContext: "current-focus: 验证真实对话回归",
  });
  assert.ok(compiled.workingMemorySummary?.includes("记忆架构根修"));
  assert.ok(compiled.sessionTaskContext?.includes("真实对话回归"));
});

test("指纹剥离 recap 排版与角色，但不改变内容语义", () => {
  assert.equal(
    conversationFingerprint("- [2026/12/25 周四 20:07] 用户：我出来散步了"),
    conversationFingerprint("我出来散步了"),
  );
  assert.notEqual(
    conversationFingerprint("用户：我出来散步了"),
    conversationFingerprint("用户：我回家吃饭了"),
  );
});

test("主库情景/日志固化候选的日期与来源前缀不阻断同源覆盖", () => {
  const walk = "我出来散步了。";
  const coverage = buildConversationCoverage([{ role: "user", content: walk }]);
  for (const text of [
    "（2026-12-25）我出来散步了。",
    "（2026-12-25 原始记录）我出来散步了。",
    "[日志固化 2026-12-25 20:07·用户] 我出来散步了。",
    "日志固化 2026-12-25 20:07·用户：我出来散步了。",
  ]) {
    assert.ok(coverage.fingerprints.has(conversationFingerprint(text)), text);
    const compiled = compileMemoryContext({}, Date.now(), 1200, {
      candidates: [{ id: `recall:${text}`, source: "recall", section: "recall", text, relevance: 0.9, reason: "test" }],
      conversationFingerprints: coverage.fingerprints,
    });
    assert.equal(compiled.memory.memoryRecall, undefined, text);
    assert.equal(compiled.trace.decisions[0]?.reason, "covered_by_thread", text);
  }
});

test("今日摘要源码与装配入口已整条移除", () => {
  const srcRoot = existsSync(join(process.cwd(), "server", "src"))
    ? join(process.cwd(), "server", "src")
    : join(process.cwd(), "src");
  assert.equal(existsSync(join(srcRoot, "services/daily-digest-service.ts")), false);
  const assembler = readFileSync(join(srcRoot, "agent/prompt-assembler.ts"), "utf8");
  const turnLifecycle = readFileSync(join(srcRoot, "agent/turn-lifecycle.ts"), "utf8");
  const nightly = readFileSync(join(srcRoot, "services/nightly-memory-task-service.ts"), "utf8");
  assert.ok(!assembler.includes("今日摘要"));
  assert.ok(!turnLifecycle.includes("getDailyDigestService"));
  assert.ok(!nightly.includes("consolidateDayRecap"));
});
