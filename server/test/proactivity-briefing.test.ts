// 简报评估器（2026-12-03）：扫到 ≠ 要说。一批发现只评估一次，最多合成一条。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { BriefingEvaluator, composeBriefingText, type BriefingItem } from "../src/proactivity/briefing-evaluator.js";
import type { ProactiveProposal } from "../src/proactivity/pipeline-types.js";

const T0 = new Date(2026, 11, 3, 22, 0, 0).getTime();
const MIN = 60_000;

function item(over: Partial<BriefingItem> = {}): BriefingItem {
  return {
    actorId: "u1",
    kind: "action.schedule_change",
    title: "发现日程变动",
    summary: "李雷：会议改到明天下午三点",
    importance: "high",
    evidence: ["message_watch"],
    source: "message_watch",
    at: T0,
    ...over,
  };
}

function makeEval(opts: { windowMs?: number; ideas?: BriefingItem[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "briefing-"));
  const submitted: ProactiveProposal[] = [];
  const ideas: BriefingItem[] = opts.ideas ?? [];
  const now = { value: T0 };
  const ev = new BriefingEvaluator({
    now: () => now.value,
    windowMsOf: () => opts.windowMs ?? 10 * MIN,
    submit: (p) => submitted.push(p),
    onIdeaItem: (i) => ideas.push(i),
    path: join(dir, "briefings.json"),
  });
  return { ev, submitted, ideas, now, dir };
}

test("扫到几条先攒着：窗口内不提交，到点合成一条", () => {
  const h = makeEval();
  try {
    h.ev.intake(item());
    h.ev.intake(item({ summary: "王五：周五面试改到上午十点", at: T0 + MIN }));
    h.ev.intake(item({ summary: "取件码 8821，丰巢 3 号柜", importance: "medium", at: T0 + 2 * MIN }));
    assert.equal(h.submitted.length, 0, "扫到不立刻推");

    h.now.value = T0 + 10 * MIN + 1;
    h.ev.flush(h.now.value);
    assert.equal(h.submitted.length, 1, "一批只出一条");
    const p = h.submitted[0]!;
    assert.equal(p.kind, "briefing");
    assert.match(p.directText!, /顺手说几件/);
    assert.match(p.directText!, /会议改到明天下午三点/);
    assert.match(p.directText!, /取件码 8821/);
    assert.equal(p.topicIds?.length ?? 0, 0, "扫描项没带 topicId 时 topicIds 为空，不造假键");
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("攒够 4 条提前评估（不等窗口）", () => {
  const h = makeEval();
  try {
    for (let i = 0; i < 4; i++) {
      h.ev.intake(item({ summary: `第 ${i + 1} 条消息：时间有变`, at: T0 + i * 1000 }));
    }
    assert.equal(h.submitted.length, 1);
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("全是低价值发现：一条都不发，落想法", () => {
  const h = makeEval();
  try {
    h.ev.intake(item({ importance: "low", summary: "某平台给你发了一条活动推送" }));
    h.ev.intake(item({ importance: "low", summary: "某银行推送了一条理财广告", at: T0 + MIN }));
    h.now.value = T0 + 10 * MIN + 1;
    h.ev.flush(h.now.value);
    assert.equal(h.submitted.length, 0, "不值得打断就不发");
    assert.equal(h.ideas.length, 2, "但也不丢：进想法");
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("同一条消息重复扫到：只留一条", () => {
  const h = makeEval();
  try {
    h.ev.intake(item());
    h.ev.intake(item({ at: T0 + 30_000 }));
    h.now.value = T0 + 10 * MIN + 1;
    h.ev.flush(h.now.value);
    const text = h.submitted[0]!.directText!;
    assert.equal(text.split("会议改到明天下午三点").length - 1, 1, "同一句话只说一次");
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("过期发现不占开口额度", () => {
  const h = makeEval();
  try {
    h.ev.intake(item({ summary: "15 分钟后开会", expiresAt: T0 + 2 * MIN }));
    h.now.value = T0 + 10 * MIN + 1;
    h.ev.flush(h.now.value);
    assert.equal(h.submitted.length, 0, "会都开完了就别再提");
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("合并文案：短、编号、去重", () => {
  const text = composeBriefingText([
    item({ summary: "会议改到明天下午三点" }),
    item({ summary: "会议改到明天下午三点" }),
    item({ summary: "取件码 8821" }),
  ]);
  assert.match(text, /^顺手说几件：/);
  assert.equal(text.split("会议改到明天下午三点").length - 1, 1);
  assert.match(text, /1\. /);
});
