/**
 * 记忆板块分源优化前后对比评估（2026-12-31）。
 *
 * 用法（在 server/ 下）：
 *   npx tsx scripts/eval-memory-boards-compare.ts --db ../scratch/prod-db-20261231/memory-primary.db \
 *     --out ../scratch/memory-boards-compare.json
 *
 * 度量三件事（同一份线上主库快照 + 同一份 26 条写入回归夹具）：
 *   1. 历史事实按板块归类：多少进了画像板块、多少是旧自由谓词 / 理解推测；
 *   2. 旧写入通道的条目过新准入后：多少被拒（含原因分布与示例）；
 *   3. 固定回放夹具 grounding 后：理解/事实里会被新准入拦下多少。
 *
 * 只读数据库快照，不连生产、不调模型。
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import Database from "better-sqlite3";

import { boardOfFact, admitProfileFactWrite, admitUnderstandingWrite, isUnderstandingFact } from "../src/memory-primary/memory-boards.js";
import { normalize, parseJsonObject } from "../src/agentic-memory/unified-extractor.js";
import { groundUnifiedExtraction } from "../src/agentic-memory/claim-grounding.js";
import { resolveExtractorRevision } from "../src/agentic-memory/extractor-revision.js";

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((item) => item.startsWith(prefix));
  if (hit) return hit.slice(prefix.length);
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0) return process.argv[i + 1];
  return undefined;
}

const dbPath = resolve(arg("db") ?? "data/agentic_memory/memory-primary.db");
const outPath = resolve(arg("out") ?? "../scratch/memory-boards-compare.json");

const db = new Database(dbPath, { readonly: true });
type Row = {
  id: string;
  actor_id: string;
  predicate: string;
  value: string;
  category: string | null;
  status: string;
  confidence: number | null;
  source_ref: string | null;
  metadata_json: string | null;
};
const facts = db.prepare("SELECT id, actor_id, predicate, value, category, status, confidence, source_ref, metadata_json FROM memory_facts").all() as Row[];
const episodeCount = (db.prepare("SELECT COUNT(*) AS n FROM memory_episodes").get() as { n: number }).n;
const activeEpisodes = (db.prepare("SELECT COUNT(*) AS n FROM memory_episodes WHERE status = 'active'").get() as { n: number }).n;
const relationCount = (db.prepare("SELECT COUNT(*) AS n FROM memory_relations").get() as { n: number }).n;
const commitmentCount = (db.prepare("SELECT COUNT(*) AS n FROM commitments").get() as { n: number }).n;

function metaOf(row: Row): Record<string, unknown> {
  try {
    return JSON.parse(row.metadata_json || "{}") as Record<string, unknown>;
  } catch {
    return {};
  }
}

const byStatus: Record<string, number> = {};
const byBoard: Record<string, number> = {};
const activeByBoard: Record<string, number> = {};
const legacyFreeform: Array<{ predicate: string; value: string; source: string | null; status: string }> = [];
const insightKinds: Record<string, number> = {};
for (const f of facts) {
  byStatus[f.status] = (byStatus[f.status] ?? 0) + 1;
  const board = boardOfFact({
    category: (f.category ?? undefined) as never,
    predicate: f.predicate,
    metadata: metaOf(f) as never,
  });
  byBoard[board] = (byBoard[board] ?? 0) + 1;
  if (f.status === "active") activeByBoard[board] = (activeByBoard[board] ?? 0) + 1;
  if (board === "legacy-freeform") {
    legacyFreeform.push({ predicate: f.predicate, value: f.value, source: f.source_ref, status: f.status });
  }
  if (board === "insight") {
    const meta = metaOf(f);
    const kind = String(meta.understandingKind ?? meta.kind ?? "other");
    insightKinds[kind] = (insightKinds[kind] ?? 0) + 1;
  }
}

// ── 旧自动写入通道的条目过新准入 ────────────────────────────────
const AUTO_SOURCE = /nightly-extract|nightly_batch|^legacy:|profile_op|unified_extract|^profile:nightly/;
let autoTotal = 0;
let autoAdmitted = 0;
let autoRejected = 0;
const rejectReasons: Record<string, number> = {};
const rejectedSamples: Array<{ board: string; predicate: string; value: string; reason: string; source: string | null }> = [];
for (const f of facts) {
  const src = f.source_ref ?? "";
  if (!AUTO_SOURCE.test(src)) continue;
  if (f.status === "forgotten") continue;
  autoTotal += 1;
  const meta = metaOf(f);
  const maybeFact = { category: (f.category ?? undefined) as never, predicate: f.predicate, metadata: meta as never };
  if (isUnderstandingFact(maybeFact)) {
    const kind = String(meta.understandingKind ?? "other");
    const r = admitUnderstandingWrite({
      kind,
      confidence: typeof f.confidence === "number" ? f.confidence : null,
      sourceRef: src,
    });
    if (r.admit) autoAdmitted += 1;
    else {
      autoRejected += 1;
      const reason = r.reason ?? "rejected";
      rejectReasons[reason] = (rejectReasons[reason] ?? 0) + 1;
      rejectedSamples.push({ board: "insight", predicate: f.predicate, value: f.value.slice(0, 60), reason, source: f.source_ref });
    }
  } else {
    const r = admitProfileFactWrite({ predicate: f.predicate, sourceRef: src });
    if (r.admit) autoAdmitted += 1;
    else {
      autoRejected += 1;
      const reason = r.reason ?? "rejected";
      rejectReasons[reason] = (rejectReasons[reason] ?? 0) + 1;
      rejectedSamples.push({ board: "profile", predicate: f.predicate, value: f.value.slice(0, 60), reason, source: f.source_ref });
    }
  }
}

// ── 固定夹具 replay：grounding 后有多少会被新准入拦下 ──────────
const fixturePath = resolve("test/fixtures/memory-write-golden.jsonl");
const lines = readFileSync(fixturePath, "utf8").split("\n").filter(Boolean);
const fixtureStats = {
  cases: 0,
  groundedFacts: 0,
  factsBlockedByBoard: 0,
  groundedUnderstandings: 0,
  understandingBlockedByDurableKind: 0,
  understandingBlockedByConfidence: 0,
  blockedSamples: [] as Array<{ caseId: string; kind: string; topic: string; reason: string }>,
};
for (const line of lines) {
  const c = JSON.parse(line) as { id: string; text: string; recorded?: { modelOutput?: unknown } };
  fixtureStats.cases += 1;
  const raw = typeof c.recorded?.modelOutput === "string"
    ? parseJsonObject(c.recorded.modelOutput)
    : (c.recorded?.modelOutput as Record<string, unknown> | undefined);
  if (!raw) continue;
  const normalized = normalize(raw as never);
  if (!normalized) continue;
  const grounded = groundUnifiedExtraction(normalized, c.text, { sourceRef: "unified_extract" });
  for (const f of grounded.facts) {
    fixtureStats.groundedFacts += 1;
    const r = admitProfileFactWrite({ predicate: f.field, sourceRef: "unified_extract" });
    if (!r.admit) {
      fixtureStats.factsBlockedByBoard += 1;
      fixtureStats.blockedSamples.push({ caseId: c.id, kind: "fact", topic: f.field, reason: r.reason ?? "" });
    }
  }
  for (const u of grounded.understandings) {
    fixtureStats.groundedUnderstandings += 1;
    const r = admitUnderstandingWrite({
      kind: u.kind,
      confidence: typeof u.confidence === "number" ? u.confidence : null,
      sourceRef: "unified_extract",
    });
    if (!r.admit) {
      if (r.reason === "low_confidence") fixtureStats.understandingBlockedByConfidence += 1;
      else fixtureStats.understandingBlockedByDurableKind += 1;
      fixtureStats.blockedSamples.push({ caseId: c.id, kind: `understanding:${u.kind}`, topic: u.topic, reason: r.reason ?? "" });
    }
  }
}

const report = {
  generatedAt: new Date().toISOString(),
  extractorRevision: resolveExtractorRevision(),
  db: dbPath,
  boards: {
    factsByStatus: byStatus,
    factsByBoard: byBoard,
    activeFactsByBoard: activeByBoard,
    insightKinds,
    episodes: { total: episodeCount, active: activeEpisodes },
    relations: relationCount,
    commitments: commitmentCount,
  },
  legacyFreeform: {
    count: legacyFreeform.length,
    rows: legacyFreeform,
  },
  autoWriteAdmission: {
    total: autoTotal,
    admitted: autoAdmitted,
    rejected: autoRejected,
    rejectRate: autoTotal > 0 ? Number((autoRejected / autoTotal).toFixed(4)) : 0,
    rejectReasons,
    rejectedSamples,
  },
  fixtureReplay: fixtureStats,
};

writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
db.close();
console.log(JSON.stringify({
  out: outPath,
  facts: facts.length,
  byStatus,
  byBoard,
  activeByBoard,
  insightKinds,
  autoWriteAdmission: { total: autoTotal, admitted: autoAdmitted, rejected: autoRejected, rejectReasons },
  fixtureReplay: {
    cases: fixtureStats.cases,
    groundedFacts: fixtureStats.groundedFacts,
    factsBlockedByBoard: fixtureStats.factsBlockedByBoard,
    groundedUnderstandings: fixtureStats.groundedUnderstandings,
    understandingBlockedByDurableKind: fixtureStats.understandingBlockedByDurableKind,
    understandingBlockedByConfidence: fixtureStats.understandingBlockedByConfidence,
  },
  episodes: { total: episodeCount, active: activeEpisodes },
}, null, 2));
