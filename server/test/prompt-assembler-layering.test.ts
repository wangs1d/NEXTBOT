// prompt-assembler 分层契约测试（2026-09-23 缓存修复回归）。
//
// 契约：随对话轮增长的内容必须在动态层；稳定层跨轮逐字节相等。
// 账号级 sessionRecap 与每轮自由文本工作记忆（workingMemorySummary / 今日日志）均已下线——
// 会话连续性由线程原话窗口 + 统一回忆证据（memoryRecall，唯一召回出口）承担。
import assert from "node:assert/strict";
import test from "node:test";

import { assembleSystemPrompt } from "../src/agent/prompt-assembler.js";
import { buildClientSurfacesBlock } from "../src/agent/prompt-context-builder.js";
import type { AgentPromptMemoryContext } from "../src/external-model/types.js";

function buildMemory(turn: number): AgentPromptMemoryContext {
  return {
    persona: "【人格】\n你是可靠的私人管家。",
    residentProfile: "【常驻画像】\n- 称呼：大哥\n- 姓名：王铭川",
    memoryCurrentState: `【当前状态】\n- 活跃目标：处理第 ${turn} 轮消息`,
    currentTime: `2026-09-23 11:${String(10 + turn).padStart(2, "0")}`,
  } as AgentPromptMemoryContext;
}

test("随轮增长的内容不进稳定层（短期上下文必须沉底）", () => {
  const { stableSystemPrompt, dynamicSystemPrompt } = assembleSystemPrompt("你是助理。", buildMemory(1));
  assert.ok(!stableSystemPrompt.includes("会话回顾"), "账号级会话回顾已下线，不得出现在任何层");
  assert.ok(!stableSystemPrompt.includes("【当前状态】"), "随轮变化的当前状态不得进稳定层");
  assert.ok(dynamicSystemPrompt?.includes("【当前状态】"), "随轮变化的当前状态必须在动态层");
});

test("workingMemorySummary 已下线：即使旧调用方传入也不再渲染【短期上下文】", () => {
  const legacy = {
    ...buildMemory(1),
    workingMemorySummary: "活跃目标：处理第 1 轮消息\n待办：明天出门带伞",
    journalRecall: "【今日日志】\n- 用户：早上好",
  } as unknown as AgentPromptMemoryContext;
  const { stableSystemPrompt, dynamicSystemPrompt, fullSystemPrompt } = assembleSystemPrompt("你是助理。", legacy);
  for (const prompt of [stableSystemPrompt, dynamicSystemPrompt ?? "", fullSystemPrompt]) {
    assert.ok(!prompt.includes("【短期上下文】"), "短期上下文家族块已删除");
    assert.ok(!prompt.includes("工作记忆："), "自由文本工作记忆不得再注入");
    assert.ok(!prompt.includes("【今日日志】"), "当日日志块已删除");
  }
});

test("memory_summary 已下线：即使旧数据残留也不注入【持久记忆】", () => {
  const memory = {
    ...buildMemory(1),
    memorySummary: "持久记忆：用户在做 NextBot 项目。",
  } as AgentPromptMemoryContext;
  const { stableSystemPrompt, dynamicSystemPrompt } = assembleSystemPrompt("你是助理。", memory);
  assert.ok(!stableSystemPrompt.includes("持久记忆"));
  assert.ok(!dynamicSystemPrompt?.includes("持久记忆"));
});

test("统一回忆证据只进动态层并沉底（每轮随话题变）", () => {
  const memory = {
    ...buildMemory(1),
    memoryRecall:
      "【回忆证据】\n（按时间判断新鲜度；仅作背景参考）\n- 2026/10/28 15:37 比价 小米15 → 最低 ¥1884（taobao） [完成]",
  } as AgentPromptMemoryContext;
  const { stableSystemPrompt, dynamicSystemPrompt } = assembleSystemPrompt("你是助理。", memory);
  assert.ok(!stableSystemPrompt.includes("【回忆证据】"), "稳定层不得包含回忆证据块");
  assert.ok(!stableSystemPrompt.includes("小米15"), "稳定层不得包含回忆内容");
  assert.ok(dynamicSystemPrompt?.includes("【回忆证据】"), "回忆证据在动态层");
  assert.ok(dynamicSystemPrompt?.includes("小米15"), "回忆行完整进入 prompt");
  assert.ok(
    dynamicSystemPrompt!.indexOf("【回忆证据】") > dynamicSystemPrompt!.indexOf("【当前状态】"),
    "统一回忆证据沉底，排在当前状态之后",
  );
});

test("跨轮稳定层逐字节相等（prefix cache 前提）", () => {
  const t1 = assembleSystemPrompt("你是助理。", buildMemory(1));
  const t2 = assembleSystemPrompt("你是助理。", buildMemory(2));
  assert.equal(
    t1.stableSystemPrompt,
    t2.stableSystemPrompt,
    "仅短期上下文/时间变化的相邻两轮，稳定层必须逐字节相等",
  );
  assert.notEqual(t1.fullSystemPrompt, t2.fullSystemPrompt, "动态层随轮变化（否则断言无意义）");
});

// 2026-09-24 晨报 [RENDER_HINT:brief] 事故回归：展示形式协议只属于聊天面，
// ephemeral 工具调用（简报润色/摘要/改写）的 system 不得携带协议。
test("includeRenderProtocol=false 时不注入展示形式协议（ephemeral 工具调用）", () => {
  const withMemory = assembleSystemPrompt("你是助理。", buildMemory(1), {
    includeRenderProtocol: false,
  });
  assert.ok(
    !withMemory.fullSystemPrompt.includes("RENDER_HINT"),
    "带记忆上下文时协议也不得注入",
  );
  const ephemeral = assembleSystemPrompt("写一段今早的简报播报稿。", undefined, {
    includeRenderProtocol: false,
  });
  assert.ok(!ephemeral.fullSystemPrompt.includes("RENDER_HINT"), "ephemeral 调用不带协议");
  // 默认（聊天面）行为不变：协议仍在
  const chatDefault = assembleSystemPrompt("写一段今早的简报播报稿。", undefined);
  assert.ok(chatDefault.fullSystemPrompt.includes("RENDER_HINT"), "默认仍注入协议");
});

// 内置浏览器当前页：客户端已上报、服务端已留存的界面事实。随上报变化 ⇒ 动态层。
test("clientSurfaces 只进动态层（随上报变化）", () => {
  const memory = {
    ...buildMemory(1),
    clientSurfaces: "【用户界面】内置浏览器面板当前页：www.fliggy.com/hotel/detail（最近一次上报 12 分钟前）",
  } as AgentPromptMemoryContext;
  const { stableSystemPrompt, dynamicSystemPrompt } = assembleSystemPrompt("你是助理。", memory);
  assert.ok(!stableSystemPrompt.includes("用户界面"), "稳定层不得包含界面状态");
  assert.ok(dynamicSystemPrompt?.includes("内置浏览器面板当前页"), "当前页进动态层");
});


test("buildClientSurfacesBlock：去 query/hash、带龄期、无上报不注入", () => {
  const now = Date.parse("2026-10-31T12:00:00Z");
  const block = buildClientSurfacesBlock(
    "https://www.fliggy.com/hotel/detail?id=1&token=abc#reviews",
    now - 42_000,
    now,
  );
  assert.equal(
    block,
    "【用户界面】内置浏览器面板当前页：www.fliggy.com/hotel/detail（最近一次上报 42 秒前）",
  );
  assert.ok(!block?.includes("token"), "query/hash 不进 prompt");
  assert.match(buildClientSurfacesBlock("https://example.com", now - 5 * 60_000, now) ?? "", /5 分钟前/);
  assert.match(buildClientSurfacesBlock("https://example.com", now - 3 * 3600_000, now) ?? "", /3 小时前/);
  assert.equal(buildClientSurfacesBlock("about:blank", now, now), undefined);
  assert.equal(buildClientSurfacesBlock("", now, now), undefined);
  // 汇报时刻未知：不写龄期，也不编一个「几万小时前」
  assert.equal(
    buildClientSurfacesBlock("https://example.com/", 0, now),
    "【用户界面】内置浏览器面板当前页：example.com",
  );
});

// 2026-12-31 夜：动态块内部按「稳定性优先」排序（越稳定越靠前，越易变越靠后）。
test("动态块按稳定性排序：慢变块在前、每轮必变块靠后、召回证据恒沉底", () => {
  const memory = {
    ...buildMemory(1),
    turnAddressing: "【本轮寻址】\n姓名",
    temporalAddressing: "【时间定位】\n2024-06",
    taskPlan: "【任务步骤】\n1. 确认酒店",
    travelState: "【行程】\n周六去上海",
    webEvidence: "【检索证据】\n和平饭店 4.8 分",
    taskContext: "任务上下文",
    currentUserState: "【当下状态】\n手机在线",
    memoryRecall: "【回忆证据】\n- 上次订了和平饭店",
    semanticIntent: "【意图理解】\n查上次的酒店",
    personaMood: "【当下情绪】\n平稳",
    deviceEnvironment: "【运行环境】\n手机",
    conversationTimeline: "【对话时间轴】\n第 3 轮",
  } as unknown as AgentPromptMemoryContext;
  const { dynamicSystemPrompt } = assembleSystemPrompt("你是助理。", memory);
  const dyn = dynamicSystemPrompt ?? "";
  const idx = (needle: string) => {
    const i = dyn.indexOf(needle);
    assert.ok(i >= 0, `动态层应包含 ${needle}`);
    return i;
  };
  // 越稳定越靠前：当前状态/设备 → 任务步骤/意图 → 寻址/检索证据 → 当下状态/时间线 → 当前时间 → 回忆证据
  assert.ok(idx("【当前状态】") < idx("【运行环境】"), "当前状态应排在运行环境之前");
  assert.ok(idx("【运行环境】") < idx("【任务步骤】"), "设备类别比会话任务步骤更稳定");
  assert.ok(idx("【任务步骤】") < idx("【意图理解】"), "会话任务步骤比本轮意图更稳定");
  assert.ok(idx("【意图理解】") < idx("【本轮寻址】"), "本轮意图比寻址块更稳定");
  assert.ok(idx("【本轮寻址】") < idx("【检索证据】"), "寻址比前置检索证据更稳定");
  assert.ok(idx("【检索证据】") < idx("【当下状态】"), "检索证据比此刻状态更稳定");
  assert.ok(idx("【当下状态】") < idx("【对话时间轴】"), "此刻状态比对话时间轴更稳定");
  assert.ok(idx("【对话时间轴】") < idx("【当前时间】"), "时间轴比当前时间更稳定");
  assert.ok(idx("【当前时间】") < idx("【回忆证据】"), "当前时间比每轮回召证据更稳定，回忆证据恒沉底");
});
