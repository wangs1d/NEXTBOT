/**
 * 「重复设置 / 重复回复」根因回归（2026-10-23）。
 *
 * 现场：真实用户线程（`Nextbot-dev/data/chat-threads.json`）里躺着
 *
 *   user:      你是提醒文案助手。用户让助手到点提醒自己做一件事…（整段内部提示词）
 *   assistant: {"shortTitle":"去游泳","reminderMessage":"到点了，快去游泳吧"}
 *
 * 来源：`ScheduleIntentService` 的两个内部 LLM 调用（解析器 / 文案转写）把**主聊天
 * sessionId** 直接交给 provider，且没置 `ephemeralTurn` → 内部提示词被当用户发言
 * push 进主线程、内部 JSON 被当助手发言落库。于是下一轮主模型：
 *   - 看到「用户要我转写提醒文案」→ 再走一遍提醒流程（重复设置）；
 *   - 或对着那段 JSON 再回应一遍（重复回复）。
 *
 * 本文件锁定三件事：
 *   A. 内部子调用必须 ephemeral + 独立会话键（不再写主线程）；
 *   B. 存量污染的结构性治愈（内部提示词轮剔除 / 相邻重复用户消息合并）；
 *   C. 治愈是幂等的、且不误伤正常对话。
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  countThreadPollution,
  isInternalSubCallPrompt,
  sanitizeThreadPollution,
} from "../src/external-model/chat-thread-pollution.js";
import {
  buildTimestampFreeLlmView,
  ChatThreadStore,
} from "../src/external-model/chat-thread-store.js";
import { ScheduleIntentService } from "../src/services/schedule-intent-service.js";
import type { ExternalChatProvider } from "../src/external-model/types.js";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";

// B10 等裁剪锚点回归针对旧的「滑动窗口 + 增量摘要」窗口（CHAT_CONTEXT_MODE=recap）。
process.env.CHAT_CONTEXT_MODE = "recap";

const INTERNAL_PROMPT = [
  "你是提醒文案助手。用户让助手到点提醒自己做一件事，下面是用户原句。",
  "请把它转写成到点时展示的两条文案，用助手（agent）主动提醒用户的口吻：",
  "1. reminderMessage：到点推送文案…",
  "只返回 JSON，不要输出 markdown 或解释：{\"shortTitle\":\"...\",\"reminderMessage\":\"...\"}",
  "用户原句：4分钟后提醒我去游泳",
].join("\n");

function user(text: string, ts?: string): ChatCompletionMessageParam {
  const m = { role: "user", content: text } as ChatCompletionMessageParam;
  if (ts) (m as unknown as Record<string, unknown>)["__ts"] = ts;
  return m;
}
function assistant(text: string): ChatCompletionMessageParam {
  return { role: "assistant", content: text } as ChatCompletionMessageParam;
}

/* ── A. 内部子调用不得落主线程 ─────────────────────────────────── */

test("A1 提醒文案转写走 ephemeral + 独立会话键（不写主聊天线程）", async () => {
  const calls: Array<{ sessionId: string; opts?: Record<string, unknown> }> = [];
  const fake = {
    isEnabled: () => true,
    streamCompletion: async (
      sessionId: string,
      _turn: unknown,
      onDelta?: (d: string) => void,
      _tools?: unknown,
      opts?: Record<string, unknown>,
    ) => {
      calls.push({ sessionId, opts });
      const json = '{"shortTitle":"去游泳","reminderMessage":"到点了，快去游泳吧"}';
      onDelta?.(json);
      return json;
    },
  } as unknown as ExternalChatProvider;

  const svc = new ScheduleIntentService(fake);
  // 2026-11-01 起文案干净时不再额外打 LLM（按需调用）；此处故意用看不出事项的
  // 原句，让规则路径只能产出「到点提醒」兜底文案，从而真正走到文案转写子调用。
  const out = await svc.parse("2378709729@qq.com", "4分钟后提醒我");
  assert.ok(out, "规则路径应解析出草案");

  assert.ok(calls.length > 0, "应有内部子调用");
  for (const call of calls) {
    assert.equal(call.opts?.ephemeralTurn, true, `内部调用必须 ephemeral：${JSON.stringify(call)}`);
    assert.notEqual(
      call.sessionId,
      "2378709729@qq.com",
      "内部调用不得复用主聊天 sessionId（否则提示词+JSON 会落进用户线程）",
    );
    assert.ok(call.sessionId.startsWith("schedule_"), `应为独立内部会话键，实际 ${call.sessionId}`);
  }
});

/* ── B. 存量污染治愈 ──────────────────────────────────────────── */

test("B1 识别内部子调用提示词，且不误伤正常用户消息", () => {
  assert.equal(isInternalSubCallPrompt(INTERNAL_PROMPT), true);
  assert.equal(
    isInternalSubCallPrompt("你是任务解析器。请把用户句子解析为定时任务 JSON。只返回 JSON，不要输出 markdown 或解释。"),
    true,
  );
  assert.equal(isInternalSubCallPrompt("你是提醒文案助手吗？"), false, "口语提问不是内部指令");
  assert.equal(isInternalSubCallPrompt("4分钟后提醒我去游泳"), false);
  assert.equal(
    isInternalSubCallPrompt("你是AI吗，只返回JSON那种？"),
    false,
    "短句/对话式提问不命中（缺指令体特征）",
  );
});

test("B2 剔除内部子调用轮（用户提示词 + 其后的 JSON 回复），保留正常对话", () => {
  const msgs: ChatCompletionMessageParam[] = [
    user("四分分钟后提醒我去游泳吧", "2026-10-21T09:36:18.311Z"),
    user(INTERNAL_PROMPT),
    assistant('{"shortTitle":"去游泳","reminderMessage":"到点了，快去游泳吧"}'),
    user("今天天气", "2026-10-23T05:58:59.397Z"),
    assistant("今天阴，穿件薄外套就够。"),
  ];
  const r = sanitizeThreadPollution(msgs);
  assert.equal(r.removedInternalCalls, 1);
  assert.equal(r.messages.length, 3);
  assert.ok(
    !r.messages.some((m) => String((m as { content?: string }).content ?? "").includes("提醒文案助手")),
    "内部提示词必须剔除",
  );
  assert.ok(
    !r.messages.some((m) => String((m as { content?: string }).content ?? "").includes("shortTitle")),
    "内部 JSON 回复必须一并剔除",
  );
  assert.equal(String((r.messages[1] as { content?: string }).content), "今天天气");
  assert.equal(String((r.messages[2] as { content?: string }).content), "今天阴，穿件薄外套就够。");
});

test("B3 相邻重复用户消息合并：保留带时间锚的那条", () => {
  const msgs: ChatCompletionMessageParam[] = [
    user("四分分钟后提醒我去游泳吧"), // 旧版重复 push 的无锚副本
    user("四分分钟后提醒我去游泳吧", "2026-10-21T09:36:18.311Z"),
    assistant("好，给你设好了"),
  ];
  const r = sanitizeThreadPollution(msgs);
  assert.equal(r.removedDuplicateUserTurns, 1);
  assert.equal(r.messages.length, 2);
  const kept = r.messages[0] as Record<string, unknown>;
  assert.equal(kept.role, "user");
  assert.equal(kept["__ts"], "2026-10-21T09:36:18.311Z", "应保留带时间锚的那条");
});

test("B4 幂等：二次清洗字节不变、计数为 0", () => {
  const once = sanitizeThreadPollution([
    user(INTERNAL_PROMPT),
    assistant('{"shortTitle":"x","reminderMessage":"y"}'),
    user("a", "2026-10-23T01:00:00.000Z"),
    user("a", "2026-10-23T01:00:00.000Z"),
    assistant("b"),
  ]);
  const twice = sanitizeThreadPollution(once.messages);
  assert.equal(twice.removedInternalCalls, 0);
  assert.equal(twice.removedDuplicateUserTurns, 0);
  assert.deepEqual(twice.messages, once.messages);
});

test("B5 干净线程原引用返回（调用方可据此跳过写回）", () => {
  const msgs = [user("你好", "2026-10-23T01:00:00.000Z"), assistant("你好呀")];
  const r = sanitizeThreadPollution(msgs);
  assert.equal(r.messages, msgs, "无污染时应返回同一数组引用");
  assert.equal(r.removedInternalCalls, 0);
  assert.equal(r.removedDuplicateUserTurns, 0);
});

test("B6 countThreadPollution 与修复结果一致（诊断口径）", () => {
  const msgs = [
    user("x", "2026-10-21T09:36:18.311Z"),
    user(INTERNAL_PROMPT),
    assistant('{"a":1}'),
    user("重复", "2026-10-23T01:00:00.000Z"),
    user("重复", "2026-10-23T01:00:01.000Z"),
  ];
  const counted = countThreadPollution(msgs);
  assert.equal(counted.internalCalls, 1);
  assert.equal(counted.duplicateUserTurns, 1);
});

/* ── D. 相邻同文 assistant 双写根修（2026-12-29） ──────────────── */

test("B7 治愈：相邻同文 assistant 折叠且保留带展示快照的那条（非语义判定）", () => {
  const withPres = {
    role: "assistant",
    content: "傻蛋，我是你的语言助手，不是老婆。",
    __presentation: { kind: "text" },
  } as unknown as ChatCompletionMessageParam;
  const msgs = [
    user("你是谁", "2026-12-29T03:00:00.000Z"),
    withPres,
    assistant("傻蛋，我是你的语言助手，不是老婆。"),
    // 跨轮相近措辞不是紧邻 → 不折
    user("再说一遍", "2026-12-29T03:00:05.000Z"),
    assistant("傻蛋，我是你的语言助手，不是老婆。"),
  ];
  const r = sanitizeThreadPollution(msgs);
  assert.equal(r.removedDuplicateAssistantTurns, 1);
  assert.equal(r.messages.length, 4);
  assert.equal(
    (r.messages[1] as Record<string, unknown>)["__presentation"] !== undefined,
    true,
    "保留带 __presentation 快照的那条",
  );
  // 幂等
  const again = sanitizeThreadPollution(r.messages);
  assert.equal(again.removedDuplicateAssistantTurns, 0);
  assert.equal(again.messages, r.messages);
});

test("B8 单写入口 commitAssistantMessage：空不落、相邻同文幂等、正常追加", () => {
  const store = new ChatThreadStore(null);
  const msgs: ChatCompletionMessageParam[] = [
    user("hi", "2026-12-29T03:00:00.000Z"),
  ];
  assert.equal(store.commitAssistantMessage(msgs, "   "), null);
  assert.equal(msgs.length, 1);
  const first = store.commitAssistantMessage(msgs, "你好呀");
  assert.ok(first);
  assert.equal(msgs.length, 2);
  // 同轮重复提交（回写 + 兜底）→ 幂等不新增
  const dup = store.commitAssistantMessage(msgs, " 你好呀 ");
  assert.equal(dup, first);
  assert.equal(msgs.length, 2);
  // 下一轮有 user 隔开 → 合法追加
  msgs.push(user("再说一遍", "2026-12-29T03:00:05.000Z"));
  store.commitAssistantMessage(msgs, "你好呀");
  assert.equal(msgs.length, 4);
});

test("B9 模型可见视图折叠相邻同文脏数据，且不修改源线程/跨轮不误折", () => {
  const msgs = [
    user("你是谁", "2026-12-29T03:00:00.000Z"),
    assistant("我是语言助手。"),
    assistant("我是语言助手。"),
    user("再说一次", "2026-12-29T03:00:05.000Z"),
    assistant("我是语言助手。"),
  ];
  const view = buildTimestampFreeLlmView(msgs).messages;
  // 对话消息中指认出的相邻同文被折叠，但绝不删除 —— 视图里对话尾部保留
  // 「一轮一条 assistant」的形态：首轮相邻重复折成 1 条，跨轮那条保留。
  const assistantTexts = view
    .filter((m) => m.role === "assistant")
    .map((m) => String(m.content));
  assert.equal(assistantTexts.length, 2, `应保留 2 条 assistant，实际 ${assistantTexts.length}`);
  assert.ok(assistantTexts.every((t) => t.includes("我是语言助手。")));
  assert.equal(msgs.length, 5, "源线程不被视图规范化修改");
});

test("B10 长线程 trim 缩短数组：旧 turnStartLen 锚点会越界（根因回归）", () => {
  const store = new ChatThreadStore(null);
  const msgs: ChatCompletionMessageParam[] = [{ role: "system", content: "s" }];
  for (let i = 0; i < 12; i++) {
    msgs.push(user(`旧问${i}`, `2026-12-29T02:${String(i).padStart(2, "0")}:00.000Z`));
    msgs.push(assistant(`旧答${i}`));
  }
  const turnStartLen = msgs.length; // 旧代码：push user + trim 之前取值
  const userMsg = user("新问题", "2026-12-29T03:00:00.000Z");
  msgs.push(userMsg);
  store.trimThread(msgs, undefined, "sid");
  // trim 后总长明显小于旧锚点 → 旧实现 slice(turnStartLen) 为空、误判无最终 assistant
  assert.ok(msgs.length < turnStartLen, "trim 应缩短数组（证明旧锚点失效）");
  // 新实现：锚点 trim 后取 + 单写入口 → 只落一条
  const base = msgs.length;
  store.commitAssistantMessage(msgs, "新回答");
  store.commitAssistantMessage(msgs, "新回答");
  const finals = msgs.slice(base).filter((m) => m.role === "assistant");
  assert.equal(finals.length, 1);
});
