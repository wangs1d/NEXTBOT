import assert from "node:assert/strict";
import test from "node:test";

import { compileMemoryContext } from "../src/agent/memory-context-compiler.js";
import type { MemoryContextCandidate } from "../src/agent/memory-context-candidate.js";
import { semanticFingerprint } from "../src/services/memory-record-utils.js";
import type { AgentPromptMemoryContext } from "../src/external-model/types.js";

function cand(over: Partial<MemoryContextCandidate> & Pick<MemoryContextCandidate, "id" | "text">): MemoryContextCandidate {
  return {
    source: "fact",
    section: "state",
    relevance: 0.9,
    reason: "test",
    ...over,
  };
}

test("跨源去重：事实先认领，画像同值不再出现", () => {
  const memory: AgentPromptMemoryContext = {};
  const { memory: out, dedupedLines } = compileMemoryContext(memory, Date.now(), undefined, {
    candidates: [
      cand({ id: "f1", text: "所在城市：杭州" }),
      cand({ id: "f2", source: "profile", text: "所在城市：杭州", relevance: 0.85 }),
      cand({ id: "p1", source: "profile", text: "宠物：一只猫", relevance: 0.8 }),
    ],
  });
  assert.equal(dedupedLines, 1);
  assert.match(out.memoryCurrentState ?? "", /所在城市：杭州/);
  assert.match(out.memoryCurrentState ?? "", /宠物：一只猫/);
  assert.equal((out.memoryCurrentState ?? "").match(/所在城市：杭州/g)?.length, 1);
});

test("历史/计划行不进当前状态", () => {
  const memory: AgentPromptMemoryContext = {};
  const { memory: out } = compileMemoryContext(memory, Date.now(), undefined, {
    candidates: [
      cand({ id: "n1", text: "称呼：王哥", temporal: "current" }),
      cand({ id: "c1", text: "城市：杭州", temporal: "past" }),
      cand({ id: "t1", text: "旅行：三亚", temporal: "upcoming" }),
    ],
  });
  assert.match(out.memoryCurrentState ?? "", /称呼：王哥/);
  assert.doesNotMatch(out.memoryCurrentState ?? "", /杭州|三亚/);
});

test("待办类字段整体下线：memoryOpenLoops 不再产出在办块", () => {
  const now = Date.parse("2026-11-20T10:00:00Z");
  const memory: AgentPromptMemoryContext = {
    memoryOpenLoops:
      "- 牙医复诊（2026-11-18）\n- 交房租（已逾期 2 天，截止 11/18）\n- 订机票\n- 第四条不该出现",
    memoryCommitments: "- 答应周五前交合同",
    activeGoals: "【在办目标】\n· 三亚行程（2/5 步）",
    memoryPending: "【在办】\n- 旧遗留块",
    scheduleSnapshot: "【待触发日程】\n- 明天 14:00 开车",
    reminderDeliveryReceipt: "【提醒触达回执】\n- 已送达",
  };
  const { memory: out } = compileMemoryContext(memory, now);
  assert.equal(out.memoryPending, undefined);
  assert.equal(out.memoryOpenLoops, undefined);
  assert.equal(out.memoryCommitments, undefined);
  assert.equal(out.activeGoals, undefined);
  assert.equal(out.scheduleSnapshot, undefined);
  assert.equal(out.reminderDeliveryReceipt, undefined);
  const all = Object.values(out).filter((v): v is string => typeof v === "string").join("\n");
  for (const forbidden of ["牙医复诊", "交房租", "周五前交合同", "三亚行程", "旧遗留块", "明天 14:00", "已送达"]) {
    assert.equal(all.includes(forbidden), false, `不得再注入：${forbidden}`);
  }
});

test("typed pending 候选同样被丢弃，不产出在办块", () => {
  const memory: AgentPromptMemoryContext = {};
  const { memory: out } = compileMemoryContext(memory, Date.now(), undefined, {
    candidates: [
      cand({ id: "p1", source: "pending", section: "pending", text: "未完成：交房租" }),
      cand({ id: "n1", text: "称呼：王哥" }),
    ],
  });
  assert.equal(out.memoryPending, undefined);
  assert.equal((out.memoryCurrentState ?? "").includes("交房租"), false);
  assert.match(out.memoryCurrentState ?? "", /称呼：王哥/);
});

test("按需回忆最多 5 行，总预算 1200", () => {
  const now = Date.parse("2026-11-20T10:00:00Z");
  const memory: AgentPromptMemoryContext = {
    eventRecall: Array.from({ length: 8 }, (_, i) => `- 2026/11/${10 + i} 查过比价 ${i}`).join("\n"),
    narrativeRecall: `- 旧事：${"很长的叙事".repeat(200)}`,
    memoryOpenLoops: "- 交房租\n- 订机票\n- 牙医复诊\n- 第四件",
  };
  const { memory: out, chars, budgetChars } = compileMemoryContext(memory, now, undefined, {
    candidates: [cand({ id: "n1", text: "称呼：王哥" }), cand({ id: "c1", text: "城市：兴义" })],
  });
  const recallLines = (out.memoryRecall ?? "").split("\n").filter((l) => l.startsWith("- "));
  assert.ok(recallLines.length <= 5);
  assert.ok(chars <= budgetChars);
  assert.equal(budgetChars, 1200);
  assert.ok(chars <= 1200);
  assert.match(out.memoryCurrentState ?? "", /称呼：王哥/);
});

test("输入对象不被修改", () => {
  const memory: AgentPromptMemoryContext = {
    residentProfile: "【常驻核心画像】\n- 姓名：王铭川",
    memoryOpenLoops: "- 交房租",
  };
  compileMemoryContext(memory);
  assert.match(memory.residentProfile ?? "", /姓名：王铭川/);
  assert.match(memory.memoryOpenLoops ?? "", /交房租/);
});
test("长尾召回块进按需回忆，检索序号前缀被剥掉，时间锚保留", () => {
  const memory: AgentPromptMemoryContext = {
    tailFactsRecall:
      "【相关长尾记忆】\n（用户过去表达过的偏好）\n- 用户喜欢自助餐（11/20 记录）",
    narrativeRecall: "NR|hits=1\n- r7|用户习惯去游泳和健身",
  };
  const { memory: out } = compileMemoryContext(memory);
  assert.match(out.memoryRecall ?? "", /用户喜欢自助餐/);
  assert.match(out.memoryRecall ?? "", /自助餐（11\/20 记录）/, "时间锚不得被编译层剥掉");
  assert.match(out.memoryRecall ?? "", /用户习惯去游泳和健身/);
  assert.doesNotMatch(out.memoryRecall ?? "", /r7\|/);
  assert.equal(out.tailFactsRecall, undefined);
});

test("常驻画像已覆盖的同源行：动态候选被 covered_by_resident 拦截，不再双写", () => {
  const memory: AgentPromptMemoryContext = {
    residentProfile: "【常驻画像】\n- 称呼：大哥",
  };
  const { memory: out, dedupedLines, trace } = compileMemoryContext(memory, Date.now(), undefined, {
    candidates: [
      cand({ id: "n1", text: "称呼：大哥" }),
      cand({ id: "c1", text: "所在城市：兴义", relevance: 0.85 }),
    ],
    residentFingerprints: new Set([semanticFingerprint("称呼：大哥")]),
  });
  assert.doesNotMatch(out.memoryCurrentState ?? "", /称呼：大哥/);
  assert.match(out.memoryCurrentState ?? "", /所在城市：兴义/);
  assert.equal(dedupedLines, 1);
  assert.ok(
    trace.decisions.some((d) => d.reason === "covered_by_resident" && d.selected === false),
    "去重原因应可追溯（covered_by_resident）",
  );
  // 常驻稳定字段不是编译候选源：编译后原样保留（由 assembler 放进稳定层）
  assert.match(out.residentProfile ?? "", /【常驻画像】/);
});