import assert from "node:assert/strict";
import test from "node:test";
import { computeToolsSignature } from "../src/tools/tool-search/catalog-version.js";
import { ToolSearchRunContext } from "../src/tools/tool-search/search-context.js";
import { buildDeferredCatalog } from "../src/tools/tool-search/catalog.js";
import { executeToolSearchBridge, recordToolSearchExecution } from "../src/tools/tool-search/handlers.js";
import { sharedHistoryStore, type HistoryFeedbackSample } from "../src/tools/tool-search/retrieval/history-score.js";
import { sparseBucketPairs } from "../src/tools/tool-search/knowledge-graph/sparse-pairs.js";
import { resetSessionToolOrderForTest, stabilizeToolOrderForSession } from "../src/external-model/openai-compatible-tool-loop.js";
import type { ChatCompletionTool } from "openai/resources/chat/completions";

const tool = (name: string, description = "test"): ChatCompletionTool => ({ type: "function", function: { name, description, parameters: { type: "object", properties: {} } } });
test("catalog signature is order-stable and invalidates on same-name schema/description changes", () => {
  const a = tool("a"), b = tool("b");
  assert.equal(computeToolsSignature([a, b]), computeToolsSignature([b, a]));
  assert.notEqual(computeToolsSignature([a]), computeToolsSignature([tool("a", "updated")]));
  const changed = structuredClone(a);
  if (changed.type === "function") changed.function.parameters = { type: "object", required: ["id"], properties: { id: { type: "string" } } };
  assert.notEqual(computeToolsSignature([a]), computeToolsSignature([changed]));
});

test("concurrent turns sharing a catalog retain independent feedback snapshots and deduplicate call IDs", () => {
  const a = new ToolSearchRunContext(), b = new ToolSearchRunContext();
  a.record("weather", ["weather", "search"]);
  b.record("payment", ["payment", "receipt"]);
  assert.equal(a.observe("search", "a1")?.rank, 1);
  assert.equal(b.observe("payment", "b1")?.snapshot.query, "payment");
  assert.equal(a.observe("search", "a1"), null);
  assert.equal(a.observe("other", "a2")?.rank, -1);
});

test("discover feedback records only actual chosen outcomes, deduplicates calls and ignores resident tools", async (t) => {
  const catalog = buildDeferredCatalog([tool("weather.get_local"), tool("market.quote")]);
  const run = new ToolSearchRunContext(), otherRun = new ToolSearchRunContext();
  const samples: HistoryFeedbackSample[] = [];
  t.mock.method(sharedHistoryStore, "record", async (sample: HistoryFeedbackSample) => { samples.push(sample); });
  await Promise.all([
    executeToolSearchBridge("tool_discover", { name: "weather.get_local" }, catalog, undefined, run),
    executeToolSearchBridge("tool_discover", { name: "market.quote" }, catalog, undefined, otherRun),
  ]);
  run.record("choose the second candidate", ["weather.get_local", "market.quote"]);
  recordToolSearchExecution(run, catalog, "resident.not_in_catalog", { callId: "resident", ok: false, latencyMs: 1 });
  const success = { callId: "chosen", ok: true, latencyMs: 123 };
  recordToolSearchExecution(run, catalog, "market_quote", success);
  recordToolSearchExecution(run, catalog, "market.quote", success);
  assert.deepEqual(samples.map(({ resource_id, success, latency_ms }) => ({ resource_id, success, latency_ms })), [
    { resource_id: "market.quote", success: true, latency_ms: 123 },
  ]);
  // A real execution in another turn must not consume this turn's snapshot.
  assert.equal(otherRun.observe("market.quote", "other-turn")?.snapshot.query, "name:market.quote");
  assert.equal(run.observe("weather.get_local", "untouched-top1")?.rank, 0);
  recordToolSearchExecution(otherRun, catalog, "market.quote", { callId: "actual-failure", ok: false, latencyMs: 50 });
  assert.deepEqual(samples.map(({ resource_id, success }) => ({ resource_id, success })), [
    { resource_id: "market.quote", success: true }, { resource_id: "market.quote", success: false },
  ]);
});

test("frozen face preserves order, refreshes descriptors, and masks revoked tools without resurrecting old schemas", () => {
  resetSessionToolOrderForTest();
  stabilizeToolOrderForSession([tool("a"), tool("b")], "runtime-schema", { mode: "lock" });
  const current = [tool("a", "new policy"), tool("b", "new schema")];
  const next = stabilizeToolOrderForSession([], "runtime-schema", { mode: "lock", currentTools: current, isHidden: (name) => name === "b" });
  assert.deepEqual(next, [current[0]]);
  const restored = stabilizeToolOrderForSession([], "runtime-schema", { mode: "lock", currentTools: current });
  assert.deepEqual(restored, current);
});

test("graph neighborhoods remain deterministic and linearly bounded at 1k and 10k resources", () => {
  for (const count of [1000, 10_000]) {
    const members = Array.from({ length: count }, (_, index) => `resource-${index}`);
    const pairs = [...sparseBucketPairs(members, 8)];
    assert.ok(pairs.length <= count * 8);
    assert.equal(new Set(pairs.map((pair) => JSON.stringify(pair))).size, pairs.length);
    assert.ok(pairs.every(([a, b]) => a !== b));
    assert.deepEqual([...sparseBucketPairs(members.slice(0, 100))], [...sparseBucketPairs(members.slice(0, 100).reverse())]);
  }
});
