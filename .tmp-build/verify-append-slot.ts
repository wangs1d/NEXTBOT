import { copyFile, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

import { AgentMemorySyncService } from "../server/src/services/agent-memory-sync-service.js";
import {
  AppendSlotStore,
  migrateAppendSlotsFromKv,
  type LegacySlotKv,
} from "../server/src/agentic-memory/append-slot-kv.js";

const SRC = "D:/AppData/Nextbot/data/agent-memory-sync.json";
const dir = await mkdtemp(join(tmpdir(), "append-slot-verify-"));
const file = join(dir, "agent-memory-sync.json");
await copyFile(SRC, file);
const before = (await stat(file)).size;

const svc = new AgentMemorySyncService(file);
await svc.load();
const beforeData = JSON.parse(await readFile(file, "utf8")) as {
  sessions: Record<string, { entries: Record<string, unknown> }>;
};
const sizeOf = (key: string) =>
  Object.values(beforeData.sessions).reduce((sum, s) => {
    const v = s.entries?.[key];
    return sum + (v === undefined ? 0 : JSON.stringify(v).length);
  }, 0);

const db = new Database(join(dir, "agentic-memory.db"));
const store = new AppendSlotStore(db);
const result = await migrateAppendSlotsFromKv(svc as unknown as LegacySlotKv, store);
await svc.flush();
const after = (await stat(file)).size;
const afterData = JSON.parse(await readFile(file, "utf8")) as {
  sessions: Record<string, { entries: Record<string, unknown> }>;
};
const leftKeys = new Set<string>();
for (const s of Object.values(afterData.sessions)) for (const k of Object.keys(s.entries ?? {})) leftKeys.add(k);

console.log(JSON.stringify({
  beforeBytes: before,
  afterBytes: after,
  savedBytes: before - after,
  savedPct: Number(((1 - after / before) * 100).toFixed(1)),
  moved: result.moved,
  cleared: result.cleared,
  actors: result.actors,
  slotCharsBefore: {
    recall_anchors: sizeOf("recall_anchors"),
    memory_strength: sizeOf("memory_strength"),
    session_epitome: sizeOf("session_epitome"),
  },
  appendKeysLeftInJson: ["recall_anchors", "memory_strength", "session_epitome"].filter((k) => leftKeys.has(k)),
  retiredKeysLeftInJson: ["memory_facts", "memory_preferences", "memory_open_loops", "memory_commitments"].filter((k) => leftKeys.has(k)),
  sqliteRows: store.stats(),
}, null, 2));

store.close();
await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
