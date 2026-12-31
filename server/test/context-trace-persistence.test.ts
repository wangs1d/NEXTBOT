/**
 * 观测持久化 + 门控配置化契约（2026-12-31 夜）。
 *
 * 1) context-trace 按采样率把 trace 追加写入 NDJSON（cue/来源/drop reason/token），
 *    管理端可读到重启不丢的聚合；
 * 2) UNIFIED_RECALL_GATES 支持按 cue 类型用环境变量覆盖（便于按真实 trace 调阈值）。
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  clearContextTraces,
  contextTraceSampleRate,
  flushContextTracePersistenceForTest,
  readPersistedContextTrace,
  recordContextTrace,
} from "../src/agent/context-trace.js";
import { unifiedRecall, unifiedRecallGates } from "../src/agent/unified-recall.js";
import { ShortTermMemoryGatewayService } from "../src/services/short-term-memory-gateway.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("采样率：显式 env 优先，0 不落盘，1 全量落盘", () => {
  const prevRate = process.env.CONTEXT_TRACE_SAMPLE_RATE;
  const prevFile = process.env.CONTEXT_TRACE_FILE;
  const dir = mkdtempSync(join(tmpdir(), "nb-trace-persist-"));
  const file = join(dir, "trace.ndjson");
  try {
    process.env.CONTEXT_TRACE_FILE = file;
    process.env.CONTEXT_TRACE_SAMPLE_RATE = "0";
    assert.equal(contextTraceSampleRate(), 0);
    clearContextTraces();
    recordContextTrace({ recall: { triggered: true, cue: "implicit", injected: 1, tokens: 42 } });
    assert.equal(existsSync(file), false, "采样率 0 时不写文件");
  } finally {
    if (prevRate === undefined) delete process.env.CONTEXT_TRACE_SAMPLE_RATE;
    else process.env.CONTEXT_TRACE_SAMPLE_RATE = prevRate;
    if (prevFile === undefined) delete process.env.CONTEXT_TRACE_FILE;
    else process.env.CONTEXT_TRACE_FILE = prevFile;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("采样落盘：聚合 cue/来源/丢弃原因/token，重启也可读", async () => {
  const prevRate = process.env.CONTEXT_TRACE_SAMPLE_RATE;
  const prevFile = process.env.CONTEXT_TRACE_FILE;
  const dir = mkdtempSync(join(tmpdir(), "nb-trace-persist-"));
  const file = join(dir, "trace.ndjson");
  try {
    process.env.CONTEXT_TRACE_FILE = file;
    process.env.CONTEXT_TRACE_SAMPLE_RATE = "1";
    clearContextTraces();
    recordContextTrace({
      recall: {
        cue: "implicit",
        triggered: true,
        injected: 2,
        tokens: 120,
        sourceHits: { episodic: 1, history: 1 },
        droppedReasons: { below_threshold: 3 },
        durationMs: 12,
      },
    });
    recordContextTrace({
      recall: { cue: "explicit_recall", triggered: true, injected: 0, tokens: 0, droppedReason: "no_hit" },
    });
    recordContextTrace({ window: { keptMessages: 20, keptTurns: 10, droppedTurns: 2, bodyTokens: 900, tokenBudget: 6000 } });
    await flushContextTracePersistenceForTest();
    assert.equal(existsSync(file), true, "采样率 1 应写文件");

    const summary = readPersistedContextTrace();
    assert.equal(summary.lines, 3);
    assert.equal(summary.recall.calls, 2);
    assert.equal(summary.recall.triggered, 2);
    assert.equal(summary.recall.injectedCalls, 1);
    assert.equal(summary.recall.injectedItems, 2);
    assert.equal(summary.recall.totalTokens, 120);
    assert.equal(summary.recall.avgTokensWhenInjected, 120);
    assert.equal(summary.recall.cues.implicit, 1);
    assert.equal(summary.recall.cues.explicit_recall, 1);
    assert.equal(summary.recall.sourceHits.episodic, 1);
    assert.equal(summary.recall.droppedReasons.below_threshold, 3);
    assert.equal(summary.recall.droppedReasons.no_hit, 1);
    assert.equal(summary.window.trims, 1);
    assert.equal(
      summary.recent.find((t) => t.recall?.cue === "implicit")?.recall?.durationMs,
      12,
    );
  } finally {
    if (prevRate === undefined) delete process.env.CONTEXT_TRACE_SAMPLE_RATE;
    else process.env.CONTEXT_TRACE_SAMPLE_RATE = prevRate;
    if (prevFile === undefined) delete process.env.CONTEXT_TRACE_FILE;
    else process.env.CONTEXT_TRACE_FILE = prevFile;
    await sleep(20);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("门控配置化：环境变量可按 cue 覆盖阈值，非法值回落默认", async () => {
  const prev = process.env.RECALL_GATE_IMPLICIT;
  assert.equal(unifiedRecallGates().implicit, 0.5);
  process.env.RECALL_GATE_IMPLICIT = "0.99";
  try {
    assert.equal(unifiedRecallGates().implicit, 0.99);
    const dir = mkdtempSync(join(tmpdir(), "nb-gate-env-"));
    const gw = new ShortTermMemoryGatewayService(join(dir, "stm.json"));
    await gw.load();
    try {
      const sid = "s-gate";
      gw.reconcileTaskAfterTurn(sid, "我下周末打算去苏州徒步，顺便去平江路逛逛", "苏州不错。");
      const res = await unifiedRecall({
        actorId: "u-gate",
        sessionId: sid,
        query: "这周末想出去走走",
        scene: "prompt",
        deps: { gateway: gw as never, primary: null, persistence: null, skipSemantic: true, windowText: "" },
      });
      assert.equal(res.cue, "implicit");
      assert.equal(res.hits.length, 0, "阈值抬到 0.99 后隐式命中被门控挡掉");
    } finally {
      try { await gw.flush(); } catch { /* ignore */ }
      await sleep(30);
      rmSync(dir, { recursive: true, force: true });
    }
    process.env.RECALL_GATE_IMPLICIT = "1.5";
    assert.equal(unifiedRecallGates().implicit, 0.5, "越界值回落默认");
  } finally {
    if (prev === undefined) delete process.env.RECALL_GATE_IMPLICIT;
    else process.env.RECALL_GATE_IMPLICIT = prev;
  }
});
