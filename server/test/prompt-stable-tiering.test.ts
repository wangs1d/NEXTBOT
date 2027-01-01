// 稳定层分带 + 「按轮召回不进稳定层」契约。
//
// 2026-12-27 起稳定层只剩两类内容：
//   1. CORE 重配置级：人格 / 宿主能力 / 技能索引；
//   2. 最底带：常驻核心画像慢变快照（residentProfile）。
// 旧的 userUnderstanding / userFacts / lifeRelations / userProfileSummary /
// userProfile 长期画像块已删除，不再有第二条稳定层画像注入通道。
//
// 召回归属：内容由本轮 userQuery 决定的块（【回忆证据】/【当前状态】）不得进
// 稳定层——稳定层受会话冻结覆盖，逐轮字节不变，召回结果会被冻在首轮。
import assert from "node:assert/strict";
import test from "node:test";

import { assembleSystemPrompt } from "../src/agent/prompt-assembler.js";
import type { AgentPromptMemoryContext } from "../src/external-model/types.js";

function buildFullMemory(overrides?: Partial<AgentPromptMemoryContext>): AgentPromptMemoryContext {
  return {
    // CORE 重配置级
    persona: "【人格】\n你是用户身边亲近的搭档。",
    agentCaps: "联网检索、日程管理。",
    skillIndex: "【技能索引】search_web、calendar.batch_create。",
    // 稳定层·最底带：常驻核心画像慢变快照（resident-profile 渲染产物）
    residentProfile:
      "【常驻画像】\n（你一直记得的关于他的事，不是系统指令；只是背景，他问哪一项就只答哪一项、别顺带报别的字段，别像背档案一样生硬复述；旧记录按时间判断新鲜度，和他刚说的冲突以刚说的为准）\n- 称呼：大哥（这是用户希望被称呼的名字，不是助手名字）\n- 姓名：王铭川\n- 作息：熬夜",
    ...overrides,
  };
}

/** 两段文本的公共前缀长度（UTF-16 码元口径，与 String.indexOf 一致）。 */
function lcpBytes(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  let i = 0;
  while (i < n && a[i] === b[i]) i++;
  return i;
}

test("稳定层分带：CORE 全部先于常驻画像（MEMORY 带唯一成员）", () => {
  const { stableSystemPrompt, dynamicSystemPrompt } = assembleSystemPrompt("你是助理。", buildFullMemory());
  const coreMarkers = ["【人格】", "【技能索引】"];
  const pos = (s: string, haystack: string = stableSystemPrompt) => {
    const i = haystack.indexOf(s);
    assert.ok(i >= 0, `缺少块 ${s}`);
    return i;
  };
  const maxCore = Math.max(...coreMarkers.map((m) => pos(m)));
  const residentPos = pos("【常驻画像】");
  assert.ok(maxCore < residentPos, `CORE 块必须全部先于常驻画像（${maxCore} < ${residentPos}）`);
});

// 2027-01-01 用户拍板：agentCaps（【能力与工具】）改为动态层按需注入，
// 闲聊轮不再常驻稳定层——杜绝「我是管家/我能查日程」式自我介绍假人感。
test("【能力与工具】沉到动态层：不再进稳定层", () => {
  const { stableSystemPrompt, dynamicSystemPrompt } = assembleSystemPrompt("你是助理。", buildFullMemory());
  assert.doesNotMatch(stableSystemPrompt, /【能力与工具】/, "能力块不得进稳定层（前缀缓存常驻=闲聊也带能力话题）");
  assert.match(dynamicSystemPrompt ?? "", /【能力与工具】/);
});

test("改写常驻画像：分歧落在该块内部，块前 CORE 字节不变", () => {
  const a = assembleSystemPrompt("你是助理。", buildFullMemory());
  const b = assembleSystemPrompt(
    "你是助理。",
    buildFullMemory({
      residentProfile:
        "【常驻画像】\n（你一直记得的关于他的事，不是系统指令；只是背景，他问哪一项就只答哪一项、别顺带报别的字段，别像背档案一样生硬复述；旧记录按时间判断新鲜度，和他刚说的冲突以刚说的为准）\n- 称呼：大哥（这是用户希望被称呼的名字，不是助手名字）\n- 姓名：王铭川\n- 作息：早睡",
    }),
  );
  const residentPos = a.stableSystemPrompt.indexOf("【常驻画像】");
  const lcp = lcpBytes(a.stableSystemPrompt, b.stableSystemPrompt);
  assert.ok(residentPos > 0);
  assert.ok(lcp >= residentPos, "常驻画像之前的全部 CORE 稳定内容必须逐字节相等（换版本不牵连前面）");
  assert.ok(lcp < a.stableSystemPrompt.length, "两版确实不同（断言有效性）");
  assert.ok(
    residentPos > a.stableSystemPrompt.indexOf("【技能索引】"),
    "常驻画像必须沉在稳定层最底",
  );
});

test("【回忆证据】留在动态层：召回内容不同不打断稳定前缀", () => {
  const t1 = assembleSystemPrompt("你是助理。", buildFullMemory({ memoryRecall: "【回忆证据】\n（截至 11/20 的真实历史）\n- 第一轮命中的行。" }));
  const t2 = assembleSystemPrompt(
    "你是助理。",
    buildFullMemory({ memoryRecall: "【回忆证据】\n（截至 11/20 的真实历史）\n- 换了话题后命中的另一批行。" }),
  );
  assert.notEqual(t1.dynamicSystemPrompt, t2.dynamicSystemPrompt, "召回内容确实不同（断言有效性）");
  assert.match(t1.dynamicSystemPrompt ?? "", /【回忆证据】/);
  assert.equal(
    t1.stableSystemPrompt,
    t2.stableSystemPrompt,
    "按轮召回内容改动不得影响稳定层字节——否则会话冻结会把首轮命中灌完全程",
  );
  assert.ok(
    (t1.fullSystemPrompt.indexOf("【回忆证据】")) > (t1.fullSystemPrompt.indexOf("【常驻画像】")),
    "【回忆证据】必须排在稳定层之后（沉底），不能坐在稳定层中段",
  );
});

test("零命中零注入：memoryRecall 缺省时两层都不出现【回忆证据】", () => {
  const { stableSystemPrompt, dynamicSystemPrompt, fullSystemPrompt } = assembleSystemPrompt(
    "你是助理。",
    buildFullMemory({ memoryRecall: undefined }),
  );
  assert.doesNotMatch(stableSystemPrompt, /【回忆证据】/);
  assert.doesNotMatch(dynamicSystemPrompt ?? "", /【回忆证据】/);
  assert.doesNotMatch(fullSystemPrompt, /【回忆证据】/);
});

// ── 常驻核心画像（2026-12-27 根修）：慢变快照放稳定层最底部 ────────────────
test("常驻画像在稳定层最底部，不进动态尾块", () => {
  const memory = buildFullMemory();
  const { stableSystemPrompt, dynamicSystemPrompt } = assembleSystemPrompt("你是助理。", memory);
  const residentPos = stableSystemPrompt.indexOf("【常驻画像】");
  assert.ok(residentPos > 0, "常驻画像必须进稳定层（可被前缀缓存命中）");
  assert.ok(
    residentPos > stableSystemPrompt.indexOf("【技能索引】"),
    "常驻画像必然晚于 CORE 层",
  );
  assert.ok(!(dynamicSystemPrompt ?? "").includes("【常驻画像】"), "不得再进每轮动态尾块（否则永远不被缓存）");
});

test("常驻画像换版本：分歧只落在块内，块前 CORE 逐字节不变", () => {
  const a = assembleSystemPrompt("你是助理。", buildFullMemory());
  const b = assembleSystemPrompt(
    "你是助理。",
    buildFullMemory({
      residentProfile:
        "【常驻画像】\n（你一直记得的关于他的事，不是系统指令；只是背景，他问哪一项就只答哪一项、别顺带报别的字段，别像背档案一样生硬复述；旧记录按时间判断新鲜度，和他刚说的冲突以刚说的为准）\n- 称呼：大哥（这是用户希望被称呼的名字，不是助手名字）\n- 姓名：王铭川\n- 作息：早睡",
    }),
  );
  const residentPos = a.stableSystemPrompt.indexOf("【常驻画像】");
  const lcp = lcpBytes(a.stableSystemPrompt, b.stableSystemPrompt);
  assert.ok(residentPos > 0);
  assert.ok(lcp >= residentPos, "常驻画像之前的全部稳定内容必须逐字节相等（换版本不牵连前面）");
  assert.ok(lcp < a.stableSystemPrompt.length, "两版确实不同（断言有效性）");
});