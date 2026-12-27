import Database from 'better-sqlite3';
for (const f of process.argv.slice(2)) {
  console.log('\n==', f);
  try {
    const db = new Database(f, { readonly: true });
    const tables = db.prepare("select name from sqlite_master where type='table'").all().map(r => r.name);
    for (const t of tables) {
      let c = 0;
      try { c = db.prepare(`select count(*) c from "${t}"`).get().c; } catch {}
      console.log(`${t}: ${c}`);
    }
    db.close();
  } catch (e) { console.log('ERR', e.message); }
}