/**
 * 常驻精炼记忆摘要（稳定层最底部慢变快照）契约（2026-12-27 Muse 式升级）。
 *
 * 锁定四件事：
 *  1. 覆盖：身份/沟通偏好/关系/爱好/作息/备注/理解等稳定事实派生一份精简摘要；
 *     敏感（health/finance）/ only_when_asked / 已抑制字段不进摘要（仍走按需召回）；
 *  2. 内容寻址：渲染字节只取决于「选中的事实集合」——updatedAt 刷新、事实顺序变化
 *     都不改字节/revision（后台重复确认不会打断前缀缓存）；
 *  3. 预算：按分组优先级整行截断，不切半句；
 *  4. 快照冷却：TTL 内不重建（最多每 TTL 切一次版本），过窗才刷新。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildResidentCoreProfile,
  getResidentCoreProfileSnapshot,
  resetResidentProfileSnapshotForTest,
  residentProfileSnapshotTtlMs,
  residentSummaryMaxChars,
} from "../src/agent/resident-profile.js";
import { MemoryPrimaryService } from "../src/memory-primary/service.js";
import { MemoryPrimaryStore } from "../src/memory-primary/store.js";
import type { MemoryFact } from "../src/memory-primary/types.js";
import { PromptContextBuilder } from "../src/agent/prompt-context-builder.js";
import { registerMemoryComponents } from "../src/agentic-memory/index.js";

function fact(partial: Partial<MemoryFact> & Pick<MemoryFact, "id" | "predicate" | "value">): MemoryFact {
  return {
    actorId: "u",
    entity: "user",
    valueKey: partial.value,
    polarity: "positive",
    category: null,
    valueArity: "single",
    temporal: "current",
    status: "active",
    validFrom: null,
    validTo: null,
    observedAt: "2026-12-20T00:00:00.000Z",
    confidence: 0.95,
    epistemic: "self_reported",
    usagePolicy: "background",
    pinned: false,
    supersedesId: null,
    supersededBy: null,
    supersededAt: null,
    sourceEventId: null,
    sourceRef: null,
    metadata: null,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    ...partial,
  } as MemoryFact;
}

test("常驻分组使用规范化槽位：老婆归入关系，称呼单独一行", () => {
  const profile = buildResidentCoreProfile([
    fact({ id: "f-address", predicate: "称呼", value: "大哥" }),
    fact({ id: "f-wife", predicate: "老婆", value: "刘浩存" }),
  ]);
  const block = profile.block ?? "";
  assert.match(block, /【常驻画像】/);
  assert.match(block, /- 称呼：大哥（这是用户希望被称呼的名字，不是助手名字）/);
  assert.match(block, /- 关系：老婆：刘浩存/);
  assert.deepEqual([...profile.factIds].sort(), ["f-address", "f-wife"].sort());
});

test("选材：覆盖稳定画像 + 敏感/only_when_asked/已抑制/过去事实/随问档案不常驻", () => {
  const profile = buildResidentCoreProfile(
    [
      fact({ id: "a1", predicate: "称呼", value: "大哥" }),
      fact({ id: "n1", predicate: "姓名", value: "王铭川" }),
      fact({ id: "ag", predicate: "年龄", value: "20岁" }),
      fact({ id: "loc", predicate: "居住地", value: "贵州兴义下午屯九华苑" }),
      fact({ id: "proj", predicate: "项目", value: "next Bot" }),
      fact({ id: "c1", predicate: "沟通偏好", value: "用语音回复" }),
      fact({ id: "c2", predicate: "沟通偏好", value: "不喜欢一味顺从" }),
      fact({ id: "w1", predicate: "老婆", value: "刘浩存" }),
      fact({ id: "h1", predicate: "爱好", value: "GTA6" }),
      fact({ id: "h2", predicate: "爱好", value: "周杰伦的歌曲" }),
      fact({ id: "s1", predicate: "作息", value: "熬夜" }),
      fact({ id: "note1", predicate: "备注", value: "有个哥哥" }),
      fact({ id: "p1", predicate: "持仓", value: "航天电子", category: "finance" }),
      fact({ id: "hd", predicate: "健康", value: "感冒了", category: "health" }),
      fact({ id: "ask", predicate: "宠物", value: "一只猫", usagePolicy: "only_when_asked" }),
      fact({ id: "sup", predicate: "饮食偏好", value: "爱吃辣" }),
      fact({ id: "old", predicate: "作息", value: "通宵", temporal: "past" }),
      fact({
        id: "u1", predicate: "理解·a", value: "理解一", category: "understanding",
        metadata: { kind: "understanding", topic: "a" },
      }),
      fact({
        id: "u2", predicate: "理解·b", value: "理解二", category: "understanding",
        metadata: { kind: "understanding", topic: "b" },
      }),
      fact({
        id: "u3", predicate: "理解·c", value: "理解三", category: "understanding",
        metadata: { kind: "understanding", topic: "c" },
      }),
      fact({
        id: "u4", predicate: "理解·d", value: "理解四", category: "understanding",
        metadata: { kind: "understanding", topic: "d" },
      }),
    ],
    new Set(["饮食偏好"]),
  );
  const block = profile.block ?? "";
  assert.match(block, /- 基本信息：姓名：王铭川/);
  // 随问随查档案字段不进常驻画像：问「我叫什么」时不会把年龄/生日/居住地等顺带说出来
  assert.doesNotMatch(block, /年龄：20岁/);
  assert.doesNotMatch(block, /居住地：贵州兴义下午屯九华苑/);
  assert.doesNotMatch(block, /项目：next Bot/);
  assert.match(block, /- 沟通偏好：.*不喜欢一味顺从/);
  assert.match(block, /- 沟通偏好：.*用语音回复/);
  assert.match(block, /- 关系：老婆：刘浩存/);
  assert.match(block, /- 爱好：.*GTA6/);
  assert.match(block, /- 爱好：.*周杰伦的歌曲/);
  assert.match(block, /- 作息与生活：作息：熬夜/);
  assert.match(block, /- 其他备注：有个哥哥/);
  // 2026-12-31：理解档案（夜间推测）不再进常驻画像，只在主库可溯源
  assert.doesNotMatch(block, /关于他的「a」/);
  assert.doesNotMatch(block, /关于他的「b」/);
  assert.doesNotMatch(block, /关于他的「c」/);
  assert.doesNotMatch(block, /关于他的「d」/);
  // 不常驻：敏感、only_when_asked、已抑制、过去事实
  assert.doesNotMatch(block, /航天电子/);
  assert.doesNotMatch(block, /感冒了/);
  assert.doesNotMatch(block, /一只猫/);
  assert.doesNotMatch(block, /爱吃辣/);
  assert.doesNotMatch(block, /通宵/);
  assert.deepEqual(
    [...profile.factIds].sort(),
    ["a1", "c1", "c2", "h1", "h2", "n1", "note1", "s1", "w1"].sort(),
  );
  assert.equal(profile.fingerprints.length, block.split("\n").length - 2);
});

test("内容寻址：updatedAt 刷新 / 事实顺序变化 不改字节与 revision；内容变了才换版本", () => {
  const base = [
    fact({ id: "a", predicate: "称呼", value: "大哥" }),
    fact({ id: "c1", predicate: "沟通偏好", value: "用语音回复" }),
    fact({ id: "c2", predicate: "沟通偏好", value: "有主见" }),
    fact({ id: "b", predicate: "作息", value: "熬夜" }),
  ];
  const p1 = buildResidentCoreProfile(base);
  // updatedAt 全刷新（后台重复确认）——字节不动（选材不依赖 updatedAt）
  const touched = base.map((f) => ({ ...f, updatedAt: "2026-12-27T23:59:59.000Z" }));
  const p2 = buildResidentCoreProfile(touched);
  assert.equal(p2.block, p1.block);
  assert.equal(p2.revision, p1.revision);
  // 输入顺序颠倒——字节不动
  const p3 = buildResidentCoreProfile([...base].reverse());
  assert.equal(p3.block, p1.block);
  // 值变了——revision 变，块内是唯一分歧
  const changed = buildResidentCoreProfile([
    ...base.slice(0, 3),
    fact({ id: "b", predicate: "作息", value: "早睡" }),
  ]);
  assert.notEqual(changed.revision, p1.revision);
  assert.match(changed.block ?? "", /- 作息与生活：作息：早睡/);
  // 渲染不含逐轮时间（now/updatedAt/相对日期）
  assert.doesNotMatch(p1.block ?? "", /2026-|\d+\s*天前|今天|昨天/);
});

test("预算：按分组优先级整行保留，不切半句", () => {
  const profile = buildResidentCoreProfile(
    [
      fact({ id: "a", predicate: "称呼", value: "大哥" }),
      fact({ id: "n", predicate: "姓名", value: "王铭川".repeat(40) }),
      fact({ id: "h", predicate: "爱好", value: "一段很长的爱好描述".repeat(20) }),
    ],
    new Set(),
    { maxChars: 120 },
  );
  const block = profile.block ?? "";
  assert.match(block, /- 称呼：大哥/);
  // 120 字只放得下称呼行，后面两条整行都放不下就丢弃，不切半句
  assert.doesNotMatch(block, /王铭川/);
  assert.doesNotMatch(block, /一段很长的爱好描述/);
  assert.deepEqual(profile.factIds, ["a"]);
});

test("无可用事实（仅敏感事实）：零注入（block undefined / revision empty）", () => {
  const profile = buildResidentCoreProfile([
    fact({ id: "x", predicate: "持仓", value: "航天电子", category: "finance" }),
  ]);
  assert.equal(profile.block, undefined);
  assert.equal(profile.revision, "empty");
  assert.deepEqual(profile.fingerprints, []);
});

test("快照冷却：TTL 内沿用旧快照，过窗才刷新出新版本", () => {
  resetResidentProfileSnapshotForTest();
  assert.equal(residentProfileSnapshotTtlMs(), 10 * 60_000);
  let facts: MemoryFact[] = [fact({ id: "a", predicate: "称呼", value: "大哥" })];
  const fakePrimary = {
    listFacts: () => facts,
  } as unknown as MemoryPrimaryService;
  const t0 = Date.parse("2026-12-27T10:00:00.000Z");
  const snap1 = getResidentCoreProfileSnapshot(fakePrimary, "u-snap", new Set(), t0);
  assert.match(snap1.block ?? "", /称呼：大哥/);
  // 冷却期内后台写入新事实：稳定层不抖，仍返回旧快照
  facts = [...facts, fact({ id: "b", predicate: "作息", value: "早睡" })];
  const snap2 = getResidentCoreProfileSnapshot(fakePrimary, "u-snap", new Set(), t0 + 60_000);
  assert.equal(snap2.revision, snap1.revision);
  assert.doesNotMatch(snap2.block ?? "", /早睡/);
  // 过 TTL：重建，拿到新内容 + 新 revision
  const snap3 = getResidentCoreProfileSnapshot(fakePrimary, "u-snap", new Set(), t0 + 10 * 60_000 + 1);
  assert.notEqual(snap3.revision, snap1.revision);
  assert.match(snap3.block ?? "", /早睡/);
  resetResidentProfileSnapshotForTest();
});

test("装配接线：常驻精炼摘要进 residentProfile 稳定字段，不再进【当前状态】动态块（不双写）", async () => {
  resetResidentProfileSnapshotForTest();
  const prev = process.env.RESIDENT_PROFILE_SNAPSHOT_TTL_MS;
  process.env.RESIDENT_PROFILE_SNAPSHOT_TTL_MS = "0";
  const dir = mkdtempSync(join(tmpdir(), "nb-resident-profile-"));
  const actor = "resident-wire-user";
  const store = new MemoryPrimaryStore(join(dir, "memory-primary.db"));
  const primary = new MemoryPrimaryService(store);
  for (const [predicate, value] of [
    ["称呼", "大哥"],
    ["作息", "熬夜"],
    ["姓名", "王铭川"],
  ] as const) {
    const res = primary.recordFact(actor, {
      entity: "user",
      predicate,
      value,
      temporal: "current",
      confidence: 0.95,
      manual: true,
      sourceRef: "test",
    });
    assert.equal(res.ok, true, `seed ${predicate}`);
  }
  registerMemoryComponents({ primary, factStore: null, understandingStore: null });
  try {
    const builder = new PromptContextBuilder({
      agentMemorySyncService: null,
      skillManager: null,
      virtualPhoneService: null,
    });
    const assemble = (q: string) =>
      (builder as unknown as {
        assembleMemory: (input: Record<string, unknown>) => Record<string, string | undefined>;
      }).assembleMemory({ actorId: actor, sessionId: actor, userText: q, personalization: {} });

    const m = assemble("我一般几点睡");
    assert.match(m.residentProfile ?? "", /称呼：大哥/);
    assert.match(m.residentProfile ?? "", /作息：熬夜/);
    assert.match(m.residentProfile ?? "", /姓名：王铭川/);
    // 常驻事实不再出现在本轮动态编译块里（双写防护）
    assert.doesNotMatch(m.memoryCurrentState ?? "", /称呼：大哥|作息：熬夜|姓名：王铭川/);
  } finally {
    registerMemoryComponents({ primary: null, factStore: null, understandingStore: null });
    resetResidentProfileSnapshotForTest();
    try { store.close(); } catch { /* ignore */ }
    if (prev === undefined) delete process.env.RESIDENT_PROFILE_SNAPSHOT_TTL_MS;
    else process.env.RESIDENT_PROFILE_SNAPSHOT_TTL_MS = prev;
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* Windows sqlite 句柄偶发占用 */ }
  }
});

test("瘦身（2026-12-31 夜）：默认预算 700、每槽位配额收窄，回滚开关恢复旧配额", () => {
  const prevSlim = process.env.RESIDENT_PROFILE_SLIM;
  const prevMax = process.env.RESIDENT_PROFILE_SUMMARY_MAX_CHARS;
  try {
    delete process.env.RESIDENT_PROFILE_SLIM;
    delete process.env.RESIDENT_PROFILE_SUMMARY_MAX_CHARS;
    assert.equal(residentSummaryMaxChars(), 700, "默认常驻画像正文预算收窄到 700 字");

    const hobbies = Array.from({ length: 8 }, (_, i) =>
      fact({ id: `h${i}`, predicate: "爱好", value: `爱好${i}` }),
    );
    const slim = buildResidentCoreProfile(hobbies);
    assert.match(slim.block ?? "", /爱好0/);
    assert.match(slim.block ?? "", /爱好3/);
    assert.doesNotMatch(slim.block ?? "", /爱好4/, "瘦身后爱好最多常驻 4 条");
    assert.equal(slim.factIds.length, 4);

    process.env.RESIDENT_PROFILE_SLIM = "0";
    assert.equal(residentSummaryMaxChars(), 1200, "回滚后预算恢复 1200 字");
    const legacy = buildResidentCoreProfile(hobbies);
    assert.match(legacy.block ?? "", /爱好7/, "回滚后恢复旧配额（最多 8 条）");
    assert.equal(legacy.factIds.length, 8);

    process.env.RESIDENT_PROFILE_SUMMARY_MAX_CHARS = "150";
    assert.equal(residentSummaryMaxChars(), 150, "显式预算 env 优先");
  } finally {
    if (prevSlim === undefined) delete process.env.RESIDENT_PROFILE_SLIM;
    else process.env.RESIDENT_PROFILE_SLIM = prevSlim;
    if (prevMax === undefined) delete process.env.RESIDENT_PROFILE_SUMMARY_MAX_CHARS;
    else process.env.RESIDENT_PROFILE_SUMMARY_MAX_CHARS = prevMax;
  }
});
