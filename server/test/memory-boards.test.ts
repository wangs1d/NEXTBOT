/**
 * 记忆板块分源（memory-boards）准入回归（2026-12-31）。
 *
 * 锁定的契约：
 *   1. 画像板块（profile）：自动写入只收规范槽位/白名单字段；整句自由谓词拒收，
 *      人工编辑不受限；
 *   2. 理解板块（insight）：自动写入只收 durable kind（literal/preference/correction）
 *      且 confidence ≥ 0.7；玩笑/粉丝/比喻/临时情绪不落库，人工编辑不受限；
 *   3. 板块归类 boardOfFact：理解 / 画像 / 关系映射 / 旧自由谓词。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  admitProfileFactWrite,
  admitUnderstandingWrite,
  boardOfFact,
  isProfileBoardField,
  isUnderstandingFact,
} from "../src/memory-primary/memory-boards.js";
import { createMemoryPrimaryService, getMemoryWriteGateway } from "../src/memory-primary/index.js";
import { createPrimaryUnderstandingFacade } from "../src/memory-primary/legacy-store-facades.js";

test("画像板块判据：规范槽位/白名单字段放行，整句自由谓词拒绝", () => {
  for (const field of ["称呼", "居住地", "职业", "生日", "爱好", "持仓", "备注", "技术栈", "沟通偏好", "禁忌话题"]) {
    assert.equal(isProfileBoardField(field), true, `应属画像板块：${field}`);
  }
  for (const field of ["雪景特别漂亮位于大山里", "用户关注演员李浩存的动态", "嗯的别重复了", "用户持有A股股票有股票持"]) {
    assert.equal(isProfileBoardField(field), false, `不应属画像板块：${field}`);
  }
});

test("画像写入准入：自动通道只收规范字段，人工通道不受限", () => {
  assert.equal(admitProfileFactWrite({ predicate: "职业" }).admit, true);
  assert.equal(admitProfileFactWrite({ predicate: "技术栈", sourceRef: "nightly-extract" }).admit, true);
  const rejected = admitProfileFactWrite({ predicate: "雪景特别漂亮位于大山里", sourceRef: "nightly-extract" });
  assert.equal(rejected.admit, false);
  assert.equal(rejected.reason, "non_profile_board_field");
  // 人工编辑允许自由备注
  assert.equal(admitProfileFactWrite({ predicate: "雪景特别漂亮位于大山里", manual: true }).admit, true);
  assert.equal(admitProfileFactWrite({ predicate: "我的备注", sourceRef: "profile-manage:user-edit" }).admit, true);
  // 内部命名空间（指代· / 理解·）各有自己的门
  assert.equal(admitProfileFactWrite({ predicate: "指代·老婆", sourceRef: "unified_extract" }).admit, true);
  assert.equal(admitProfileFactWrite({ predicate: "理解·老婆", sourceRef: "profile:nightly_batch" }).admit, true);
});

test("理解写入准入：只收高置信 durable kind；玩笑/粉丝/低置信拒收；人工不受限", () => {
  assert.equal(admitUnderstandingWrite({ kind: "literal", confidence: 0.9 }).admit, true);
  assert.equal(admitUnderstandingWrite({ kind: "preference", confidence: 0.8 }).admit, true);
  assert.equal(admitUnderstandingWrite({ kind: "correction", confidence: 1 }).admit, true);
  for (const kind of ["joke", "fandom", "figurative", "other"]) {
    const r = admitUnderstandingWrite({ kind, confidence: 0.95 });
    assert.equal(r.admit, false, `不应落库：${kind}`);
    assert.equal(r.reason, "non_durable_kind");
  }
  const low = admitUnderstandingWrite({ kind: "preference", confidence: 0.4 });
  assert.equal(low.admit, false);
  assert.equal(low.reason, "low_confidence");
  assert.equal(admitUnderstandingWrite({ kind: "joke", confidence: 0.9, manual: true }).admit, true);
  assert.equal(admitUnderstandingWrite({ kind: "joke", confidence: 0.9, sourceRef: "memory-center:user-edit" }).admit, true);
});

test("板块归类：理解 / 画像 / 内部映射 / 旧自由谓词", () => {
  assert.equal(boardOfFact({ category: "understanding", predicate: "理解·老婆", metadata: { kind: "understanding" } } as any), "insight");
  assert.equal(boardOfFact({ category: "preference", predicate: "爱好", metadata: null } as any), "profile");
  assert.equal(boardOfFact({ category: null, predicate: "指代·老婆", metadata: null } as any), "relation");
  assert.equal(boardOfFact({ category: "note", predicate: "雪景特别漂亮位于大山里", metadata: null } as any), "legacy-freeform");
  assert.equal(isUnderstandingFact({ category: "understanding", predicate: "任何", metadata: {} } as any), true);
});

test("网关集成：自动自由谓词被拒，人工写入放行", () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-boards-gw-"));
  const primary = createMemoryPrimaryService(join(dir, "memory-primary.db"));
  try {
    const gw = getMemoryWriteGateway(primary);
    const actor = "boards_gate_user";
    const noise = gw.writeFact(actor, {
      predicate: "雪景特别漂亮位于大山里",
      value: "用户喜欢雪景特别漂亮、位于大山里的雪景目的地",
      temporal: "current",
      confidence: 0.55,
      epistemic: "inferred",
      manual: false,
      sourceRef: "nightly-extract",
    });
    assert.equal(noise.ok, false);
    assert.equal(noise.ok ? "" : noise.reason, "non_profile_board_field");
    assert.equal(primary.listFacts(actor, { status: "active", limit: 20 }).length, 0);

    const manual = gw.writeFact(actor, {
      predicate: "雪景偏好",
      value: "喜欢雪景",
      temporal: "current",
      manual: true,
      sourceRef: "manual_edit",
    });
    assert.equal(manual.ok, true, "人工写入不受自动准入限制");
  } finally {
    primary.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("理解门面集成：自动玩笑不落库，自动高置信 literal 落库", () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-boards-und-"));
  const primary = createMemoryPrimaryService(join(dir, "memory-primary.db"));
  try {
    const facade = createPrimaryUnderstandingFacade(primary);
    const actor = "boards_und_user";
    const meta = (quote: string) => ({ evidence: [{ id: "e1", quote, sourceRef: "test", sourceRole: "user" }] });
    const joke = facade.applyUnderstanding({
      actorId: actor,
      topic: "老婆",
      note: "用户以玩笑方式称呼刘浩存为老婆",
      kind: "joke",
      confidence: 0.95,
      sourceRef: "unified_extract",
      metadata: meta("我老婆是刘浩存") as any,
    });
    assert.equal(joke, null, "玩笑理解不进理解档案");
    assert.equal(facade.getActiveUnderstandings(actor).length, 0);

    const literal = facade.applyUnderstanding({
      actorId: actor,
      topic: "居住地",
      note: "用户住在兴义",
      kind: "literal",
      confidence: 0.9,
      sourceRef: "unified_extract",
      metadata: meta("我住在兴义") as any,
    });
    assert.ok(literal);
    assert.equal(facade.getActiveUnderstandings(actor).length, 1);

    const manualJoke = facade.applyUnderstanding({
      actorId: actor,
      topic: "自嘲",
      note: "用户自嘲记性差",
      kind: "joke",
      confidence: 0.9,
      sourceRef: "memory-center:user-edit",
      metadata: meta("我真是个大聪明") as any,
    });
    assert.ok(manualJoke, "人工编辑不受自动准入限制");
  } finally {
    primary.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
