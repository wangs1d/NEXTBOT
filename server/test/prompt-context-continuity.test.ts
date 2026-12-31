import assert from "node:assert/strict";
import test from "node:test";

import {
  buildLayeredSystemPrompt,
  buildLayeredSystemPromptSections,
  finalizeChatSystemPrompt,
  TRUTHFULNESS_SYSTEM_SUFFIX_MARKER,
} from "../src/agent/prompt-builder.js";
import {
  buildRecallCandidatesFromBlock,
  formatNarrativeRecallPrompt,
} from "../src/agent/prompt-context-builder.js";
import { compileMemoryContext } from "../src/agent/memory-context-compiler.js";
import type { AgentPromptMemoryContext } from "../src/external-model/types.js";

const BASE_SYSTEM = "你是用户的私人 Agent。";

test("finalizeChatSystemPrompt 始终注入事实可靠性约束", () => {
  const legacy = finalizeChatSystemPrompt(BASE_SYSTEM, { tools: true });
  assert.ok(
    legacy.includes(TRUTHFULNESS_SYSTEM_SUFFIX_MARKER),
    "普通工具模式应包含事实可靠性约束",
  );
  assert.ok(
    legacy.includes("训练记忆不算依据") && legacy.includes("没依据就取数、问用户或说不知道"),
    "应明确训练记忆不是依据，且无依据时只能取数/提问/说不知道",
  );

  const minimal = finalizeChatSystemPrompt(BASE_SYSTEM, { suppressRuntimeSuffixes: true });
  assert.ok(
    minimal.includes(TRUTHFULNESS_SYSTEM_SUFFIX_MARKER),
    "minimal 模式也应包含事实可靠性约束",
  );

  const minimalTiny = finalizeChatSystemPrompt(BASE_SYSTEM, {
    suppressRuntimeSuffixes: true,
    functionalSuffixes: false,
  });
  assert.ok(
    minimalTiny.includes(TRUTHFULNESS_SYSTEM_SUFFIX_MARKER),
    "极致省 token 模式也不能跳过事实可靠性约束",
  );
});

test("workingMemorySummary 已下线：旧调用方传入也不再渲染【短期上下文】", () => {
  const legacy = {
    workingMemorySummary: [
      "活跃目标：查询天气",
      "已知槽位：城市=北京",
      "待办：明天出门带伞",
    ].join("\n"),
  } as unknown as AgentPromptMemoryContext;
  const prompt = buildLayeredSystemPrompt(BASE_SYSTEM, legacy);
  assert.ok(!prompt.includes("【短期上下文】"), "短期上下文家族块已删除");
  assert.ok(!prompt.includes("工作记忆："), "自由文本工作记忆不得再注入");
  assert.ok(!prompt.includes("明天出门带伞"), "工作记忆行不得进入 prompt");
});

test("统一召回：叙事条目与会话原话都进同一【回忆证据】块（单出口、无重复头）", () => {
  const recallItems = [
    "用户偏好素食",
    "用户下周要出差",
    "用户养了一只猫",
    "用户在学吉他",
    "用户最近关注 AI",
    "用户周末通常去爬山",
    "用户还有第 7 条会被截断的记忆",
  ].join("\n");

  const formattedRecall = formatNarrativeRecallPrompt(recallItems);
  assert.ok(formattedRecall, "召回格式化后应有内容");
  assert.equal((formattedRecall.match(/- r\d+\|/g) || []).length, 6);
  assert.ok(!formattedRecall.includes("第 7 条"));

  const compiled = compileMemoryContext({}, Date.now(), 1400, {
    candidates: [
      ...buildRecallCandidatesFromBlock(formattedRecall, {
        prefix: "recall:narrative",
        reason: "narrative_recall",
        relevance: 0.76,
      }),
      {
        id: "recall:epi:3",
        source: "recall",
        section: "recall",
        text: "[epi#3 · 12-30 10:00 · 会话片段] 用户：那家酒店叫云栖",
        relevance: 0.95,
        reason: "recall_controller:explicit_recall",
        explicit: true,
      },
    ],
  });
  const prompt = buildLayeredSystemPrompt(BASE_SYSTEM, compiled.memory);

  assert.ok(prompt.includes("【回忆证据】"), "唯一召回出口进入动态层");
  assert.equal((prompt.match(/【回忆证据】/g) || []).length, 1, "只能有一个回忆证据块，不能出现第二套通道");
  assert.ok(!prompt.includes("【记忆图联想检索】"), "旧记忆图联想检索通道已删除");
  assert.ok(!prompt.includes("【召回证据】"), "旧独立召回证据通道已删除");
  assert.ok(!prompt.includes("NR|"), "检索序号前缀不进入 prompt");
  assert.ok(prompt.includes("用户偏好素食"), "叙事条目进入统一回忆块");
  assert.ok(prompt.includes("云栖"), "会话原话完整保留");
});

test("旧 prose 召回字段不再是注入通道（即使旧调用方传入也不渲染）", () => {
  const legacy = {
    persona: "【人格】\n稳定。",
    narrativeRecall: "【记忆图联想检索】\n- 旧叙事残留",
    eventRecall: "【事件回忆】\n- 旧事件残留",
    recallEvidence: "【召回证据】\n- 旧独立证据残留",
  } as unknown as AgentPromptMemoryContext;
  const prompt = buildLayeredSystemPrompt(BASE_SYSTEM, legacy);
  for (const marker of ["旧叙事残留", "旧事件残留", "旧独立证据残留", "记忆图联想检索", "【召回证据】"]) {
    assert.ok(!prompt.includes(marker), `旧通道不得再渲染：${marker}`);
  }
});

test("buildLayeredSystemPromptSections 把统一回忆证据归入 dynamicContext，不污染 stablePrefix", () => {
  const memory: AgentPromptMemoryContext = {
    persona: "【人格】\n你是用户的私人管家。",
    memoryRecall: "【回忆证据】\n[epi#3 · 12-30 10:00 · 会话片段] 用户：那家酒店叫云栖",
  };
  const sections = buildLayeredSystemPromptSections(memory);

  assert.equal(
    sections.stablePrefix.some((s) => s.includes("回忆证据") || s.includes("云栖")),
    false,
    "按轮召回的回忆证据不得进 stablePrefix",
  );
  assert.equal(
    sections.stablePrefix.some((s) => s.startsWith("【人格")),
    true,
    "persona 属于稳定层",
  );
  assert.ok(
    sections.dynamicContext.some((s) => s.includes("【回忆证据】")),
    "memoryRecall 必须在 dynamicContext",
  );
});

test("回归：formatNarrativeRecallPrompt 仍会丢弃靠后的多行块（证明旧 bug 机制，为何需要独立块）", () => {
  // 模拟修复前的错误拼接：召回条目 + [最近对话] 块混在同一个字符串
  const mixedRecall = [
    "用户偏好素食",
    "用户下周要出差",
    "用户养了一只猫",
    "用户在学吉他",
    "用户最近关注 AI",
    "",
    "[最近对话]",
    "用户：那个事情怎么样了",
  ].join("\n");

  const formatted = formatNarrativeRecallPrompt(mixedRecall);

  // 修复前的 bug：条目上限截断只保留前 6 条非空行，靠后的 [最近对话] 正文被丢弃
  assert.ok(formatted, "格式化后应有内容");
  assert.ok(
    !formatted!.includes("那个事情怎么样了"),
    "修复前：混入 narrativeRecall 的 [最近对话] 行会被条目上限截断丢弃（这是旧 bug）",
  );
  assert.equal(
    (formatted!.match(/- r\d+\|/g) || []).length,
    6,
    "只保留前 6 条召回条目",
  );
});
