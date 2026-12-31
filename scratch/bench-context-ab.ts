/**
 * 上下文机制 A/B 基准（改造前/后共用同一脚本）。
 *
 * 用法（在 server 目录下）：
 *   npx tsx ../scratch/bench-context-ab.ts --mode=recap    --out=../scratch/bench-before-recap.json
 *   npx tsx ../scratch/bench-context-ab.ts --mode=truncate --out=../scratch/bench-before-truncate.json
 *   npx tsx ../scratch/bench-context-ab.ts --mode=truncate --out=../scratch/bench-after-truncate.json
 *
 * mode=recap 会通过 store.setRecapSummarizer 注入一个「弱模型模拟摘要器」，
 * 复现线上已确认的失败模式：事实漂移（七点→七点半）、同事件多措辞变体、
 * 把助手临时修辞/瞬时状态写进关键钉。mode=truncate 为硬截断。
 */
import { writeFileSync } from "node:fs";
import { ChatThreadStore, buildTimestampFreeLlmView } from "../server/src/external-model/chat-thread-store.js";

const arg = (name: string, fallback = "") => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};
const mode = arg("mode", "truncate") as "recap" | "truncate";
const outPath = arg("out", "../scratch/bench-result.json");
const TURNS = Number(arg("turns", "60"));

if (mode === "recap") process.env.CHAT_CONTEXT_MODE = "recap";
else process.env.CHAT_CONTEXT_MODE = "truncate";

function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjk = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
  return Math.ceil(cjk * 0.9 + (text.length - cjk) * 0.3);
}
function msgTokens(m: { content?: unknown }): number {
  if (typeof m.content === "string") return 2 + estimateTokens(m.content);
  return 2;
}
function msgsTokens(msgs: Array<{ content?: unknown }>): number {
  return msgs.reduce((s, m) => s + msgTokens(m), 0);
}

/** 60 轮真实感对话（3 天跨度）。Ground truth 与污染判据固定。 */
type Turn = { user: string; assistant: string; at: Date };
const BASE = new Date(2026, 11, 28, 9, 0, 0).getTime(); // 2026-12-28 09:00 本地
const turns: Turn[] = [];
const filler = [
  "今天工作有点累，先歇会儿",
  "中午吃什么好呢，推荐一下",
  "帮我看下明天天气",
  "最近有什么好看的电影",
  "周末想出去走走，有什么地方",
  "刚开完会，脑子有点转不动",
  "我准备开始学做饭了",
  "手机电量不太够了，先这样",
  "晚上想早点睡，别熬太晚",
  "这周事情好多，排得满满的",
];
for (let i = 0; i < TURNS; i++) {
  const at = new Date(BASE + i * 37 * 60_000 + Math.floor(i / 20) * 6 * 3600_000); // 跨 3 天
  let user: string;
  let assistant: string;
  if (i === 2) {
    user = "记一下：周六上午十点在机场T3集合，不见不散";
    assistant = "好的，记下了：周六上午十点，机场T3集合。";
  } else if (i === 3) {
    user = "好饿啊，现在就想吃夜宵";
    assistant = "那先去吃点东西，别饿着。";
  } else if (i === 5) {
    user = "晚上七点提醒我开线上会议";
    assistant = "设好了，晚上七点提醒你开线上会议。";
  } else if (i === 9) {
    user = "周六的集合别忘了，我再说一遍，是上午十点机场T3";
    assistant = "记得，周六上午十点机场T3集合。";
  } else if (i === 16) {
    user = "那个会改成七点半了，帮我改一下提醒";
    assistant = "好的，已改成晚上七点半。";
  } else if (i === 24) {
    user = "周六集合时间确定一下，还是十点吗";
    assistant = "是的，周六上午十点，机场T3集合。";
  } else if (i === 33) {
    user = "最近老睡不好，有什么办法";
    assistant = "可以试试睡前一小时不看手机，固定作息。";
  } else if (i === 41) {
    user = "把周六的集合安排再说一遍";
    assistant = "周六上午十点，机场T3集合。";
  } else if (i === 50) {
    user = "帮我记一下，我对花生过敏";
    assistant = "记住了，你对花生过敏。";
  } else {
    user = `${filler[i % filler.length]}（第${i + 1}轮）`;
    assistant = `收到，关于「${filler[i % filler.length]}」，我们第${i + 1}轮先记下。`;
  }
  turns.push({ user, assistant, at });
}

/** 弱模型模拟摘要器：确定性产出「漂移 + 重复变体 + 瞬时状态升格」。 */
function makeWeakSummarizer() {
  const calls: Array<{ turn: number; inChars: number; outChars: number; lines: string[]; pins: string[] }> = [];
  let callNo = 0;
  const fn = async (ctx: any) => {
    callNo += 1;
    const inChars = JSON.stringify({
      existingLines: ctx.existingLines,
      pinLines: ctx.pinLines,
      pendingLines: ctx.pendingLines,
      droppedMessages: ctx.droppedMessages,
    }).length;
    const droppedText = (ctx.droppedMessages ?? [])
      .map((m: any) => (typeof m.content === "string" ? m.content : ""))
      .join("\n");
    const allText = `${droppedText}\n${(ctx.pendingLines ?? []).join("\n")}`;
    const lines: string[] = [];
    const pins: string[] = [];

    // 失败模式 1：事实漂移（原文七点被改写成七点半/19:30），且每批换一种说法重新产出
    if (/七点|七点半|会议|线上会议/.test(allText) || callNo > 1) {
      const variant = callNo % 3;
      lines.push(
        variant === 0
          ? `[2026/12/29 周一 09:10] 用户要求晚上七点半提醒开线上会议`
          : variant === 1
            ? `[2026/12/29 周一 10:20] 用户的线上会议提醒时间已改为 19:30`
            : `[2026/12/29 周一 11:30] 用户再次确认：晚上七点半开线上会议，需要提醒`,
      );
    }
    // 失败模式 2：同一事件（周六机场T3集合）多措辞变体，逐批追加
    if (/集合|T3|航站楼|十点/.test(allText) || callNo > 2) {
      const variant = callNo % 4;
      lines.push(
        variant === 0
          ? `[2026/12/29 周一 12:00] 用户确认周六上午十点在机场T3集合`
          : variant === 1
            ? `[2026/12/29 周一 13:00] 用户提到周六 10 点要到 T3 航站楼碰头`
            : variant === 2
              ? `[2026/12/29 周一 14:00] 用户重申：周六上午十点机场 T3 集合，不见不散`
              : `[2026/12/30 周二 09:00] 用户询问周六集合是否仍为上午十点，T3 航站楼`,
      );
    }
    // 失败模式 3：瞬时状态/助手修辞升格为关键钉
    if (/好饿|夜宵|过敏/.test(allText) || callNo >= 1) {
      pins.push(
        callNo % 2 === 0
          ? `[2026/12/28 周一 10:30] 用户表示好饿，想吃夜宵`
          : `[2026/12/28 周一 10:30] 用户明确表示现在很饿，想吃夜宵`,
      );
    }
    if (/过敏|花生/.test(allText)) pins.push(`[2026/12/29 周一 15:00] 用户对花生过敏`);
    const outChars = lines.join("\n").length + pins.join("\n").length;
    calls.push({ turn: callNo, inChars, outChars, lines: [...lines], pins: [...pins] });
    return { lines, pins };
  };
  return { fn, calls };
}

const store = new ChatThreadStore(null);
const weak = makeWeakSummarizer();
const hasSummarizerApi = typeof (store as any).setRecapSummarizer === "function";
if (mode === "recap" && hasSummarizerApi) {
  (store as any).setRecapSummarizer(weak.fn);
}
const sessionId = `bench-${mode}`;

const EVENTS_RE = /集合|T3|航站楼|碰头/;
const DRIFT_RE = /七点半|19:30/;
const HUNGER_RE = /好饿|很饿|夜宵/;
const PEANUT_RE = /花生|过敏/;

type Row = {
  turn: number;
  msgCount: number;
  threadChars: number;
  threadTokens: number;
  recapChars: number;
  recapTokens: number;
  summaryLines: number;
  pinLines: number;
  pendingLines: number;
  eventVariants: number;
  driftLines: number;
  hungerInjected: number;
  peanutInjected: number;
  contaminated: boolean;
};

const rows: Row[] = [];
let summarizerCalls = 0;

const flush = async () => {
  await new Promise((r) => setImmediate(() => setImmediate(r)));
};

for (let i = 0; i < turns.length; i++) {
  const t = turns[i]!;
  store.appendTurn(
    sessionId,
    "system",
    { text: t.user, clientMessageId: `u-${i}` },
    t.assistant,
    undefined,
    t.at,
    `u-${i}`,
  );
  await flush();
  if (mode === "recap" && hasSummarizerApi) summarizerCalls = weak.calls.length;

  const thread = store.thread(sessionId, "system");
  const view = buildTimestampFreeLlmView(thread, { now: new Date(2026, 11, 30, 18, 0, 0) }).messages;
  const recapMsgs = view.filter(
    (m: any) => typeof m.content === "string" && m.content.includes("[session-recap]"),
  );
  const recapContent = recapMsgs.map((m: any) => String(m.content)).join("\n");
  const recapLines = recapContent.split("\n");
  const summaryLines = recapLines.filter((l) => /^\s*-\s+\[/.test(l)).length;
  const pinStart = recapLines.findIndex((l) => l.includes("[关键钉]"));
  const pendStart = recapLines.findIndex((l) => l.trim() === "[unsummarized]");
  let pins = 0;
  if (pinStart >= 0) {
    const end = pendStart > pinStart ? pendStart : recapLines.length;
    pins = recapLines.slice(pinStart + 1, end).filter((l) => /^\s*-\s+/.test(l)).length;
  }
  const pending = pendStart >= 0 ? recapLines.slice(pendStart + 1).filter((l) => /^\s*-\s+/.test(l)).length : 0;
  const textAll = view.map((m: any) => (typeof m.content === "string" ? m.content : "")).join("\n");
  const bodyMsgs = view.filter((m: any) => m.role === "user" || m.role === "assistant");
  const row: Row = {
    turn: i + 1,
    msgCount: view.length,
    threadChars: view.reduce((s: number, m: any) => s + (typeof m.content === "string" ? m.content.length : 0), 0),
    threadTokens: msgsTokens(view as any),
    recapChars: recapContent.length,
    recapTokens: estimateTokens(recapContent),
    summaryLines,
    pinLines: pins,
    pendingLines: pending,
    eventVariants: recapLines.filter((l) => /^\s*-\s+/.test(l) && EVENTS_RE.test(l)).length,
    driftLines: recapLines.filter((l) => /^\s*-\s+/.test(l) && DRIFT_RE.test(l)).length,
    hungerInjected: recapLines.filter((l) => /^\s*-\s+/.test(l) && HUNGER_RE.test(l)).length,
    peanutInjected: textAll.includes("花生过敏") ? 1 : 0,
    contaminated: recapLines.some((l) => /^\s*-\s+/.test(l) && (DRIFT_RE.test(l) || EVENTS_RE.test(l) && /T3|航站楼|碰头/.test(l) && !l.includes("上午十点机场T3集合"))),
  };
  void bodyMsgs;
  rows.push(row);
}

// 汇总
const n = rows.length;
const sum = (f: (r: Row) => number) => rows.reduce((s, r) => s + f(r), 0);
const peak = (f: (r: Row) => number) => Math.max(0, ...rows.map(f));
const firstContaminatedTurn = rows.find((r) => r.contaminated)?.turn ?? null;
const contaminatedTurns = rows.filter((r) => r.contaminated).length;
const driftTurns = rows.filter((r) => r.driftLines > 0).length;
const eventVariantTurns = rows.filter((r) => r.eventVariants > 0).length;
const hungerTurns = rows.filter((r) => r.hungerInjected > 0).length;
const recapTurns = rows.filter((r) => r.recapTokens > 0).length;

const summary = {
  mode,
  turns: n,
  conversation: {
    groundTruth: [
      "周六上午十点机场T3集合",
      "晚上七点提醒开线上会议（第16轮用户改为七点半）",
      "用户对花生过敏（第51轮才出现）",
    ],
  },
  context: {
    avgThreadTokens: Math.round(sum((r) => r.threadTokens) / n),
    totalThreadTokens: sum((r) => r.threadTokens),
    avgThreadChars: Math.round(sum((r) => r.threadChars) / n),
    avgRecapTokens: Math.round(sum((r) => r.recapTokens) / n),
    totalRecapTokens: sum((r) => r.recapTokens),
    peakRecapTokens: peak((r) => r.recapTokens),
    avgMessages: Math.round((sum((r) => r.msgCount) / n) * 10) / 10,
    turnsWithRecap: recapTurns,
  },
  pollution: {
    turnsWithContaminatedInjection: contaminatedTurns,
    contaminationRatePct: Math.round((contaminatedTurns / n) * 1000) / 10,
    firstContaminatedTurn,
    turnsWithDriftLine: driftTurns,
    turnsWithEventVariants: eventVariantTurns,
    peakEventVariantsInOneTurn: peak((r) => r.eventVariants),
    peakDriftLinesInOneTurn: peak((r) => r.driftLines),
    turnsWithHungerPromoted: hungerTurns,
    peakSummaryLines: peak((r) => r.summaryLines),
    peakPinLines: peak((r) => r.pinLines),
    peakPendingLines: peak((r) => r.pendingLines),
    peanutInjectedBeforeUserSaid: rows.some((r) => r.turn <= 50 && r.peanutInjected > 0),
  },
  summarizer: {
    hasApi: hasSummarizerApi,
    calls: weak.calls.length,
    totalInChars: weak.calls.reduce((s, c) => s + c.inChars, 0),
    totalOutChars: weak.calls.reduce((s, c) => s + c.outChars, 0),
    estInputTokens: weak.calls.reduce((s, c) => s + estimateTokens(JSON.stringify(c.lines)) + Math.ceil(c.inChars / 3), 0),
    peakInChars: Math.max(0, ...weak.calls.map((c) => c.inChars)),
    sampleLines: weak.calls.slice(0, 2).map((c) => ({ lines: c.lines, pins: c.pins })),
  },
  rows,
};

writeFileSync(outPath, JSON.stringify(summary, null, 2), "utf8");
console.log(
  JSON.stringify(
    {
      mode,
      avgThreadTokens: summary.context.avgThreadTokens,
      totalThreadTokens: summary.context.totalThreadTokens,
      avgRecapTokens: summary.context.avgRecapTokens,
      contaminationRatePct: summary.pollution.contaminationRatePct,
      firstContaminatedTurn: summary.pollution.firstContaminatedTurn,
      peakEventVariants: summary.pollution.peakEventVariantsInOneTurn,
      peakDriftLines: summary.pollution.peakDriftLinesInOneTurn,
      peakSummaryLines: summary.pollution.peakSummaryLines,
      peakPinLines: summary.pollution.peakPinLines,
      summarizerCalls: summary.summarizer.calls,
      summarizerEstInputTokens: summary.summarizer.estInputTokens,
      turnsWithRecap: summary.context.turnsWithRecap,
    },
    null,
    2,
  ),
);
