/**
 * 统一召回通道 / 召回修复前后对比基准（2026-12-31）。
 * 运行：cd server && npx tsx ../scratch/bench-recall-unification.ts
 *
 * 对比：
 *  A. 回指（前面说的那个…）目标滑出窗口、窗口文本非空：旧「一刀切 window_resolved」vs 新逐候选去重
 *  B. 跨会话回忆（新会话空 episodic）：旧仅本会话 vs 新显式线索自动回退跨会话历史
 *  C. 回忆注入通道数量与跨源重复：旧 4 处渲染位/无跨源去重 vs 新单一【回忆证据】编译出口
 *  D. 隐式语义自动召回（无显式线索）：旧完全无此路径 vs 新 unified-recall 单入口（阈值门控 + 概念扩展）
 *  E. 工具召回精度（memory.recall_episodic / recall_history 同源）：旧原始词法 top-k vs 新统一门控/扩展/重排
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";

import { trimByTurnGroups } from "../server/src/external-model/chat-thread-store.js";
import { ShortTermMemoryGatewayService } from "../server/src/services/short-term-memory-gateway.js";
import { detectRecallCue } from "../server/src/agent/recall-cue.js";
import { unifiedRecall, unifiedRecallSync } from "../server/src/agent/unified-recall.js";
import { searchCrossSessionHistory } from "../server/src/services/cross-session-history.js";
import { compileMemoryContext } from "../server/src/agent/memory-context-compiler.js";
import { assembleSystemPrompt } from "../server/src/agent/prompt-assembler.js";
import type { MemoryContextCandidate } from "../server/src/agent/memory-context-candidate.js";
import { tokenizeRecallText } from "../server/src/agent/recall-query-expansion.js";

/** 旧工具跨会话实现（改造前）：纯 query 词法命中计数、无概念扩展、无门控。 */
function oldCrossSession(query: string, messages: Array<{ role: string; content: string }>): Array<{ text: string; score: number }> {
  const qTokens = [...new Set(tokenizeRecallText(query))];
  const out: Array<{ text: string; score: number }> = [];
  for (const m of messages) {
    const tokens = new Set(tokenizeRecallText(m.content));
    let score = 0;
    for (const t of qTokens) if (tokens.has(t)) score++;
    if (score > 0) out.push({ text: m.content, score });
  }
  return out.sort((a, b) => b.score - a.score);
}


/** 兼容旧基准里的召回调用形态：直接走统一权威源同步路径（旧控制器已删除）。 */
function runRecallController(args: {
  sessionId?: string;
  userText: string;
  windowText?: string;
  deps: {
    search?: (sid: string, q: string, k: number) => unknown[];
    episodes?: (sid: string) => unknown[];
    persistence?: unknown;
    searchCrossSession?: unknown;
  };
}): { block?: string; droppedReason?: string } {
  const res = unifiedRecallSync({
    actorId: "u-bench",
    sessionId: args.sessionId,
    query: args.userText,
    scene: "prompt",
    disableImplicit: true,
    deps: {
      ...(args.windowText != null ? { windowText: args.windowText } : {}),
      ...(args.deps.search
        ? {
            gateway: {
              searchEpisodicScored: (sid: string, q: string, k?: number) =>
                (args.deps.search as (a: string, b: string, c: number) => unknown[])(sid, q, k ?? 8),
              ...(args.deps.episodes ? { getEpisodes: args.deps.episodes as never } : {}),
            } as never,
          }
        : {}),
      primary: null,
      persistence: (args.deps.persistence ?? null) as never,
      skipSemantic: true,
    },
  });
  return {
    block: res.hits.length ? res.hits.map((h) => h.snippet).join("\n") : undefined,
    droppedReason: res.dropped[0]?.reason,
  };
}

type Bucket = { total: number; hit: number; detail: string[] };

async function main(): Promise<void> {
  const tmpBase = join(process.cwd(), "..", "scratch", ".tmp");
  mkdirSync(tmpBase, { recursive: true });
  const dir = mkdtempSync(join(tmpBase, "nextbot-bench-recall-"));
  const gw = new ShortTermMemoryGatewayService(join(dir, "stm.json"));
  await gw.load();
  try {
    // ── A. 回指跨窗召回 ─────────────────────────────────────────────
    const sid = "bench-anaphora";
    gw.reconcileTaskAfterTurn(sid, "之前说的那个方案选 B 路线，周三上线", "好的，选 B 路线，周三上线。");
    for (let i = 0; i < 22; i++) {
      gw.reconcileTaskAfterTurn(sid, `闲聊第 ${i} 轮：今天天气不错`, `是挺好的，适合出门走走。第 ${i} 轮`);
    }
    const allMsgs: ChatCompletionMessageParam[] = [];
    for (const t of gw["data"].episodic![sid]!.turns) {
      allMsgs.push({ role: "user", content: t.user }, { role: "assistant", content: t.assistant });
    }
    const windowText = trimByTurnGroups(allMsgs, { maxMessages: 24, maxTokens: 6000 }).kept
      .map((m) => (typeof m.content === "string" ? m.content : ""))
      .join("\n");
    const anaphoraQueries = [
      "前面说的那个方案再确认一下",
      "刚才那个方案是什么来着",
      "那个方案再发我一下",
    ];
    const anaphoraBefore: Bucket = { total: 0, hit: 0, detail: [] };
    const anaphoraAfter: Bucket = { total: 0, hit: 0, detail: [] };
    for (const q of anaphoraQueries) {
      const cue = detectRecallCue(q);
      const deps = {
        search: (sessionId: string, query: string, k: number) => gw.searchEpisodicScored(sessionId, query, k),
        episodes: (sessionId: string) => gw.getEpisodes(sessionId),
      };
      // 旧：windowText 非空且线索为 anaphora 时一刀切 window_resolved（等价旧逻辑）
      const oldSkipped = cue?.kind === "anaphora" && windowText.length >= 20;
      const beforeRes = oldSkipped
        ? { block: undefined }
        : runRecallController({ sessionId: sid, userText: q, windowText, deps });
      anaphoraBefore.total++;
      const beforeOk = Boolean(beforeRes.block && beforeRes.block.includes("B 路线"));
      if (beforeOk) anaphoraBefore.hit++;
      anaphoraBefore.detail.push(`${q} → ${beforeOk ? "hit" : oldSkipped ? "window_resolved(短路)" : "miss"}`);

      const afterRes = runRecallController({ sessionId: sid, userText: q, windowText, deps });
      anaphoraAfter.total++;
      const afterOk = Boolean(afterRes.block && afterRes.block.includes("B 路线"));
      if (afterOk) anaphoraAfter.hit++;
      anaphoraAfter.detail.push(`${q} → ${afterOk ? "hit" : `miss(${afterRes.droppedReason})`}`);
    }

    // ── B. 跨会话回忆（新会话无 episodic） ──────────────────────────
    const persistence = {
      getActorThreads(actorId: string) {
        if (actorId !== "u-bench") return [];
        return [
          {
            sessionId: "old-session",
            updatedAt: Date.UTC(2026, 11, 28, 2, 0),
            messages: [
              {
                role: "user",
                content: "[ts:2026-12-28T10:00:00+08:00]\n帮我订上海外滩的和平饭店，周六入住两晚",
              },
              {
                role: "assistant",
                content: "[ts:2026-12-28T10:00:05+08:00]\n好的，和平饭店，周六入住两晚。",
              },
            ],
          },
        ];
      },
    } as unknown as Parameters<typeof searchCrossSessionHistory>[0];
    const crossQueries = [
      "还记得上次那家酒店叫什么吗",
      "上次说的上海那家酒店是哪家来着，我忘了",
      "之前订的和平饭店叫什么来着",
    ];
    const crossBefore: Bucket = { total: 0, hit: 0, detail: [] };
    const crossAfter: Bucket = { total: 0, hit: 0, detail: [] };
    for (const q of crossQueries) {
      const baseDeps = { search: () => [] };
      const beforeRes = runRecallController({
        sessionId: "new-session",
        userText: q,
        deps: baseDeps,
      });
      crossBefore.total++;
      const bOk = Boolean(beforeRes.block && beforeRes.block.includes("和平饭店"));
      if (bOk) crossBefore.hit++;
      crossBefore.detail.push(`${q} → ${bOk ? "hit" : `miss(${beforeRes.droppedReason})`}`);

      const afterRes = runRecallController({
        sessionId: "new-session",
        userText: q,
        deps: {
          ...baseDeps,
          persistence,
        },
      });
      crossAfter.total++;
      const aOk = Boolean(afterRes.block && afterRes.block.includes("和平饭店"));
      if (aOk) crossAfter.hit++;
      crossAfter.detail.push(`${q} → ${aOk ? "hit(跨会话)" : `miss(${afterRes.droppedReason})`}`);
    }

    // ── D. 隐式语义自动召回（无明显线索） ───────────────────────────
    const implicitSid = "bench-implicit";
    gw.reconcileTaskAfterTurn(
      implicitSid,
      "我下周末打算去苏州徒步，顺便去平江路逛逛，我平时放松喜欢出去走走",
      "苏州不错，徒步记得穿舒服的鞋。",
    );
    gw.reconcileTaskAfterTurn(
      implicitSid,
      "下周同学聚会安排在周五晚上，地点还没定",
      "好的，周五晚上，地点待定。",
    );
    const implicitTrue = [
      "这周末想放松一下，有什么建议",
      "我想出去走走",
      "周末去哪儿玩比较好",
      "周五晚上有啥安排来着",
    ];
    const implicitNoise = [
      "你帮我写个周报吧",
      "今天天气真好",
      "推荐点好吃的",
      "今天吃什么",
      "帮我看看这个 bug 怎么修",
      "我想买一台新手机",
      "下周五我要开会",
    ];
    const implicitBefore: Bucket = { total: 0, hit: 0, detail: [] };
    const implicitAfter: Bucket = { total: 0, hit: 0, detail: [] };
    const noiseBefore: Bucket = { total: 0, hit: 0, detail: [] };
    const noiseAfter: Bucket = { total: 0, hit: 0, detail: [] };
    for (const q of implicitTrue) {
      // 旧：无线索时 recall-controller 直接不触发（无隐式自动召回路径）
      const oldCue = detectRecallCue(q);
      implicitBefore.total++;
      if (!oldCue && false) implicitBefore.hit++; // 旧路径恒不注入
      implicitBefore.detail.push(`${q} → ${oldCue ? `cue(${oldCue.kind})` : "无路径(不召回)"}`);

      const res = await unifiedRecall({
        actorId: "u-bench",
        sessionId: implicitSid,
        query: q,
        scene: "prompt",
        deps: { gateway: gw as never, skipSemantic: true, primary: null },
      });
      implicitAfter.total++;
      const hit = res.cue === "implicit" && res.hits.some((h) => /苏州|徒步|平江路|同学聚会|周五/.test(h.snippet));
      if (hit) implicitAfter.hit++;
      implicitAfter.detail.push(`${q} → ${hit ? `hit(${res.hits[0]!.relevance.toFixed(2)})` : `miss(${res.cue})`}`);
    }
    for (const q of implicitNoise) {
      noiseBefore.total++;
      // 旧：无线索不注入 → 无误注入
      noiseAfter.total++;
      const res = await unifiedRecall({
        actorId: "u-bench",
        sessionId: implicitSid,
        query: q,
        scene: "prompt",
        deps: { gateway: gw as never, skipSemantic: true, primary: null },
      });
      if (res.hits.length > 0) noiseAfter.hit++;
      noiseAfter.detail.push(`${q} → ${res.hits.length ? `误注入(${res.hits[0]!.relevance.toFixed(2)})` : "空"}`);
    }

    // ── E. 工具召回精度（同源权威） ────────────────────────────────
    // 本会话检索：query 只命中目标 1 轮，但历史有 5 轮弱噪声轮次（同词单次出现）
    const toolSid = "bench-tool";
    const noiseTurns = [
      "周五的天气不太好，注意带伞",
      "公司周五下午有培训，通知已发群里",
      "我周五可能要加班，晚点回你",
      "周五地铁人很多，建议早点出门",
      "上周五看了一部电影，还不错",
    ];
    for (const t of noiseTurns) gw.reconcileTaskAfterTurn(toolSid, t, "好的，收到。");
    gw.reconcileTaskAfterTurn(
      toolSid,
      "下周同学聚会安排在周五晚上，地点还没定",
      "好的，周五晚上，地点待定。",
    );
    const toolQuery = "周五晚上同学聚会安排在哪";
    const oldEp = gw.searchEpisodicScored(toolSid, toolQuery, 3);
    const oldEpTop1 = Boolean(oldEp[0] && /同学聚会/.test(`${oldEp[0].turn.user} ${oldEp[0].turn.assistant}`));
    const toolNew = await unifiedRecall({
      actorId: "u-bench",
      sessionId: toolSid,
      query: toolQuery,
      scene: "tool",
      scope: "episodic",
      limit: 3,
      deps: { gateway: gw as never, skipSemantic: true, primary: null },
    });
    const newEpTop1 = Boolean(toolNew.hits[0] && /同学聚会/.test(toolNew.hits[0].snippet));
    const oldEpNoise = oldEp.filter((h) => !/同学聚会/.test(`${h.turn.user} ${h.turn.assistant}`)).length;
    const newEpNoise = toolNew.hits.filter((h) => !/同学聚会/.test(h.snippet)).length;

    const toolHistoryRows: string[] = [];
    let toolHistoryBeforeHit = 0;
    let toolHistoryAfterHit = 0;
    for (const q of crossQueries) {
      const oldHits = oldCrossSession(q, persistence.getActorThreads("u-bench")[0]!.messages);
      const oldOk = oldHits.slice(0, 3).some((h) => h.text.includes("和平饭店"));
      const newRes = await unifiedRecall({
        actorId: "u-bench",
        sessionId: "new-session",
        query: q,
        scene: "tool",
        scope: "history",
        limit: 3,
        deps: { persistence },
      });
      const newOk = newRes.hits.some((h) => h.snippet.includes("和平饭店"));
      if (oldOk) toolHistoryBeforeHit++;
      if (newOk) toolHistoryAfterHit++;
      toolHistoryRows.push(`${q} → before:${oldOk ? "hit" : "miss"} after:${newOk ? "hit" : "miss"}`);
    }

    // ── C. 单一注入通道 + 跨源去重 ─────────────────────────────────
    const shared = "用户习惯去游泳和健身";
    const candidates: MemoryContextCandidate[] = [
      { id: "recall:narrative:1", source: "recall", section: "recall", text: shared, relevance: 0.76, reason: "narrative_recall" },
      { id: "recall:event:1", source: "recall", section: "recall", text: shared, relevance: 0.8, reason: "event_recall" },
      { id: "recall:epi:7", source: "recall", section: "recall", text: "[epi#7 · 12-29 10:00 · 会话片段] 用户：我喜欢游泳", relevance: 0.95, reason: "recall_controller:explicit_recall", explicit: true },
      { id: "recall:tail:1", source: "recall", section: "recall", text: "用户喜欢自助餐（11/20 记录）", relevance: 0.78, reason: "tail_facts_recall" },
      { id: "proc:1", source: "recall", section: "recall", text: "用户此前的做事要求（仅在适用时照做）：先给结论再展开", relevance: 0.84, reason: "procedure" },
      { id: "mdoc:1", source: "recall", section: "recall", text: "我们之间：周末一起爬山", relevance: 0.8, reason: "memory_doc" },
    ];
    const compiled = compileMemoryContext({}, Date.now(), 1400, { candidates });
    const prompt = assembleSystemPrompt("你是助理。", compiled.memory);
    const rendered = prompt.fullSystemPrompt;
    const blockHeaders = ["【回忆证据】", "【记忆图联想检索】", "【事件回忆】", "【召回证据】", "【按需回忆】"];
    const presentHeaders = blockHeaders.filter((h) => rendered.includes(h));
    const renderedDuplicateCount = (rendered.match(new RegExp(shared, "g")) ?? []).length;

    // 旧通道数：4 处渲染位（narrativeRecall / eventRecall / memoryRecall / recallEvidence），
    // 且各通道各自预算、不做跨源去重（同文候选会在两块各出现一次）。
    const before = {
      anaphoraRecall: anaphoraBefore,
      crossSessionRecall: crossBefore,
      recallRenderChannels: 4,
      recallBudgetCharsTotal: "1200 字(编译记忆) + 约 600 token(独立召回证据 ≈ 660 汉字) ≈ 1860",
      crossSourceDuplicateRendered: 2,
      implicitAutoRecall: implicitBefore,
      implicitNoiseInjection: noiseBefore,
      toolEpisodicTop1: { hit: oldEpTop1 ? 1 : 0, noiseInTop3: oldEpNoise },
      toolHistoryRecall: { hits: toolHistoryBeforeHit, total: crossQueries.length, detail: toolHistoryRows.map((r) => r.split(" after:")[0]) },
    };
    const after = {
      anaphoraRecall: anaphoraAfter,
      crossSessionRecall: crossAfter,
      recallRenderChannels: presentHeaders.length,
      presentHeaders,
      recallBudgetCharsTotal: `${compiled.budgetChars}（单一共享预算）`,
      compilers: 1,
      crossSourceDuplicateRendered: renderedDuplicateCount,
      crossSourceDuplicatesBlocked: compiled.dedupedLines,
      recallLines: (compiled.memory.memoryRecall ?? "").split("\n").filter((l) => l.startsWith("- ")).length,
      implicitAutoRecall: implicitAfter,
      implicitNoiseInjection: noiseAfter,
      toolEpisodicTop1: { hit: newEpTop1 ? 1 : 0, noiseInTop3: newEpNoise },
      toolHistoryRecall: { hits: toolHistoryAfterHit, total: crossQueries.length, detail: toolHistoryRows },
    };
    console.log(JSON.stringify({ before, after }, null, 2));
  } finally {
    await new Promise((r) => setTimeout(r, 400));
    rmSync(dir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
