import assert from "node:assert/strict";
import test from "node:test";

import {
  buildTimeAnchor,
  calendarDate,
  freshnessTier,
  isStaleRecord,
  recordTimeAnchorLabel,
  relativeAgeLabel,
  staleRecordHint,
} from "../src/agentic-memory/time-anchor.js";
import { renderMemoryCandidate } from "../src/agent/memory-context-candidate.js";
import { annotateProfileWithTimeAnchors, type ProfileLineMeta } from "../src/brain/profile-lines-meta.js";

const NOW = Date.parse("2026-12-24T12:00:00+08:00");

test("时间锚：绝对日期 + 相对年龄 + 陈旧判定", () => {
  assert.equal(relativeAgeLabel("2026-12-24T11:59:30+08:00", NOW), "刚刚");
  assert.equal(relativeAgeLabel("2026-12-24T11:30:00+08:00", NOW), "30 分钟前");
  assert.equal(relativeAgeLabel("2026-12-24T09:00:00+08:00", NOW), "3 小时前");
  assert.equal(relativeAgeLabel("2026-12-20T12:00:00+08:00", NOW), "4 天前");
  assert.equal(relativeAgeLabel("2026-10-20T12:00:00+08:00", NOW), "2 个月前");
  assert.equal(relativeAgeLabel("2025-10-20T12:00:00+08:00", NOW), "1 年前");

  assert.equal(calendarDate("2026-10-02T04:00:00.000Z"), "2026-10-02");
  const old = buildTimeAnchor("2026-09-01T04:00:00.000Z", NOW);
  assert.ok(old);
  assert.equal(old!.stale, true);
  assert.match(old!.text, /2026-09-01（约3 个月前）/);
  assert.equal(isStaleRecord("2026-12-01T00:00:00+08:00", NOW), false);
  assert.match(staleRecordHint("2026-09-01T04:00:00.000Z", NOW), /较早记录.*可能已变化/);
  assert.equal(recordTimeAnchorLabel(undefined, NOW), "");
});

test("生命周期动态衰减：活跃习惯退得快，身份不衰减，复现越多退得越慢", () => {
  // 活跃习惯：8 天前 → 冷；15 天前 → 归档；复现 4 次后同一 8 天前仍为温（不误判成已失效）
  assert.equal(freshnessTier("2026-12-16T12:00:00+08:00", NOW, { domain: "activity", seenCount: 1 }), "cold");
  assert.equal(freshnessTier("2026-12-10T12:00:00+08:00", NOW, { domain: "activity", seenCount: 1 }), "archive");
  assert.equal(freshnessTier("2026-12-16T12:00:00+08:00", NOW, { domain: "activity", seenCount: 4 }), "warm");
  assert.equal(freshnessTier("2026-12-16T12:00:00+08:00", NOW, { domain: "identity", seenCount: 1 }), "hot");
  assert.equal(freshnessTier("2026-09-01T12:00:00+08:00", NOW), "cold");
  assert.equal(freshnessTier("2026-05-01T12:00:00+08:00", NOW), "archive");
  assert.equal(freshnessTier(null, NOW), "unknown");
  assert.match(staleRecordHint("2026-09-01T12:00:00+08:00", NOW), /较早记录.*可能已变化/);
  assert.match(staleRecordHint("2026-05-01T12:00:00+08:00", NOW), /很久未确认.*可能已失效.*不要当作现状/);
  assert.match(staleRecordHint("2026-12-16T12:00:00+08:00", NOW, { domain: "activity", seenCount: 1 }), /较早记录/);
  assert.equal(staleRecordHint("2026-12-16T12:00:00+08:00", NOW, { domain: "identity", seenCount: 1 }), "");
  // 个性化节奏：60 天前开始、持续提到 2 次的健身，比只看次数的半衰期更长（不靠固定天数）
  const withoutCadence = freshnessTier("2026-12-16T12:00:00+08:00", NOW, { domain: "activity", seenCount: 2 });
  const withCadence = freshnessTier("2026-12-16T12:00:00+08:00", NOW, {
    domain: "activity", seenCount: 2, firstSeenAt: new Date(NOW - 60 * 86_400_000).toISOString(),
  });
  assert.equal(withoutCadence, "warm");
  assert.equal(withCadence, "hot");
});

test("记忆候选渲染带记录时间锚，旧记录附可能已变化", () => {
  const fresh = renderMemoryCandidate({
    id: "f1",
    source: "fact",
    section: "state",
    text: "居住地：杭州",
    relevance: 0.9,
    reason: "test",
    updatedAt: "2026-12-20T12:00:00+08:00",
  }, NOW);
  assert.match(fresh, /^居住地：杭州〔记录于 2026-12-20（约4 天前）〕$/);

  const stale = renderMemoryCandidate({
    id: "f2",
    source: "fact",
    section: "state",
    text: "爱好：健身",
    relevance: 0.9,
    reason: "test",
    updatedAt: "2026-12-01T12:00:00+08:00",
  }, NOW);
  assert.match(stale, /记录于 2026-12-01（约23 天前）/);
  assert.match(stale, /很久未确认.*可能已失效/);

  // 档案类（居住/职业）四个月前仍属温区，不再被固定 90 天误判过期
  const profile = renderMemoryCandidate({
    id: "f3",
    source: "fact",
    section: "state",
    text: "职业：产品经理",
    relevance: 0.9,
    reason: "test",
    updatedAt: "2026-08-01T12:00:00+08:00",
  }, NOW);
  assert.match(profile, /记录于 2026-08-01（约4 个月前）/);
  assert.doesNotMatch(profile, /可能已失效/);
});

test("画像 markdown 逐行注入时间锚，meta 缺失的行不编造时间", () => {
  const profile = "## 基本信息\n- 居住地：杭州\n- 称呼：阿舟\n## 备注\n- 对青霉素过敏\n";
  const meta: ProfileLineMeta[] = [
    {
      claimId: "c1", line: "居住地：杭州", section: "基本信息",
      firstSeenAt: "2026-09-01T04:00:00.000Z", lastConfirmedAt: "2026-09-01T04:00:00.000Z", seenCount: 1,
    },
    {
      claimId: "c2", line: "对青霉素过敏", section: "备注",
      firstSeenAt: "2026-12-20T04:00:00.000Z", lastConfirmedAt: "2026-12-20T04:00:00.000Z", seenCount: 2,
    },
  ];
  const out = annotateProfileWithTimeAnchors(profile, meta, NOW);
  // 居住地按档案类动态衰减：3 个月前仍算温/在效，不硬标过期
  assert.match(out, /- 居住地：杭州（2026-09-01 记录，3 个月前）/);
  assert.match(out, /- 对青霉素过敏（2026-12-20 记录，4 天前）/);
  assert.match(out, /- 称呼：阿舟（旧记录，记录时间未知）/);
});

test("画像 markdown：活跃习惯 8 天未再提及即提示可能已变化（不再等 90 天）", () => {
  const profile = "## 兴趣与习惯\n- 爱好：健身\n";
  const meta: ProfileLineMeta[] = [{
    claimId: "g1", line: "爱好：健身", section: "兴趣与习惯",
    firstSeenAt: "2026-12-16T12:00:00+08:00", lastConfirmedAt: "2026-12-16T12:00:00+08:00", seenCount: 1,
  }];
  const out = annotateProfileWithTimeAnchors(profile, meta, NOW);
  assert.match(out, /- 爱好：健身（2026-12-16 记录，8 天前，较早记录可能已变化）/);
});