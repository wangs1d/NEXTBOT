import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = "E:/ws-project/NextBot/scratch/subagent-bench";
const beforePrefix = process.env.BEFORE_PREFIX || "probe-recall-dispatch";
const afterPrefix = process.env.AFTER_PREFIX || "probe-round3-final-v2";
const outFile = process.env.COMPARE_OUT || "round3-compare.json";

function readNdjson(path) {
  return readFileSync(path, "utf8").split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}
function eventMs(turn, type) {
  return turn.events.find((e) => e.type === type)?.ms ?? null;
}
function pct(before, after) {
  if (!before) return null;
  return Number(((before - after) / before * 100).toFixed(1));
}

function load(prefix) {
  const turns = JSON.parse(readFileSync(join(root, `${prefix}.json`), "utf8"));
  const audit = readNdjson(join(root, `${prefix}.audit.ndjson`));
  const undici = readNdjson(join(root, `${prefix}.undici.ndjson`));
  return turns.map((turn, index) => {
    const nextT0 = turns[index + 1]?.t0 ?? Number.POSITIVE_INFINITY;
    const calls = audit.filter((a) => {
      const ts = Date.parse(a.t);
      return ts >= turn.t0 && ts < nextT0 && ["main_chat_tools", "task_plane_plan"].includes(a.stage);
    });
    const web = undici.filter((a) => a.t0 >= turn.t0 && a.t0 < nextT0 && a.url?.includes("api.anysearch.com"));
    const prompt = calls.reduce((s, a) => s + (a.apiPromptTokens || 0), 0);
    const hit = calls.reduce((s, a) => s + (a.promptCacheHitTokens || 0), 0);
    const miss = calls.reduce((s, a) => s + (a.promptCacheMissTokens || 0), 0);
    const completion = calls.reduce((s, a) => s + (a.apiCompletionTokens || 0), 0);
    const tools = turn.events.filter((e) => e.type === "tool.call").map((e) => e.toolName || "unknown");
    return {
      label: turn.label,
      doneMs: eventMs(turn, "chat.assistant_done"),
      firstSpeechMs: eventMs(turn, "first_speech"),
      mainLlmCalls: calls.filter((a) => a.stage === "main_chat_tools").length,
      plannerCalls: calls.filter((a) => a.stage === "task_plane_plan").length,
      promptTokens: prompt,
      cacheHitTokens: hit,
      cacheMissTokens: miss,
      cacheHitRate: prompt ? Number((hit / prompt * 100).toFixed(1)) : null,
      completionTokens: completion,
      toolCalls: tools,
      webRequests: web.filter((a) => a.ev === "done" || a.ev === "error").length,
      webErrors: web.filter((a) => a.ev === "error").length,
      finalText: turn.finalText,
    };
  });
}

const before = load(beforePrefix);
const after = load(afterPrefix);
const rows = before.map((b, i) => {
  const a = after[i];
  return {
    label: b.label,
    before: b,
    after: a,
    delta: {
      doneMs: a.doneMs - b.doneMs,
      doneReductionPct: pct(b.doneMs, a.doneMs),
      firstSpeechMs: a.firstSpeechMs - b.firstSpeechMs,
      llmCalls: (a.mainLlmCalls + a.plannerCalls) - (b.mainLlmCalls + b.plannerCalls),
      toolCalls: a.toolCalls.length - b.toolCalls.length,
      promptTokens: a.promptTokens - b.promptTokens,
      cacheMissTokens: a.cacheMissTokens - b.cacheMissTokens,
      completionTokens: a.completionTokens - b.completionTokens,
    },
  };
});
function totals(rows, key) {
  const sum = (side, field) => rows.reduce((s, r) => s + (r[side][field] || 0), 0);
  const prompt = sum(key, "promptTokens");
  const hit = sum(key, "cacheHitTokens");
  return {
    doneMs: sum(key, "doneMs"),
    firstSpeechMs: sum(key, "firstSpeechMs"),
    mainLlmCalls: sum(key, "mainLlmCalls"),
    plannerCalls: sum(key, "plannerCalls"),
    toolCalls: rows.reduce((s, r) => s + r[key].toolCalls.length, 0),
    promptTokens: prompt,
    cacheHitTokens: hit,
    cacheMissTokens: sum(key, "cacheMissTokens"),
    cacheHitRate: prompt ? Number((hit / prompt * 100).toFixed(1)) : null,
    completionTokens: sum(key, "completionTokens"),
    webRequests: sum(key, "webRequests"),
    webErrors: sum(key, "webErrors"),
  };
}
const result = {
  generatedAt: new Date().toISOString(),
  beforePrefix,
  afterPrefix,
  methodology: "相同 userId、相同 7 条用户消息、deepseek-flash、AGENT_SUBAGENT=on；隔离服务/数据根。仅统计主对话 main_chat_tools 与显式规划 task_plane_plan，不计 ideas 等背景任务。每轮按 t0~下一轮 t0 归属审计。",
  rows,
  totals: { before: totals(rows, "before"), after: totals(rows, "after") },
};
result.totals.delta = {
  doneMs: result.totals.after.doneMs - result.totals.before.doneMs,
  doneReductionPct: pct(result.totals.before.doneMs, result.totals.after.doneMs),
  llmCalls: (result.totals.after.mainLlmCalls + result.totals.after.plannerCalls) - (result.totals.before.mainLlmCalls + result.totals.before.plannerCalls),
  toolCalls: result.totals.after.toolCalls - result.totals.before.toolCalls,
  promptTokens: result.totals.after.promptTokens - result.totals.before.promptTokens,
  promptReductionPct: pct(result.totals.before.promptTokens, result.totals.after.promptTokens),
  cacheMissTokens: result.totals.after.cacheMissTokens - result.totals.before.cacheMissTokens,
  cacheMissReductionPct: pct(result.totals.before.cacheMissTokens, result.totals.after.cacheMissTokens),
  completionTokens: result.totals.after.completionTokens - result.totals.before.completionTokens,
  completionReductionPct: pct(result.totals.before.completionTokens, result.totals.after.completionTokens),
  webRequests: result.totals.after.webRequests - result.totals.before.webRequests,
};
writeFileSync(join(root, outFile), JSON.stringify(result, null, 2));
console.log(JSON.stringify({ totals: result.totals, rows: rows.map((r) => ({ label: r.label, before: { doneMs: r.before.doneMs, calls: r.before.mainLlmCalls + r.before.plannerCalls, tools: r.before.toolCalls.length, prompt: r.before.promptTokens, miss: r.before.cacheMissTokens }, after: { doneMs: r.after.doneMs, calls: r.after.mainLlmCalls + r.after.plannerCalls, tools: r.after.toolCalls.length, prompt: r.after.promptTokens, miss: r.after.cacheMissTokens }, delta: r.delta })) }, null, 2));
