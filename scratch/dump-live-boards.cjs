const Database = require("better-sqlite3");
const db = new Database("E:/ws-project/NextBot/scratch/prod-db-20261231-live/memory-primary.db", { readonly: true });
console.log("==== 活跃事实（现在真实存在的长期记忆，逐条原文） ====");
const act = db.prepare("select actor_id,predicate,value,category,confidence,source_ref,metadata_json,updated_at from memory_facts where status='active' order by actor_id,predicate").all();
const byActor = {};
for (const r of act) (byActor[r.actor_id] = byActor[r.actor_id] || []).push(r);
for (const [a, rs] of Object.entries(byActor)) {
  console.log(`\n--- ${a}（${rs.length} 条）`);
  for (const r of rs) {
    let m = {}; try { m = JSON.parse(r.metadata_json || "{}"); } catch {}
    const kind = m.kind === "understanding" ? " [理解]" : "";
    console.log(`  ${r.predicate} = ${r.value}  (conf=${r.confidence}, src=${r.source_ref}${kind})`);
  }
}
console.log("\n==== 已归档的污染记忆（优化前真实写入过的垃圾，逐条原文+来源） ====");
const arch = db.prepare("select actor_id,predicate,value,source_ref,metadata_json from memory_facts where status='archived' order by actor_id,updated_at").all();
const poll = arch.filter(r => {
  let m = {}; try { m = JSON.parse(r.metadata_json || "{}"); } catch {}
  return m.archiveReason || m.archiveBatch;
});
for (const r of poll) {
  let m = {}; try { m = JSON.parse(r.metadata_json || "{}"); } catch {}
  console.log(`  [${r.actor_id}] ${r.predicate} = ${(r.value||"").slice(0,70)}  (src=${r.source_ref}, 原因=${m.archiveReason||"?"})`);
}
console.log(`\n归档总数=${poll.length}/${arch.length}`);
// episodes
const ep = db.prepare("select count(*) c, sum(case when permanent=1 then 1 else 0 end) perm from memory_episodes").get();
console.log("情景记忆:", JSON.stringify(ep));
