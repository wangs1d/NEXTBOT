import Database from 'better-sqlite3';
const db = new Database(process.argv[2], { readonly: true });
const q = (sql) => { try { console.log(sql, '=>', JSON.stringify(db.prepare(sql).all()).slice(0, 1000)); } catch(e){ console.log(sql, 'ERR', e.message); } };
for (const t of ['commitments','important_dates','memory_docs','memory_events','memory_kv_slots','memory_injection_traces']) {
  q(`select * from ${t} limit 2`);
  try { console.log(t, 'actors:', JSON.stringify(db.prepare(`select actor_id, count(*) c from ${t} group by actor_id`).all())); } catch(e) { try { console.log(t, 'cols', db.prepare(`pragma table_info(${t})`).all().map(c=>c.name).join(',')); } catch {} }
}