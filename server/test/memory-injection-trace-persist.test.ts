import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  persistMemoryInjectionTrace,
  readInjectionTraceStats,
  resetMemoryInjectionTraceDbForTests,
} from "../src/agent/memory-injection-trace.js";
import type { MemoryCompileTrace } from "../src/agent/memory-context-compiler.js";

const trace: MemoryCompileTrace = {
  version: 1,
  decisions: [
    { id: "fact:1", source: "fact", reason: "selected", selected: true, relevance: 0.9, evidenceIds: ["e1"] },
    { id: "legacy:recall:1", source: "recall", reason: "budget", selected: false, relevance: 0.5, evidenceIds: [] },
    { id: "legacy:recall:2", source: "recall", reason: "duplicate", selected: false, relevance: 0.4, evidenceIds: [] },
  ],
  finalIds: ["fact:1"],
  chars: 120,
  estimatedTokens: 90,
  budgetChars: 1200,
};

test("注入轨迹采样落盘：只存 id/原因，统计能给出拒绝分布", async () => {
  const dir = await mkdtemp(join(tmpdir(), "mem-trace-"));
  process.env.NEXTBOT_DATA_DIR = dir;
  process.env.AGENT_MEMORY_TRACE_SAMPLE_RATE = "1";
  try {
    persistMemoryInjectionTrace("u1", "s1", "我之前说过什么", "rev-1", trace);
    const dbPath = join(dir, "agentic_memory", "agentic-memory.db");
    const db = new Database(dbPath);
    try {
      const stats = readInjectionTraceStats(db);
      assert.equal(stats.traces, 1);
      assert.equal(stats.avgChars, 120);
      assert.equal(stats.selectedDistinct, 1);
      assert.deepEqual(
        stats.reasons.map((r) => r.reason).sort(),
        ["budget", "duplicate"],
      );
      const row = db.prepare("SELECT * FROM memory_injection_traces").get() as Record<string, unknown>;
      assert.equal(row.query_hash === "我之前说过什么", false, "不存原话");
      assert.equal(typeof row.query_hash, "string");
      assert.equal(String(row.session_hash).includes("s1"), false, "不存原始会话 id");
    } finally {
      db.close();
    }
  } finally {
    delete process.env.NEXTBOT_DATA_DIR;
    delete process.env.AGENT_MEMORY_TRACE_SAMPLE_RATE;
    resetMemoryInjectionTraceDbForTests();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});
