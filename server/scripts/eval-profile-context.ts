/** Offline evaluation of independently labeled profile retrieval -> final prompt IDs.
 * node --import tsx server/scripts/eval-profile-context.ts --real-embedding [--out=path]
 * Uses synthetic fixtures only. No chat-model call, no production memory access.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import Database from "better-sqlite3";
import { StructuredFactStore, type FactTemporality } from "../src/agentic-memory/structured-fact-store.js";
import { makeEvidence } from "../src/agentic-memory/claim-metadata.js";
import { factCandidate } from "../src/agent/memory-context-candidate.js";
import { deriveMemoryNeeds, sensitiveMemoryAllowed } from "../src/agent/memory-needs.js";
import { rankProfileCandidates, profileFactsForQuery } from "../src/brain/profile-context-recall.js";
import { compileMemoryContext } from "../src/agent/memory-context-compiler.js";
import { ensureLocalEmbeddingEndpoint, embedViaLocalEndpoint, warmLocalEmbedding } from "../src/agentic-memory/local-embedding/local-embedding-endpoint.js";
import { writeTextAtomic } from "../src/storage/atomic-text.js";

interface Fixture {
  claims: Array<{ id: string; field: string; value: string; quote: string; temporal: FactTemporality; category?: string }>;
  cases: Array<{ id: string; query: string; expected: string[] }>;
}
const fixture = JSON.parse(await readFile(fileURLToPath(new URL("../test/fixtures/profile-recall-golden.json", import.meta.url)), "utf8")) as Fixture;
const real = process.argv.includes("--real-embedding");
if (real) {
  const endpoint = await ensureLocalEmbeddingEndpoint();
  if (!endpoint || !(await warmLocalEmbedding(45_000))) throw new Error("Local embedding unavailable; no accuracy claim can be made");
}
const db = new Database(":memory:");
const store = new StructuredFactStore(db);
const idMap = new Map<string, string>();
try {
  for (const claim of fixture.claims) {
    const result = store.applyFact({ actorId: "synthetic-eval", field: claim.field, value: claim.value, temporal: claim.temporal, category: claim.category,
      confidence: 0.9, metadata: { epistemicStatus: "self_reported", verification: "grounded", evidence: [makeEvidence({ id: claim.id, text: claim.quote, role: "user" }, claim.quote)!] } });
    if (result) idMap.set(result.fact.id, claim.id);
  }
  let tp = 0, fp = 0, fn = 0, exact = 0, sensitiveLeaks = 0;
  const rows = [];
  for (const item of fixture.cases) {
    const needs = deriveMemoryNeeds(item.query);
    const explicit = new Set(store.matchFactsInText("synthetic-eval", item.query).map((fact) => fact.field));
    const pool = profileFactsForQuery(store, "synthetic-eval", item.query).filter((fact) => sensitiveMemoryAllowed(fact.category, fact.field, item.query))
      .map((fact) => factCandidate(fact, 0, "candidate", explicit.has(fact.field) || item.query.includes(fact.field)));
    const ranked = needs.personalized ? await rankProfileCandidates(pool, item.query, { embed: real ? embedViaLocalEndpoint : async () => null, model: real ? "bge-small-zh-v1.5:512" : "lexical-only", rerank: async () => null }) : [];
    const compiled = compileMemoryContext({}, Date.now(), 1200, { candidates: ranked });
    const actual = compiled.trace.finalIds.map((id) => idMap.get(id) ?? id);
    tp += actual.filter((id) => item.expected.includes(id)).length;
    fp += actual.filter((id) => !item.expected.includes(id)).length;
    fn += item.expected.filter((id) => !actual.includes(id)).length;
    const match = [...actual].sort().join("|") === [...item.expected].sort().join("|");
    if (match) exact++;
    sensitiveLeaks += actual.filter((id) => ["health", "income"].includes(id) && !item.expected.includes(id)).length;
    rows.push({ id: item.id, expected: item.expected, actual, match, chars: compiled.chars });
  }
  const report = { mode: real ? "real-local-embedding" : "lexical-only", disclaimer: "Synthetic fixture metrics, not production accuracy; no extraction or answer-model evaluation", cases: rows.length,
    precision: tp + fp ? tp / (tp + fp) : null, recall: tp + fn ? tp / (tp + fn) : null, exactMatch: exact / rows.length, sensitiveLeaks, rows };
  const output = JSON.stringify(report, null, 2);
  const out = process.argv.find((arg) => arg.startsWith("--out="))?.slice(6);
  if (out) await writeTextAtomic(resolve(out), output + "\n");
  console.log(output);
} finally { db.close(); }
