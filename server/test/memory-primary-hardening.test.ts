/**
 * 记忆主库接入加固回归（2026-12-23 第二轮）：
 *   1. 手动入口（记忆中心导入/编辑/删除）同步主库 + 忘记后墓碑防复活；
 *   2. 生命周期重放幂等（确定性 eventId / episodeId 不重复落库）；
 *   3. 维护周期清理到期 L0 事件；
 *   4. 向量 outbox 失败保留重试，累计 3 次才 failed；
 *   5. 长期索引 embedding 调用失败降级为词面检索，不把写入/检索打挂。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { MemoryPrimaryService } from "../src/memory-primary/service.js";
import { MemoryPrimaryStore } from "../src/memory-primary/store.js";
import {
  forgetManualDerivedFromPrimary,
  parseManualFactText,
  writeManualFactsToPrimary,
} from "../src/memory-primary/manual-sync.js";
import { SqliteMemoryIndex } from "../src/agentic-memory/sqlite-memory-index.js";

function fresh(embed?: (i: string[]) => Promise<number[][] | null>, now?: () => string) {
  const store = new MemoryPrimaryStore(":memory:");
  const service = new MemoryPrimaryService(store, { embed: embed ?? (async () => null), now });
  return { store, service };
}

test("手动入口同步主库：规则解析 + manual 免逐字校验 + 删除旧文本联动遗忘", () => {
  const { service } = fresh();
  const r1 = writeManualFactsToPrimary(service, "u1", "居住地：贵阳");
  assert.equal(r1.written, 1);
  const r2 = writeManualFactsToPrimary(service, "u1", "我喜欢喝手冲咖啡");
  assert.equal(r2.written, 1);
  const r3 = writeManualFactsToPrimary(service, "u1", "我养了一只橘猫");
  assert.equal(r3.written, 1);
  const r4 = writeManualFactsToPrimary(service, "u1", "这是一条没法结构化的随笔");
  assert.equal(r4.written, 1, "结构化不了 → 多值「备注」兜底，不丢");

  const facts = service.listFacts("u1");
  assert.ok(facts.some((f) => f.predicate === "居住地" && f.value === "贵阳" && f.manual === undefined && f.epistemic === "self_reported"));
  assert.ok(facts.some((f) => f.predicate === "喜欢" && f.value.includes("咖啡")));
  assert.ok(facts.some((f) => f.predicate === "宠物" && f.value === "橘猫"));
  const notes = facts.filter((f) => f.predicate === "备注");
  assert.equal(notes.length, 1);
  // 多值备注再写一条不会覆盖上一条
  writeManualFactsToPrimary(service, "u1", "另一条随笔");
  assert.equal(service.listFacts("u1").filter((f) => f.predicate === "备注").length, 2);

  // 删除旧文本 → 由它承载的事实被遗忘 + 墓碑防自动复活
  const res = forgetManualDerivedFromPrimary(service, "u1", "居住地：贵阳", "manual_delete");
  assert.equal(res.forgottenFacts, 1);
  assert.equal(service.listFacts("u1").some((f) => f.predicate === "居住地"), false);
  const re = service.recordFact("u1", { predicate: "居住地", value: "贵阳", manual: false });
  assert.equal(re.ok, false);
  assert.equal((re as { ok: false; reason: string }).reason, "forgotten");

  // 解析器边界：显式 KV 优先、不吃「喜欢吃」当「喜欢」
  const drafts = parseManualFactText("喜欢吃火锅");
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0]!.predicate, "饮食偏好");
  assert.equal(fresh().service.listFacts("nobody").length, 0);
});

test("重放幂等：同一确定性 eventId / episodeId 重复写入只落一条", () => {
  const { service } = fresh();
  const input = { eventId: "evt:same-op", speakerRole: "user" as const, text: "我喜欢猫" };
  const e1 = service.recordEvent("u1", input);
  const e2 = service.recordEvent("u1", input);
  assert.equal(e1.id, e2.id);
  assert.equal(service.store.listEvents("u1").length, 1);

  service.addEpisode("u1", { episodeId: "ep:evt:same-op:m0", summary: "用户去三亚旅行了", permanent: true });
  service.addEpisode("u1", { episodeId: "ep:evt:same-op:m0", summary: "用户去三亚旅行了", permanent: true });
  assert.equal(service.listEpisodes("u1").length, 1);
});

test("维护周期：L0 到期事件（助手/工具 14 天）被物理清理，用户事实不受影响", () => {
  let nowIso = "2026-01-01T00:00:00.000Z";
  const { service, store } = fresh(async () => null, () => nowIso);
  service.recordEvent("u1", { speakerRole: "assistant", text: "助手当时猜的回复" });
  service.recordEvent("u1", { speakerRole: "tool", text: "工具调用成功：天气" });
  service.recordEvent("u1", { speakerRole: "user", text: "我住在兴义" });
  assert.equal(store.listEvents("u1").length, 3);

  nowIso = "2026-02-01T00:00:00.000Z";
  const m = service.runMaintenance();
  assert.equal(m.purgedEvents, 2);
  const left = store.listEvents("u1");
  assert.equal(left.length, 1);
  assert.equal(left[0]!.speakerRole, "user");
});

test("向量 outbox：embedding 异常不抛出，失败保留 pending 重试 3 次后才 failed", async () => {
  let calls = 0;
  const { service, store } = fresh(async () => {
    calls += 1;
    throw new Error("remote 503");
  });
  const r = service.recordFact("u1", { predicate: "居住地", value: "兴义", manual: true });
  assert.equal(r.ok, true);

  const f1 = await service.flushVectorOutbox(10);
  assert.deepEqual(f1, { embedded: 0, failed: 1 });
  const row1 = store.db.prepare("SELECT status, attempts FROM memory_vector_outbox").get() as { status: string; attempts: number };
  assert.equal(row1.status, "pending");
  assert.equal(row1.attempts, 1);

  await service.flushVectorOutbox(10);
  await service.flushVectorOutbox(10);
  const row3 = store.db.prepare("SELECT status, attempts FROM memory_vector_outbox").get() as { status: string; attempts: number };
  assert.equal(row3.status, "failed");
  assert.equal(row3.attempts, 3);
  assert.equal(store.listPendingOutbox(10).length, 0, "failed 不再无限重试");
  assert.equal(calls, 3);

  // 内容更新重新入队后尝试次数清零、恢复 pending
  service.recordFact("u1", { predicate: "居住地", value: "贵阳", manual: true });
  const row4 = store.db.prepare(
    "SELECT status, attempts FROM memory_vector_outbox WHERE owner_kind='fact' AND owner_id=?",
  ).get((r as { ok: true; fact: { id: string } }).fact.id) as { status: string; attempts: number } | undefined;
  // 旧事实被 supersede 后仍在 outbox 里（status 视上文已 failed），新事实是新 pending 行
  const pending = store.listPendingOutbox(10);
  assert.equal(pending.length, 1);
  assert.ok(row4 === undefined || row4.status === "failed");
});

test("长期索引：embedding 抛错时降级为词面检索，不阻断写入与读取", async () => {
  const dir = await mkdtemp(join(tmpdir(), "index-degrade-"));
  try {
    const index = new SqliteMemoryIndex(join(dir, "native.db"), "model-x", async () => {
      throw new Error("embed timeout");
    });
    const added = await index.add([{ role: "user", content: "用户喜欢喝手冲咖啡" }], {
      userId: "u1",
      metadata: { actorId: "u1", context: "main", sourceRole: "user" },
      infer: false,
    });
    assert.equal(added.results?.length, 1);
    const hits = await index.search("手冲咖啡", { filters: { user_id: "u1" }, topK: 5 });
    assert.equal(hits.results?.length, 1);
    assert.ok((hits.results![0]!.score ?? 0) > 0);
    const updated = await index.update(added.results![0]!.id, "用户喜欢喝美式咖啡");
    assert.equal(updated, undefined);
    const got = await index.getById(added.results![0]!.id);
    assert.equal(got?.memory, "用户喜欢喝美式咖啡");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});