// 2027-01-01 记忆引文方向修复（老婆事故）：
// 把 active episode summary 的裸引文前缀 `用户原话：` 改写为 `用户当时对助手说：`，
// 并同步 FTS 与向量 outbox（与 service.addEpisode 的落库口径一致：text = summary + topics）。
import { createRequire } from "module";
const require = createRequire("/opt/nextbot/server/");
const Database = require("better-sqlite3");
const { tokenize } = await import("/opt/nextbot/server/dist/services/memory-record-utils.js");

const DB_PATH = "/root/.local/share/Nextbot/data/agentic_memory/memory-primary.db";
const REV = "repair-20270101-deixis";
const CLARIFY_WIFE = "（指助手扮演「老婆」，不是用户要被叫老婆；助手当时已多次拒绝）";

const db = new Database(DB_PATH);
db.pragma("journal_mode = WAL");
db.pragma("busy_timeout = 5000");

const now = new Date().toISOString().replace("Z", "");
const rows = db
  .prepare(`SELECT id, actor_id, occurred_at, status, permanent, topics_json, summary FROM memory_episodes WHERE status = 'active' AND summary LIKE '用户原话：%'`)
  .all();
console.log("affected:", rows.length);
for (const r of rows) console.log("OLD", JSON.stringify(r));

const tx = db.transaction(() => {
  for (const r of rows) {
    let newText = r.summary.replace(/^用户原话：/, "用户当时对助手说：");
    if (newText.includes("老婆") && !newText.includes("不是用户要被叫老婆")) {
      newText += CLARIFY_WIFE;
    }
    const topics = (() => {
      try { return JSON.parse(r.topics_json ?? "null") ?? []; } catch { return []; }
    })();
    const embedText = `${newText} ${topics.join(" ")}`.trim();
    db.prepare(`UPDATE memory_episodes SET summary = ?, updated_at = ? WHERE id = ? AND actor_id = ?`)
      .run(newText, now, r.id, r.actor_id);
    db.prepare(`DELETE FROM memory_fts WHERE owner_kind = 'episode' AND owner_id = ? AND actor_id = ?`)
      .run(r.id, r.actor_id);
    db.prepare(`INSERT INTO memory_fts(owner_kind, owner_id, actor_id, tokens, text) VALUES('episode', ?, ?, ?, ?)`)
      .run(r.id, r.actor_id, tokenize(embedText).join(" "), embedText);
    db.prepare(`DELETE FROM memory_vectors WHERE owner_kind = 'episode' AND owner_id = ?`).run(r.id);
    db.prepare(`DELETE FROM memory_vector_outbox WHERE owner_kind = 'episode' AND owner_id = ?`).run(r.id);
    db.prepare(
      `INSERT INTO memory_vector_outbox(actor_id, owner_kind, owner_id, text, text_revision, status, attempts, created_at, updated_at)
       VALUES(?, 'episode', ?, ?, ?, 'pending', 0, ?, ?)`
    ).run(r.actor_id, r.id, embedText, REV, now, now);
    console.log("NEW", r.id, "->", newText);
  }
});
tx();
db.close();
console.log("done, rev:", REV);
