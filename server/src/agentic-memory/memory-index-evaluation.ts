import { performance } from "node:perf_hooks";
import type { MemoryIndex } from "./memory-index.js";

export interface MemoryEvalCase { id: string; actorId: string; query: string; relevant: string[]; forbidden?: string[] }
/** Provider-neutral ranking evaluator. Labels are independent of retrieval;
 * caller controls fixtures/adapters, so production is never opened implicitly. */
export async function evaluateMemoryIndex(index: Pick<MemoryIndex, "search">, cases: MemoryEvalCase[], k = 5) {
  if (!Number.isInteger(k) || k < 1 || !cases.length) throw new Error("Evaluation requires cases and positive integer K");
  const rows = [];
  for (const item of cases) {
    const start = performance.now();
    const hits = (await index.search(item.query, { filters: { user_id: item.actorId }, topK: k })).results ?? [];
    const latencyMs = performance.now() - start;
    const ids = [...new Set(hits.slice(0, k).map((hit) => hit.id))];
    const relevant = new Set(item.relevant);
    const matched = ids.filter((id) => relevant.has(id)).length;
    const first = ids.findIndex((id) => relevant.has(id));
    rows.push({ id: item.id, actual: ids, recallAtK: relevant.size ? matched / relevant.size : null,
      reciprocalRank: first < 0 ? 0 : 1 / (first + 1),
      incorrect: ids.filter((id) => !relevant.has(id)).length,
      forbidden: ids.filter((id) => item.forbidden?.includes(id)).length,
      crossActor: hits.filter((hit) => hit.metadata?.actorId && hit.metadata.actorId !== item.actorId).length,
      returned: ids.length, latencyMs });
  }
  const positive = rows.filter((row) => row.recallAtK !== null);
  const returned = rows.reduce((n, row) => n + row.returned, 0);
  const latencies = rows.map((row) => row.latencyMs).sort((a, b) => a - b);
  return { cases: rows.length, k,
    recallAtK: positive.length ? positive.reduce((n, row) => n + row.recallAtK!, 0) / positive.length : null,
    mrr: positive.length ? positive.reduce((n, row) => n + row.reciprocalRank, 0) / positive.length : null,
    incorrectRate: returned ? rows.reduce((n, row) => n + row.incorrect, 0) / returned : 0,
    forbidden: rows.reduce((n, row) => n + row.forbidden, 0), crossActor: rows.reduce((n, row) => n + row.crossActor, 0),
    p50LatencyMs: latencies[Math.floor((latencies.length - 1) * .5)], p95LatencyMs: latencies[Math.ceil((latencies.length - 1) * .95)], rows };
}
