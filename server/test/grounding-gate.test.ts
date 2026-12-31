// 回执闸（grounding）单测：高风险事实/天气词必须有本轮证据，
// 润色/成稿不得引入材料外的事实；三个主动出口按同一套口径兜底。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  checkGroundedText,
  checkToneOnlyRewrite,
  extractHighRiskTokens,
  extractWeatherTerms,
  type EvidenceItem,
} from "../src/proactivity/grounding.js";
import { SpeechHub } from "../src/proactivity/speech-express.js";
import { BriefingEvaluator } from "../src/proactivity/briefing-evaluator.js";
import type { ExternalChatProvider } from "../src/external-model/types.js";
import type { ProactiveProposal } from "../src/proactivity/pipeline-types.js";
import { enforceChatWeatherGrounding } from "../src/ws/handlers/chat-user-message.js";

const T0 = new Date(2026, 11, 13, 12).getTime();
const MIN = 60_000;

const LOCATION_ONLY: EvidenceItem[] = [
  { id: "place", kind: "place", text: "用户当前所在地：成都（定位：高新区）", contextOnly: true },
  { id: "memory", kind: "memory", text: "用户住在成都" },
];

function mockChat(reply: string): ExternalChatProvider & { calls: number } {
  const provider = {
    calls: 0,
    isEnabled: () => true,
    async streamCompletion(_s: string, _i: { text: string }, onDelta: (d: string) => void) {
      provider.calls += 1;
      onDelta(reply);
    },
  };
  return provider as unknown as ExternalChatProvider & { calls: number };
}

test("高风险 token 提取覆盖金额/日期/时刻/百分比/温度", () => {
  const tokens = extractHighRiskTokens("¥25 降到 19.9 元，12月15日 09:30，涨幅 15%，气温 3℃");
  assert.ok(tokens.includes("¥25"), tokens.join(","));
  assert.ok(tokens.includes("19.9元"), tokens.join(","));
  assert.ok(tokens.includes("12月15日"), tokens.join(","));
  assert.ok(tokens.includes("09:30"), tokens.join(","));
  assert.ok(tokens.includes("15%"), tokens.join(","));
  assert.ok(tokens.includes("3°c"), tokens.join(","));
});

test("高风险事实没有证据 → 拒绝；证据里有 → 放行", () => {
  const bad = checkGroundedText("你的快递 12345 到站了", [{ id: "p", kind: "finding", text: "包裹已到站" }]);
  assert.equal(bad.ok, false);
  assert.ok(!bad.ok && bad.violations.includes("12345"));

  const good = checkGroundedText("你的快递 12345 到站了", [{ id: "p", kind: "finding", text: "包裹 12345 已到站" }]);
  assert.equal(good.ok, true);
});

test("天气词只认天气回执/用户原话/发现；城市与旧记忆不能背书", () => {
  const text = "成都明天降温，记得加衣服";
  const ungrounded = checkGroundedText(text, LOCATION_ONLY);
  assert.equal(ungrounded.ok, false);
  assert.ok(!ungrounded.ok && ungrounded.violations.includes("降温"));

  const userSaid = checkGroundedText(text, [{ id: "u", kind: "user", text: "成都这两天降温了，记得加衣服" }]);
  assert.equal(userSaid.ok, true, "用户原话可以背书");
  const toolSaid = checkGroundedText(text, [{ id: "w", kind: "tool", text: "成都明天降温，小雨，记得加衣服，气温 8℃" }]);
  assert.equal(toolSaid.ok, true, "真实天气工具回执可以背书");
});

test("真实天气回执不含建议词时，建议句仍可放行", () => {
  const good = checkGroundedText("成都明天降温，记得加衣服。", [
    { id: "w", kind: "weather", text: "成都明天小雨，气温 12℃，较今日降温 5℃" },
  ]);
  assert.equal(good.ok, true, JSON.stringify(good));
});

test("天气词提取覆盖穿着/体感类措辞", () => {
  const terms = extractWeatherTerms("降温了，多穿点，别感冒，记得带伞");
  assert.deepEqual([...terms].sort(), ["降温", "多穿", "感冒"].sort());
});

test("润色守恒：只改语气不放行；新增数字/天气一律拒绝", () => {
  const draft = "会议改到明天下午三点";
  const evidence: EvidenceItem[] = [{ id: "m", kind: "message", text: "会议改到明天下午三点" }];
  assert.equal(checkToneOnlyRewrite(draft, "会议挪到明天下午三点，别忘了", evidence).ok, true);
  const added = checkToneOnlyRewrite(draft, "会议改到15:00", evidence);
  assert.equal(added.ok, false);
  assert.ok(!added.ok && added.violations.includes("15:00"));
  const weather = checkToneOnlyRewrite(draft, "会议改到明天下午三点，外面降温了", evidence);
  assert.equal(weather.ok, false);
});

test("SpeechHub：只有位置没有天气回执 → 天气话术回退 fallback", async () => {
  const chat = mockChat("成都降温了，记得加衣服");
  const hub = new SpeechHub({
    chat: () => chat,
    dataPath: mkdtempSync(join(tmpdir(), "grounding-hub-")),
    locationBrief: () => "用户当前所在地：成都（定位：高新区）",
  });
  const fallback = "有个日程快到点了，要我提醒你吗？";
  const out = await hub.speak({
    kind: "agent_pulse",
    sessionId: "u1",
    facts: { city: "成都" },
    fallback,
    tier: "light",
  });
  assert.equal(out, fallback);
  assert.match(hub.stats().lastFallback ?? "", /ungrounded_fact/);
});

test("SpeechHub：带真实天气回执时天气话术放行", async () => {
  const chat = mockChat("成都明天小雨，出门带把伞");
  const hub = new SpeechHub({ chat: () => chat, dataPath: mkdtempSync(join(tmpdir(), "grounding-hub-")) });
  const out = await hub.speak({
    kind: "weather_alert",
    sessionId: "u1",
    facts: { weather: "成都明天小雨，气温 12℃" },
    fallback: "明天成都有雨，记得带伞。",
    tier: "light",
  });
  assert.equal(out, "成都明天小雨，出门带把伞");
});

test("聊天出口：没查天气工具时，未核实的天气断言被移除", () => {
  const fallback = enforceChatWeatherGrounding("成都明天降温，气温 12 度。", "今天天气怎么样");
  assert.match(fallback, /查实时数据/);
  assert.ok(!/降温|气温/.test(fallback));
  // 用户自己说了降温：复述用户原话放行（建议词不在事实闸范围）
  assert.equal(
    enforceChatWeatherGrounding("成都降温了，多穿点。", "成都降温了吗"),
    "成都降温了，多穿点。",
  );
  // 无天气断言的正文不受影响
  assert.equal(enforceChatWeatherGrounding("会议改到明天下午三点。", "会议几点"), "会议改到明天下午三点。");
});

test("聊天出口：代码围栏里的飘雪/下雪不算天气断言，不被删除（圣诞树事故）", () => {
  const treeReply = [
    "画好了，一棵 SVG 圣诞树：",
    "",
    "```html",
    "<!DOCTYPE html>",
    "<html>",
    "<svg>",
    "  <!-- 飘雪 -->",
    "  <circle cx=\"120\" cy=\"200\" r=\"2\" fill=\"#fff\"/>",
    "</svg>",
    "</html>",
    "```",
    "",
    "复制存成 `.html` 用浏览器打开就能看。想加点什么——比如会闪的灯、下雪动画——说一声。",
  ].join("\n");
  assert.equal(
    enforceChatWeatherGrounding(treeReply, "帮我画一个圣诞树嘛？用代码，然后给我看。"),
    treeReply,
  );
  // 行内代码里的天气词同样不触发闸门
  const inline = "这个变量叫 `下雪`，只是装饰动画。";
  assert.equal(enforceChatWeatherGrounding(inline, "改下代码"), inline);
  // 真正的自然语言天气断言仍会被移除
  assert.match(
    enforceChatWeatherGrounding("明天会下雪。","明天什么天气"),
    /查实时数据/,
  );
});

test("BriefingEvaluator：成稿说了材料外的天气 → 整批失败，不投递", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "grounding-briefing-"));
  const now = { value: T0 };
  const submitted: ProactiveProposal[] = [];
  const ev = new BriefingEvaluator({
    now: () => now.value,
    windowMsOf: () => 10 * MIN,
    path: join(dir, "briefings.json"),
    revision: () => "mem-v1",
    context: async () => ({ revision: "mem-v1", memories: [], current: {} }),
    review: async (prompt) => {
      const input = JSON.parse(prompt.split("\n").at(-1)!) as { findings: Array<{ id: string }> };
      return JSON.stringify({
        message: "成都降温了，记得加衣服。",
        usedFindingIds: input.findings.map((f) => f.id),
        usedMemoryIds: [],
        dispositions: Object.fromEntries(input.findings.map((f) => [f.id, "selected"])),
      });
    },
    submit: (p) => { submitted.push(p); return { proposal: p, verdict: "delivered", reasonChain: [] }; },
  });
  t.after(async () => { await ev.stop(); rmSync(dir, { recursive: true, force: true }); });

  ev.intakeProposal({
    proposalId: "p1", actorId: "u1", kind: "intel", title: "包裹", summary: "包裹已到站",
    directText: "包裹已到站。", tier: "social", importance: "high", dedupKey: "parcel:1",
    source: "parcel", createdAt: T0, originAt: T0, evidence: ["parcel:1"], topicId: "parcel:1",
  });
  now.value += 10 * MIN;
  await ev.flush();

  assert.equal(submitted.length, 0, "无回执成稿不得投递");
  const batches = ev.store.inspect().batches as Array<{ state: string; error?: string }>;
  assert.equal(batches[0]?.state, "failed");
  assert.match(batches[0]?.error ?? "", /ungrounded_message/);
});
