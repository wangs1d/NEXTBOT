import assert from "node:assert/strict";
import test from "node:test";

import { compileMemoryContext } from "../src/agent/memory-context-compiler.js";
import type { MemoryContextCandidate } from "../src/agent/memory-context-candidate.js";
import { buildRecallCandidatesFromBlock } from "../src/agent/prompt-context-builder.js";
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

test("待办类字段整体下线：旧字段残留也不再产出任何 prompt 块", () => {
  const now = Date.parse("2026-11-20T10:00:00Z");
  const memory = {
    memoryOpenLoops: "- 牙医复诊（2026-11-18）\n- 交房租（已逾期 2 天，截止 11/18）\n- 订机票",
    memoryCommitments: "- 答应周五前交合同",
    activeGoals: "【在办目标】\n· 三亚行程（2/5 步）",
    memoryPending: "【在办】\n- 旧遗留块",
    scheduleSnapshot: "【待触发日程】\n- 明天 14:00 开车",
    reminderDeliveryReceipt: "【提醒触达回执】\n- 已送达",
  } as unknown as AgentPromptMemoryContext;
  const { memory: out } = compileMemoryContext(memory, now);
  // 字段定义已从类型中删除，编译器也不再兜底清空；但渲染块里一条都不能出现
  const rendered = [out.memoryCurrentState, out.memoryRecall].filter(Boolean).join("\n");
  for (const forbidden of ["牙医复诊", "交房租", "周五前交合同", "三亚行程", "旧遗留块", "明天 14:00", "已送达"]) {
    assert.equal(rendered.includes(forbidden), false, `不得再注入：${forbidden}`);
  }
});

test("typed pending 候选同样被丢弃，不产出在办块", () => {
  const memory: AgentPromptMemoryContext = {};
  const { memory: out } = compileMemoryContext(memory, Date.now(), undefined, {
    candidates: [
      // 旧 pending 段数据即便绕过类型从历史数据混入，也必须被编译器丢弃
      { id: "p1", source: "pending", section: "pending", text: "未完成：交房租", relevance: 0.9, reason: "legacy" } as unknown as MemoryContextCandidate,
      cand({ id: "n1", text: "称呼：王哥" }),
    ],
  });
  assert.equal(out.memoryPending, undefined);
  assert.equal((out.memoryCurrentState ?? "").includes("交房租"), false);
  assert.match(out.memoryCurrentState ?? "", /称呼：王哥/);
});

test("统一回忆证据受行数安全网约束，预算为 16000 防失控安全网（2026-12-31 撤 1400 硬截断）", () => {
  const now = Date.parse("2026-11-20T10:00:00Z");
  const memory: AgentPromptMemoryContext = {};
  // 24+ 条召回全部应完整进 prompt（原 5 行/1400 字会截掉大半）
  const recallCandidates = Array.from({ length: 26 }, (_, i) =>
    cand({ id: `rc${i}`, source: "recall", section: "recall", text: `2026/11/${(10 + i) % 28} 查过三亚到深圳的机票比价，南航 CZ 波段含税约八百，东航含税约九百，备注第 ${i} 次查询倾向红眼航班`, relevance: 0.8 }),
  );
  const { memory: out, chars, budgetChars, droppedFields } = compileMemoryContext(memory, now, undefined, {
    candidates: [cand({ id: "n1", text: "称呼：王哥" }), cand({ id: "c1", text: "城市：兴义" }), ...recallCandidates],
  });
  const recallLines = (out.memoryRecall ?? "").split("\n").filter((l) => l.startsWith("- "));
  assert.ok(recallLines.length >= 24, `召回行数应 ≥24，实际 ${recallLines.length}`);
  assert.ok(chars <= budgetChars);
  assert.equal(budgetChars, 16000);
  assert.ok(chars > 1400, `安全网预算下 26 条召回应超过旧 1400 字，实际 chars=${chars}`);
  assert.equal(droppedFields.length, 0);
  assert.match(out.memoryRecall ?? "", /【回忆证据】/, "统一召回出口块头");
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
test("统一召回：长尾事实/叙事块转候选后进同一回忆证据块，检索序号被剥掉、时间锚保留", () => {
  const memory = {
    // 旧 prose 字段即使由旧调用方传入，也不再是注入通道
    tailFactsRecall: "【相关长尾记忆】\n- 旧字段残留不得注入",
    narrativeRecall: "旧叙事字段残留不得注入",
    eventRecall: "【事件回忆】\n- 旧事件字段残留不得注入",
  } as unknown as AgentPromptMemoryContext;
  const tailCandidates = buildRecallCandidatesFromBlock(
    "【相关长尾记忆】\n（用户过去表达过的偏好）\n- 用户喜欢自助餐（11/20 记录）",
    { prefix: "recall:tail_fact", reason: "tail_facts_recall", relevance: 0.78 },
  );
  const narrativeCandidates = buildRecallCandidatesFromBlock(
    "NR|hits=1\n- r7|用户习惯去游泳和健身",
    { prefix: "recall:narrative", reason: "narrative_recall", relevance: 0.76 },
  );
  const { memory: out } = compileMemoryContext(memory, Date.now(), undefined, {
    candidates: [...tailCandidates, ...narrativeCandidates],
  });
  assert.match(out.memoryRecall ?? "", /【回忆证据】/);
  assert.match(out.memoryRecall ?? "", /用户喜欢自助餐/);
  assert.match(out.memoryRecall ?? "", /自助餐（11\/20 记录）/, "时间锚不得被编译层剥掉");
  assert.match(out.memoryRecall ?? "", /用户习惯去游泳和健身/);
  assert.doesNotMatch(out.memoryRecall ?? "", /r7\||NR\|/);
  assert.doesNotMatch(out.memoryRecall ?? "", /旧字段残留|旧叙事字段残留|旧事件字段残留/);
  assert.equal((out as Record<string, unknown>).tailFactsRecall, undefined);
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

test("统一召回：不同来源的同文候选只保留一条（同指纹去重）", () => {
  const { memory: out, dedupedLines } = compileMemoryContext({}, Date.now(), undefined, {
    candidates: [
      cand({ id: "recall:narrative:1", source: "recall", section: "recall", text: "用户习惯去游泳和健身", relevance: 0.76 }),
      cand({ id: "recall:event:1", source: "recall", section: "recall", text: "用户习惯去游泳和健身", relevance: 0.8 }),
    ],
  });
  assert.equal(dedupedLines, 1);
  assert.equal((out.memoryRecall ?? "").match(/用户习惯去游泳和健身/g)?.length, 1);
  assert.equal((out.memoryRecall ?? "").match(/【回忆证据】/g)?.length, 1);
});
