import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMemoryPrimaryService } from "../src/memory-primary/index.js";
import { unifiedRecall } from "../src/agent/unified-recall.js";
import { idfWeightedCoverage } from "../src/agent/recall-query-expansion.js";

const dir = mkdtempSync(join(tmpdir(), "nb-debug4-"));
const primary = createMemoryPrimaryService(join(dir, "memory.db"), { embed: async () => null });
const ACTOR = "debug@test";
for (const f of [
  { predicate: "称呼", value: "大哥" },
  { predicate: "姓名", value: "王铭川", statement: "我叫王铭川" },
  { predicate: "年龄", value: "31岁" },
  { predicate: "生日", value: "1995年3月8日" },
  { predicate: "职业", value: "软件工程师" },
  { predicate: "居住地", value: "贵州省兴义市" },
  { predicate: "重仓股", value: "贵州茅台（600519，占持仓45%）" },
]) {
  let sourceEventId: string | undefined;
  if (f.statement) {
    sourceEventId = primary.recordEvent(ACTOR, {
      speakerRole: "user",
      text: f.statement,
      eventTime: "2026-12-20T08:00:00.000Z",
      observedAt: "2026-12-20T08:00:00.000Z",
    }).id;
  }
  primary.recordFact(ACTOR, {
    entity: "user", predicate: f.predicate, value: f.value, temporal: "current",
    confidence: 0.95, category: null, manual: true,
    observedAt: "2026-12-20T08:00:00.000Z", sourceRef: "scenario_seed",
    ...(sourceEventId ? { sourceEventId, evidence: { quote: f.statement!, eventId: sourceEventId, speakerRole: "user" as const } } : {}),
  });
}
const df = primary.tokenDocumentFrequency(ACTOR);
console.log("DF 我叫:", df.get("我叫"), "什么:", df.get("什么"), "名字:", df.get("名字"), "词元数:", df.size);
console.log("idfCoverage(query, 我叫王铭川):", idfWeightedCoverage("我叫什么名字", text(df), df).toFixed(3));

function text(_df: unknown): string {
  return "我叫王铭川";
}

const r = await unifiedRecall({
  actorId: ACTOR, query: "我叫什么名字", scene: "prompt", scope: "all", limit: 8, disableImplicit: true,
  deps: { primary, skipSemantic: true, persistence: null, gateway: null, windowText: "" },
});
console.log("cue:", r.cue, "hits:", r.hits.length);
for (const h of r.hits) console.log(" HIT:", h.source, h.relevance.toFixed(2), h.text?.slice(0, 40));
for (const d of r.dropped) console.log(" DROP:", d.reason, d.id?.slice(0, 24), d.relevance);
