import "dotenv/config";
import { MemoryPrimaryService } from "./dist-next/memory-primary/service.js";
import { MemoryPrimaryStore } from "./dist-next/memory-primary/store.js";
import { MemoryRecallKernel } from "./dist-next/memory-primary/recall-kernel.js";

const primary = new MemoryPrimaryService(new MemoryPrimaryStore("/tmp/mp-backup.db"));
const kernel = new MemoryRecallKernel(primary);
const actor = "2378709729@qq.com";
const queries = [
  ".So。",
  "这个是字吗？",
  "不懂英文吗？",
  "我穿的很厚。",
  "我出来散步了。",
  "那我叫什么，你还记得吗？",
  "记得我持仓最多的一个股票是哪一个吗？",
  "持仓最多的一个票，你还记得是什么吗？",
  "我有什么爱好",
  "我喜欢什么车",
  "知道我现在在哪吗？",
  "我们这么久的这个认识，你觉得我是个什么样的人？根据你对我的认识。",
];
for (const q of queries) {
  const t0 = Date.now();
  let r;
  try {
    r = await kernel.recall({ actorId: actor, query: q, scene: "prompt", limit: 10 });
  } catch (err) {
    console.log(`ERR ${q}: ${err?.message}`);
    continue;
  }
  console.log(`\nQ: ${q}  ms=${Date.now() - t0} (kernel=${r.durationMs}) hits=${r.hits.length}`);
  for (const h of r.hits.slice(0, 5)) {
    console.log(`  + [${h.relevance.toFixed(2)}] ${h.text.slice(0, 60)}`);
  }
  const topDropped = r.dropped.slice(0, 3).map((d) => `${d.reason}:${d.score?.toFixed?.(2)}`).join(", ");
  console.log(`  dropped(${r.dropped.length}): ${topDropped}`);
}
primary.store.close();