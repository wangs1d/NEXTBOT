/**
 * 创建回执事实信号回归（2026-12-02 根治「静默降级」）。
 *
 * 此前 alarmIntent 漏传的病灶不是"模型不听话"，而是**静默降级**：
 * `createLinkedAlarmIfRequested` 返回 null 后回执与纯提醒无异，模型根本不知道
 * 这次没建真闹钟，自然不会纠正——于是只能靠 schema 描述里的行为约束（已被 12-01
 * 瘦身决策撤出展示面）。根治 = 把事实摆进回执，判定权仍在模型。
 *
 * 同理，结构化路径的 runAt 是模型给的，服务端无法区分"用户真说了时间"和"模型猜
 * 时间"——现在用「用户原句是否含时间表达」这个确定性事实把差异暴露出来。
 */
process.env.AGENT_TOOL_SEARCH_ENABLED = "on";
process.env.AGENT_NEURAL_EMBED_ENABLED = "off";
process.env.AGENT_NEURAL_RERANK_ENABLED = "off";
process.env.AGENT_NEURAL_INTENT_ENABLED = "off";

import assert from "node:assert/strict";
import { test } from "node:test";

const { buildCreateDeliverySignal, detectAlarmWords, userTextMentionsTime } = await import(
  "../src/tools/schedule-create-signal.js"
);

test("detectAlarmWords：只做确定性检测，不做任何决策", () => {
  assert.deepEqual(detectAlarmWords("帮我定个8点的闹钟"), ["闹钟"]);
  assert.deepEqual(detectAlarmWords("明早六点半叫醒我"), ["叫醒"]);
  assert.deepEqual(detectAlarmWords("提醒我下午三点开会"), [], "纯提醒没有响铃词");
  assert.deepEqual(detectAlarmWords(undefined), []);
});

test("userTextMentionsTime：确定性时间表达检测", () => {
  assert.equal(userTextMentionsTime("明早六点叫醒我"), true);
  assert.equal(userTextMentionsTime("提醒我 21:30 吃药"), true);
  assert.equal(userTextMentionsTime("设个提醒吃药"), false, "没有任何时间词");
  assert.equal(userTextMentionsTime(undefined), true, "无原句时不得诬告（程序化调用）");
});

test("信号：原句有闹钟词但没建真闹钟 → 必须透出 deliverySignal（漏传自纠的事实）", () => {
  const signal = buildCreateDeliverySignal({
    userText: "帮我定个8点的闹钟",
    alarmIntent: false,
    realAlarmCreated: false,
  });
  assert.ok(signal, "漏传场景必须有信号");
  assert.ok(signal!.alarmWordsFound.includes("闹钟"));
  assert.equal(signal!.realAlarmCreated, false);
});

test("信号：真闹钟已建 / 纯提醒无闹钟词 → 不制造噪音", () => {
  assert.equal(
    buildCreateDeliverySignal({ userText: "定个闹钟", alarmIntent: true, realAlarmCreated: true }),
    null,
    "闹钟已建，无需额外信号",
  );
  assert.equal(
    buildCreateDeliverySignal({ userText: "提醒我开会", alarmIntent: false, realAlarmCreated: false }),
    null,
    "纯提醒原句无响铃词，不制造噪音",
  );
});

test("信号：结构化路径 runAt 是模型给的且原句无时间词 → timeNotInUserText", () => {
  const signal = buildCreateDeliverySignal({
    userText: "设个提醒吃药",
    alarmIntent: false,
    realAlarmCreated: false,
    timeFromModel: true,
  });
  assert.ok(signal, "疑似猜时间必须有信号");
  assert.equal(signal!.timeNotInUserText, true);
  assert.deepEqual(signal!.alarmWordsFound, []);
});

test("信号：用户原句本身带时间（含上下文追问）→ 不诬告", () => {
  assert.equal(
    buildCreateDeliverySignal({
      userText: "就定明早七点吧",
      alarmIntent: false,
      realAlarmCreated: false,
      timeFromModel: true,
    }),
    null,
    "原句有时间词（上下文补时）不标记",
  );
});
