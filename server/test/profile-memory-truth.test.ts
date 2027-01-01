import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { groundUnifiedExtraction } from "../src/agentic-memory/claim-grounding.js";
import { makeEvidence, type ClaimMetadata } from "../src/agentic-memory/claim-metadata.js";
import { StructuredFactStore } from "../src/agentic-memory/structured-fact-store.js";
import { UserUnderstandingStore } from "../src/agentic-memory/user-understanding-store.js";
import type { UnifiedExtraction } from "../src/agentic-memory/unified-extractor.js";
import { compileMemoryContext } from "../src/agent/memory-context-compiler.js";
import { factCandidate, type MemoryContextCandidate } from "../src/agent/memory-context-candidate.js";
import { cosineSimilarity, rankProfileCandidates, resetProfileContextRecallForTest, validProfileRecallPacket, profileRecallRevision, profileEmbeddingRevision, type ProfileRecallPacket } from "../src/brain/profile-context-recall.js";
import { deriveMemoryNeeds, requestedProfileTimes, sensitiveMemoryAllowed } from "../src/agent/memory-needs.js";
import { registerMemoryComponents } from "../src/agentic-memory/index.js";
import { PromptContextBuilder } from "../src/agent/prompt-context-builder.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UserProfileStore } from "../src/services/user-personalization/user-profile-store.js";
import { readProfileMeta, touchProfileLines } from "../src/brain/profile-lines-meta.js";
import { MemorySuppressionStore, setMemorySuppressionStoreForTests } from "../src/agentic-memory/memory-suppression.js";
import { admitProfileCandidate } from "../src/brain/profile-context-recall.js";
import { normalize } from "../src/agentic-memory/unified-extractor.js";

function metadata(id: string, quote = "我住在成都"): ClaimMetadata {
  return { epistemicStatus: "self_reported", verification: "grounded", evidence: [makeEvidence({ id, text: quote, role: "user" }, quote)!] };
}
function extraction(facts: UnifiedExtraction["facts"] = []): UnifiedExtraction {
  return { decision: "remember", memories: [], facts, understandings: [], corrections: [], forget: [], referents: [] };
}

test("claim 层：锚定通过的归一 claim 入库，原话保留为溯源；漂移的 claim 被丢弃", () => {
  // ① 正常归一：claim 允许换词，只要与证据句有共同实词锚点
  const ok = groundUnifiedExtraction({
    ...extraction(),
    memories: ["用户偏好美式"],
    memoryEvidence: [{ text: "用户偏好美式", claim: "用户偏好美式咖啡", evidenceQuote: "我平时喝美式" }],
  }, "我平时喝美式");
  assert.equal(ok.memories.length, 1);
  assert.ok(ok.memories[0]!.startsWith("用户偏好美式咖啡"), "有 claim 时以归一陈述开头");
  assert.ok(ok.memories[0]!.includes("我平时喝美式"), "原话必须仍在同一条里，保证可溯源");
  assert.equal(ok.memoryEvidence?.[0]?.claim, "用户偏好美式咖啡");
  assert.equal(ok.memoryEvidence?.[0]?.metadata?.epistemicStatus, "inferred");

  // ② 漂移：claim 引入原话没有的实体（拿铁），最长公共子串不足 → 丢弃回退引用形态
  const drift = groundUnifiedExtraction({
    ...extraction(),
    memories: ["用户偏好拿铁"],
    memoryEvidence: [{ text: "用户偏好拿铁", claim: "用户特别讨厌拿铁咖啡", evidenceQuote: "我平时喝美式" }],
  }, "我平时喝美式");
  assert.equal(drift.memories.length, 1);
  assert.ok(drift.memories[0]!.startsWith("用户当时对助手说："), "未通过锚定的 claim 不得进入记忆正文");
  assert.equal(drift.memoryEvidence?.[0]?.claim, undefined);
});

test("evidence anchoring: a value-only quote cannot hide negation, questions, plans or third-party ownership", () => {
  for (const text of ["我不住上海", "我朋友住上海", "如果我住上海", "我下个月计划搬去上海", "我以前住上海", "我住上海吗？"]) {
    const result = groundUnifiedExtraction(extraction([{ field: "居住地", value: "上海", temporal: "current", evidenceQuote: "上海" }]), text);
    assert.equal(result.facts.length, 0, text);
    assert.ok(result.understandings.every((item) => item.metadata?.verification === "needs_review"));
  }
  const result = groundUnifiedExtraction(extraction([{ field: "居住地", value: "成都", temporal: "current", evidenceQuote: "成都" }]), "我现在住成都");
  assert.equal(result.facts[0]?.metadata?.evidence[0]?.quote, "我现在住成都");
});

test("assistant continuations, fabricated quotes, truncated batch sources and silence cannot establish identity", () => {
  const item = extraction([{ field: "称呼", value: "老王", temporal: "current", evidenceQuote: "以后叫我老王" }]);
  for (const text of ["助手: 以后叫我老王\n以后叫我老王\n用户: 好累啊", "用户: 今天好累啊"]) {
    assert.equal(groundUnifiedExtraction(item, text).facts.length, 0);
  }
  assert.equal(groundUnifiedExtraction(item, "用户: 我住成都", { sources: [{ id: "unseen", text: "以后叫我老王", role: "user" }] }).facts.length, 0);
});

test("scope survives admission and contextual preferences do not overwrite global fields", () => {
  const result = groundUnifiedExtraction(extraction([{ field: "语气", value: "正式", temporal: "current", scope: "正式邮件", evidenceQuote: "我写正式邮件时用正式语气" }]), "我写正式邮件时用正式语气");
  assert.equal(result.facts.length, 0);
  assert.equal(result.understandings[0]?.metadata?.scope, "正式邮件");
  assert.equal(result.understandings[0]?.metadata?.verification, "grounded");
});

test("independent confirmations are source-event idempotent; repeated jobs cannot lift confidence", () => {
  const db = new Database(":memory:");
  try {
    const store = new StructuredFactStore(db);
    store.applyFact({ actorId: "u", field: "居住地", value: "成都", confidence: 0.6, metadata: metadata("event-1") });
    for (let i = 0; i < 8; i++) store.applyFact({ actorId: "u", field: "居住地", value: "成都", confidence: 0.99, metadata: metadata("event-1") });
    assert.equal(store.getFact("u", "居住地")?.confirmCount, 1);
    assert.equal(store.getFact("u", "居住地")?.confidence, 0.6);
    for (const id of ["event-2", "event-3"]) store.applyFact({ actorId: "u", field: "居住地", value: "成都", confidence: 0.6, metadata: metadata(id) });
    assert.equal(store.getFact("u", "居住地")?.confirmCount, 3);
    assert.equal(store.getFact("u", "居住地")?.confidence, 0.9);
  } finally { db.close(); }
});

test("corrections retract false beliefs; genuine changes retain history; forget excludes all history", () => {
  const db = new Database(":memory:");
  try {
    const store = new StructuredFactStore(db);
    store.applyFact({ actorId: "u", field: "居住地", value: "杭州", confidence: 0.9, validFrom: "2020-01-01", metadata: metadata("e1", "我住杭州") });
    store.applyFact({ actorId: "u", field: "居住地", value: "成都", confidence: 0.8, metadata: { ...metadata("e2", "我从来没住杭州，我住成都"), changeKind: "correction" } });
    assert.ok(!store.getRecallFacts("u").some((fact) => fact.value === "杭州"));
    assert.equal(store.getFactsAsOf("u", "2021-01-01").length, 0);
    store.applyFact({ actorId: "u", field: "居住地", value: "北京", confidence: 0.9, metadata: metadata("e3", "我现在搬到北京") });
    assert.equal(store.getRecallFacts("u").find((fact) => fact.value === "成都")?.temporal, "past");
    store.clearFact("u", "居住地");
    assert.equal(store.getRecallFacts("u").length, 0);
    assert.equal(store.getFactsAsOf("u", "2021-01-01").length, 0);
  } finally { db.close(); }
});

test("GPS presence never establishes that a move plan happened", () => {
  const db = new Database(":memory:");
  try {
    const store = new StructuredFactStore(db);
    store.applyFact({ actorId: "u", field: "居住地", value: "成都", temporal: "upcoming" });
    assert.deepEqual(store.confirmPlansByLocation("u", "四川省成都市"), []);
    assert.equal(store.getFact("u", "居住地"), null);
  } finally { db.close(); }
});

test("understanding notes are written directly; separate scopes coexist", () => {
  const db = new Database(":memory:");
  try {
    const store = new UserUnderstandingStore(db);
    for (const scope of ["邮件", "闲聊"]) store.applyUnderstanding({ actorId: "u", topic: "语气", note: `${scope}偏好`, kind: "preference", metadata: { ...metadata(scope), scope } });
    assert.equal(store.getActiveUnderstandings("u").length, 2);
    // 新架构无待确认：needs_review 也直接生效，不再挂起等待审阅
    const added = store.applyUnderstanding({ actorId: "u", topic: "语气", note: "总是喜欢正式", kind: "other", metadata: { ...metadata("guess"), verification: "needs_review" } })!.note;
    assert.equal(store.getActiveUnderstandings("u").some((note) => note.id === added.id), true);
    assert.equal(store.getActiveUnderstandings("u").length, 3);
  } finally { db.close(); }
});

test("compiler preserves kind/scope/time/uncertainty, abstains from pending and records exact IDs", () => {
  const candidates: MemoryContextCandidate[] = [
    { id: "joke", source: "understanding", section: "state", text: "用户称某明星为老婆", kind: "fandom", confidence: 0.4, relevance: 0.9, reason: "test", explicit: true, metadata: { ...metadata("joke"), scope: "追星聊天", epistemicStatus: "inferred" } },
    { id: "plan", source: "fact", section: "recall", text: "居住地：成都", temporal: "upcoming", relevance: 0.8, reason: "test", explicit: true, metadata: metadata("plan") },
    { id: "pending", source: "understanding", section: "state", text: "用户收入很高", relevance: 1, reason: "test", explicit: true, metadata: { ...metadata("guess"), verification: "needs_review" } },
  ];
  const result = compileMemoryContext({}, Date.now(), 1200, { candidates });
  assert.match(result.memory.memoryCurrentState!, /不是真实关系事实.*推测.*置信度低.*追星聊天/);
  assert.match(result.memory.memoryRecall!, /计划，尚未确认发生/);
  assert.ok(!JSON.stringify(result.memory).includes("收入"));
  assert.deepEqual(result.trace.finalIds, ["joke", "plan"]);
  assert.equal(result.trace.decisions.find((decision) => decision.id === "pending")?.reason, "unverified");
  assert.ok(!JSON.stringify(result.trace).includes("用户称"));
});

test("shared budgets skip an oversized candidate without losing later useful items", () => {
  const common = { source: "profile" as const, section: "state" as const, reason: "test", explicit: true };
  const result = compileMemoryContext({}, 0, 230, { tokenBudget: 460, candidates: [
    { ...common, id: "long", text: "长".repeat(300), relevance: 1 },
    { ...common, id: "short", text: "用户偏好：简洁直接", relevance: 0.8 },
  ] });
  assert.deepEqual(result.trace.finalIds, ["short"]);
  assert.ok(result.chars <= 230);
  assert.equal(result.trace.decisions[0]?.reason, "budget");
});

test("composite semantic needs retain both useful fields, not a single actor-wide top1", async () => {
  resetProfileContextRecallForTest();
  const pool = ["居住地：成都", "职业：后端开发", "姓名：王某"].map((text, index) => ({ id: String(index), source: "fact" as const, section: "state" as const, text, relevance: 0, reason: "test", metadata: metadata(`e${index}`) }));
  const embed = async (texts: string[]) => texts.map((text) => /住|成都/.test(text) ? [2, 0, 0, 0] : /工作|职业|后端/.test(text) ? [0, 3, 0, 0] : /姓名/.test(text) ? [0, 0, 5, 0] : [0, 0, 0, 1]);
  const result = await rankProfileCandidates(pool, "我现在住哪；我是做什么工作的", { embed, model: "test-composite", topK: 2, rerank: async () => null });
  assert.deepEqual(new Set(result.map((candidate) => candidate.id)), new Set(["0", "1"]));
  assert.deepEqual(await rankProfileCandidates(pool, "宇宙有没有边界", { embed, model: "test-composite", rerank: async () => null }), []);
});

test("cosine validates dimensions, normalization and malformed vectors", () => {
  assert.equal(cosineSimilarity([2, 0], [3, 0]), 1);
  assert.equal(cosineSimilarity([1], [1, 0]), -1);
  assert.equal(cosineSimilarity([0, 0], [1, 0]), -1);
  assert.equal(cosineSimilarity([NaN, 1], [1, 0]), -1);
});

test("request packet isolation and revision checks prevent stale or cross-session prompt injection", () => {
  const db = new Database(":memory:");
  const factStore = new StructuredFactStore(db);
  registerMemoryComponents({ factStore });
  try {
    const fact = factStore.applyFact({ actorId: "u", field: "职业", value: "开发者", confidence: 0.9, metadata: metadata("job") })!.fact;
    const packet: ProfileRecallPacket = { key: "test", actorId: "u", sessionId: "a", query: "给我推荐一本书", revision: profileRecallRevision("u"), model: profileEmbeddingRevision(), at: Date.now(), candidates: [factCandidate(fact, 0.9, "semantic")] };
    assert.equal(validProfileRecallPacket(packet, "u", packet.query, "a"), true);
    assert.equal(validProfileRecallPacket(packet, "u", packet.query, "b"), false);
    const builder = new PromptContextBuilder({ agentMemorySyncService: null, skillManager: null, virtualPhoneService: null });
    const assemble = (sessionId: string) => (builder as unknown as { assembleMemory(input: Record<string, unknown>): Record<string, string> }).assembleMemory({ actorId: "u", sessionId, userText: packet.query, profileRecall: packet, personalization: {}, threadMessageCount: 4 });
    assert.match(assemble("a").memoryCurrentState ?? "", /开发者/);
    assert.ok(!(assemble("b").memoryCurrentState ?? "").includes("开发者"));
    factStore.applyFact({ actorId: "u", field: "职业", value: "教师", confidence: 0.9, metadata: metadata("job-2") });
    assert.equal(validProfileRecallPacket(packet, "u", packet.query, "a"), false);
    assert.ok(!(assemble("a").memoryCurrentState ?? "").includes("开发者"));
  } finally { registerMemoryComponents({ factStore: undefined }); db.close(); }
});

test("embedding revision and packet age are revalidated before prompt compilation", () => {
  const previous = process.env.AGENT_MEMORY_EMBEDDING_REVISION;
  try {
    process.env.AGENT_MEMORY_EMBEDDING_REVISION = "test-vector-space-v1";
    const packet: ProfileRecallPacket = { key: "test-model", actorId: "u", sessionId: "s", query: "给我推荐一本书",
      revision: profileRecallRevision("u"), model: profileEmbeddingRevision(), at: Date.now(), candidates: [] };
    assert.equal(validProfileRecallPacket(packet, "u", packet.query, "s"), true);
    assert.equal(validProfileRecallPacket({ ...packet, at: Date.now() - 30_001 }, "u", packet.query, "s"), false);
    assert.equal(validProfileRecallPacket({ ...packet, at: Date.now() + 60_000 }, "u", packet.query, "s"), false);
    assert.equal(validProfileRecallPacket({ ...packet, model: "another-vector-space" }, "u", packet.query, "s"), false);
    process.env.AGENT_MEMORY_EMBEDDING_REVISION = "test-vector-space-v2";
    assert.equal(validProfileRecallPacket(packet, "u", packet.query, "s"), false);
  } finally {
    if (previous === undefined) delete process.env.AGENT_MEMORY_EMBEDDING_REVISION;
    else process.env.AGENT_MEMORY_EMBEDDING_REVISION = previous;
  }
});

test("sensitive domains require direct user topic; implicit tasks can request nonsensitive personalization", () => {
  assert.equal(sensitiveMemoryAllowed("health", "病史", "给我推荐旅游路线"), false);
  assert.equal(sensitiveMemoryAllowed("finance", "收入", "给我安排周末"), false);
  assert.equal(sensitiveMemoryAllowed("relations", "配偶", "推荐一本书"), false);
  assert.equal(sensitiveMemoryAllowed("health", "过敏原", "我有什么过敏原"), true);
  assert.equal(deriveMemoryNeeds("帮我推荐适合的晚餐").personalized, true);
  assert.ok(deriveMemoryNeeds("2024年6月我住哪").asOf);
});

test("validity time is distinct from observation time, current state and future plans", () => {
  for (const query of ["我现在住哪", "我目前做什么工作", "我之前告诉你的收入是多少"]) {
    assert.equal(deriveMemoryNeeds(query).temporal, "current", query);
    assert.equal(deriveMemoryNeeds(query).asOf, undefined, query);
  }
  assert.equal(deriveMemoryNeeds("我以前住哪").temporal, "past");
  assert.equal(deriveMemoryNeeds("我计划搬去哪").temporal, "upcoming");
  assert.deepEqual([...requestedProfileTimes("我现在住哪；以前住哪")].sort(), ["current", "past"]);
  assert.equal(sensitiveMemoryAllowed("", "用户对花生过敏", "推荐旅游线路"), false);
  assert.equal(sensitiveMemoryAllowed("", "用户老婆的名字", "推荐旅游线路"), false);
});

test("field relation and clause-local time are required, not mere value co-occurrence", () => {
  for (const text of ["我喜欢成都", "我以前住成都，现在住上海"]) {
    const result = groundUnifiedExtraction(extraction([{ field: "居住地", value: "成都", temporal: "current", evidenceQuote: text }]), text);
    assert.equal(result.facts.length, 0, text);
  }
});

test("narrative quotations cannot launder rejected profile assertions or trigger raw fallback", () => {
  const raw = normalize({ decision: "remember", memories: [{ text: "用户住上海", evidenceQuote: "我不住上海" }],
    facts: [{ field: "居住地", value: "上海", temporal: "current", evidenceQuote: "我不住上海" }] });
  const result = groundUnifiedExtraction(raw!, "我不住上海");
  assert.equal(result.facts.length, 0);
  assert.deepEqual(result.memories, ["用户当时对助手说：“我不住上海”"]);
  assert.equal(result.memoryEvidence?.[0]?.metadata?.evidence[0]?.quote, "我不住上海");
  const invented = groundUnifiedExtraction({ ...extraction(), memories: ["用户年收入百万"] }, "今天很开心");
  assert.deepEqual(invented.memories, []);
});

test("a shared word cannot launder a rejected or high-risk claim through narrative or understanding", () => {
  for (const quote of ["我不住上海", "我朋友住上海", "如果我住上海", "我计划搬去上海", "我以前住上海", "我住上海吗？", "我喜欢上海"]) {
    const result = groundUnifiedExtraction({
      ...extraction([{ field: "居住地", value: "上海", temporal: "current", evidenceQuote: quote }]),
      memories: ["用户住在上海"],
      memoryEvidence: [{ text: "用户住在上海", claim: "用户住在上海", evidenceQuote: quote }],
      understandings: [{ topic: "居住地", note: "用户住在上海", kind: "literal", evidenceQuote: quote }],
    }, quote);
    assert.equal(result.facts.length, 0, quote);
    assert.equal(result.memoryEvidence?.[0]?.claim, undefined, quote);
    assert.ok(result.memories.every((memory) => memory.startsWith("用户当时对助手说：")), quote);
    assert.ok(result.understandings.every((item) => item.metadata?.verification === "needs_review"), quote);
  }
});

test("correction, referent, follow-up and forget products each require actual user evidence", () => {
  const result = groundUnifiedExtraction({ ...extraction(), corrections: [{ oldClaim: "旧工作", newClaim: "新工作" }],
    referents: [{ role: "老婆", name: "虚构人" }], followUps: [{ event: "用户明天面试" }], forget: ["职业"] }, "今天很开心");
  assert.deepEqual(result.corrections, []);
  assert.deepEqual(result.referents, []);
  assert.deepEqual(result.followUps, []);
  assert.deepEqual(result.forget, []);
  assert.deepEqual(groundUnifiedExtraction({ ...extraction(), forget: ["居住地"] }, "别记我住哪了").forget, ["居住地"]);
});

test("history and plans with the current value do not raise confidence of the present state", () => {
  const db = new Database(":memory:");
  try {
    const store = new StructuredFactStore(db);
    store.applyFact({ actorId: "u", field: "居住地", value: "成都", confidence: 0.6, metadata: metadata("current") });
    store.applyFact({ actorId: "u", field: "居住地", value: "成都", temporal: "past", metadata: metadata("past", "我以前住成都") });
    store.applyFact({ actorId: "u", field: "居住地", value: "成都", temporal: "upcoming", metadata: metadata("plan", "我计划搬回成都") });
    assert.equal(store.getFact("u", "居住地")?.confirmCount, 1);
    assert.equal(store.getFact("u", "居住地")?.confidence, 0.6);
    assert.equal(store.getRecallFacts("u").length, 3);
  } finally { db.close(); }
});

test("profile-only writes/deletion and suppression changes invalidate request packets", async () => {
  const dir = await mkdtemp(join(tmpdir(), "profile-revision-"));
  const previous = process.env.AGENT_USER_PROFILE_DIR;
  process.env.AGENT_USER_PROFILE_DIR = dir;
  const db = new Database(":memory:");
  const suppression = new MemorySuppressionStore(db);
  setMemorySuppressionStoreForTests(suppression);
  try {
    const store = new UserProfileStore();
    const profile = "# 用户画像\n\n## 兴趣与习惯\n\n- 爱好：游泳\n";
    await store.write("u", profile);
    const packet: ProfileRecallPacket = { key: "test", actorId: "u", sessionId: "s", query: "我的爱好", revision: profileRecallRevision("u"), model: profileEmbeddingRevision(), at: Date.now(), candidates: [] };
    assert.equal(validProfileRecallPacket(packet, "u", packet.query, "s"), true);
    await touchProfileLines("u", profile, ["爱好：游泳"], new Map([["爱好：游泳", metadata("e1")]]));
    assert.equal(validProfileRecallPacket(packet, "u", packet.query, "s"), false);
    const beforeDelete = { ...packet, revision: profileRecallRevision("u") };
    await store.write("u", "# 用户画像\n\n## 兴趣与习惯\n");
    assert.equal(validProfileRecallPacket(beforeDelete, "u", packet.query, "s"), false);
    const beforeSuppression = { ...packet, revision: profileRecallRevision("u") };
    suppression.add("u", "text", "游泳");
    assert.equal(validProfileRecallPacket(beforeSuppression, "u", packet.query, "s"), false);
    const candidate: MemoryContextCandidate = { id: "p", source: "profile", section: "state", text: "爱好：游泳", relevance: 1, reason: "test" };
    assert.equal(admitProfileCandidate("u", candidate), false);
    assert.equal(admitProfileCandidate("u", { ...candidate, explicit: true }), true);
    suppression.rememberForgotten("u", "游泳");
    assert.equal(admitProfileCandidate("u", { ...candidate, explicit: true }), false);
  } finally {
    setMemorySuppressionStoreForTests(null); db.close();
    if (previous === undefined) delete process.env.AGENT_USER_PROFILE_DIR; else process.env.AGENT_USER_PROFILE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test("profile sidecar counts independent evidence, not repeated jobs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "profile-confirmation-"));
  const previous = process.env.AGENT_USER_PROFILE_DIR;
  process.env.AGENT_USER_PROFILE_DIR = dir;
  try {
    const profile = "# 用户画像\n\n## 兴趣与习惯\n\n- 爱好：游泳\n";
    for (const id of ["e1", "e1", "e2"]) await touchProfileLines("u", profile, ["爱好：游泳"], new Map([["爱好：游泳", metadata(id)]]));
    const meta = (await readProfileMeta("u"))[0]!;
    assert.equal(meta.seenCount, 2);
    assert.equal(meta.metadata?.evidence.length, 2);
  } finally {
    if (previous === undefined) delete process.env.AGENT_USER_PROFILE_DIR; else process.env.AGENT_USER_PROFILE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

test("semantic recall chooses minimal coverage and abstains on ambiguous near-ties", async () => {
  const pool = ["a", "b", "c"].map((id) => ({ id, text: id, source: "profile" as const, section: "state" as const, relevance: 0, reason: "test" }));
  const embed = async (texts: string[]) => texts.map((text) => text === "a" ? [1, 0] : text === "b" ? [0.8, 0.6] : text === "c" ? [0, 1] : [1, 0]);
  const result = await rankProfileCandidates(pool, "帮我推荐", { embed, model: "minimal-coverage", rerank: async () => null });
  assert.deepEqual(result.map((item) => item.id), ["a"]);
  const ambiguous = await rankProfileCandidates(pool.slice(0, 2), "帮我推荐", { embed: async (texts) => texts.map(() => [1, 0]), model: "near-tie", rerank: async () => null });
  assert.deepEqual(ambiguous, []);
});

test("写入侧身份契约：测试/匿名身份整条拒绝，事实与理解不得漏进库", async () => {
  const { default: Database } = await import("better-sqlite3");
  const { StructuredFactStore } = await import("../src/agentic-memory/structured-fact-store.js");
  const { UserUnderstandingStore } = await import("../src/agentic-memory/user-understanding-store.js");
  const { addUnifiedSideChannelHandler, publishUnifiedSideChannels } = await import("../src/agentic-memory/unified-side-channels.js");
  const db = new Database(":memory:");
  const facts = new StructuredFactStore(db), und = new UserUnderstandingStore(db);
  const seen: string[] = [];
  const remove = addUnifiedSideChannelHandler((e) => {
    seen.push(e.actorId);
    for (const f of e.facts ?? []) facts.applyFact({ actorId: e.actorId, field: f.field, value: f.value, confidence: f.confidence ?? null });
    for (const u of e.understandings ?? []) und.applyUnderstanding({ actorId: e.actorId, topic: u.topic, note: u.note, kind: u.kind });
  });
  try {
    const extracted = {
      ...extraction([{ field: "居住地", value: "成都", temporal: "current" }]),
      memories: ["用户搬到成都"],
      understandings: [{ topic: "咖啡", note: "用户偏好美式", kind: "preference" as const }],
    } as UnifiedExtraction;

    for (const actorId of ["test:profile", "probe:nightly", "e2e:truth", "anonymous", "style-gate-test"]) {
      await publishUnifiedSideChannels({
        actorId,
        sourceId: "chat",
        facts: extracted.facts,
        understandings: extracted.understandings,
      });
    }
    assert.deepEqual(seen, [], "测试/匿名身份不得触发任何旁路写入（事实/理解/画像都不会落库）");
    // 匿名/占位身份在显式存储层同样被拒
    assert.equal(facts.applyFact({ actorId: "anonymous", field: "居住地", value: "成都" }), null);
    assert.equal(und.applyUnderstanding({ actorId: "anonymous", topic: "咖啡", note: "用户偏好美式", kind: "preference" }), null);

    // 普通身份不受影响
    await publishUnifiedSideChannels({
      actorId: "alice",
      sourceId: "chat",
      facts: extracted.facts,
      understandings: extracted.understandings,
    });
    assert.deepEqual(seen, ["alice"]);
    assert.equal(facts.getFact("alice", "居住地")?.value, "成都");
    assert.equal(und.getActiveUnderstandings("alice").length, 1);
  } finally {
    remove();
    db.close();
  }
});

test("2026-12-20 live 回归：删除指令不落成备注 ADD，forget 字段确定性补 DELETE 画像操作", () => {
  const text = "别记我住在哪了，删掉居住地。";
  // 模型实测输出：只填 forget:["居住地"]，profileOps 错给了一条 备注 ADD「别记我住在哪了」
  const result = groundUnifiedExtraction({
    ...extraction(),
    forget: ["居住地"],
    profileOps: [{ op: "ADD", section: "note", line: "备注：别记我住在哪了", evidenceQuote: "别记我住在哪了" }],
  } as UnifiedExtraction, text);
  assert.deepEqual(result.forget, ["居住地"]);
  assert.equal(result.profileOps?.some((op) => op.op === "ADD"), false, "删除指令本身不得落成画像备注");
  const del = result.profileOps?.find((op) => op.op === "DELETE");
  assert.ok(del, "forget 字段必须补出 DELETE 画像操作");
  assert.equal(del!.section, "location");
  assert.ok(`${del!.line}${del!.match ?? ""}`.includes("居住地"));
});

test("2026-12-20 live 回归：第三方亲属信息不得经 备注 落库（我老公住在杭州）", () => {
  const text = "我老公住在杭州，他做程序员。";
  const result = groundUnifiedExtraction({
    ...extraction(),
    profileOps: [{ op: "ADD", section: "note", line: "备注：老公住在杭州，做程序员", evidenceQuote: "我老公住在杭州，他做程序员" }],
    facts: [{ field: "居住地", value: "杭州", temporal: "current", evidenceQuote: "我老公住在杭州" }],
  } as UnifiedExtraction, text);
  assert.equal(result.profileOps?.length ?? 0, 0, "第三方居住地不得落成用户画像行");
  assert.equal(result.facts.length, 0, "第三方居住地不得落成用户事实");
});
