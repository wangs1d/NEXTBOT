import Database from 'better-sqlite3';
const db = new Database(process.argv[2], { readonly: false });
for (const t of ['memory_injection_traces','hm_turns','memory_facts','memory_events','memory_docs']) {
  try {
    const cols = db.prepare(`pragma table_info(${t})`).all().map(c => c.name);
    const cnt = db.prepare(`select count(*) c from ${t}`).get().c;
    console.log('==', t, cnt, cols.join(','));
  } catch (e) { console.log('==', t, 'ERR', e.message); }
}