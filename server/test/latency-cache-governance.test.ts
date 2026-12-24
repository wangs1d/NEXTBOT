import assert from "node:assert/strict";
import test from "node:test";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";

import { assessSearchNeed, shouldPreSearch } from "../src/agent/search-need-signal.js";
import { shouldAwaitTurnLocationRefresh } from "../src/services/turn-location-hook.js";
import { looksLikeTravelPlanRequest } from "../src/skills/travel-planning/intent-parser.js";
import {
  applyPromptCacheMessages,
  applyToolWaveCacheMessages,
} from "../src/external-model/prefix-cache.js";

test("预搜索排除个人记忆/过敏/本地资产，不误伤公网事实与显式上网", () => {
  for (const t of [
    "我对什么过敏？",
    "帮我查一下我对什么过敏",
    "查一下记忆我对什么过敏",
    "你记得我喜欢什么吗",
    "我上次跟你说过的过敏原是啥",
    "帮我查一下记忆",
    "图库里有哪些海边的照片",
  ]) {
    assert.equal(assessSearchNeed(t).search, false, t);
    assert.equal(shouldPreSearch(t), false, t);
  }
  // 公网事实/时效/显式上网仍应搜
  for (const t of [
    "GPT-6 出了吗",
    "茅台股价现在多少",
    "今年高考是哪几天",
    "帮我上网查一下过敏源怎么检测",
    "Python 3.13 有哪些新特性",
  ]) {
    assert.equal(assessSearchNeed(t).search, true, t);
  }
});

test("位置按需等待：位置敏感诉求同步等 GPS，普通短任务零等待后台刷新", () => {
  for (const t of [
    "我现在在哪里",
    "附近有什么好吃的",
    "怎么去厦门北站",
    "今天天气怎么样，下雨吗",
    "从这里到机场多远",
  ]) {
    assert.equal(shouldAwaitTurnLocationRefresh(t), true, t);
  }
  for (const t of [
    "我现在对花生过敏，帮我记到长期记忆里",
    "我对什么过敏？帮我查一下记忆",
    "我现在设置了哪些闹钟？",
    "帮我把下周去厦门玩三天拆成多步任务计划",
    "帮我写一个 Python 快排函数",
    "你好呀",
  ]) {
    assert.equal(shouldAwaitTurnLocationRefresh(t), false, t);
  }
});

test("行程强制闸：拆任务计划不强制 travel.plan-itinerary，真正旅游攻略照常触发", () => {
  assert.equal(looksLikeTravelPlanRequest("把‘下周去厦门玩三天’拆成多步任务计划并写下来"), false);
  assert.equal(looksLikeTravelPlanRequest("帮我把去三亚玩五天拆成任务清单"), false);
  assert.equal(looksLikeTravelPlanRequest("帮我做一份厦门三天旅游攻略"), true);
});

test("工具波次缓存：wave0 的历史段是 wave1 的前缀（尾部追加，tail 同轮恒定）", () => {
  const SYSTEM = { role: "system", content: "S".repeat(2000) } as ChatCompletionMessageParam;
  const tail = "DYNAMIC_MEMORY_AND_LOCATION".repeat(100);
  const user = { role: "user", content: "帮我查一下闹钟" } as ChatCompletionMessageParam;
  const w0 = applyToolWaveCacheMessages([SYSTEM, user], [SYSTEM], tail, undefined);
  const w1 = applyToolWaveCacheMessages(
    [
      SYSTEM,
      user,
      {
        role: "assistant",
        content: null,
        tool_calls: [{ id: "c1", type: "function", function: { name: "alarm", arguments: "{}" } }],
      } as ChatCompletionMessageParam,
      { role: "tool", tool_call_id: "c1", content: '{"alarms":[]}' } as ChatCompletionMessageParam,
    ],
    [SYSTEM],
    tail,
    "[本轮进度] 已用 3 秒 · 已执行 1 次工具调用。",
  );

  // 尾部追加布局：wave0 = [sys, u, tail]，wave1 = [sys, u, asst, tool, tail, progress]。
  // 历史段（sys+u）逐字节一致，wave0 去尾块后是 wave1 的严格前缀；
  // tail 同轮恒定，wave1 只在其后新增 assistant/tool/进度行（miss 仅一个块，
  // 实测 167~380 token），而跨轮命中延伸到 tail 之前（实测省 2000+ token）。
  const ser = (arr: ChatCompletionMessageParam[]) => arr.map((m) => JSON.stringify(m)).join("\n");
  const noTail = (arr: ChatCompletionMessageParam[]) =>
    arr.filter((m) => !(m.role === "system" && String(m.content).startsWith("[system-context]")));
  assert.ok(ser(noTail(w1)).startsWith(ser(noTail(w0))), "wave0 去尾块后必须是 wave1 的前缀");
  // tail 与 u_last 内容逐字节未变
  const w0User = w0.find((m) => m.role === "user")!;
  const w1User = w1.find((m) => m.role === "user")!;
  assert.equal(w1User.content, w0User.content);
  // tail 在 wave0 末尾，且在 wave1 中也完整出现（内容轮内恒定）
  assert.match(String(w0[w0.length - 1]?.content), /\[system-context\]/);
  assert.ok(w1.some((m) => m.role === "system" && String(m.content).startsWith("[system-context]")));
  // 进度行完整保留在最后一条，模型可见性不丢
  assert.match(String(w1[w1.length - 1]?.content), /\[本轮进度\] 已用 3 秒/);

  // 对照组：手工构造「u_last 后插入 tail」布局——wave0 末尾是 tail，
  // wave1 在 u_last 后插 assistant/tool 再追加 tail → wave0 完整序列不是 wave1 前缀。
  // 这解释了为何「同轮严格前缀」与「跨轮命中」只能二选一，第四轮选择保跨轮。
  const asstTurn = {
    role: "assistant",
    content: null,
    tool_calls: [{ id: "c1", type: "function", function: { name: "alarm", arguments: "{}" } }],
  } as ChatCompletionMessageParam;
  const tailMsg = { role: "system", content: tail } as ChatCompletionMessageParam;
  const oldW0 = [...applyPromptCacheMessages([SYSTEM, user], [SYSTEM], undefined), tailMsg];
  const oldW1 = [...applyPromptCacheMessages([SYSTEM, user, asstTurn], [SYSTEM], undefined), tailMsg];
  assert.equal(ser(oldW1).startsWith(ser(oldW0)), false, "对照组：u_last 后插入 tail 切断 wave0 完整前缀");
});
