const Database = require('better-sqlite3');
const path = require('path');
const dir = process.env.APPDATA + '\\Nextbot\\data';
for (const f of ['usage-analytics.db','client-telemetry.db']) {
  try {
    const db = new Database(path.join(dir, f), { readonly: true });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r=>r.name);
    console.log(f, tables);
    for (const t of tables) {
      const cols = db.prepare(`PRAGMA table_info(${t})`).all().map(c=>c.name);
      console.log(' ', t, cols.join(','));
      const rows = db.prepare(`SELECT * FROM ${t} LIMIT 3`).all();
      console.log('   sample:', JSON.stringify(rows).slice(0,500));
    }
    db.close();
  } catch(e) { console.log(f, 'ERR', e.message); }
}
