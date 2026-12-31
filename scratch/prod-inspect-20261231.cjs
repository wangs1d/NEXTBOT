// 线上主库只读探查（2026-12-31）：列出活跃事实、表结构。跑完即删。
const Database = require("/opt/nextbot/node_modules/better-sqlite3");
const db = new Database("/root/.local/share/Nextbot/data/agentic_memory/memory-primary.db", { readonly: true });
const rows = db.prepare("SELECT id, actor_id, predicate, value, source_ref, metadata_json FROM memory_facts WHERE status = 'active' ORDER BY actor_id").all();
for (const r of rows) {
  console.log(`${r.id} | ${r.actor_id} | ${r.predicate} = ${String(r.value).slice(0, 40)} | ${r.source_ref}`);
}
const cols = (t) => db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name).join(",");
console.log("relations:", cols("memory_relations"));
console.log("fts:", cols("memory_fts"));
console.log("vectors:", cols("memory_vectors"));
console.log("outbox:", cols("memory_vector_outbox"));
console.log("fact_evidence:", cols("memory_fact_evidence"));
db.close();
