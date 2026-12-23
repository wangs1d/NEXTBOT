/**
 * 记忆中心站：写入准入 + 生命周期状态机单测。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { decideMemoryAdmission } from "../src/memory-hub/admission.js";
import { applyHubLifecyclePlan, planHubLifecycle, type HubLifecycleNode } from "../src/memory-hub/hub-lifecycle.js";

const NOW = Date.parse("2026-12-23T12:00:00Z");

test("准入：派生/元评论/路由噪声在写入边界直接丢弃", () => {
  for (const [text, source] of [
    ["当前查询与记忆1、2是同一委派任务，需警惕重复发送", "write_association"],
    ['{"line":"EvolutionLoop: assistantDone"}', "evolution:observe"],
    ["主题_社交约见：社交约见", "system"],
    ["用户问：搜搜刘浩存的照片（路由：direct）", "chat"],
    ["[日志固化 2026-10-21 12:28·助手] 我查了下，现在没有摄像头在线", "journal:consolidate"],
  ] as const) {
    const d = decideMemoryAdmission({ text, source }, NOW);
    assert.equal(d.destination, "drop", `${source} | ${text}`);
  }
});

test("准入：用户稳定事实/偏好/承诺进语义层，不设 TTL", () => {
  for (const text of ["我对花生过敏，避免吃一切含花生的东西", "用户住在兴义", "以后叫我王哥"]) {
    const d = decideMemoryAdmission({ text, source: "chat:fast_path", sourceRole: "user", highSignal: true }, NOW);
    assert.equal(d.destination, "semantic");
    assert.equal(d.tier, "long_term");
    assert.equal(d.expiresAt, undefined);
  }
});

test("准入：助手/工具发言与一次性事件进时间线，带过期时间", () => {
  const assistant = decideMemoryAdmission({ text: "周末去公园散步", source: "chat", sourceRole: "assistant" }, NOW);
  assert.equal(assistant.destination, "timeline");
  assert.equal(assistant.tier, "timeline");
  assert.ok(assistant.expiresAt && Date.parse(assistant.expiresAt) > NOW);

  const episodic = decideMemoryAdmission({ text: "帮我查一下明天天气", source: "chat:turn", sourceRole: "user", highSignal: false }, NOW);
  assert.equal(episodic.destination, "timeline");
  assert.ok(episodic.expiresAt);
});

test("准入（2026-12-23 修复）：问句/委派包装/时间线模板/无角色 chat 不得进语义层", () => {
  // 时间线模板句直接丢弃
  for (const text of ["[对话时间线] 开始第一次对话", "开始第一次对话"]) {
    assert.equal(decideMemoryAdmission({ text, source: "conversation:timeline", sourceRole: "user" }, NOW).destination, "drop");
  }
  // 问句与委派包装 → 短期时间线（3 天 TTL），不是事实
  for (const text of ["我叫什么名字？", "我喜欢吃什么", "帮我查一下明天天气", "帮我总结一下刚才的对话", "在吗"]) {
    const d = decideMemoryAdmission({ text, source: "chat", sourceRole: "user", highSignal: true }, NOW);
    assert.equal(d.destination, "timeline", text);
    assert.equal(d.tier, "timeline", text);
    assert.ok(d.expiresAt && Date.parse(d.expiresAt) > NOW, text);
  }
  // 无角色裸 chat 通道不再兜底成 user：归为 unknown → 短期时间线
  const bare = decideMemoryAdmission({ text: "用户喜欢喝美式咖啡", source: "chat" }, NOW);
  assert.equal(bare.destination, "timeline");
  // highSignal 但非第一人称陈述，也不能进语义层
  const vague = decideMemoryAdmission({ text: "好的", source: "chat", sourceRole: "user", highSignal: true }, NOW);
  assert.equal(vague.destination, "timeline");
});

function node(partial: Partial<HubLifecycleNode> & { id: string }): HubLifecycleNode {
  return {
    actorId: "u1",
    source: "chat:fast_path",
    domainId: "general",
    summary: "用户喜欢喝美式咖啡",
    importance: 0.7,
    confidence: 0.7,
    accessCount: 1,
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
    deletionStage: "active",
    metadata: { sourceRole: "user" },
    ...partial,
  };
}

test("生命周期：派生噪声/不可召回角色退役，时间线 TTL 过期，语义层保留", () => {
  const nodes: HubLifecycleNode[] = [
    node({ id: "keep_user", summary: "用户喜欢喝美式咖啡" }),
    node({ id: "keep_system", summary: "系统约定：每周一汇总", metadata: { sourceRole: "system" }, source: "chat:system" }),
    node({ id: "retire_assoc", summary: "用户对张婧仪的照片搜索延续了刘浩存的检索模式", source: "write_association", metadata: { sourceRole: "system" } }),
    node({ id: "retire_evol", summary: '{"line":"EvolutionLoop"}', source: "evolution:observe", metadata: { sourceRole: "assistant" } }),
    node({ id: "retire_timeline", summary: "用户今天问天气", source: "chat", metadata: { sourceRole: "user", memoryTier: "timeline", expiresAt: "2026-12-22T00:00:00Z" }, createdAt: "2026-12-10T00:00:00Z" }),
    node({ id: "keep_assistant_recent", summary: "助手说周末去公园散步", source: "chat", metadata: { sourceRole: "assistant" }, createdAt: "2026-12-20T00:00:00Z" }),
    node({ id: "expire_assistant_old", summary: "助手说昨天下了雨", source: "chat", metadata: { sourceRole: "assistant" }, createdAt: "2026-12-10T00:00:00Z" }),
  ];
  const plan = planHubLifecycle(nodes, { now: NOW });
  // 只有派生噪声直接退役；assistant 发言不再被 retire_banned，而是按 7 天短 TTL 到期
  assert.equal(plan.stats.retire_banned, 2);
  assert.equal(plan.stats.expire_timeline, 2);
  assert.equal(plan.stats.keptActive, 3);
  assert.ok(plan.retiredIds.includes("retire_assoc"));
  assert.ok(!plan.retiredIds.includes("keep_user"));
  assert.ok(!plan.retiredIds.includes("keep_assistant_recent"));
  assert.ok(plan.retiredIds.includes("expire_assistant_old"));
});

test("生命周期：同事实字段新覆盖旧（supersede）与重复摘要归档", () => {
  const nodes: HubLifecycleNode[] = [
    node({ id: "old_addr", summary: "用户住在贵阳", metadata: { sourceRole: "user", factFields: "city" }, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" }),
    node({ id: "new_addr", summary: "用户住在兴义", metadata: { sourceRole: "user", factFields: "city" }, createdAt: "2026-12-20T00:00:00Z", updatedAt: "2026-12-20T00:00:00Z" }),
    node({ id: "dup_a", summary: "用户喜欢喝美式咖啡", accessCount: 3 }),
    node({ id: "dup_b", summary: "用户喜欢喝美式咖啡。", accessCount: 0, importance: 0.4 }),
  ];
  const plan = planHubLifecycle(nodes, { now: NOW });
  const sup = plan.actions.find((a) => a.nodeId === "old_addr");
  assert.equal(sup?.type, "supersede");
  assert.equal(sup?.supersededBy, "new_addr");
  const dup = plan.actions.find((a) => a.type === "archive_duplicate");
  assert.ok(dup && (dup.nodeId === "dup_b" || dup.nodeId === "dup_a"));
  assert.equal(plan.stats.keptActive, 2);
});

test("生命周期（2026-12-23 修复）：factFields 多字段按单字段分组，部分更新不误伤", () => {
  const nodes: HubLifecycleNode[] = [
    // 旧节点一次写了两个字段，后来只更新了 city：job 字段它仍是最新，不得整条 supersede
    node({ id: "old_two_fields", summary: "用户住在贵阳，做设计", metadata: { sourceRole: "user", factFields: "city, job" }, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" }),
    node({ id: "new_city", summary: "用户住在兴义", metadata: { sourceRole: "user", factFields: "city, hometown" }, createdAt: "2026-12-20T00:00:00Z", updatedAt: "2026-12-20T00:00:00Z" }),
    node({ id: "old_hometown", summary: "用户老家在遵义", metadata: { sourceRole: "user", factFields: "hometown" }, createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z" }),
  ];
  const plan = planHubLifecycle(nodes, { now: NOW });
  assert.equal(plan.stats.supersede, 1);
  assert.equal(plan.actions.find((a) => a.type === "supersede")?.nodeId, "old_hometown");
  assert.equal(plan.actions.find((a) => a.type === "supersede")?.supersededBy, "new_city");
  assert.ok(!plan.retiredIds.includes("old_two_fields"));
});

test("生命周期（2026-12-23 修复）：supersede 历史长保留，不与 7 天硬删冲突", () => {
  const nodes: HubLifecycleNode[] = [
    node({ id: "superseded_history", summary: "用户住在贵阳", deletionStage: "soft_deleted", metadata: { sourceRole: "user", retiredReason: "same_fact_field_newer_wins", retiredAt: "2026-12-01T00:00:00Z" } }),
    node({ id: "expired_timeline", summary: "用户今天问天气", deletionStage: "soft_deleted", metadata: { sourceRole: "user", retiredReason: "timeline_ttl", retiredAt: "2026-12-01T00:00:00Z" } }),
  ];
  const plan = planHubLifecycle(nodes, { now: NOW, purgeAfterDays: 7 });
  assert.deepEqual(plan.hardDeleteIds, ["expired_timeline"]);
});

test("生命周期：每账号语义配额淘汰最低分，soft_deleted 到期物理删除", () => {
  const nodes: HubLifecycleNode[] = [];
  for (let i = 0; i < 5; i++) {
    nodes.push(node({ id: `n${i}`, summary: `用户偏好记录${i}`, importance: i / 10 + 0.3, accessCount: i }));
  }
  nodes.push(node({ id: "retired_old", summary: "用户在旧设备登录", deletionStage: "soft_deleted", metadata: { sourceRole: "user", retiredAt: "2026-12-01T00:00:00Z" } }));
  const plan = planHubLifecycle(nodes, { now: NOW, maxSemanticPerActor: 3, purgeAfterDays: 7 });
  assert.equal(plan.stats.archive_quota, 2);
  assert.equal(plan.stats.keptActive, 3);
  assert.equal(plan.stats.hard_delete, 1);
  assert.ok(plan.hardDeleteIds.includes("retired_old"));

  const store: Record<string, HubLifecycleNode> = Object.fromEntries(nodes.map((n) => [n.id, n]));
  applyHubLifecyclePlan(store, plan, NOW);
  const quotaRetired = plan.actions.filter((a) => a.type === "archive_quota").map((a) => a.nodeId);
  for (const id of quotaRetired) {
    assert.equal(store[id]!.deletionStage, "soft_deleted");
    assert.ok(store[id]!.metadata?.retiredAt);
  }
  assert.equal(store["retired_old"], undefined);
  // 幂等：同一计划再跑一次不应再产生新的配额淘汰
  const again = planHubLifecycle(Object.values(store), { now: NOW, maxSemanticPerActor: 3, purgeAfterDays: 7 });
  assert.equal(again.stats.archive_quota, 0);
});