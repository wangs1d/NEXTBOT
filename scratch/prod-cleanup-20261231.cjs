// 线上主库清理（2026-12-31）：归档两条污染事实 + 清理对应派生缓存。
// 语义与上一次 cleanup 一致：status=archived，保留可追溯，清 FTS/向量/outbox/relations。
const fs = require("node:fs");
const Database = require("/opt/nextbot/node_modules/better-sqlite3");

const DATA = "/root/.local/share/Nextbot/data";
const dbPath = `${DATA}/agentic_memory/memory-primary.db`;
const now = new Date().toISOString();
const targets = [
  { actor: "2282178194@qq.com", predicate: "嗯的别重复了", reason: "nightly-freeform-noise" },
  { actor: "2378709729@qq.com", predicate: "爱好", valueLike: "喜欢刘浩存%", reason: "fandom-joke-not-profile" },
];

const db = new Database(dbPath);
const findActive = db.prepare(
  "SELECT id, actor_id, predicate, value, metadata_json FROM memory_facts WHERE status = 'active' AND actor_id = ? AND predicate = ?",
);
const updateFact = db.prepare(
  "UPDATE memory_facts SET status = 'archived', valid_to = ?, updated_at = ?, metadata_json = ? WHERE id = ?",
);
const delFts = db.prepare("DELETE FROM memory_fts WHERE owner_kind = 'fact' AND owner_id = ?");
const delVec = db.prepare("DELETE FROM memory_vectors WHERE owner_kind IN ('fact','fact_predicate','fact_evidence') AND owner_id = ?");
const delOutbox = db.prepare("DELETE FROM memory_vector_outbox WHERE owner_kind IN ('fact','fact_predicate','fact_evidence') AND owner_id = ?");
const supersedeRels = db.prepare(
  "UPDATE memory_relations SET status = 'superseded', valid_to = ?, updated_at = ? WHERE fact_id = ? AND status = 'active'",
);

const removed = [];
const tx = db.transaction(() => {
  for (const t of targets) {
    const rows = findActive.all(t.actor, t.predicate);
    for (const r of rows) {
      if (t.valueLike && !String(r.value).startsWith(t.valueLike.replace("%", ""))) continue;
      let meta = {};
      try { meta = JSON.parse(r.metadata_json || "{}"); } catch {}
      meta.archiveBatch = "boards-20261231";
      meta.archiveReason = t.reason;
      meta.archivedAt = now;
      updateFact.run(now, now, JSON.stringify(meta), r.id);
      delFts.run(r.id);
      delVec.run(r.id);
      delOutbox.run(r.id);
      supersedeRels.run(now, now, r.id);
      // 指向该事实的 supersede 引用清理无需；证据行保留作历史
      removed.push({ id: r.id, actor: r.actor_id, predicate: r.predicate, value: r.value });
    }
  }
});
tx();

// 清派生分类缓存（profile-categories.json / profile-lines-meta.json）里对应键
const dirs = fs.readdirSync(`${DATA}/user_profiles`, { withFileTypes: true }).filter((d) => d.isDirectory());
const cacheRemoved = [];
for (const d of dirs) {
  for (const file of ["profile-categories.json", "profile-lines-meta.json"]) {
    const p = `${DATA}/user_profiles/${d.name}/${file}`;
    if (!fs.existsSync(p)) continue;
    let obj;
    try { obj = JSON.parse(fs.readFileSync(p, "utf8")); } catch { continue; }
    let changed = false;
    for (const key of Object.keys(obj)) {
      if (/刘浩存|女星照片/.test(key) || /嗯的别重复了/.test(key)) {
        delete obj[key];
        changed = true;
        cacheRemoved.push(`${d.name}/${file}:${key}`);
      }
    }
    if (changed) fs.writeFileSync(p, JSON.stringify(obj), "utf8");
  }
}

console.log(JSON.stringify({ archived: removed, cacheRemoved }, null, 2));
db.close();
