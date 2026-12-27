import assert from "node:assert/strict";
import test from "node:test";

import {
  buildLayeredSystemPrompt,
  buildLayeredSystemPromptSections,
  finalizeChatSystemPrompt,
  TRUTHFULNESS_SYSTEM_SUFFIX_MARKER,
} from "../src/agent/prompt-builder.js";
import { formatNarrativeRecallPrompt } from "../src/agent/prompt-context-builder.js";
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

test("buildLayeredSystemPrompt 把 workingMemorySummary 多行状态完整并入【短期上下文】", () => {
  const workingMemorySummary = [
    "活跃目标：查询天气",
    "已知槽位：城市=北京",
    "补充槽位：城市=上海",
    "时间范围：后天",
    "待办：明天出门带伞",
    "状态：等待用户选择出发地",
  ].join("\n");

  const memory: AgentPromptMemoryContext = { workingMemorySummary };
  const prompt = buildLayeredSystemPrompt(BASE_SYSTEM, memory);

  assert.ok(prompt.includes("【短期上下文】"), "应包含【短期上下文】家族块标题");
  assert.ok(prompt.includes("工作记忆："), "工作记忆应作为独立小节注入");
  assert.ok(prompt.includes("不构成主动提及许可"), "可见上下文不等于允许主动翻旧话头");
  for (const line of workingMemorySummary.split("\n")) {
    assert.ok(prompt.includes(line), `工作记忆状态行应完整保留：${line}`);
  }
});

test("buildLayeredSystemPrompt 把 workingMemorySummary 并入【短期上下文】家族块", () => {
  const workingMemorySummary = [
    "活跃目标：查询天气",
    "已知槽位：城市=北京",
    "待办：明天出门带伞",
  ].join("\n");

  const memory: AgentPromptMemoryContext = { workingMemorySummary };
  const prompt = buildLayeredSystemPrompt(BASE_SYSTEM, memory);

  assert.ok(prompt.includes("【短期上下文】"), "应包含【短期上下文】家族块标题");
  assert.ok(
    prompt.includes("工作记忆："),
    "workingMemorySummary 应作为【短期上下文】的「工作记忆」小节注入",
  );
  assert.ok(prompt.includes("活跃目标：查询天气"), "工作记忆内容应完整保留");
  assert.ok(prompt.includes("待办：明天出门带伞"), "工作记忆待办项应完整保留");
});

test("narrativeRecall 受条目预算约束，workingMemorySummary 不被截断", () => {
  const recallItems = [
    "用户偏好素食",
    "用户下周要出差",
    "用户养了一只猫",
    "用户在学吉他",
    "用户最近关注 AI",
    "用户周末通常去爬山",
    "用户还有第 7 条会被截断的记忆",
  ].join("\n");
  const workingMemorySummary = "活跃目标：跟进那个事情\n当前状态：还在处理中";

  const formattedRecall = formatNarrativeRecallPrompt(recallItems);
  assert.ok(formattedRecall, "召回格式化后应有内容");
  assert.equal((formattedRecall.match(/- r\d+\|/g) || []).length, 6);
  assert.ok(!formattedRecall.includes("第 7 条"));

  const memory: AgentPromptMemoryContext = {
    narrativeRecall: formattedRecall,
    workingMemorySummary,
  };
  const prompt = buildLayeredSystemPrompt(BASE_SYSTEM, memory);

  assert.ok(prompt.includes("【记忆图联想检索】"));
  assert.ok(prompt.includes("NR|hits=6"));
  assert.ok(prompt.includes("【短期上下文】"));
  assert.ok(prompt.includes("那个事情"));
  assert.ok(prompt.includes("还在处理中"));
});

test("buildLayeredSystemPromptSections 把短期上下文家族块归入 dynamicContext", () => {
  const memory: AgentPromptMemoryContext = {
    workingMemorySummary: "活跃目标：测试",
  };
  const sections = buildLayeredSystemPromptSections(memory);

  // 人格正文（persona 字段）由上游注入，本用例未设故稳定层应无【人格】块；
  // 短期上下文仍必须留在 dynamicContext
  assert.equal(
    sections.stablePrefix.some((s) => s.includes("工作记忆") || s.includes("短期上下文")),
    false,
    "短期上下文不应进 stablePrefix（非稳定身份层）",
  );
  assert.equal(
    sections.stablePrefix.some((s) => s.startsWith("【人格")),
    false,
    "未注入 persona 时稳定层不应出现人格块",
  );
  assert.ok(
    sections.dynamicContext.some((s) => s.includes("工作记忆：")),
    "workingMemorySummary 应在 dynamicContext 的【短期上下文】家族块中",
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
