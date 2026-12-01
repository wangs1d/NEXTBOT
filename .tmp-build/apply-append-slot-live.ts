import { copyFile, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import Database from "better-sqlite3";

import { AgentMemorySyncService } from "../server/src/services/agent-memory-sync-service.js";
import { AppendSlotStore, migrateAppendSlotsFromKv, type LegacySlotKv } from "../server/src/agentic-memory/append-slot-kv.js";

const DATA = "D:/AppData/Nextbot/data";
const file = join(DATA, "agent-memory-sync.json");
const dbPath = join(DATA, "agentic_memory", "agentic-memory.db");
const backup = `${file}.bak-20261201-preslot`;
const before = (await stat(file)).size;
await copyFile(file, backup);
console.log(`backup -> ${backup} (${before} bytes)`);

const svc = new AgentMemorySyncService(file);
await svc.load();
const db = new Database(dbPath);
const store = new AppendSlotStore(db);
const result = await migrateAppendSlotsFromKv(svc as unknown as LegacySlotKv, store);
await svc.flush();
const after = (await stat(file)).size;
const parsed = JSON.parse(await readFile(file, "utf8")) as { sessions?: Record<string, { entries?: Record<string, unknown> }> };
const keys = new Set<string>();
for (const s of Object.values(parsed.sessions ?? {})) for (const k of Object.keys(s.entries ?? {})) keys.add(k);
console.log(JSON.stringify({
  beforeBytes: before,
  afterBytes: after,
  savedBytes: before - after,
  savedPct: Number(((1 - after / before) * 100).toFixed(1)),
  migrated: result,
  appendKeysLeft: ["recall_anchors", "memory_strength", "session_epitome"].filter((k) => keys.has(k)),
  sqlite: store.stats(),
}, null, 2));
store.close();
