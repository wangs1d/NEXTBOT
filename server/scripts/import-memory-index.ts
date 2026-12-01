/** Offline, ID-preserving migration. Default is validation only: no DB or API writes. */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { SqliteMemoryIndex, memoryIndexNamespace } from "../src/agentic-memory/sqlite-memory-index.js";
import type { MemoryIndexItem } from "../src/agentic-memory/memory-index.js";
import { resolveEmbeddingEndpoint, fetchOpenAiCompatibleEmbedding } from "../src/services/openai-embedding-client.js";

const args = process.argv.slice(2);
const inputPath = args.find((arg) => arg.startsWith("--input="))?.slice(8);
const targetPath = args.find((arg) => arg.startsWith("--target="))?.slice(9);
if (!inputPath || !targetPath) throw new Error("Required: --input=<actor-scoped snapshot.json> --target=<native-index.db> [--apply]");
if (resolve(inputPath) === resolve(targetPath)) throw new Error("Input and target must be different files");
const snapshot = JSON.parse(await readFile(resolve(inputPath), "utf8")) as { actorId: string; results: MemoryIndexItem[] };
if (!snapshot.actorId?.trim() || !Array.isArray(snapshot.results)) throw new Error("Snapshot requires actorId and results[]");
const ids = new Set<string>();
for (const item of snapshot.results) {
  if (!item.id || !item.memory?.trim() || ids.has(item.id)) throw new Error("Missing/duplicate ID or empty memory");
  if (item.metadata?.actorId && item.metadata.actorId !== snapshot.actorId) throw new Error("Cross-actor snapshot rejected");
  if (item.createdAt && !Number.isFinite(Date.parse(item.createdAt))) throw new Error("Invalid createdAt");
  ids.add(item.id);
}
const apply = args.includes("--apply");
let imported = 0;
if (apply) {
  // Same endpoint/model/revision namespace as runtime. Never copy vectors from
  // an unknown embedding model; recompute, or explicitly use lexical-only mode.
  const endpoint = resolveEmbeddingEndpoint();
  const namespace = memoryIndexNamespace(endpoint, process.env.AGENT_MEMORY_EMBEDDING_REVISION ?? "1");
  const index = new SqliteMemoryIndex(resolve(targetPath), namespace, endpoint ? async (text) =>
    (await fetchOpenAiCompatibleEmbedding({ input: text, baseUrl: endpoint.baseUrl, apiKey: endpoint.apiKey,
      model: endpoint.model, timeoutMs: 30_000 })).vector : undefined);
  imported = await index.importItems(snapshot.actorId, snapshot.results);
}
console.info(JSON.stringify({ mode: apply ? "applied" : "dry-run", validated: ids.size, imported,
  preservesIds: true, sourceModified: false, defaultProviderChanged: false }));
