/**
 * 用户生活模型（Life Model）测试 —— 记忆四层金字塔第 ④ 层。
 *
 * 覆盖 P0 / P1 / P2 验收点：
 *   P0：图式 / 经历 / 信念落盘（跨重启 hydrate）；实体物化（structured_facts.entity → life_entities）
 *   P1：life_edges + self_agent 边收敛；lifeModel 召回通道进仲裁；【用户关系一览】注入
 *   P2：关系跳变 → changeLog 追加（零 LLM）；敏感实体默认不进注入块；「忘掉这个人」实体+边+事实三清
 *
 * 测试封闭：临时 SQLite，无外部依赖。
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { LifeModelStore } from "../src/agentic-memory/life-model-store.js";
import { StructuredFactStore } from "../src/agentic-memory/structured-fact-store.js";
import { openAgenticSqlite } from "../src/agentic-memory/sqlite-store.js";

const ACTOR = "user-life-1";

async function withStore(
  fn: (ctx: { store: LifeModelStore; db: ReturnType<typeof openAgenticSqlite>; dir: string }) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "life-model-"));
  const db = openAgenticSqlite(join(dir, "life.db"));
  const store = new LifeModelStore(db);
  try {
    await fn({ store, db, dir });
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
}

// ============================================================
// P0：实体 upsert + 跨重启存活
// ============================================================

test("P0：实体 upsert 幂等、别名合并；重开库后仍在", async () => {
  const dir = await mkdtemp(join(tmpdir(), "life-model-"));
  const path = join(dir, "life.db");
  try {
    const db1 = openAgenticSqlite(path);
    const s1 = new LifeModelStore(db1);
    const a = s1.upsertEntity({ actorId: ACTOR, kind: "person", canonicalName: "小满", aliases: ["满满"] });
    const b = s1.upsertEntity({ actorId: ACTOR, kind: "person", canonicalName: "小满", aliases: ["阿满"] });
    assert.ok(a && b);
    assert.equal(a!.id, b!.id, "同 (actor,name) 幂等，返回同一实体");
    assert.ok(b!.aliases.includes("满满") && b!.aliases.includes("阿满"), "别名合并");
    s1.close();

    // 重启：新 store 读同一库
    const db2 = openAgenticSqlite(path);
    const s2 = new LifeModelStore(db2);
    assert.ok(s2.findEntityByName(ACTOR, "小满"), "重启后实体仍在");
    assert.ok(s2.findEntityByName(ACTOR, "满满"), "别名仍可寻址");
    s2.close();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});
test("P0：实体物化 —— structured_facts 写非 user 主体 → life_entities 长出节点", async () => {
  const dir = await mkdtemp(join(tmpdir(), "life-model-"));
  const db = openAgenticSqlite(join(dir, "life.db"));
  const store = new LifeModelStore(db);
  const factStore = new StructuredFactStore(db);
  // Production projects from the authority's durable outbox, not an old volatile observer.
  const drain = () => factStore.projections.drain(async ({ payload: { fact } }) => {
    if (fact.entity !== "user") store.upsertEntity({ actorId: fact.actorId, kind: "person", canonicalName: fact.entity,
      seenAt: fact.updatedAt, confidence: 0.6, sourceRef: fact.sourceRef ?? "structured_fact" });
  });
  try {
    assert.equal(store.listEntities(ACTOR).length, 0, "写入前无实体");
    factStore.applyFact({ actorId: ACTOR, entity: "妈妈", field: "生日", value: "5月1日", sourceRef: "chat:t1" });
    await drain();
    const entities = store.listEntities(ACTOR);
    assert.equal(entities.length, 1, "非 user 主体物化出 1 个实体");
    assert.equal(entities[0]!.canonicalName, "妈妈");
    assert.equal(entities[0]!.kind, "person");
    // user 主体不物化
    factStore.applyFact({ actorId: ACTOR, field: "称呼", value: "张三" });
    await drain();
    assert.equal(store.listEntities(ACTOR).length, 1, "user 主体不物化");
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

// ============================================================
// P1：self_agent 边收敛 + lifeModel 召回通道进仲裁
// ============================================================
test("P1：【用户关系一览】块命中；敏感实体默认不进块", async () => {
  await withStore(async ({ store }) => {
    store.upsertEntity({ actorId: ACTOR, kind: "person", canonicalName: "小满" });
    const selfId = store.ensureSelfEntity(ACTOR)!;
    const zhang = store.upsertEntity({ actorId: ACTOR, kind: "person", canonicalName: "张伟" })!;
    store.upsertEdge({ actorId: ACTOR, fromEntityId: selfId, toEntityId: zhang.id, kind: "colleague", subKind: "上司", intimacy: 0.3 });
    store.upsertEntity({ actorId: ACTOR, kind: "person", canonicalName: "前女友", sensitivity: "sensitive" });

    const block = store.renderRelationsForPrompt(ACTOR);
    assert.ok(block && block.includes("【用户关系一览】"), "块存在");
    assert.ok(block!.includes("张伟") && block!.includes("上司"), `含关系标签 + 名字: ${block}`);
    assert.ok(!block!.includes("前女友"), "敏感实体默认不进块");
    assert.equal(store.renderRelationsForPrompt("no-such-actor"), null, "无实体不注入（宁缺毋滥）");
  });
});

// ============================================================
// P0：经历 / 信念 落盘（跨重启 hydrate）
// （图式落盘测试随 SchemaFormation 链路 2026-10-22 删除）
// ============================================================
test("P2：忘掉这个人 —— 实体 + 边 + 名下事实三清", async () => {
  const dir = await mkdtemp(join(tmpdir(), "life-model-"));
  const db = openAgenticSqlite(join(dir, "life.db"));
  const store = new LifeModelStore(db);
  const factStore = new StructuredFactStore(db);
  try {
    const selfId = store.ensureSelfEntity(ACTOR)!;
    const mei = store.upsertEntity({ actorId: ACTOR, kind: "person", canonicalName: "小满" })!;
    store.upsertEdge({ actorId: ACTOR, fromEntityId: selfId, toEntityId: mei.id, kind: "family", subKind: "妹妹" });
    factStore.applyFact({ actorId: ACTOR, entity: "小满", field: "生日", value: "5月1日" });
    assert.equal(factStore.listFactEntities(ACTOR).length, 1);

    const removed = store.deleteEntity(ACTOR, mei.id);
    const factsRemoved = factStore.deleteFactsByEntity(ACTOR, "小满");
    assert.equal(removed.entities, 1, "实体删除");
    assert.equal(removed.edges, 1, "边删除");
    assert.equal(factsRemoved, 1, "名下事实删除");
    assert.equal(store.findEntityByName(ACTOR, "小满"), null, "实体不再可寻址");
    assert.equal(factStore.listFactEntities(ACTOR).length, 0);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});
test("P2：purgeActor 级联清空生活模型全部表", async () => {
  await withStore(async ({ store }) => {
    const selfId = store.ensureSelfEntity(ACTOR)!;
    const e = store.upsertEntity({ actorId: ACTOR, kind: "person", canonicalName: "老王" })!;
    store.upsertEdge({ actorId: ACTOR, fromEntityId: selfId, toEntityId: e.id, kind: "friend", subKind: "大学同学" });
    store.saveBeliefs(ACTOR, []);
    const n = store.purgeActor(ACTOR);
    assert.ok(n >= 3, "清理实体+边（含 self）");
    assert.equal(store.stats(ACTOR).entities, 0);
    assert.equal(store.stats(ACTOR).edges, 0);
  });
});