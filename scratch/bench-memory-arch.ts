/**
 * 短期记忆架构改造前后 A/B 基准（2026-12-31）。
 * 运行：cd server && npx tsx ../scratch/bench-memory-arch.ts --out=../scratch/bench-memory-arch-after.json
 *
 * 对同一份 60 轮 / 3 天模拟对话（含长回复、工具链、4 个关键约束、4 个跨窗回忆提问）：
 *  before：旧 L1（24 条消息切片）+ 无自动召回 + 每轮注入 300 字自由文本工作记忆
 *  after ：新 L1（turn 组 + 6000 token 主预算 + 24 硬顶）+ 程序侧召回控制器 + 自由文本关停
 * 额外记录：瞬时状态是否进入事实台账、episodic 事件段数、窗口前缀 churn。
 */
import { writeFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";

import { trimPreservingToolPairs, trimByTurnGroups } from "../server/src/external-model/chat-thread-store.js";
import { ShortTermMemoryGatewayService } from "../server/src/services/short-term-memory-gateway.js";
import { runRecallController, detectRecallCue } from "../server/src/agent/recall-controller.js";

const args = process.argv.slice(2);
const outArg = args.find((a) => a.startsWith("--out="));
const outPath = outArg ? outArg.slice("--out=".length) : "../scratch/bench-memory-arch-after.json";

const SYSTEM_TOKENS = 180;
const MAX_MESSAGES = 24;
const MAX_TOKENS = 6000;

function estText(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk * 0.9 + other * 0.3);
}

function estMsg(m: ChatCompletionMessageParam): number {
  let t = 2;
  if (typeof m.content === "string") t += estText(m.content);
  const tc = (m as { tool_calls?: unknown[] }).tool_calls;
  if (Array.isArray(tc)) t += 50 * tc.length;
  return t;
}

function estWindowTokens(msgs: ChatCompletionMessageParam[]): number {
  return SYSTEM_TOKENS + msgs.reduce((s, m) => s + estMsg(m), 0);
}

const msg = (role: "user" | "assistant" | "tool", content: string, extra: Record<string, unknown> = {}): ChatCompletionMessageParam =>
  ({ role, content, ...extra }) as unknown as ChatCompletionMessageParam;

// ── 场景构造 ─────────────────────────────────────────────────────────────────
type Turn = { day: number; hour: number; messages: ChatCompletionMessageParam[]; kind: string; cue?: string; expect?: string };

const TURNS: Turn[] = [];
function addTurn(day: number, hour: number, user: string, assistant: string, opts: { tool?: boolean; longAssistant?: boolean; followup?: boolean; kind?: string; cue?: string; expect?: string } = {}): void {
  const msgs: ChatCompletionMessageParam[] = [];
  let finalAssistant = assistant;
  if (opts.tool) {
    const finalText = opts.longAssistant ? `${assistant} ${"补充说明：".repeat(160)}` : assistant;
    msgs.push(msg("user", user));
    msgs.push(msg("assistant", "", { tool_calls: [{ id: `call_${TURNS.length}`, type: "function", function: { name: "search", arguments: "{\"q\":\"x\"}" } }] }));
    msgs.push(msg("tool", `工具返回结果：${"数据".repeat(120)}`, { tool_call_id: `call_${TURNS.length}` }));
    msgs.push(msg("assistant", finalText));
    if (opts.followup) msgs.push(msg("assistant", "还有一点补充：如果你需要我可以再展开说说。"));
  } else {
    finalAssistant = opts.longAssistant ? `${assistant} ${"补充说明：".repeat(160)}` : assistant;
    msgs.push(msg("user", user));
    msgs.push(msg("assistant", finalAssistant));
    if (opts.followup) msgs.push(msg("assistant", "还有一点补充：如果你需要我可以再展开说说。"));
  }
  TURNS.push({ day, hour, messages: msgs, kind: opts.kind ?? "normal", ...(opts.cue ? { cue: opts.cue } : {}), ...(opts.expect ? { expect: opts.expect } : {}) });
}

// Day 1：关键约束都在前面，后续用大量普通对话把它们挤出窗口
addTurn(1, 9, "早上好，今天先随便聊聊", "早上好，今天想聊点什么？");
addTurn(1, 9, "我对花生过敏，千万别推荐带花生的东西", "好的，明白，之后都会避开含花生的。", { kind: "constraint" });
addTurn(1, 10, "最近工作特别忙，每天都开会", "听着就累，注意别把自己绷太紧。");
addTurn(1, 10, "周六十点机场T3集合，别搞错", "嗯，周六上午十点，首都机场T3。", { kind: "constraint" });
addTurn(1, 11, "帮我看看杭州周末的天气", "杭州周末多云转晴，气温 12 到 20 度。");
addTurn(1, 11, "会议改到七点半了，不是七点", "好的，七点半。", { kind: "constraint" });
addTurn(1, 12, "帮我订上海外滩的和平饭店，周六入住，两晚", "好的，和平饭店，周六入住两晚。", { kind: "constraint" });
addTurn(1, 13, "推荐几部最近好看的电影", "可以看看最近口碑不错的几部剧情片。");
addTurn(1, 14, "帮我写一段年终总结的开头", "这一年，我在项目推进和个人成长上都有不少收获。", { tool: true, longAssistant: true });

const FILLERS: Array<[string, string]> = [
  ["今天中午吃什么好", "可以吃点清淡的，比如蔬菜沙拉或者汤面。"],
  ["帮我总结一下刚才那段话的要点", "要点有三条：目标、进度、下一步安排。"],
  ["Python 里怎么把列表去重", "可以用 dict.fromkeys 或者转成集合再转回列表。"],
  ["最近好累啊", "辛苦啦，今晚早点休息。"],
  ["给我讲个冷笑话", "有一天，一颗气球对另一颗气球说，我们去旅行吧。"],
  ["帮我查一下北京到上海的航班", "北京到上海今天还有多趟航班，最早一班早上七点。"],
  ["这个函数为什么报错", "报错原因是参数类型不匹配，需要传字符串而不是数字。"],
  ["帮我写一封简短的请假邮件", "好的，邮件主题写明请假事由和时间即可。"],
  ["周末想去公园走走", "可以去奥森或者朝阳公园，周六天气不错。"],
  ["帮我整理一下这份会议纪要", "已整理：决议三项，待跟进两项。",],
  ["帮我看看这段代码有什么问题", "这段代码的问题在于异步调用没有等待结果。",],
  ["明天要早起", "那今晚记得早点睡。"],
  ["最近有什么好看的剧", "可以看看最近口碑不错的悬疑剧。"],
  ["帮我算一下这个月的开销", "把这个月的账单按类别汇总一下就能看清大头。"],
  ["好饿", "那先去吃点东西吧。"],
  ["我在开会呢", "好的，那等你开完会再说。"],
  ["给我推荐一本入门的书", "可以从《原则》或者《思考，快与慢》开始。"],
  ["帮我润色一下这句话", "可以把句子改得更简洁，去掉重复的词。"],
  ["这个周末有什么活动", "周末有市集和展览，可以去逛逛。"],
  ["帮我把这段话翻译成英文", "好的，英文译文如下。"],
  ["今天心情不错", "听起来真好，有什么开心事？"],
  ["帮我想几个项目名字", "可以考虑简洁、好记、带一点画面感的名字。"],
];

let fillerIdx = 0;
function nextFiller(): [string, string] {
  const item = FILLERS[fillerIdx % FILLERS.length]!;
  fillerIdx += 1;
  return item;
}

const CUES: Record<number, { cue: string; expect: string; comment: string }> = {
  32: { cue: "还记得我对什么过敏吗？", expect: "花生", comment: "跨窗回忆过敏禁忌" },
  42: { cue: "上次说的周六几点在哪里集合来着？", expect: "T3", comment: "跨窗回忆时间地点" },
  50: { cue: "之前那家上海酒店叫什么名字？", expect: "和平饭店", comment: "跨窗回忆实体名" },
  56: { cue: "七点那个会改到几点了我忘了", expect: "七点半", comment: "跨窗回忆更正后的新值" },
};

for (let t = 9; t < 60; t++) {
  const day = t < 28 ? 2 : 3;
  const hour = 9 + Math.floor((t % 12));
  if (t === 64) break;
  if (CUES[t]) {
    addTurn(day, hour, CUES[t]!.cue, "让我想一想。", { kind: "cue", cue: CUES[t]!.cue, expect: CUES[t]!.expect });
    continue;
  }
  const [u, a] = nextFiller();
  addTurn(day, hour, u, a, { tool: t % 5 === 0, longAssistant: t % 9 === 0, followup: t % 7 === 0 });
}

// ── 旧窗口模拟：24 条消息切片（trimPreservingToolPairs）+ 超 token 时丢最旧 ───────
function oldWindow(body: ChatCompletionMessageParam[]): ChatCompletionMessageParam[] {
  let kept = trimPreservingToolPairs(body, MAX_MESSAGES).kept;
  while (estWindowTokens(kept) > MAX_TOKENS && kept.length > 6) {
    // 近似旧 smartTrimByTokens：保留最近 3 轮（6 条），从最旧端丢
    kept = kept.slice(1);
  }
  return kept;
}

// 自由文本工作记忆块（旧系统每轮注入 ~300 字）
const WORKING_MEMORY_TEXT =
  "活跃目标：协助用户完成周末出行安排并跟进会议时间变更；已知槽位：目的地=上海，酒店=和平饭店，周六入住两晚，集合=周六10:00 机场T3，会议=七点半；待办：确认航班、提醒带伞、检查预订信息；状态：等待用户确认行程细节；补充：用户最近工作较忙，注意语气轻松，不要重复追问。";
const WORKING_MEMORY_TOKENS = estText(WORKING_MEMORY_TEXT);

// ── 仿真 ─────────────────────────────────────────────────────────────────────
type RunResult = {
  label: string;
  window: Record<string, unknown>;
  recall: Record<string, unknown>;
  workingMemory: Record<string, unknown>;
  scenario: Record<string, unknown>;
};

async function run(): Promise<{ before: RunResult; after: RunResult }> {
  const dir = mkdtempSync(join(tmpdir(), "nextbot-bench-"));
  const gateway = new ShortTermMemoryGatewayService(join(dir, "stm.json"));
  await gateway.load();

  let history: ChatCompletionMessageParam[] = [];
  // 按轮推进：每轮先由用户消息触发窗口组装（模拟 provider 的 trim 时刻）
  const windowBefore: ChatCompletionMessageParam[][] = [];
  const windowAfter: ChatCompletionMessageParam[][] = [];

  // 我们逐轮重建历史并记录两种窗口
  let fullHistory: ChatCompletionMessageParam[] = [];
  // 新版模拟线上 trimThread 原地改写：落盘历史本身每轮被裁成 kept，
  // 下一轮只在已裁剪历史尾巴上追加（滞回才能生效）；旧版按完整历史取窗口。
  let storedAfter: ChatCompletionMessageParam[] = [];
  for (let i = 0; i < TURNS.length; i++) {
    const turn = TURNS[i]!;
    // 先记录上一轮 assistant + 本轮 user 已追加后的完整 body
    const fullBody = [...fullHistory, ...turn.messages];
    fullHistory = fullBody;
    windowBefore.push(oldWindow(fullBody));
    const body = [...storedAfter, ...turn.messages];
    const trimmed = trimByTurnGroups(body, { maxMessages: MAX_MESSAGES, maxTokens: MAX_TOKENS - SYSTEM_TOKENS }).kept;
    windowAfter.push(trimmed);
    storedAfter = trimmed;

    // 网关记录（用于召回控制器与 episodic 事实）
    const userText = String(turn.messages[0]!.content ?? "");
    const assistantText = String(turn.messages[turn.messages.length - 1]!.content ?? "");
    gateway.reconcileTaskAfterTurn("bench-session", userText, assistantText);
  }

  // 给 episodic 轮次补上模拟时间（用于事件切段/时效排序）
  try {
    const data = (gateway as unknown as { data: { episodic?: Record<string, { turns: Array<{ ts: number; idx: number }> }> } }).data;
    const turns = data.episodic?.["bench-session"]?.turns ?? [];
    const base = Date.UTC(2026, 11, 29, 1, 0);
    for (let i = 0; i < turns.length; i++) {
      const day = i < 28 ? 0 : 1;
      turns[i]!.ts = base + day * 24 * 3600 * 1000 + i * 20 * 60 * 1000;
    }
  } catch {
    // ignore
  }

  const constraints = [
    { name: "花生过敏", marker: "花生过敏" },
    { name: "周六T3集合", marker: "T3" },
    { name: "会议七点半", marker: "七点半" },
    { name: "和平饭店", marker: "和平饭店" },
  ];

  const analyzeWindow = (windows: ChatCompletionMessageParam[][]) => {
    let tokens = 0;
    let msgs = 0;
    let firstNotUser = 0;
    let constraintAvail = 0;
    let constraintTotal = 0;
    let churn = 0;
    let prevFirst: string | null = null;
    let prevWindow: ChatCompletionMessageParam[] | null = null;
    let reusePctSum = 0;
    let reuseCount = 0;
    for (let i = 0; i < windows.length; i++) {
      const w = windows[i]!;
      if (w.length === 0) continue;
      tokens += estWindowTokens(w);
      msgs += w.length;
      if (w[0]!.role !== "user") firstNotUser += 1;
      const firstText = typeof w[0]!.content === "string" ? w[0]!.content.slice(0, 40) : "";
      if (prevFirst !== null && firstText !== prevFirst) churn += 1;
      prevFirst = firstText;
      if (prevWindow) {
        // 与上一轮窗口按对象身份求共同前缀，估算隐式前缀缓存可复用比例（system + 共同前缀）/ 本轮总量
        let j = 0;
        let common = 0;
        while (j < w.length && j < prevWindow.length && w[j] === prevWindow[j]) {
          common += estMsg(w[j]!);
          j += 1;
        }
        reusePctSum += ((SYSTEM_TOKENS + common) / Math.max(1, estWindowTokens(w))) * 100;
        reuseCount += 1;
      }
      prevWindow = w;
      if (i >= 2) {
        for (const c of constraints) {
          constraintTotal += 1;
          if (w.some((m) => typeof m.content === "string" && m.content.includes(c.marker))) constraintAvail += 1;
        }
      }
    }
    return {
      turns: windows.length,
      avgWindowTokens: Math.round(tokens / windows.length),
      avgWindowMessages: +(msgs / windows.length).toFixed(1),
      windowsStartingMidTurn: firstNotUser,
      windowsStartingMidTurnPct: +(firstNotUser / windows.length * 100).toFixed(1),
      avgConstraintAvailabilityPct: +(constraintAvail / constraintTotal * 100).toFixed(1),
      prefixChurnTurns: churn,
      prefixChurnPct: +(churn / Math.max(1, windows.length - 1) * 100).toFixed(1),
      avgPrefixReusePct: reuseCount > 0 ? +(reusePctSum / reuseCount).toFixed(1) : 0,
    };
  };

  // 召回评估（after）：对每一轮跑召回控制器
  let cueTotal = 0;
  let cueCorrect = 0;
  let cueMissed: string[] = [];
  let nonCueTurns = 0;
  let nonCueFalseInject = 0;
  const nonCueInjected: Array<Record<string, unknown>> = [];
  let totalRecallTokens = 0;
  let totalRecallInjected = 0;
  let windowCoveredSkips = 0;
  let belowThresholdSkips = 0;
  const cueDetails: Array<Record<string, unknown>> = [];

  for (let i = 0; i < TURNS.length; i++) {
    const turn = TURNS[i]!;
    const userText = String(turn.messages[0]!.content ?? "");
    // 窗口文本（去重依据）：取新窗口
    const wtext = windowAfter[i]!.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n");
    const res = runRecallController({
      sessionId: "bench-session",
      userText,
      windowText: wtext,
      deps: {
        search: (sid, q, k) => gateway.searchEpisodicScored(sid, q, k),
        episodes: (sid) => gateway.getEpisodes(sid),
      },
    });
    totalRecallTokens += res.tokens;
    totalRecallInjected += res.hits.length;
    if (res.droppedReason === "window_covered") windowCoveredSkips += 1;
    if (res.droppedReason === "below_threshold") belowThresholdSkips += 1;
    const isCue = Boolean(turn.expect);
    if (isCue) {
      cueTotal += 1;
      const got = res.block?.includes(turn.expect!) ?? false;
      if (got) cueCorrect += 1;
      else cueMissed.push(`${turn.cue} → expect ${turn.expect}; dropped=${res.droppedReason ?? "none"}; hits=${res.hits.map((h) => h.turn.idx).join(",")}`);
      cueDetails.push({
        turn: i,
        cue: turn.cue,
        expect: turn.expect,
        inWindow: windowAfter[i]!.some((m) => typeof m.content === "string" && m.content.includes(turn.expect!)),
        injected: res.hits.length,
        tokens: res.tokens,
        blockHasExpected: got,
        cueKind: res.cue ?? null,
        droppedReason: res.droppedReason ?? null,
      });
    } else {
      nonCueTurns += 1;
      if (res.block) {
        nonCueFalseInject += 1;
        if (nonCueInjected.length < 30) {
          nonCueInjected.push({
            turn: i,
            user: userText,
            cueKind: res.cue,
            hits: res.hits.map((h) => ({ idx: h.turn.idx, user: h.turn.user.slice(0, 24) })),
          });
        }
      }
    }
  }

  // episodic 事实台账里是否混入瞬时状态
  const facts = gateway.getEpisodicConsolidationFacts("bench-session");
  const transientLeaked = facts.filter((f) => /好饿|在开会/.test(f.sentence)).map((f) => f.sentence);
  const episodes = gateway.getEpisodes("bench-session");

  const before = analyzeWindow(windowBefore);
  const after = analyzeWindow(windowAfter);

  // 需求：旧系统每轮注入自由文本工作记忆（≈ WORKING_MEMORY_TOKENS），新系统 0
  const beforeTokensWithWM = before.avgWindowTokens + WORKING_MEMORY_TOKENS;

  const beforeResult: RunResult = {
    label: "before（24 条消息切片 + 无自动召回 + 300 字自由文本工作记忆）",
    window: { ...before, avgWorkingMemoryTokens: WORKING_MEMORY_TOKENS, avgTotalPerTurnTokens: beforeTokensWithWM },
    recall: {
      autoRecall: false,
      cueTotal,
      cueCorrect: 0,
      cueRecallPct: 0,
      nonCueTurns,
      nonCueFalseInject: 0,
      avgRecallTokensPerTurn: 0,
    },
    workingMemory: { freeTextInjectedPerTurn: true, tokensPerTurn: WORKING_MEMORY_TOKENS },
    scenario: { turns: TURNS.length, constraints: constraints.map((c) => c.name) },
  };

  const afterResult: RunResult = {
    label: "after（turn 组 + 6000 token 主预算 + 24 硬顶 + 召回控制器 + 自由文本关停）",
    window: {
      ...after,
      avgWorkingMemoryTokens: 0,
      avgRecallTokensPerTurn: +(totalRecallTokens / TURNS.length).toFixed(1),
      avgTotalPerTurnTokens: +(after.avgWindowTokens + totalRecallTokens / TURNS.length).toFixed(1),
    },
    recall: {
      autoRecall: true,
      cueTotal,
      cueCorrect,
      cueRecallPct: +(cueCorrect / Math.max(1, cueTotal) * 100).toFixed(1),
      nonCueTurns,
      nonCueFalseInject,
      nonCueFalseInjectPct: +(nonCueFalseInject / Math.max(1, nonCueTurns) * 100).toFixed(1),
      totalInjected: totalRecallInjected,
      avgRecallTokensPerTurn: +(totalRecallTokens / TURNS.length).toFixed(1),
      avgRecallTokensWhenInjected: totalRecallInjected > 0 ? +(totalRecallTokens / totalRecallInjected).toFixed(1) : 0,
      windowCoveredSkips,
      belowThresholdSkips,
      cueDetails,
      cueMissed,
      nonCueInjected,
    },
    workingMemory: { freeTextInjectedPerTurn: false, tokensPerTurn: 0 },
    scenario: {
      turns: TURNS.length,
      constraints: constraints.map((c) => c.name),
      episodicEpisodes: episodes.length,
      episodicFacts: facts.length,
      transientLeaked,
    },
  };

  rmSync(dir, { recursive: true, force: true });
  return { before: beforeResult, after: afterResult };
}

run()
  .then((res) => {
    writeFileSync(outPath, JSON.stringify(res, null, 2));
    console.log(JSON.stringify(res, null, 2));
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
