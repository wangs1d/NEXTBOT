/** Default: read-only inventory. Apply is deliberately explicit and offline. */
import { realpath, stat } from "node:fs/promises";
import Database from "better-sqlite3";
import { inventorySqliteErasure, eraseActorSqlite } from "../src/agentic-memory/memory-erasure.js";

const args = process.argv.slice(2);
const value = (name: string) => args.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
const target = value("db"), actorId = value("actor");
if (!target || !actorId?.trim()) throw new Error("Required: --db=<existing SQLite file> --actor=<exact actor> [--apply --offline-maintenance --confirm-actor=<exact actor>]");
const apply = args.includes("--apply");
if (apply && (!args.includes("--offline-maintenance") || value("confirm-actor") !== actorId)) throw new Error("Apply requires stopped server, --offline-maintenance and matching --confirm-actor");
const path = await realpath(target);
if (!(await stat(path)).isFile()) throw new Error("DB must be an existing regular file");
const db = new Database(path, { readonly: !apply, fileMustExist: true });
try {
  const inventory = inventorySqliteErasure(db, actorId);
  console.log(JSON.stringify({ mode: apply ? "offline-sqlite-erasure" : "read-only-dry-run", path, actorId, inventory,
    result: apply ? eraseActorSqlite(db, actorId) : null,
    scope: "Exact actor in this file only. No automatic legacy aliases, raw files, backups or external index deletion." }, null, 2));
} finally { db.close(); }
