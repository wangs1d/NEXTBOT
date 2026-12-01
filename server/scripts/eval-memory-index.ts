/** Synthetic/offline only; no production runtime, model API or memory DB opened. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteMemoryIndex } from "../src/agentic-memory/sqlite-memory-index.js";
import { evaluateMemoryIndex } from "../src/agentic-memory/memory-index-evaluation.js";

const dir = await mkdtemp(join(tmpdir(), "nextbot-memory-eval-"));
try {
  const index = new SqliteMemoryIndex(join(dir, "index.db"), "synthetic-lexical");
  const docs = [
    { key: "home", actor: "a", text: "用户目前居住在杭州滨江" },
    { key: "job", actor: "a", text: "用户职业是后端软件工程师" },
    { key: "preference", actor: "a", text: "用户周末喜欢户外徒步爬山" },
    { key: "old-home", actor: "a", text: "用户以前居住在北京朝阳" },
    { key: "other-user", actor: "b", text: "用户目前居住在杭州西湖" },
  ];
  const ids = new Map<string, string>();
  for (const doc of docs) {
    const result = await index.add([{ role: "user", content: doc.text }], { userId: doc.actor, infer: false, metadata: { actorId: doc.actor } });
    ids.set(doc.key, result.results[0]!.id);
  }
  const report = await evaluateMemoryIndex(index, [
    { id: "current-home", actorId: "a", query: "目前居住在杭州滨江", relevant: [ids.get("home")!], forbidden: [ids.get("other-user")!] },
    { id: "profession", actorId: "a", query: "后端软件工程师", relevant: [ids.get("job")!] },
    { id: "weekend", actorId: "a", query: "户外徒步爬山", relevant: [ids.get("preference")!] },
    { id: "history", actorId: "a", query: "以前居住在北京朝阳", relevant: [ids.get("old-home")!] },
  ], 3);
  await index.delete(ids.get("home")!);
  const afterForget = await evaluateMemoryIndex(index, [{ id: "forgotten-home", actorId: "a", query: docs[0]!.text,
    relevant: [], forbidden: [ids.get("home")!, ids.get("other-user")!] }], 10);
  console.log(JSON.stringify({ provider: "sqlite", mode: "synthetic-lexical-offline", disclaimer:
    "Adapter-level synthetic baseline only. Not production semantic accuracy, temporal arbitration, extraction or proof of superiority over Mem0.",
    ranking: report, afterForget }, null, 2));
  if (report.forbidden || report.crossActor || afterForget.forbidden || afterForget.crossActor) process.exitCode = 1;
} finally { await rm(dir, { recursive: true, force: true }); }
