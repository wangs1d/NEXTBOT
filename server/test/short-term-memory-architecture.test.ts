import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";

import { groupMessagesByTurn, trimByTurnGroups } from "../src/external-model/chat-thread-store.js";
import { detectRecallCue } from "../src/agent/recall-cue.js";
import { unifiedRecallSync } from "../src/agent/unified-recall.js";
import { ShortTermMemoryGatewayService } from "../src/services/short-term-memory-gateway.js";
import { segmentEpisodes } from "../src/services/episodic-segmenter.js";
import { classifyMemorySentence, classifyTransientState } from "../src/services/memory-signal-rules.js";

function msg(role: "user" | "assistant" | "tool", content: string, extra: Record<string, unknown> = {}): ChatCompletionMessageParam {
  return { role, content, ...extra } as unknown as ChatCompletionMessageParam;
}

function makeTurn(i: number, answerLen = 40): ChatCompletionMessageParam[] {
  return [
    msg("user", `第${i}轮用户消息：请帮我处理这件事，编号${i}`),
    msg("assistant", `第${i}轮回复：` + "好".repeat(answerLen)),
  ];
}

test("turn 组切分：user 开新组，assistant/tool 链归入同一组", () => {
  const messages: ChatCompletionMessageParam[] = [
    msg("user", "u1"),
    msg("assistant", "", { tool_calls: [{ id: "t1", type: "function", function: { name: "x", arguments: "{}" } }] }),
    msg("tool", "r1", { tool_call_id: "t1" }),
    msg("assistant", "a1"),
    msg("user", "u2"),
    msg("assistant", "a2"),
  ];
  const groups = groupMessagesByTurn(messages);
  assert.equal(groups.length, 2);
  assert.equal(groups[0]!.length, 4);
  assert.equal(groups[1]!.length, 2);
  assert.equal(groups[1]![0]!.role, "user");
});

test("turn 组窗口：窗口恒为连续尾巴，组整装整丢，起点恒为 user", () => {
  const messages: ChatCompletionMessageParam[] = [];
  for (let i = 0; i < 30; i++) messages.push(...makeTurn(i));
  const result = trimByTurnGroups(messages, { maxMessages: 24, maxTokens: 100000 });
  // 24 条硬顶 = 12 组上限；触发裁剪后退到低水位（70% → 8 组）以保住后续若干轮的前缀稳定
  assert.ok(result.keptTurns >= 1 && result.keptTurns <= 12, `keptTurns=${result.keptTurns}`);
  assert.equal(result.kept.length, result.keptTurns * 2, "整组保留，不拆半轮");
  assert.equal(result.kept[0]!.role, "user", "窗口起点必须对齐 user，不留孤儿 assistant");
  assert.equal(result.kept[result.kept.length - 1]!.role, "assistant");
  assert.equal(result.dropped.length, messages.length - result.kept.length);
  // 连续尾巴：保留的是 messages 的最后 N 条
  assert.deepEqual(
    result.kept.map((m) => m.content),
    messages.slice(-result.kept.length).map((m) => m.content),
  );
});

test("turn 组窗口滞回：裁剪后若干轮窗口起点不变，前缀缓存可连续命中", () => {
  const messages: ChatCompletionMessageParam[] = [];
  for (let i = 0; i < 16; i++) messages.push(...makeTurn(i, 20));
  const budget = { maxMessages: 100, maxTokens: 400 };
  const starts: string[] = [];
  // 模拟真实线程：trimThread 原地改写线程（窗口缩小后下一轮只追加新的一整组）
  let cur = trimByTurnGroups(messages, budget).kept;
  for (let t = 0; t < 6; t++) {
    const r = trimByTurnGroups(cur, budget);
    starts.push(String(r.kept[0]!.content));
    cur = [...r.kept, ...makeTurn(100 + t, 20)];
  }
  // 触发一次裁剪后会回到低水位，接下来至少有一轮起点完全不变（无滞回时每轮起点都会变）
  const stablePairs = starts.slice(1).filter((s, i) => s === starts[i]).length;
  assert.ok(stablePairs >= 1, `窗口起点应至少连续两轮不变，实际序列=${JSON.stringify(starts)}`);
});

test("turn 组窗口：token 主预算触发时整组丢弃，不拆半轮、不向更早的组跳条", () => {
  const messages: ChatCompletionMessageParam[] = [];
  for (let i = 0; i < 10; i++) messages.push(...makeTurn(i, 40));
  // 现在 10 组、20 条；token 预算只够最近 4 组左右
  const result = trimByTurnGroups(messages, { maxMessages: 100, maxTokens: 300 });
  assert.ok(result.keptTurns >= 1 && result.keptTurns < 10, `keptTurns=${result.keptTurns}`);
  assert.equal(result.kept.length, result.keptTurns * 2, "整组保留，不拆半轮");
  assert.equal(result.kept[0]!.role, "user");
  assert.equal(result.dropped.length, messages.length - result.kept.length);
  // 窗口是连续尾巴
  assert.deepEqual(result.kept.map((m) => m.content), messages.slice(-result.kept.length).map((m) => m.content));
});

test("turn 组窗口：当前轮必在——即便当前轮自身超预算也保留", () => {
  const oldTurns: ChatCompletionMessageParam[] = [];
  for (let i = 0; i < 5; i++) oldTurns.push(...makeTurn(i));
  const hugeCurrent = [msg("user", "这轮很长：".repeat(200)), msg("assistant", "回复".repeat(200))];
  const result = trimByTurnGroups([...oldTurns, ...hugeCurrent], { maxMessages: 24, maxTokens: 100 });
  assert.equal(result.keptTurns, 1);
  assert.equal(result.kept[0]!.content, hugeCurrent[0]!.content);
  assert.equal(result.kept[result.kept.length - 1]!.content, hugeCurrent[1]!.content);
});

test("turn 组窗口：工具调用与结果成组保留，不被拆散", () => {
  const messages: ChatCompletionMessageParam[] = [];
  for (let i = 0; i < 8; i++) messages.push(...makeTurn(i));
  messages.push(
    msg("assistant", "", { tool_calls: [{ id: "t9", type: "function", function: { name: "x", arguments: "{}" } }] }),
    msg("tool", "结果", { tool_call_id: "t9" }),
    msg("assistant", "最终回复"),
  );
  const result = trimByTurnGroups(messages, { maxMessages: 5, maxTokens: 100000 });
  const keptRoles = result.kept.map((m) => m.role);
  assert.equal(keptRoles[0], "user");
  assert.ok(keptRoles.includes("tool"), "tool 结果必须跟着它的调用一起保留");
  assert.equal(result.keptTurns, 1, "5 条硬顶只够当前这个 4 条消息的 turn");
});



function makeHistoryPersistence(content = "[ts:2026-12-28T10:00:00+08:00]\n帮我订上海外滩的和平饭店，周六入住两晚") {
  return {
    getActorThreads() {
      return [
        {
          sessionId: "old-session",
          updatedAt: Date.UTC(2026, 11, 28, 2, 0),
          messages: [{ role: "user", content }],
        },
      ];
    },
  };
}

/** 直测统一召回权威源（prompt 场景、关闭隐式），替代已删除的旧召回控制器适配器。 */
function runRecall(args: {
  sessionId?: string;
  userText: string;
  windowText?: string;
  deps: {
    search: (sid: string, q: string, k: number) => unknown[];
    episodes?: (sid: string) => unknown[];
    persistence?: unknown;
  };
}): {
  triggered: boolean;
  cue?: string;
  hits: Array<{ snippet: string; source?: string; relevance?: number; turn?: { idx: number } }>;
  block?: string;
  tokens: number;
  droppedReason?: string;
  windowCovered?: boolean;
} {
  const res = unifiedRecallSync({
    actorId: "u-test",
    sessionId: args.sessionId,
    query: args.userText,
    scene: "prompt",
    disableImplicit: true,
    deps: {
      gateway: {
        searchEpisodicScored: (sid, q, k) => args.deps.search(sid, q, k ?? 8),
        ...(args.deps.episodes ? { getEpisodes: args.deps.episodes } : {}),
      },
      primary: null,
      persistence: (args.deps.persistence as never) ?? null,
      windowText: args.windowText ?? "",
      skipSemantic: true,
    },
  }) as never as {
    cue: string | null;
    hits: Array<{ snippet: string; source: string; relevance: number; turn?: { idx: number } }>;
    tokens: number;
    dropped: Array<{ reason: string }>;
    windowSkipped: number;
  };
  const hits = res.hits;
  const rawReason = res.dropped[0]?.reason;
  const droppedReason = hits.length > 0
    ? undefined
    : res.windowSkipped > 0
      ? "window_covered"
      : rawReason && rawReason !== "no_cue" && rawReason !== "empty_query"
        ? rawReason
        : "no_hit";
  return {
    triggered: Boolean(res.cue) || hits.length > 0,
    ...(res.cue ? { cue: res.cue } : {}),
    hits,
    ...(hits.length > 0 ? { block: ["【回忆证据】", ...hits.map((h) => h.snippet)].join("\n") } : {}),
    tokens: res.tokens,
    ...(droppedReason ? { droppedReason } : {}),
    ...(res.windowSkipped > 0 ? { windowCovered: true } : {}),
  };
}

test("召回线索：显式回忆/回指/实体弱线索/抑制词", () => {
  assert.equal(detectRecallCue("还记得上次那家酒店叫什么吗")?.kind, "explicit_recall");
  assert.equal(detectRecallCue("刚才那个地址再发我一下")?.kind, "anaphora");
  assert.equal(detectRecallCue("今天天气怎么样")?.kind, "entity");
  assert.equal(detectRecallCue("不用了，别再提了"), null);
  assert.equal(detectRecallCue("好的"), null);
});

test("召回控制器：命中注入原文证据（带 epi 指针），窗口已覆盖则去重不注入", () => {
  const hit = {
    turn: { idx: 7, user: "帮我订上海外滩的和平饭店，周六入住", assistant: "好的，已记下和平饭店。", ts: Date.UTC(2026, 11, 29, 6, 20) },
    score: 0.8,
    relevance: 0.7,
    bm25: 0.6,
    episodeId: "ep-7-7",
  };
  const windowText = "用户：今天工作好累";
  const r = runRecall({
    sessionId: "s1",
    userText: "还记得上次那家酒店吗？",
    windowText,
    deps: { search: () => [hit] },
  });
  assert.equal(r.triggered, true);
  assert.equal(r.hits.length, 1);
  assert.match(r.block ?? "", /【回忆证据】/);
  assert.match(r.block ?? "", /epi#7/);
  assert.match(r.block ?? "", /和平饭店/);
  assert.ok(r.tokens > 0 && r.tokens <= 600);

  const covered = runRecall({
    sessionId: "s1",
    userText: "还记得上次那家酒店吗？",
    windowText: "用户：帮我订上海外滩的和平饭店，周六入住",
    deps: { search: () => [hit] },
  });
  assert.equal(covered.block, undefined);
  assert.equal(covered.droppedReason, "window_covered");
});

test("召回控制器：回指在窗口非空时仍能召回窗口外目标（逐候选去重，不一刀切短路）", () => {
  const hit = {
    turn: {
      idx: 12,
      user: "之前说的那个方案选 B 路线，周三上线",
      assistant: "好的，选 B 路线，周三上线。",
      ts: Date.UTC(2026, 11, 29, 8, 0),
    },
    score: 0.8,
    relevance: 0.55,
    bm25: 0.5,
  };
  const windowText = "用户：今天天气不错\n助手：是挺好的，适合出门走走。";
  const r = runRecall({
    sessionId: "s1",
    userText: "前面说的那个方案再确认一下",
    windowText,
    deps: { search: () => [hit] },
  });
  assert.equal(r.triggered, true);
  assert.equal(r.cue, "anaphora");
  assert.ok(r.block?.includes("B 路线"), "窗口外原话应被召回");

  // 目标仍在窗口里时逐候选去重：不重复注入
  const covered = runRecall({
    sessionId: "s1",
    userText: "前面说的那个方案再确认一下",
    windowText: "用户：之前说的那个方案选 B 路线，周三上线\n助手：好的。",
    deps: { search: () => [hit] },
  });
  assert.equal(covered.block, undefined);
  assert.equal(covered.droppedReason, "window_covered");
});

test("召回控制器：显式回忆本会话无命中时自动回退跨会话历史（阈值门控）", () => {
  const hist = {
    time: "2026-12-28 10:00",
    sessionKind: "主会话",
    role: "用户" as const,
    text: "帮我订上海外滩的和平饭店，周六入住两晚",
    score: 3,
  };
  const r = runRecall({
    sessionId: "s-new",
    userText: "还记得上次那家酒店叫什么吗",
    deps: { search: () => [], persistence: makeHistoryPersistence() },
  });
  assert.equal(r.triggered, true);
  assert.equal(r.cue, "explicit_recall");
  assert.equal(r.hits.length, 1);
  assert.equal(r.hits[0]!.source, "history");
  assert.ok(r.block?.includes("跨会话"));
  assert.ok(r.block?.includes("和平饭店"));

  // 零词元命中（score < 1）不注入：宁缺毋滥
  const low = runRecall({
    sessionId: "s-new",
    userText: "还记得上次那家酒店叫什么吗",
    deps: { search: () => [], persistence: makeHistoryPersistence("用户：今天天气不错") },
  });
  assert.equal(low.block, undefined);
  assert.equal(low.droppedReason, "no_hit");
});

test("召回控制器：回指不触发跨会话回退（只有显式回忆线索回退）", () => {
  const hist = {
    time: "2026-12-28 10:00",
    sessionKind: "主会话",
    role: "用户" as const,
    text: "帮我订上海外滩的和平饭店，周六入住两晚",
    score: 3,
  };
  const r = runRecall({
    sessionId: "s-new",
    userText: "前面说的那个酒店再确认一下",
    windowText: "",
    deps: { search: () => [], persistence: makeHistoryPersistence() },
  });
  assert.equal(r.block, undefined);
});

test("召回控制器：无命中/低相关/无线索/异常都不注入（宁缺毋滥 + fail-open）", () => {
  const none = runRecall({ sessionId: "s1", userText: "还记得上次那家酒店吗", deps: { search: () => [] } });
  assert.equal(none.block, undefined);
  assert.equal(none.droppedReason, "no_hit");

  const low = runRecall({
    sessionId: "s1",
    userText: "还记得上次那家酒店吗",
    deps: {
      search: () => [
        { turn: { idx: 1, user: "x", assistant: "y", ts: Date.now() }, score: 0.1, relevance: 0.05, bm25: 0.01 },
      ],
    },
  });
  assert.equal(low.block, undefined);
  assert.equal(low.droppedReason, "below_threshold");

  const noCue = runRecall({ sessionId: "s1", userText: "好的谢谢", deps: { search: () => [] } });
  assert.equal(noCue.block, undefined);
  assert.equal(noCue.triggered, false);

  const boom = runRecall({
    sessionId: "s1",
    userText: "还记得上次那家酒店吗",
    deps: { search: () => { throw new Error("boom"); } },
  });
  assert.equal(boom.block, undefined);
  assert.equal(boom.droppedReason, "error");
});

test("召回控制器：最多 3 条 + 总预算 600 token", () => {
  const hits = Array.from({ length: 6 }, (_, i) => ({
    turn: { idx: 100 + i, user: "用户原话".repeat(30), assistant: "助手回答".repeat(20), ts: Date.now() - i * 1000 },
    score: 0.9 - i * 0.01,
    relevance: 0.8,
    bm25: 0.5,
  }));
  const r = runRecall({ sessionId: "s1", userText: "上次说的那个方案是什么来着", deps: { search: () => hits } });
  assert.ok(r.hits.length >= 1 && r.hits.length <= 3);
  assert.ok(r.tokens <= 600, `tokens=${r.tokens}`);
});

test("episodic 事件切段：时间间隔与话题切换切段，gist 仅索引、指针可用", () => {
  const now = Date.UTC(2026, 11, 29, 2, 0);
  const turns = [
    { idx: 1, user: "帮我规划一下周末去杭州的行程", assistant: "好的", ts: now },
    { idx: 2, user: "西湖附近有什么好吃的餐厅", assistant: "楼外楼", ts: now + 60_000 },
    { idx: 3, user: "对了，花生过敏千万别推荐带花生的", assistant: "记下了", ts: now + 120_000 },
    { idx: 4, user: "帮我写一段年终总结的述职报告", assistant: "没问题", ts: now + 10 * 60 * 60 * 1000 },
  ];
  const episodes = segmentEpisodes(turns);
  assert.equal(episodes.length, 2, "跨 6 小时必须切段");
  assert.deepEqual(episodes[0]!.turnIdxs, [1, 2, 3]);
  assert.deepEqual(episodes[1]!.turnIdxs, [4]);
  assert.ok(episodes[0]!.gist.includes("杭州"));
  assert.ok(episodes[0]!.keywords.length > 0);
  assert.equal(episodes[0]!.id, "ep-1-3");
  assert.equal(episodes[1]!.startIdx, 4);
});

test("瞬时状态不进事实台账：好饿/在开会只留在窗口，持久事实不受影响", () => {
  assert.equal(classifyTransientState("好饿")?.kind, "physiological");
  assert.equal(classifyTransientState("我在开会呢")?.kind, "activity_now");
  assert.equal(classifyTransientState("我对花生过敏")?.kind ?? null, null);
  assert.equal(classifyTransientState("我在开会，但我对花生过敏"), null, "含持久事实标记时不得按瞬时丢弃");
  assert.equal(classifyMemorySentence("好饿", "user"), null);
  assert.equal(classifyMemorySentence("我在开会", "user"), null);
  assert.equal(classifyMemorySentence("我对花生过敏", "user"), "prefer");
});

test("golden：窗口滑出后「七点改七点半」由召回注入新值原话，不泄漏旧值口径", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nextbot-stm-golden-"));
  const gw = new ShortTermMemoryGatewayService(join(dir, "stm.json"));
  try {
    await gw.load();
    gw.reconcileTaskAfterTurn("s-gold", "七点开会，别迟到", "好的，七点。");
    gw.reconcileTaskAfterTurn("s-gold", "会议改到七点半了，不是七点", "好的，七点半。");
    const res = runRecall({
      sessionId: "s-gold",
      userText: "七点那个会改到几点了我忘了",
      windowText: "",
      deps: {
        search: (sid, q, k) => gw.searchEpisodicScored(sid, q, k),
        episodes: (sid) => gw.getEpisodes(sid),
      },
    });
    assert.ok(res.block, "应触发跨窗召回");
    assert.match(res.block!, /七点半/);
    assert.ok(res.hits.length >= 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gateway 集成：情景检索带相关度分数与事件段 id，且可列出事件段", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nextbot-stm-"));
  const file = join(dir, "stm.json");
  try {
    const gw = new ShortTermMemoryGatewayService(file);
    await gw.load();
    gw.reconcileTaskAfterTurn("sess-1", "帮我订上海外滩的和平饭店，周六入住", "好的，已记下和平饭店。");
    gw.reconcileTaskAfterTurn("sess-1", "今天工作好累啊", "辛苦啦。");
    const hits = gw.searchEpisodicScored("sess-1", "还记得上次那家酒店吗", 4);
    assert.ok(hits.length >= 1, "应命中酒店轮次");
    assert.equal(hits[0]!.turn.user.includes("和平饭店"), true);
    assert.ok(hits[0]!.relevance > 0);
    assert.ok(hits[0]!.episodeId, "命中轮次应带事件段 id");
    const episodes = gw.getEpisodes("sess-1");
    assert.ok(episodes.length >= 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
