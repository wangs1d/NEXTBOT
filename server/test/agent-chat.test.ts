// 通道 B · 主动闲聊（AgentChatService）：
// 统一上下文 → 对话同构提示词（含五档口径）→ 模型先冒念头再决定说不说 → 统一管道提交。
// 锁住：解析 / 提示词 / 正常提交 / 无旁路判定规则（时段·空闲·未回复·每日额度全不在服务里）/
//       评估节流随五档 / force / 回执闸。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  AgentChatService,
  buildAgentChatPrompt,
  parseAgentChatOutput,
  type AgentChatContext,
} from "../src/proactivity/agent-chat.js";
import { chatGuideOf, policyOf } from "../src/proactivity/frequency-policy.js";
import type { ProactiveProposal } from "../src/proactivity/pipeline-types.js";
import type { FrequencyTier } from "../src/proactivity/touchpoint-planner.js";

const T0 = new Date(2026, 11, 22, 15, 0, 0).getTime(); // 本地 15:00
const NORMAL_GAP = policyOf("normal").mergeWindowMs;

function ctx(over: Partial<AgentChatContext> = {}): AgentChatContext {
  const tier = over.frequencyTier ?? "normal";
  return {
    lines: [
      "【现在】2026-12-22 周二 15:00（下午）",
      "【他此刻状态】在线：active；屏幕：写代码",
      "【距上次对话】2 小时 5 分钟前",
      "【最近对话（他已经知道，不要重复）】",
      "- 我明天有个面试",
    ],
    persona: "你是 king，一个嘴碎但靠谱的私人助理。",
    memories: ["他在准备面试"],
    spokenToday: [],
    contextVersion: "v1",
    evidence: [
      { id: "ctx:shared.recentTurns[0]", kind: "context", text: "我明天有个面试" },
      { id: "ctx:shared.openLoops[0]", kind: "context", text: "还没聊到：下午面试" },
    ],
    frequencyTier: tier,
    frequencyLabel: policyOf(tier).label,
    frequencyGuide: chatGuideOf(tier),
    ...over,
  };
}

function makeService(opts: {
  now: () => number;
  context?: AgentChatContext | null;
  llm?: string | (() => Promise<string>);
  evalGapMsOf?: (actorId: string) => number;
  submitted?: ProactiveProposal[];
  statePath?: string;
  enabled?: () => boolean;
}) {
  const submitted = opts.submitted ?? [];
  const llm = opts.llm;
  const svc = new AgentChatService({
    actors: () => ["u1"],
    context: () => (opts.context === undefined ? ctx() : opts.context),
    llmComplete: async () =>
      typeof llm === "function"
        ? llm()
        : (llm ??
          '{"thought":"想问问面试","speak":true,"messages":["面试准备得怎么样","不用回我，就是问问"]}'),
    submitProposal: (p) => {
      submitted.push(p);
      return { verdict: "delivered" };
    },
    ...(opts.evalGapMsOf ? { evalGapMsOf: opts.evalGapMsOf } : {}),
    nowFn: opts.now,
    ...(opts.statePath ? { statePath: opts.statePath } : {}),
    enabled: opts.enabled ?? (() => true),
  });
  return { svc, submitted };
}

test("解析：JSON 气泡清洗/限条/兜底与沉默", () => {
  const a = parseAgentChatOutput('```json\n{"thought":"他刚回来","speak":true,"messages":[" 回来啦 ","","算了"]}\n```');
  assert.equal(a.thought, "他刚回来");
  assert.deepEqual(a.messages, ["回来啦"]);

  const b = parseAgentChatOutput('{"speak":false,"messages":["不该出现"]}');
  assert.deepEqual(b.messages, []);

  const c = parseAgentChatOutput("在忙吗，我刚看到你开工了");
  assert.deepEqual(c.messages, ["在忙吗，我刚看到你开工了"]);

  const d = parseAgentChatOutput("NOP");
  assert.deepEqual(d.messages, []);

  const long = parseAgentChatOutput(
    JSON.stringify({ speak: true, messages: ["一".repeat(100), "二", "三", "四"] }),
  );
  assert.equal(long.messages.length, 3, "最多 3 条");
  assert.ok(long.messages[0]!.length <= 60, "单条限长");
});

test("提示词：人格/记忆/统一上下文/今天说过的话/五档口径都在，且要求 JSON 与闲聊口径", () => {
  const prompt = buildAgentChatPrompt(
    new Date(T0),
    ctx({ spokenToday: ["10:20 早上的会别忘了"], frequencyTier: "quiet" }),
  );
  for (const needle of [
    "【你是谁（人格正文，说话按这个来）】",
    "你是 king",
    "【长期记忆里跟此刻有关的",
    "他在准备面试",
    "【你此刻能感知到的】",
    "【距上次对话】2 小时 5 分钟前",
    "【今天你已经主动说过的话",
    "10:20 早上的会别忘了",
    "【用户的主动频率偏好】「安静」",
    "默认别开口",
    '"speak":true',
    '"speak":false',
    "不是必须有事才能开口",
  ]) {
    assert.ok(prompt.includes(needle), `提示词缺：${needle}`);
  }
  const clingy = buildAgentChatPrompt(new Date(T0), ctx({ frequencyTier: "clingy" }));
  assert.ok(clingy.includes("【用户的主动频率偏好】「黏人」"));
  assert.ok(clingy.includes("想聊就聊"), "黏人档口径应写进提示词");
});

test("正常路径：模型产出闲聊 → 提交统一管道（agent_chat/social/低重要度/可回复）", async () => {
  const submitted: ProactiveProposal[] = [];
  const { svc } = makeService({ now: () => T0, submitted });
  const res = await svc.check();
  assert.equal(res.reason, "sent");
  assert.equal(res.verdict, "delivered");
  assert.equal(submitted.length, 1);
  const p = submitted[0]!;
  assert.equal(p.kind, "agent_chat");
  assert.equal(p.tier, "social");
  assert.equal(p.importance, "low");
  assert.equal(p.directText, "面试准备得怎么样\n不用回我，就是问问");
  assert.equal(p.suppressDefaultActions, true);
  assert.equal(p.dedupKey, `agent_chat:u1:${Math.floor(T0 / NORMAL_GAP)}`);
  assert.ok(p.evidence.includes("agent_chat"));
  assert.ok(p.evidence.includes("ctx=v1"));
  assert.ok(p.evidence.includes("tier=normal"));
});

test("无旁路判定规则：深夜/离线观测/没聊过/刚聊过都照样交给模型判断，服务不做时段与空闲硬闸", async () => {
  // 深夜 23:30：服务不再有时段闸（何时投出去由管道排槽/五档控制）
  const late = new Date(2026, 11, 22, 23, 30, 0).getTime();
  let s = makeService({ now: () => late });
  assert.equal((await s.svc.check()).reason, "sent");

  // 上下文里显示离线/还没聊过：是否开口交给模型（上下文里有这份信息）
  const offlineCtx = ctx({
    lines: ["【现在】2026-12-22 周二 15:00（下午）", "【他此刻状态】在线：offline", "【距上次对话】还没聊过"],
  });
  s = makeService({ now: () => T0, context: offlineCtx });
  assert.equal((await s.svc.check()).reason, "sent");

  // 连发不限本地额度：每过评估间隔再评估，模型说想聊就照常提交（额度/冷却由统一五档在管道侧管）
  let now = T0;
  const submitted: ProactiveProposal[] = [];
  const s2 = makeService({ now: () => now, submitted });
  for (let i = 0; i < 6; i++) {
    assert.equal((await s2.svc.check()).reason, "sent", `第 ${i + 1} 次评估应照常提交`);
    now += NORMAL_GAP + 1;
  }
  assert.equal(submitted.length, 6);
  assert.equal(new Set(submitted.map((p) => p.dedupKey)).size, 6, "每一轮评估的推送去重键都不同");
});

test("评估节流随五档：间隔 = 该档位的合并窗口（安静 2h / 沉稳 1h / 标准 30min / 主动 15min / 黏人 10min）", async () => {
  for (const tier of ["quiet", "reserved", "normal", "chatty", "clingy"] as FrequencyTier[]) {
    const gap = policyOf(tier).mergeWindowMs;
    let now = T0;
    let calls = 0;
    const svc = new AgentChatService({
      actors: () => ["u1"],
      context: () => ctx({ frequencyTier: tier }),
      llmComplete: async () => {
        calls += 1;
        return '{"thought":"没什么想说的","speak":false,"messages":[]}';
      },
      submitProposal: () => ({ verdict: "delivered" }),
      evalGapMsOf: () => gap,
      nowFn: () => now,
      enabled: () => true,
    });
    assert.equal((await svc.check()).reason, "nop");
    assert.equal(calls, 1);
    now = T0 + gap - 1;
    assert.equal((await svc.check()).reason, "eval_cooldown", `${tier} 档未到窗口不该再评估`);
    assert.equal(calls, 1);
    now = T0 + gap;
    assert.equal((await svc.check()).reason, "nop", `${tier} 档到窗口应再评估`);
    assert.equal(calls, 2);
  }
});

test("评估节流：缺省按标准档 30min；force 可跳过；上次评估时间落盘重启仍生效", async () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-chat-"));
  try {
    let now = T0;
    const statePath = join(dir, "agent-chat.json");
    const s1 = makeService({ now: () => now, statePath });
    assert.equal((await s1.svc.check()).reason, "sent");
    now = T0 + 10 * 60_000;
    assert.equal((await s1.svc.check()).reason, "eval_cooldown");
    assert.equal((await s1.svc.check({ force: true })).reason, "sent", "force 跳过节流");

    // 重启后从文件恢复 lastEvalAt：仍受同一节流约束
    const s2 = makeService({ now: () => now, statePath });
    assert.equal((await s2.svc.check()).reason, "eval_cooldown");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("开关：disabled 时完全不评估", async () => {
  let calls = 0;
  const svc = new AgentChatService({
    actors: () => ["u1"],
    context: () => ctx(),
    llmComplete: async () => {
      calls += 1;
      return '{"speak":true,"messages":["在干嘛"]}';
    },
    submitProposal: () => ({ verdict: "delivered" }),
    nowFn: () => T0,
    enabled: () => false,
  });
  assert.equal((await svc.check()).reason, "disabled");
  assert.equal(calls, 0);
});

test("回执闸：编造上下文里没有的日期/数字 → 静默不提交", async () => {
  const submitted: ProactiveProposal[] = [];
  const s = makeService({
    now: () => T0,
    submitted,
    llm: '{"speak":true,"messages":["3月15日那笔 520 块钱交了吗"]}',
  });
  const res = await s.svc.check();
  assert.equal(res.reason, "ungrounded");
  assert.equal(submitted.length, 0);
});