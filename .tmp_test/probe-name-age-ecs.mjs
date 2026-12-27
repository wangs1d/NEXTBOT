import { loadServerEnv } from "/opt/nextbot/server/dist/config/load-server-env.js";
loadServerEnv();
const { MemoryPrimaryService } = await import("/opt/nextbot/server/dist/memory-primary/service.js");
const { MemoryPrimaryStore } = await import("/opt/nextbot/server/dist/memory-primary/store.js");
const { MemoryRecallKernel } = await import("/opt/nextbot/server/dist/memory-primary/recall-kernel.js");

const primary = new MemoryPrimaryService(new MemoryPrimaryStore("/tmp/mp-probe.db"));
const kernel = new MemoryRecallKernel(primary);
const actor = "2378709729@qq.com";
const queries = ["那我叫什么呢？", "我叫什么", "我今年多大了？", "我多少岁", "我生日是哪天", "我住在哪", "我是做什么工作的", "我公司叫什么", "你知道我叫什么吗"];
for (const q of queries) {
  const t0 = Date.now();
  let r;
  try {
    r = await kernel.recall({ actorId: actor, query: q, scene: "tool", limit: 8 });
  } catch (err) {
    console.log(`ERR ${q}: ${err?.message}`);
    continue;
  }
  console.log(`\nQ: ${q} ms=${Date.now() - t0} hits=${r.hits.length} plan=${JSON.stringify({mode:r.plan.mode, slots:r.plan.slots, slotsSource:r.plan.slotsSource})}`);
  for (const h of r.hits.slice(0, 8)) {
    console.log(`  + [${h.relevance.toFixed(2)} explicit=${h.explicit}] ${h.text.slice(0, 80)}`);
  }
}
primary.store?.close?.();
process.exit(0);