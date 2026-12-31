import { createMemoryPrimaryService } from "../src/memory-primary/index.js";
import { buildProfileView } from "../src/memory-primary/profile-view.js";

const db = "E:/ws-project/NextBot/scratch/actor-eval/data/agentic_memory/memory-primary.db";
const svc = createMemoryPrimaryService(db, { embed: async () => null });
const actor = "2378709729@qq.com";
const view = buildProfileView(svc, actor);
console.log("facts:", view.facts.length);
for (const f of view.facts) console.log(" -", (f.tag ?? "?") + "/" + f.field + "=", String(f.value).slice(0, 60));
try {
  const unds = svc.listUnderstandings(actor, {});
  console.log("understandings:", unds.length);
  for (const u of unds.slice(0, 15)) console.log(" *", String(u.text ?? u.summary ?? JSON.stringify(u)).slice(0, 70));
} catch (e) {
  console.log("understandings err:", (e as Error).message);
}
