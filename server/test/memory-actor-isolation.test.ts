/**
 * 记忆 Actor 隔离回归（2026-12-23 收尾）：
 *   1. SqliteMemoryIndex.getById / update / delete 带 actor 过滤：跨用户查不到、改不动、删不掉；
 *   2. AgenticMemoryLifecycleService.deleteByIds 带 actorId 时同样按归属过滤；
 *   3. memory-primary stats(actorId) 的 actors 计数按 actor 收口（不再泄露全库用户数）。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { SqliteMemoryIndex } from "../src/agentic-memory/sqlite-memory-index.js";
import { AgenticMemoryLifecycleService } from "../src/agentic-memory/memory-lifecycle.js";
import { MemoryPrimaryStore } from "../src/memory-primary/store.js";
import { MemoryPrimaryService } from "../src/memory-primary/service.js";
import { writeManualFactsToPrimary } from "../src/memory-primary/manual-sync.js";

async function withIndex(fn: (index: SqliteMemoryIndex) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "nb-actor-isolation-"));
  try {
    const index = new SqliteMemoryIndex(join(dir, "native-index.db"), "test-model");
    await fn(index);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function addOne(index: SqliteMemoryIndex, actor: string, text: string): Promise<string> {
  const res = await index.add([{ role: "user", content: text }], {
    userId: actor,
    infer: false,
    metadata: { actorId: actor },
  });
  return res.results[0]!.id;
}

test("SqliteMemoryIndex：跨 actor 的 getById/update/delete 均被隔离过滤", async () => {
  await withIndex(async (index) => {
    const idA = await addOne(index, "alice@example.com", "爱丽丝喜欢喝咖啡");
    const idB = await addOne(index, "bob@example.com", "鲍勃住在上海");

    // 读：只能按 id + 自己的 actor 命中
    assert.ok(await index.getById(idA, "alice@example.com"));
    assert.equal(await index.getById(idA, "bob@example.com"), null, "跨用户 getById 必须返回 null");
    assert.ok(await index.getById(idA), "不传 actor 的内部调用仍可读到");

    // 改：跨用户 update 抛错，原内容不变
    await assert.rejects(() => index.update(idA, "篡改内容", "bob@example.com"), /not found/);
    assert.equal((await index.getById(idA, "alice@example.com"))?.memory, "爱丽丝喜欢喝咖啡");
    await index.update(idA, "爱丽丝喜欢喝手冲", "alice@example.com");
    assert.equal((await index.getById(idA, "alice@example.com"))?.memory, "爱丽丝喜欢喝手冲");

    // 删：跨用户 delete 抛错且行仍在；本人删才成功
    await assert.rejects(() => index.delete(idA, "bob@example.com"), /not found/);
    assert.ok(await index.getById(idA, "alice@example.com"), "跨用户删除不得删别的用户数据");
    await index.delete(idA, "alice@example.com");
    assert.equal(await index.getById(idA, "alice@example.com"), null);
    assert.ok(await index.getById(idB, "bob@example.com"), "另一用户数据不受影响");
  });
});

test("MemoryLifecycle.deleteByIds：带 actorId 时跨用户 id 不记删除、不删数据", async () => {
  await withIndex(async (index) => {
    const idA = await addOne(index, "alice@example.com", "爱丽丝的待删条目");
    const idB = await addOne(index, "bob@example.com", "鲍勃的待删条目");
    const lifecycle = new AgenticMemoryLifecycleService(index);

    const wrong = await lifecycle.deleteByIds([idA], { actorId: "bob@example.com" });
    assert.deepEqual(wrong, [], "归属不符不得算作已删除");
    assert.ok(await index.getById(idA, "alice@example.com"), "爱丽丝的数据不得被 bob 删除");

    const right = await lifecycle.deleteByIds([idA], { actorId: "alice@example.com" });
    assert.deepEqual(right, [idA]);
    assert.equal(await index.getById(idA, "alice@example.com"), null);
    assert.ok(await index.getById(idB, "bob@example.com"), "鲍勃的数据不受影响");
  });
});

test("memory-primary：stats(actorId) 只统计本人，actors 不再暴露全库人数", () => {
  const store = new MemoryPrimaryStore(":memory:");
  const service = new MemoryPrimaryService(store, { embed: async () => null });
  assert.equal(writeManualFactsToPrimary(service, "alice@example.com", "居住地：贵阳").written, 1);
  assert.equal(writeManualFactsToPrimary(service, "bob@example.com", "居住地：上海").written, 1);

  const all = store.stats();
  assert.equal(all.actors, 2);
  const onlyAlice = store.stats("alice@example.com");
  assert.equal(onlyAlice.actors, 1, "按 actor 查询时 actors 必须是该 actor 自己的计数");
  assert.equal(onlyAlice.factsActive, 1);
  const none = store.stats("nobody@example.com");
  assert.equal(none.actors, 0);
  assert.equal(none.factsActive, 0);
});