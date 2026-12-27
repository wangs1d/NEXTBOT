import Database from 'better-sqlite3';
const db = new Database(process.argv[2], { readonly: true });
console.log(JSON.stringify(db.prepare("select name,type from sqlite_master where type in ('table','view')").all(), null, 2));