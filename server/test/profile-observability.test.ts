/**
 * 画像可观测性测试：事实重要性排序 + 同一性指标 + 写入审计（2026-12-02）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  factSalience,
  rankFactsBySalience,
  renderElidedNotice,
} from "../src/agentic-memory/fact-salience.js";
import {
  getIdentityMetrics,
  recordIdentityDegradation,
  recordIdentityOutcome,
  resetIdentityMetrics,
} from "../src/services/user-personalization/profile-metrics.js";
import {
  readProfileAudit,
  recordProfileAudit,
  resetProfileAudit,
} from "../src/services/user-personalization/profile-audit.js";
import { identityMinSim } from "../src/services/user-personalization/profile-write-identity.js";

const now = Date.parse("2026-12-02T00:00:00.000Z");
const fresh = "2026-12-01T00:00:00.000Z";
const stale = "2025-01-01T00:00:00.000Z";

test("重要性：身份字段即使很旧也压过新鲜的普通偏好", () => {
  const identity = { field: "称呼", value: "王哥", updatedAt: stale, confirmCount: 1, confidence: 0.7 };
  const preference = { field: "常点", value: "不加冰", updatedAt: fresh, confirmCount: 1, confidence: 0.7 };
  assert.ok(
    factSalience(identity, now) > factSalience(preference, now),
    "旧的身份字段不该被新偏好挤掉",
  );
});

test("重要性：确认次数与置信度提高排序", () => {
  const weak = { field: "爱好", value: "摄影", updatedAt: fresh, confirmCount: 1, confidence: 0.5 };
  const strong = { field: "爱好", value: "摄影", updatedAt: fresh, confirmCount: 3, confidence: 0.9 };
  assert.ok(factSalience(strong, now) > factSalience(weak, now));
});

test("重要性：同分按 updatedAt 新的在前，且不修改入参", () => {
  const a = { field: "爱好", value: "A", updatedAt: fresh, confirmCount: 1, confidence: 0.6 };
  const b = { field: "爱好", value: "B", updatedAt: stale, confirmCount: 1, confidence: 0.6 };
  const input = [b, a];
  const ranked = rankFactsBySalience(input, now);
  assert.equal(ranked[0]!.value, "A");
  assert.equal(input[0]!.value, "B", "入参顺序不应被修改");
});

test("截断提示：只在确有截断时出现，且以「- 」开头（不被过滤掉）", () => {
  assert.equal(renderElidedNotice(0), null);
  assert.equal(renderElidedNotice(-1), null);
  const notice = renderElidedNotice(3);
  assert.ok(notice?.startsWith("- "), "需以列表项开头才能通过 compiler 的指令行过滤");
  assert.ok(notice?.includes("3"));
});

test("指标：降级被记录，语义健康度区分「用过」与「从未成功」", () => {
  resetIdentityMetrics();
  assert.equal(getIdentityMetrics().semanticHealthy, false);

  recordIdentityDegradation("端点不可用");
  const degraded = getIdentityMetrics();
  assert.equal(degraded.counts.degraded_to_text, 1);
  assert.ok(degraded.lastDegradedAt);
  assert.equal(degraded.semanticHealthy, false, "只在降级过 = 从没成功过");

  recordIdentityOutcome("semantic_update");
  assert.equal(getIdentityMetrics().semanticHealthy, true, "曾成功过即视为健康");
  resetIdentityMetrics();
});

test("阈值：默认 0.86，env 可覆盖，非法值回退", () => {
  const prev = process.env.PROFILE_IDENTITY_MIN_SIM;
  try {
    delete process.env.PROFILE_IDENTITY_MIN_SIM;
    assert.equal(identityMinSim(), 0.86);
    process.env.PROFILE_IDENTITY_MIN_SIM = "0.72";
    assert.equal(identityMinSim(), 0.72);
    process.env.PROFILE_IDENTITY_MIN_SIM = "abc";
    assert.equal(identityMinSim(), 0.86, "非法值回退默认");
    process.env.PROFILE_IDENTITY_MIN_SIM = "0.72";
    assert.equal(identityMinSim(undefined, 0.9), 0.9, "显式传参优先级最高");
  } finally {
    if (prev === undefined) delete process.env.PROFILE_IDENTITY_MIN_SIM;
    else process.env.PROFILE_IDENTITY_MIN_SIM = prev;
  }
});

test("审计：记录、按 actor/关键词过滤、最新在前、有界", () => {
  resetProfileAudit();
  recordProfileAudit({
    actorId: "a@x.com",
    writer: "UserProfileAggregator",
    stage: "identity",
    outcome: "dropped",
    reason: "实体同一：分区 location 已有同一实体「常去地点：家=九华苑」",
    key: "地点",
  });
  recordProfileAudit({
    actorId: "b@x.com",
    writer: "UserProfileAggregator",
    stage: "apply",
    outcome: "dropped",
    reason: "净噪器判定为噪声行",
    line: "我多少事？",
  });

  assert.equal(readProfileAudit().length, 2);
  assert.equal(readProfileAudit({ actorId: "a@x.com" }).length, 1);
  assert.equal(readProfileAudit({ key: "九华苑" }).length, 1, "关键词能命中 reason");
  assert.equal(readProfileAudit({ key: "噪声" }).length, 1, "关键词能命中 reason");

  const newest = readProfileAudit()[0]!;
  assert.equal(newest.actorId, "b@x.com", "最新在前");

  // 环形缓冲上限：灌满后仍受 MAX_ENTRIES 约束
  for (let i = 0; i < 260; i++) {
    recordProfileAudit({
      actorId: "bulk@x.com",
      writer: "UserProfileAggregator",
      stage: "commit",
      outcome: "unchanged",
    });
  }
  assert.ok(readProfileAudit({ limit: 200 }).length <= 200);
  assert.equal(readProfileAudit({ actorId: "a@x.com" }).length, 0, "老记录已被挤出缓冲");
  resetProfileAudit();
});

test("审计：长行被截断，不把整段文本塞进审计", () => {
  resetProfileAudit();
  const long = "很长的画像行".repeat(50);
  recordProfileAudit({
    actorId: "a@x.com",
    writer: "UserProfileAggregator",
    stage: "apply",
    outcome: "added",
    line: long,
  });
  const entry = readProfileAudit()[0]!;
  assert.ok((entry.line ?? "").length <= 81);
  assert.ok(entry.line?.endsWith("…"));
  resetProfileAudit();
});
