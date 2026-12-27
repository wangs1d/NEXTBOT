import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createMemoryPrimaryService, MemoryWriteGateway, isNearDuplicateValue } from "../src/memory-primary/index.js";

test("多值槽位：自动写入先判断覆盖，同义短句不新造条；更完整新表述替换旧条并清投影", () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-gw-dedupe-"));
  const primary = createMemoryPrimaryService(join(dir, "memory-primary.db"));
  const gw = new MemoryWriteGateway(primary);
  const actor = "gw_dedupe_user";

  const longer = gw.writeFact(actor, {
    entity: "user",
    predicate: "沟通偏好",
    value: "喜欢用语音回复、发语音消息来交流",
    temporal: "current",
    manual: true,
    sourceRef: "test",
  });
  assert.equal(longer.ok, true);
  assert.equal(longer.created, true);

  // 自动/手动新增一个被旧条完全覆盖的短句：给旧条补证据，不新造重复事实
  const shorter = gw.writeFact(actor, {
    entity: "user",
    predicate: "沟通偏好",
    value: "用语音回复",
    temporal: "current",
    manual: true,
    sourceRef: "test",
  });
  assert.equal(shorter.ok, true);
  assert.equal(shorter.created, false);
  assert.equal(shorter.fact.id, longer.fact.id);
  assert.equal(primary.listFacts(actor, { status: "active", limit: 50 }).length, 1);

  // 更完整的新表述：写入新条，旧同义条退为历史并清掉 FTS/向量投影
  const richer = gw.writeFact(actor, {
    entity: "user",
    predicate: "沟通偏好",
    value: "喜欢用语音回复、发语音消息来交流，别打字",
    temporal: "current",
    manual: true,
    sourceRef: "test",
  });
  assert.equal(richer.ok, true);
  assert.equal(richer.created, true);
  assert.ok(richer.superseded.some((f) => f.id === longer.fact.id));
  const active = primary.listFacts(actor, { status: "active", limit: 50 });
  assert.equal(active.length, 1);
  assert.equal(active[0]!.value, "喜欢用语音回复、发语音消息来交流，别打字");
  const oldFts = primary.store.db
    .prepare("SELECT COUNT(*) AS n FROM memory_fts WHERE owner_kind = 'fact' AND owner_id = ?")
    .get(longer.fact.id) as { n: number };
  assert.equal(oldFts.n, 0);
  const oldVec = primary.store.db
    .prepare("SELECT COUNT(*) AS n FROM memory_vectors WHERE owner_id = ?")
    .get(longer.fact.id) as { n: number };
  assert.equal(oldVec.n, 0);
  primary.store.close();
});

test("多值槽位：人工纠正（correction）允许缩短同槽值，旧长条退历史", () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-gw-correction-"));
  const primary = createMemoryPrimaryService(join(dir, "memory-primary.db"));
  const gw = new MemoryWriteGateway(primary);
  const actor = "gw_correct_user";

  const first = gw.writeFact(actor, {
    entity: "user",
    predicate: "沟通偏好",
    value: "喜欢用语音回复、发语音消息来交流",
    temporal: "current",
    manual: true,
    sourceRef: "profile-manage:user-edit",
    metadata: { changeKind: "correction" },
  });
  assert.equal(first.ok, true);
  const corrected = gw.writeFact(actor, {
    entity: "user",
    predicate: "沟通偏好",
    value: "用语音回复",
    temporal: "current",
    manual: true,
    sourceRef: "profile-manage:user-edit",
    metadata: { changeKind: "correction" },
  });
  assert.equal(corrected.ok, true);
  assert.equal(corrected.created, true);
  assert.notEqual(corrected.fact.id, first.fact.id);
  const active = primary.listFacts(actor, { status: "active", limit: 50 });
  assert.equal(active.length, 1);
  assert.equal(active[0]!.value, "用语音回复");
  primary.store.close();
});

test("字段错填防护：其他字段赋值串进当前槽位被拒；同槽前缀自动剥掉", () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-gw-guard-"));
  const primary = createMemoryPrimaryService(join(dir, "memory-primary.db"));
  const gw = new MemoryWriteGateway(primary);
  const actor = "gw_guard_user";

  const bad = gw.writeFact(actor, {
    entity: "user",
    predicate: "爱好",
    value: "公司=贵州省黔西南布依族苗族自治州兴义市下五屯街道九华苑",
    temporal: "current",
    manual: true,
    sourceRef: "profile-manage:user-edit",
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.reason, "field_value_mismatch");

  const addressLikeHobby = gw.writeFact(actor, {
    entity: "user",
    predicate: "爱好",
    value: "四川省成都市双流区华阳街道华文巷荣华苑",
    temporal: "current",
    manual: true,
    sourceRef: "profile-manage:user-edit",
  });
  assert.equal(addressLikeHobby.ok, false);
  assert.equal(addressLikeHobby.reason, "field_value_mismatch");

  const good = gw.writeFact(actor, {
    entity: "user",
    predicate: "爱好",
    value: "爱好：看电影",
    temporal: "current",
    manual: true,
    sourceRef: "test",
  });
  assert.equal(good.ok, true);
  assert.equal(good.fact.value, "看电影");

  assert.equal(isNearDuplicateValue("喜欢GTA6", "喜欢GTA5"), false);
  assert.equal(isNearDuplicateValue("喜欢GTA6", "喜欢GTA6"), true);
  primary.store.close();
});