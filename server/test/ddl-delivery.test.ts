import assert from "node:assert/strict";
import { test } from "node:test";

import {
  EveningDigestService,
  hasEveningDigestContent,
} from "../src/services/evening-digest-service.js";
import type { DdlItem } from "../src/services/ddl-radar-service.js";

function item(over: Partial<DdlItem> & { id: string; title: string }): DdlItem {
  const due = new Date(2026, 9, 23, 15, 0, 0); // 明天 15:00
  return {
    dueAt: due.toISOString(),
    source: "commitment",
    tier: "tomorrow",
    dayDiff: 1,
    hoursLeft: 19,
    overdue: false,
    ...over,
  };
}

// ───────────────────── 明日速览（L2 → 推送卡 + 问答面，2026-12-02 完整恢复） ─────────────────────

test("L2 档（明天到期 + 今天已过期）同上推送卡与问答面，且按截止时间升序", async () => {
  const overdue = item({
    id: "commitment:late",
    title: "交实习周报",
    dueAt: new Date(2026, 9, 22, 18, 0, 0).toISOString(),
    tier: "today",
    dayDiff: 0,
    overdue: true,
    hoursLeft: -2,
  });
  const tomorrow = item({ id: "commitment:tom", title: "交数据结构作业" });

  const svc = new EveningDigestService({
    ddlRadar: {
      forEvening: () => ({ tomorrow: [tomorrow], overdue: [overdue] }),
    },
  });
  const facts = await svc.generatePreviewFacts("s1");

  assert.equal(facts.deadlineReminders?.length, 2);
  assert.deepEqual(
    facts.deadlineReminders?.map((i) => i.title),
    ["交实习周报", "交数据结构作业"],
    "过期项按时间排在前面",
  );

  // 推送卡同一份取数：DDL L2 上卡（2026-12-02 完整恢复）
  const digest = await svc.generateDigest("s1");
  assert.deepEqual(
    digest.deadlineReminders?.map((i) => i.title),
    ["交实习周报", "交数据结构作业"],
  );
  assert.equal(hasEveningDigestContent(digest), true);
});

test("没有 DDL 时字段整体省略（两个出口都不出现空块）", async () => {
  const svc = new EveningDigestService({
    ddlRadar: { forEvening: () => ({ tomorrow: [], overdue: [] }) },
  });
  const facts = await svc.generatePreviewFacts("s1");
  assert.equal(facts.deadlineReminders, undefined);
  const digest = await svc.generateDigest("s1");
  assert.equal(digest.deadlineReminders, undefined);
});

test("radar 抛错 → 降级省略，不影响 digest 主链路", async () => {
  const svc = new EveningDigestService({
    ddlRadar: {
      forEvening: () => {
        throw new Error("boom");
      },
    },
  });
  const digest = await svc.generateDigest("s1");
  assert.equal(typeof digest.narrationText, "string");
  assert.equal(digest.deadlineReminders, undefined);
  const facts = await svc.generatePreviewFacts("s1");
  assert.equal(facts.deadlineReminders, undefined);
});

test("兜底文案点出要交的事：DDL 排在最前（LLM 未注入的确定性模板同口径）", async () => {
  const svc = new EveningDigestService({
    ddlRadar: {
      forEvening: () => ({
        tomorrow: [item({ id: "commitment:t", title: "交数据结构作业" })],
        overdue: [],
      }),
    },
  });
  const digest = await svc.generateDigest("s1");
  assert.match(digest.narrationText, /明天 15:00 前要交的《交数据结构作业》/);
  assert.equal(hasEveningDigestContent(digest), true);
  // 数据没丢：问「明天有什么安排」仍然答得到
  const facts = await svc.generatePreviewFacts("s1");
  assert.match(facts.deadlineReminders?.[0]?.title ?? "", /数据结构作业/);
});
