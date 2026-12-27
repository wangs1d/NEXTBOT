import Database from 'better-sqlite3';
const db = new Database(process.argv[2], { readonly: true });
console.log('== injection traces');
for (const r of db.prepare("select * from memory_injection_traces order by id desc limit 5").all()) console.log(JSON.stringify(r));
console.log('== facts basic slots');
const rows = db.prepare("select id,actor_id,entity,predicate,value,category,temporal,status,usage_policy,confidence,observed_at,updated_at,metadata_json from memory_facts where actor_id=? and (predicate like '%姓名%' or predicate like '%名字%' or predicate like '%年龄%' or predicate like '%生日%' or predicate like '%称呼%' or predicate like '%出生%') order by updated_at desc").all('2378709729@qq.com');
for (const r of rows) console.log(JSON.stringify(r));
console.log('== all active facts (brief)');
for (const r of db.prepare("select predicate,value,category,usage_policy,status,temporal from memory_facts where actor_id=? order by predicate").all('2378709729@qq.com')) console.log(JSON.stringify(r));