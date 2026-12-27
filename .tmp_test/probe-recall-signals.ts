import "dotenv/config";
import { MemoryPrimaryService } from "../server/src/memory-primary/service.js";
import { MemoryPrimaryStore } from "../server/src/memory-primary/store.js";

const db = "E:/ws-project/NextBot/.tmp_test/prod-mem-copy/memory-primary.db";
const primary = new MemoryPrimaryService(new MemoryPrimaryStore(db));
const actor = "2378709729@qq.com";

const queries = [
  ".So。",
  "这个是字吗？",
  "不懂英文吗？",
  "啊，参与参与的，你把红包。",
  "我们这么久的这个认识，你觉得我是个什么样的人？根据你对我的认识。",
  "你还记得我持有的最多的。这个票的是哪一个？",
  "记得我持仓最多的一个股票是哪一个吗？",
  "持仓最多的一个票，你还记得是什么吗？",
  "那我叫什么，你还记得吗？",
  "知道我现在在哪吗？",
  "我穿的很厚。",
  "我出来散步了。",
];

for (const q of queries) {
  const t0 = Date.now();
  let cands: Awaited<ReturnType<MemoryPrimaryService["search"]>> = [];
  try {
    cands = await primary.search(actor, q, {
      limit: 30,
      includeAsked: true,
      includeEpisodes: true,
      includeHistory: true,
    });
  } catch (err) {
    console.log("ERR", (err as Error).message);
  }
  console.log(`\nQUERY: ${q} ms=${Date.now() - t0} n=${cands.length}`);
  for (const c of cands.slice(0, 6)) {
    const label =
      c.kind === "fact"
        ? `${c.fact?.predicate}:${c.fact?.value}`
        : (c.episode?.summary ?? "");
    console.log(
      `  ${c.kind} score=${c.score?.toFixed(3)} cos=${(c.signals?.vectorCos ?? -1).toFixed(3)} bm25=${c.signals?.bm25Rank} fts=${c.signals?.ftsRank} exact=${c.signals?.exactScore ?? 0} | ${label.slice(0, 50)}`,
    );
  }
}
primary.store.close();