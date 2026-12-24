import { test } from "node:test";
import assert from "node:assert/strict";

import { assessSearchNeed, buildPresearchQuery, classifySourceAuthority } from "../src/agent/search-need-signal.js";
import { requiresExplicitPlan, isLightLocalToolCombo } from "../src/agent/simple-task.js";
import {
  creationSemanticKey,
  normalizeCreationTargetText,
  TurnCreationDedupeLedger,
  isSuccessfulCreationResult,
} from "../src/external-model/turn-creation-dedupe.js";
import { appendLearningDecisionGuidance } from "../src/agent/execution/narrative-recall-composer.js";
import { CODE_MANIFEST, MEMORY_MANIFEST } from "../src/agents/registry.js";
import { buildExpertEntryDescription } from "../src/agents/entry-tools.js";
import { CALENDAR_CHAT_TOOLS } from "../src/external-model/builtin-chat-tools.js";
import { formatBackgroundToolResult } from "../src/services/agent-core.js";

// ── P0-2：本地工具句优先于「查一下」──
test("本地闹钟+备忘组合不触发公网预搜索", () => {
  const r = assessSearchNeed("帮我查一下现在设置了哪些闹钟，顺便记一条备忘：周五前交报销单");
  assert.equal(r.search, false);
});

test("用户明确说上网查仍然触发搜索", () => {
  assert.equal(assessSearchNeed("帮我上网查一下明天的发布会").search, true);
});

test("个人过往对话回忆不拿隐私原文去公网预搜索", () => {
  assert.equal(
    assessSearchNeed("我上次说晚上睡不好，买的助眠东西叫什么来着？").search,
    false,
  );
});

test("预搜索查询剥离列点/表格等输出格式指令", () => {
  assert.equal(
    buildPresearchQuery("帮我查一下 DeepSeek 最新发布的模型版本有哪些核心特性，列 3 点给我。"),
    "DeepSeek 最新发布的模型版本有哪些核心特性",
  );
});

test("轻量本地组合不进显式规划", () => {
  const msg = "帮我查一下现在设置了哪些闹钟，顺便记一条备忘：周五前交报销单";
  assert.equal(isLightLocalToolCombo(msg), true);
  assert.equal(requiresExplicitPlan(msg), false);
});

test("真正的多步行程/复杂任务仍需显式规划", () => {
  assert.equal(
    requiresExplicitPlan("帮我规划三天厦门行程，然后做成表格再导出"),
    true,
  );
});

// ── P0-3：创建类写操作同轮语义去重 ──
test("创建目标归一化忽略日期时间与文案微调", () => {
  assert.equal(
    normalizeCreationTargetText("周五前交报销单"),
    normalizeCreationTargetText("周五 12/25 交报销单"),
  );
});

test("同轮重复创建被幂等回放而非重复落库", () => {
  const ledger = new TurnCreationDedupeLedger();
  const key1 = creationSemanticKey("calendar", { action: "create", text: "周五前交报销单", runAt: "2026-12-25T09:00" });
  const key2 = creationSemanticKey("calendar", { action: "create", text: "周五 12/25 交报销单", runAt: "2026-12-25T12:00" });
  assert.ok(key1);
  assert.equal(key1, key2);
  assert.equal(ledger.lookup(key1!), null);
  ledger.recordSuccess(key1!, { eventId: "evt-1", ok: true });
  const dup = ledger.lookup(key2!);
  assert.ok(dup);
  assert.equal(dup!.eventId, "evt-1");
  assert.equal(dup!.duplicateOfPreviousCall, true);
});

test("查询/更新动作不参与创建去重", () => {
  assert.equal(creationSemanticKey("calendar", { action: "list" }), null);
  assert.equal(creationSemanticKey("calendar", { action: "update", text: "改报销单" }), null);
});

test("记备忘与日历提醒职责在常驻工具 schema 中明确分流", () => {
  const memoryDesc = buildExpertEntryDescription(MEMORY_MANIFEST);
  assert.match(memoryDesc, /记备忘/);
  assert.match(memoryDesc, /remember/);
  assert.match(CALENDAR_CHAT_TOOLS[0]!.function.description!, /「记备忘\/记一下\/帮我记住」不是提醒/);
  assert.match(CALENDAR_CHAT_TOOLS[0]!.function.description!, /截止期限不等于要求提醒/);
});

test("创建冲突/待确认结果不进入成功去重账本", () => {
  assert.equal(isSuccessfulCreationResult({ conflict: true, eventId: "conflicting" }), false);
  assert.equal(isSuccessfulCreationResult({ status: "pending_confirmation" }), false);
  assert.equal(isSuccessfulCreationResult({ eventId: "evt-1", status: "created" }), true);
});

// ── P1-4：召回窄门 ──
test("召回窄门：普通轮零注入，触发轮补入个人记忆", () => {
  assert.equal(appendLearningDecisionGuidance(undefined, []), undefined);
  const out = appendLearningDecisionGuidance(undefined, [
    { content: "用户睡前喜欢喝温牛奶", source: "hippocampus", score: 0.9 } as never,
    { content: "belief: 高危工具需确认", source: "experience_learning_loop", score: 0.8 } as never,
  ]);
  assert.ok(out);
  assert.match(out!, /温牛奶/);
  assert.match(out!, /learned-decision-guidance/);
});

// ── P1-5：来源权威分级 ──
test("证据源分级：官方/媒体/社区", () => {
  assert.equal(classifySourceAuthority("https://www.deepseek.com/news/v4", ""), "官方来源");
  assert.equal(classifySourceAuthority("https://blog.csdn.net/x/article/1", ""), "社区/二手来源");
  assert.equal(classifySourceAuthority("https://www.ithome.com/0/1.htm", ""), "主流媒体报道");
  assert.notEqual(classifySourceAuthority("https://docs.third-party-example.com/deepseek", ""), "官方来源");
  assert.notEqual(classifySourceAuthority("https://github.com/some-user/deepseek-notes", ""), "官方来源");
});

// ── P0-1：后台交付与条件后台化 ──
test("code.run/shell 不再一刀切 asyncActions", () => {
  assert.ok(!(CODE_MANIFEST.asyncActions ?? []).includes("run"));
  assert.ok(!(CODE_MANIFEST.asyncActions ?? []).includes("shell"));
});

test("后台交付优先真实 stdout 而非 summary 壳话", () => {
  const out = formatBackgroundToolResult("code", {
    summary: "代码执行完成（exit=0）",
    stdout: "75025",
  });
  assert.match(out, /75025/);
});
