// Task 17 人情关系管家测试：
//  1. daysUntilMMdd：当天命中 / 明天 / 7 天窗口 / 年度周期（今年已过按明年）
//  2. 近期重要日子（7 天窗口）：推送卡与问答面共用（2026-12-02 完整恢复），
//     明天就到的那个顺口进文案
//  （早安卡的当天命中回调与祝福草稿已随晨报下线，2026-12-02）
import assert from "node:assert/strict";
import { test } from "node:test";

import { EveningDigestService } from "../src/services/evening-digest-service.js";
import {
  daysUntilMMdd,
  importantDayTypeLabel,
} from "../src/services/important-days-shared.js";

const SESSION = "actor-important-days-test";

/** KV 存储 mock：important_dates 记录 */
function makeStore(records: unknown[]) {
  return {
    getSnapshot(sessionId: string, keys?: string[]) {
      assert.equal(sessionId, SESSION);
      assert.deepEqual(keys, ["important_dates"]);
      return { revision: 1, entries: { important_dates: records } };
    },
  };
}

// ── 1. daysUntilMMdd ─────────────────────────────────

test("重要日子：daysUntilMMdd 距今天数计算", () => {
  const now = new Date("2026-08-29T10:30:00");

  // 今天命中
  assert.equal(daysUntilMMdd("08-29", now), 0);
  assert.equal(daysUntilMMdd("8-29", now), 0);
  // 明天 / 7 天后（窗口边界）
  assert.equal(daysUntilMMdd("08-30", now), 1);
  assert.equal(daysUntilMMdd("09-05", now), 7);
  // 窗口外
  assert.equal(daysUntilMMdd("09-06", now), 8);
  // 年度周期：今年已过 → 按明年计（永不返回负数）
  assert.equal(daysUntilMMdd("08-28", now), 364);
  assert.equal(daysUntilMMdd("01-01", now), 125);
  // 非法格式
  assert.equal(daysUntilMMdd("2026-08-29", now), -1);
  assert.equal(daysUntilMMdd("13-01", now), -1);
  assert.equal(daysUntilMMdd("", now), -1);
});

test("重要日子：类型中文标签", () => {
  assert.equal(importantDayTypeLabel("birthday"), "生日");
  assert.equal(importantDayTypeLabel("anniversary"), "纪念日");
  assert.equal(importantDayTypeLabel("custom"), "特殊日子");
});

// ── 2. 推送卡与问答面：近期重要日子块（7 天窗口） ─────────────────────

test("明日速览：近期重要日子同上推送卡（7 天窗口过滤 + 升序），明天就到的进文案", async () => {
  const now = new Date();
  const mm = String(now.getMonth() + 1).padStart(2, "0");
  const dd = String(now.getDate()).padStart(2, "0");
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const far = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 20);

  const store = makeStore([
    // 今天命中（妈妈生日）
    { id: "d1", name: "妈妈", date: `${mm}-${dd}`, type: "birthday", relationship: "母亲", notes: "喜欢养花" },
    // 明天（纪念日）
    {
      id: "d2",
      name: "结婚纪念日",
      date: `${String(tomorrow.getMonth() + 1).padStart(2, "0")}-${String(tomorrow.getDate()).padStart(2, "0")}`,
      type: "anniversary",
    },
    // 20 天后（窗口外，不出现）
    {
      id: "d3",
      name: "老王生日",
      date: `${String(far.getMonth() + 1).padStart(2, "0")}-${String(far.getDate()).padStart(2, "0")}`,
      type: "birthday",
    },
    // 脏数据（缺 name / 非法 date，跳过不崩）
    { id: "d4", date: "01-01", type: "birthday" },
    { id: "d5", name: "脏数据", date: "not-a-date", type: "birthday" },
  ]);
  const svc = new EveningDigestService({ importantDaysStore: store });

  // 问答面（问「明天有什么安排」/ 提前备礼）：两块日子照旧在
  const facts = await svc.generatePreviewFacts(SESSION);
  const days = facts.importantDays ?? [];
  assert.equal(days.length, 2);
  // 升序：今天(0) → 明天(1)
  assert.equal(days[0]!.id, "d1");
  assert.equal(days[0]!.daysUntil, 0);
  assert.equal(days[0]!.relationship, "母亲");
  assert.equal(days[0]!.notes, "喜欢养花");
  assert.equal(days[1]!.id, "d2");
  assert.equal(days[1]!.daysUntil, 1);

  // 推送卡同一份取数：importantDays 上卡；文案只顺口带明天就到的那个
  const digest = await svc.generateDigest(SESSION);
  assert.equal(digest.importantDays?.length, 2);
  assert.match(digest.narrationText, /明天是结婚纪念日/);
  assert.doesNotMatch(digest.narrationText, /妈妈/);
});

test("明日速览：无重要日子记录时整块省略（结构不受影响）", async () => {
  const svc = new EveningDigestService({ importantDaysStore: makeStore([]) });
  const facts = await svc.generatePreviewFacts(SESSION);
  assert.equal(facts.importantDays, undefined);
  const digest = await svc.generateDigest(SESSION);
  assert.equal(digest.importantDays, undefined);
});

test("当天未命中（仅 7 天内预告）：问答面照旧可查", async () => {
  const now = new Date();
  const in3days = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 3);
  const svc = new EveningDigestService({
    importantDaysStore: makeStore([
      {
        id: "d1",
        name: "爸爸",
        date: `${String(in3days.getMonth() + 1).padStart(2, "0")}-${String(in3days.getDate()).padStart(2, "0")}`,
        type: "birthday",
      },
    ]),
  });
  const facts = await svc.generatePreviewFacts(SESSION);
  assert.equal((facts.importantDays ?? [])[0]?.daysUntil, 3);
});
