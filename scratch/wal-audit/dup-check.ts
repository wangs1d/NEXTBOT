/**
 * 一次性核查：线上数据副本按分页翻完后，是否有同一条消息被重复回传。
 * 用法：cd server && node --import tsx ../scratch/wal-audit/dup-check.ts
 */
import { registerChatDataRoutes } from "../../server/src/routes/http/chat-data.js";
import Fastify from "fastify";

process.env.NEXTBOT_DATA_DIR = "E:/ws-project/NextBot/scratch/wal-audit/data-plan";
process.env.AGENT_TURN_WAL_ENABLED = "1";
process.env.AGENT_TURN_WAL_DIR = "turn-wal";

type Item = Record<string, unknown>;
type Cursor = { order: number; seq: number; index: number };

const actor = "2378709729@qq.com";
const app = Fastify({ logger: false });
registerChatDataRoutes(app, { agentMemorySyncService: {} as never });
app.addHook("onRequest", async (request) => {
  request.accessIdentity = { actorId: actor, source: "token", placeholder: false };
});
await app.ready();

const items: Item[] = [];
let cursor: Cursor | null = null;
for (let page = 0; page < 200; page++) {
  const params = new URLSearchParams({ full: "1", limit: "30" });
  if (cursor) {
    params.set("beforeOrder", String(cursor.order));
    params.set("beforeSeq", String(cursor.seq));
    params.set("beforeIndex", String(cursor.index));
  }
  const res = await app.inject({ method: "GET", url: `/api/chat-data/history?${params.toString()}` });
  const body = res.json() as { messages?: Item[]; hasMoreOlder?: boolean; oldestCursor?: Cursor | null };
  items.push(...(body.messages ?? []));
  if (!body.hasMoreOlder) break;
  cursor = body.oldestCursor ?? null;
}

const byId = new Map<string, Item[]>();
for (const m of items) {
  const id = String(m.messageId ?? "");
  if (!id) continue;
  const arr = byId.get(id) ?? [];
  arr.push(m);
  byId.set(id, arr);
}
const dups = [...byId.entries()].filter(([, arr]) => arr.length > 1);
console.log("items:", items.length, "unique ids:", byId.size, "dup ids:", dups.length);
for (const [id, arr] of dups.slice(0, 8)) {
  console.log("  dup", id.slice(0, 32), "x", arr.length);
}

const noId = items.filter((m) => !m.messageId);
console.log("no-id items:", noId.length);
const textCount = new Map<string, number>();
for (const m of noId) {
  const key = `${String(m.role)}|${String(m.text ?? "")}`;
  textCount.set(key, (textCount.get(key) ?? 0) + 1);
}
let maxRepeat = 0;
for (const n of textCount.values()) maxRepeat = Math.max(maxRepeat, n);
console.log("no-id max identical repeats:", maxRepeat);
const repeats = [...textCount.entries()].filter(([, n]) => n > 1).slice(0, 6);
for (const [key, n] of repeats) console.log("  repeat x" + n, key.slice(0, 44));

await app.close();
