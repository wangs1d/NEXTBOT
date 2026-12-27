import assert from "node:assert/strict";
import test from "node:test";

import { MemoryPrimaryService } from "../src/memory-primary/service.js";
import { MemoryPrimaryStore } from "../src/memory-primary/store.js";

function freshService(opts: { now?: () => string; embed?: (i: string[]) => Promise<number[][] | null> } = {}) {
  const store = new MemoryPrimaryStore(":memory:");
  // 默认禁用网络：测试显式不传 embedder 时用全 null 嵌入降级到词法/精确寻址
  const service = new MemoryPrimaryService(store, {
    now: opts.now,
    embed: opts.embed ?? (async () => null),
  });
  return { store, service };
}

test("用户隔离：A 的事实/情景在 B 的读、搜、统计、遗忘里都不可见", async () => {
  const { service } = freshService();
  const a = service.recordFact("actor-a", { predicate: "居住地", value: "贵州兴义", manual: true });
  assert.equal(a.ok, true);
  service.addEpisode("actor-a", { summary: "A 去三亚出差了一周", permanent: true });

  // B 看不到 A 的事实
  assert.equal(service.listFacts("actor-b").length, 0);
  const bHits = await service.search("actor-b", "居住地 贵州兴义 三亚", { disableEmbedding: true });
  assert.equal(bHits.length, 0);
  assert.equal(service.getStats("actor-b").factsActive, 0);
  assert.equal(service.getStats("actor-a").factsActive, 1);

  // B 不能按 A 的 factId 读取或遗忘
  const factId = (a as { ok: true; fact: { id: string } }).fact.id;
  assert.equal(service.store.getFact("actor-b", factId), null);
  service.forget("actor-b", { factId });
  assert.equal(service.listFacts("actor-a").length, 1);

  const ctxA = await service.compileContext("actor-a", "我住哪？", { includeEpisodes: true });
  const ctxB = await service.compileContext("actor-b", "我住哪？", { includeEpisodes: true });
  assert.ok(ctxA.block.includes("贵州兴义"));
  assert.equal(ctxB.block, "");
});

test("单值槽位：新值同事务 supersede 旧值；同值幂等；历史可回溯；pinned 受保护", async () => {
  const { service, store } = freshService();
  let r = service.recordFact("u1", { predicate: "居住地", value: "杭州", manual: true, observedAt: "2024-01-01T00:00:00.000Z", validFrom: "2024-01-01T00:00:00.000Z" });
  assert.equal(r.ok, true);
  const hangzhouId = (r as any).fact.id;

  // 同值幂等
  r = service.recordFact("u1", { predicate: "居住地", value: "杭州", manual: true });
  assert.equal(r.ok, true);
  assert.equal((r as any).created, false);
  assert.equal(service.listFacts("u1").length, 1);

  // 新值接管
  r = service.recordFact("u1", { predicate: "居住地", value: "贵州兴义", manual: true, observedAt: "2025-06-01T00:00:00.000Z" });
  assert.equal(r.ok, true);
  assert.equal((r as any).superseded.length, 1);
  assert.equal((r as any).superseded[0].id, hangzhouId);
  assert.equal((r as any).fact.supersedesId, hangzhouId);

  const active = service.listFacts("u1");
  assert.equal(active.length, 1);
  assert.equal(active[0]!.value, "贵州兴义");
  const old = store.getFact("u1", hangzhouId)!;
  assert.equal(old.status, "superseded");
  assert.equal(old.supersededBy, (r as any).fact.id);
  assert.equal(old.validTo, "2025-06-01T00:00:00.000Z");

  // 当前问题返回新值，不返回旧值（无 embedding 的纯 BM25 路径按共享词面匹配）
  const cur = await service.search("u1", "我现在居住地是什么", { disableEmbedding: true });
  assert.equal(cur[0]?.fact?.value, "贵州兴义");
  assert.ok(!cur.some((c) => c.fact?.value === "杭州"));

  // 历史问题（显式包含历史版本）返回旧值
  const past = await service.search("u1", "我以前居住地", { disableEmbedding: true, includeHistory: true });
  assert.ok(past.some((c) => c.fact?.value === "杭州"));

  // as-of 查询：2024 年时住杭州
  const asOf = await service.search("u1", "我居住在哪里", { asOf: "2024-06-01T00:00:00.000Z", disableEmbedding: true });
  assert.equal(asOf[0]?.fact?.value, "杭州");

  // pinned 事实自动写入不得覆盖
  const pin = service.recordFact("u1", { predicate: "称呼", value: "大哥", manual: true });
  const pinId = (pin as any).fact.id;
  service.pinFact("u1", pinId, true);
  const blocked = service.recordFact("u1", {
    predicate: "称呼",
    value: "老王",
    evidence: { quote: "叫我老王", sourceRole: "user" },
    manual: false,
  });
  assert.equal(blocked.ok, false);
  // 无证据自动写先被证据闸门挡住；带 user 事件证据仍因 pinned 被拒
  const ev = service.recordEvent("u1", { speakerRole: "user", text: "以后叫我老王" });
  const blocked2 = service.recordFact("u1", { predicate: "称呼", value: "老王", evidence: { quote: "叫我老王", eventId: ev.id } });
  assert.equal(blocked2.ok, false);
  assert.equal((blocked2 as any).reason, "pinned");
  // 用户手动确认（记忆中心）可覆盖
  const manual = service.recordFact("u1", { predicate: "称呼", value: "老王", manual: true });
  assert.equal(manual.ok, true);
});

test("多值槽位与极性翻转：喜欢多项并存；不喜欢同值关闭正向；再喜欢回来关闭负向", async () => {
  const { service } = freshService();
  service.recordFact("u1", { predicate: "喜欢", value: "美式咖啡", manual: true });
  service.recordFact("u1", { predicate: "喜欢", value: "爬山", manual: true });
  assert.equal(service.listFacts("u1", { status: "active" }).length, 2);

  const neg = service.recordFact("u1", { predicate: "喜欢", value: "美式咖啡", polarity: "negative", manual: true });
  assert.equal(neg.ok, true);
  const active = service.listFacts("u1");
  assert.equal(active.length, 2);
  assert.equal(active.find((f) => f.value === "美式咖啡")?.polarity, "negative");
  assert.equal(active.find((f) => f.value === "爬山")?.polarity, "positive");
  assert.equal(service.listFacts("u1", { status: "superseded" }).length, 1);

  const posAgain = service.recordFact("u1", { predicate: "喜欢", value: "美式咖啡", polarity: "positive", manual: true });
  assert.equal(posAgain.ok, true);
  assert.equal(service.listFacts("u1").find((f) => f.value === "美式咖啡")?.polarity, "positive");
});

test("证据闸门：自动写入必须用户原话逐字命中；助手话术/未命中/无证据全部拒绝", () => {
  const { service } = freshService();
  const userEv = service.recordEvent("u1", { speakerRole: "user", text: "我住在贵州兴义，平时喜欢喝美式咖啡" });
  const assistantEv = service.recordEvent("u1", { speakerRole: "assistant", text: "好的，你住在贵州兴义，我喜欢喝美式咖啡" });

  const good = service.recordFact("u1", {
    predicate: "居住地",
    value: "贵州兴义",
    evidence: { quote: "我住在贵州兴义", eventId: userEv.id },
  });
  assert.equal(good.ok, true);
  assert.equal((good as any).evidence[0].quoteStart, 0);
  assert.equal((good as any).evidence[0].quoteEnd, "我住在贵州兴义".length);

  const noEvidence = service.recordFact("u1", { predicate: "职业", value: "工程师" });
  assert.equal(noEvidence.ok, false);
  assert.equal((noEvidence as any).reason, "evidence_not_grounded");

  const assistantAttempt = service.recordFact("u1", {
    predicate: "职业",
    value: "工程师",
    evidence: { quote: "你住在贵州兴义", eventId: assistantEv.id },
  });
  assert.equal(assistantAttempt.ok, false);
  assert.equal((assistantAttempt as any).reason, "evidence_not_user");

  const notGrounded = service.recordFact("u1", {
    predicate: "职业",
    value: "工程师",
    evidence: { quote: "我是工程师", eventId: userEv.id },
  });
  assert.equal(notGrounded.ok, false);
  assert.equal((notGrounded as any).reason, "evidence_not_grounded");
});

test("垃圾语料闸门：时间线流水/问句/委派包装不进长期语义层，正常陈述才 eligible", () => {
  const { service } = freshService();
  const timeline = service.ingestUtterance("u1", {
    speakerRole: "user",
    text: "[对话时间线] 用户与助手于 2026/12/23 10:06 开始第一次对话。",
  });
  assert.equal(timeline.eligibleForFacts, false);
  assert.equal(service.store.getEvent("u1", timeline.event.id)?.messageKind, "chat"); // L0 保留流水

  const question = service.ingestUtterance("u1", { speakerRole: "user", text: "我家猫最喜欢吃什么来着？" });
  assert.equal(question.eligibleForFacts, false);
  const delegation = service.ingestUtterance("u1", {
    speakerRole: "user",
    text: "委派子 Agent 处理：帮我回复妈妈微信说我马上到家",
  });
  assert.equal(delegation.eligibleForFacts, false);
  const assistant = service.ingestUtterance("u1", { speakerRole: "assistant", text: "我记住了，你喜欢喝美式咖啡" });
  assert.equal(assistant.eligibleForFacts, false);

  const normal = service.ingestUtterance("u1", { speakerRole: "user", text: "我平时只喝美式咖啡，不加糖" });
  assert.equal(normal.eligibleForFacts, true);
  assert.equal(service.store.listEvents("u1", 20).length, 5);
});

test("情景记忆：临时流水查询层按 TTL 过期过滤；重要事件永久保留", async () => {
  let now = "2026-12-23T00:00:00.000Z";
  const { service } = freshService({ now: () => now });
  const temp = service.addEpisode("u1", { summary: "帮用户订了一张明天去贵阳的高铁票", occurredAt: "2026-12-20T00:00:00.000Z" });
  const perm = service.addEpisode("u1", { summary: "用户搬到了贵州兴义定居", occurredAt: "2026-12-01T00:00:00.000Z", permanent: true });
  assert.equal(temp.permanent, false);
  assert.equal(temp.expiresAt, "2027-01-03T00:00:00.000Z");

  // 当前仍可见
  assert.equal(service.listEpisodes("u1").length, 2);

  // 把时间推到 TTL 之后：临时情景不可再被读到/搜到，永久事件仍在
  now = "2027-01-10T00:00:00.000Z";
  const visible = service.listEpisodes("u1");
  assert.deepEqual(visible.map((e) => e.id), [perm.id]);
  const hits = await service.search("u1", "高铁票 贵州兴义", { disableEmbedding: true, includeEpisodes: true });
  assert.ok(!hits.some((h) => h.id === temp.id));
  assert.ok(hits.some((h) => h.id === perm.id));

  // 归档到期临时情景（投影清理）
  assert.equal(service.archiveExpiredEpisodes("u1"), 1);
});

test("遗忘：立墓碑并立即撤下投影，之后同一 payload 拒绝再次学习；purgeActor 全清", async () => {
  const { service, store } = freshService();
  const r = service.recordFact("u1", { predicate: "忌口", value: "香菜", manual: true });
  assert.equal(r.ok, true);
  assert.ok((await service.search("u1", "忌口 香菜", { disableEmbedding: true })).length > 0);

  const res = service.forget("u1", { predicate: "忌口", reason: "user_forget" });
  assert.equal(res.forgottenFacts, 1);
  assert.equal((await service.search("u1", "忌口 香菜", { disableEmbedding: true })).length, 0);
  assert.equal(store.searchFts("u1", "忌口 香菜", "fact").length, 0);
  assert.equal(store.listVectors("u1", service.embeddingModel).length, 0);

  // 重新学习同一 payload → 被墓碑拦截
  const blocked = service.recordFact("u1", { predicate: "忌口", value: "香菜", manual: true });
  assert.equal(blocked.ok, false);
  assert.equal((blocked as any).reason, "forgotten");

  // 物理清理（30 天后）→ 主表行也删掉，墓碑仍在
  const removed = store.purgeForgotten("2027-03-01T00:00:00.000Z", 30);
  assert.ok(removed >= 1);
  assert.equal(service.listFacts("u1", { status: "all" }).length, 0);
  assert.ok(store.listTombstones("u1").length > 0);

  // 全量遗忘
  service.recordFact("u1", { predicate: "居住地", value: "兴义", manual: true });
  service.addEpisode("u1", { summary: "临时事件", permanent: false });
  service.forget("u1", { all: true, reason: "reset" });
  assert.equal(service.listFacts("u1").length, 0);
  assert.equal(service.listEpisodes("u1", { includeExpired: true }).length, 0);

  // 注销级 purge：连墓碑/事件一起清
  service.recordEvent("u1", { speakerRole: "user", text: "hello" });
  service.purgeActor("u1");
  assert.equal(store.stats("u1").factsActive + store.stats("u1").factsForgotten, 0);
  assert.equal(store.listTombstones("u1").length, 0);
});

test("混合检索：向量通道 + FTS + 精确寻址 RRF 融合；向量与 FTS 均按 actor 隔离", async () => {
  // 假 embedder：按关键词给正交向量，验证向量通道有效且受 actor 过滤
  const embed = async (inputs: string[]) =>
    inputs.map((t) => (t.includes("咖啡") || t.includes("提神") ? [1, 0, 0] : t.includes("跑步") ? [0, 1, 0] : [0, 0, 1]));
  const { service } = freshService({ embed });
  service.recordFact("u1", { predicate: "饮品偏好", value: "美式咖啡", manual: true });
  service.recordFact("u1", { predicate: "运动", value: "每周三次跑步", manual: true });
  service.recordFact("u2", { predicate: "饮品偏好", value: "美式咖啡", manual: true });
  // 补算 u1/u2 的向量
  await service.flushVectorOutbox(50);

  const hits = await service.search("u1", "有点困需要提神的饮料");
  assert.ok(hits.length > 0);
  assert.ok(hits[0]!.channels.includes("vector"));
  assert.ok(hits.every((h) => h.fact?.actorId === "u1"));

  // 精确谓词：问“我有什么运动”命中 运动
  const exact = await service.search("u1", "我的运动是什么", { disableEmbedding: true });
  assert.ok(exact.some((h) => h.fact?.predicate === "运动"));
});

test("L3 关系投影：关系型事实自动生成实体关系，遗忘/覆盖后关系失效", () => {
  const { service, store } = freshService();
  service.recordFact("u1", { predicate: "女儿", value: "小雨", manual: true });
  let rels = store.listActiveRelations("u1");
  assert.equal(rels.length, 1);
  assert.equal(rels[0]!.predicate, "女儿");
  assert.equal(rels[0]!.toEntity, "小雨");

  // 覆盖为新女儿名 → 旧关系 superseded，新关系 active
  service.recordFact("u1", { predicate: "女儿", value: "小晴", manual: true });
  rels = store.listActiveRelations("u1");
  assert.equal(rels.length, 1);
  assert.equal(rels[0]!.toEntity, "小晴");

  service.forget("u1", { predicate: "女儿" });
  assert.equal(store.listActiveRelations("u1").length, 0);
});

test("统计与模型命名空间：向量按当前模型隔离存储", async () => {
  const { service, store } = freshService({ embed: async (inputs) => inputs.map(() => [0.1, 0.2, 0.3]) });
  service.recordFact("u1", { predicate: "称呼", value: "大哥", manual: true });
  const stats0 = service.getStats("u1");
  assert.equal(stats0.factsActive, 1);
  // 三视图向量：规范文本 + 谓词 + 证据原话
  assert.equal(stats0.vectorOutboxPending, 3);
  const flushed = await service.flushVectorOutbox(10);
  assert.equal(flushed.embedded, 3);
  assert.equal(service.getStats("u1").vectors, 3);
  assert.equal(store.listVectors("u1", service.embeddingModel).length, 3);
  assert.equal(store.listVectors("u1", "some-other-model").length, 0);
});