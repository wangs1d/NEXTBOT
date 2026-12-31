/**
 * 真实召回评测（2026-12-31 夜）：中文 golden 集 + LoCoMo10 公开真实对话基准。
 * 运行：cd server && npx tsx ../scratch/eval-recall-golden.ts
 *
 * 对比口径（本轮改动前后）：
 *  - before：统一召回旧路径（多源逐层扫描：STM 台账 BM25 + 全量历史线程词法 + 概念扩展，无统一索引）；
 *  - after ：统一召回走单一检索索引（SQLite FTS5 BM25 + 概念扩展，同一索引一次查询）。
 * 说明：
 *  - 中文 golden 集（eval-data/recall-golden.json）为人工构造的脱敏口语场景（36 条：
 *    显式同会话/跨会话、回指、实体弱线索、隐式自动召回、10 条噪声），不是生产流量回放；
 *  - LoCoMo10（eval-data/locomo10.json）是公开的真实长对话标注集（10 段人工校对对话、
 *    约 2000 条 QA），取 category 1~4 且带 evidence 的 QA 评测召回命中；
 *  - 离线环境不调用远端 embedding，因此两侧均是词法/概念口径（真实线上向量通道另算）。
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { ShortTermMemoryGatewayService } from "../server/src/services/short-term-memory-gateway.js";
import { RecallIndex } from "../server/src/services/recall-index.js";
import { unifiedRecall } from "../server/src/agent/unified-recall.js";
import { searchCrossSessionHistory } from "../server/src/services/cross-session-history.js";

type GoldenCase = {
  id: string;
  category: string;
  scene: "prompt";
  query: string;
  expectCue: string | null;
  mustHit: string[];
  expectNoHit?: boolean;
};
type GoldenWorld = {
  currentSessionId: string;
  windowTailTurns: number;
  turns: Array<{ user: string; assistant: string }>;
  historyThreads: Array<{
    sessionId: string;
    updatedAt: number;
    messages: Array<{ role: "user" | "assistant"; content: string }>;
  }>;
};

type GoldenRun = {
  positives: { total: number; hit: number; cueCorrect: number; detail: Array<{ id: string; ok: boolean; cue: string | null; top?: string }> };
  noise: { total: number; injected: number; detail: Array<{ id: string; injected: boolean; top?: string }> };
  avgTokensInjected: number;
  avgTokensPerCase: number;
  avgLatencyMs: number;
  byCategory: Record<string, { total: number; hit: number }>;
};

async function evalGolden(): Promise<{ before: GoldenRun; after: GoldenRun; criteria: string }> {
  const golden = JSON.parse(readFileSync(join(process.cwd(), "..", "eval-data", "recall-golden.json"), "utf8")) as {
    world: GoldenWorld;
    cases: GoldenCase[];
  };
  const { world, cases } = golden;
  const tmpBase = join(process.cwd(), "..", "scratch", ".tmp");
  mkdirSync(tmpBase, { recursive: true });
  const dir = mkdtempSync(join(tmpBase, "nextbot-eval-golden-"));
  const gw = new ShortTermMemoryGatewayService(join(dir, "stm.json"));
  await gw.load();
  const index = new RecallIndex(":memory:");
  try {
    const sid = world.currentSessionId;
    for (const t of world.turns) gw.reconcileTaskAfterTurn(sid, t.user, t.assistant);
    const tail = world.turns.slice(-world.windowTailTurns);
    const windowText = tail.map((t) => `${t.user}\n${t.assistant}`).join("\n");
    const persistence = {
      getActorThreads(actorId: string) {
        return actorId === "u-golden" ? world.historyThreads : [];
      },
    };

    const run = async (useIndex: boolean): Promise<GoldenRun> => {
      const res: GoldenRun = {
        positives: { total: 0, hit: 0, cueCorrect: 0, detail: [] },
        noise: { total: 0, injected: 0, detail: [] },
        avgTokensInjected: 0,
        avgTokensPerCase: 0,
        avgLatencyMs: 0,
        byCategory: {},
      };
      let tokensInjected = 0;
      let injectedCases = 0;
      let tokensAll = 0;
      let latencyAll = 0;
      for (const c of cases) {
        const t0 = Date.now();
        const out = await unifiedRecall({
          actorId: "u-golden",
          sessionId: sid,
          query: c.query,
          scene: "prompt",
          deps: {
            gateway: gw as never,
            persistence: persistence as never,
            primary: null,
            skipSemantic: true,
            windowText,
            recallIndex: useIndex ? index : null,
          },
        });
        latencyAll += Date.now() - t0;
        const joined = out.hits.map((h) => h.snippet).join("\n");
        if (c.expectNoHit) {
          res.noise.total += 1;
          const injected = out.hits.length > 0;
          if (injected) res.noise.injected += 1;
          res.noise.detail.push({ id: c.id, injected, ...(out.hits[0] ? { top: out.hits[0].snippet.slice(0, 60) } : {}) });
          continue;
        }
        res.positives.total += 1;
        const ok = c.mustHit.some((t) => joined.includes(t));
        if (ok) res.positives.hit += 1;
        if (c.expectCue && out.cue === c.expectCue) res.positives.cueCorrect += 1;
        const cat = (res.byCategory[c.category] ??= { total: 0, hit: 0 });
        cat.total += 1;
        if (ok) cat.hit += 1;
        res.positives.detail.push({ id: c.id, ok, cue: out.cue, ...(out.hits[0] ? { top: out.hits[0].snippet.slice(0, 70) } : {}) });
        if (out.hits.length > 0) {
          tokensInjected += out.tokens;
          injectedCases += 1;
        }
        tokensAll += out.tokens;
      }
      res.avgTokensInjected = injectedCases > 0 ? Math.round((tokensInjected / injectedCases) * 10) / 10 : 0;
      res.avgTokensPerCase = Math.round((tokensAll / cases.length) * 10) / 10;
      res.avgLatencyMs = Math.round((latencyAll / cases.length) * 10) / 10;
      return res;
    };

    const before = await run(false);
    const after = await run(true);
    return { before, after, criteria: "same golden cases; before=multi-source lexical path, after=single recall index path" };
  } finally {
    index.close();
    try { await gw.flush(); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 60));
    rmSync(dir, { recursive: true, force: true });
  }
}

type LocomoRun = {
  samples: number;
  qa: number;
  recallAt1: number;
  recallAt5: number;
  recallAt10: number;
  mrr: number;
  avgLatencyMs: number;
};

function evalLocomo(): { before: LocomoRun; after: LocomoRun; note: string } {
  const raw = JSON.parse(readFileSync(join(process.cwd(), "..", "eval-data", "locomo10.json"), "utf8")) as Array<Record<string, unknown>>;
  const before: LocomoRun = { samples: 0, qa: 0, recallAt1: 0, recallAt5: 0, recallAt10: 0, mrr: 0, avgLatencyMs: 0 };
  const after: LocomoRun = { samples: 0, qa: 0, recallAt1: 0, recallAt5: 0, recallAt10: 0, mrr: 0, avgLatencyMs: 0 };
  const K = 10;
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  for (let si = 0; si < raw.length; si++) {
    const sample = raw[si]!;
    const conv = sample.conversation as Record<string, unknown>;
    const speakerA = String(conv.speaker_a ?? "");
    const threads: Array<{ sessionId: string; updatedAt: number; messages: Array<{ role: string; content: string }> }> = [];
    const diaToText = new Map<string, string>();
    const docKeyToDia = new Map<string, string>();
    const sessionKeys = Object.keys(conv).filter((k) => /^session_\d+$/.test(k));
    for (const sk of sessionKeys) {
      const utts = conv[sk] as Array<{ speaker?: string; dia_id?: string; text?: string }>;
      if (!Array.isArray(utts)) continue;
      const dt = String(conv[`${sk}_date_time`] ?? "");
      const updatedAt = Date.parse(dt) || 0;
      const sessionId = `locomo-${si}-${sk}`;
      const messages: Array<{ role: string; content: string }> = [];
      utts.forEach((u, idx) => {
        const text = String(u.text ?? "");
        if (!text) return;
        messages.push({ role: u.speaker === speakerA ? "user" : "assistant", content: text });
        if (u.dia_id) {
          diaToText.set(u.dia_id, text);
          docKeyToDia.set(`${sessionId}:${messages.length - 1}`, u.dia_id);
        }
      });
      threads.push({ sessionId, updatedAt, messages });
    }
    const actorId = `locomo-actor-${si}`;
    const persistence = {
      getActorThreads(id: string) {
        return id === actorId ? threads : [];
      },
    };
    const index = new RecallIndex(":memory:");
    try {
      index.ensureSynced({ actorId, persistence: persistence as never, primary: null, gateway: null });
      const qa = ((sample.qa as Array<{ question?: string; evidence?: string[]; category?: number }>) ?? []).filter(
        (q) => q.question && Array.isArray(q.evidence) && q.evidence.length > 0 && q.category !== 5,
      );
      before.samples += 1;
      after.samples += 1;
      for (const q of qa) {
        const ev = (q.evidence ?? []).filter((d) => diaToText.has(d));
        if (ev.length === 0) continue;
        const evTexts = ev.map((d) => norm(diaToText.get(d)!)).filter((t) => t.length >= 8);
        if (evTexts.length === 0) continue;
        const question = String(q.question);
        before.qa += 1;
        after.qa += 1;

        const t0 = Date.now();
        const oldHits = searchCrossSessionHistory(persistence as never, { actorId, query: question, k: K });
        before.avgLatencyMs += Date.now() - t0;
        let firstBefore = 0;
        for (let i = 0; i < oldHits.length; i++) {
          const h = norm(oldHits[i]!.text);
          if (evTexts.some((t) => h.includes(t.slice(0, 50)) || t.includes(h.slice(0, 50)))) {
            firstBefore = i + 1;
            break;
          }
        }
        if (firstBefore === 1) before.recallAt1 += 1;
        if (firstBefore > 0 && firstBefore <= 5) before.recallAt5 += 1;
        if (firstBefore > 0) {
          before.recallAt10 += 1;
          before.mrr += 1 / firstBefore;
        }

        const t1 = Date.now();
        const newHits = index.search({ actorId, query: question, kinds: ["history"], limit: K });
        after.avgLatencyMs += Date.now() - t1;
        let firstAfter = 0;
        for (let i = 0; i < newHits.length; i++) {
          const h = newHits[i]!;
          const sessionId = h.sessionId ?? "";
          const msgIndex = h.docId.split(":").slice(2).join(":");
          const dia = docKeyToDia.get(`${sessionId}:${msgIndex}`);
          let hit = dia != null && ev.includes(dia);
          if (!hit) {
            const ht = norm(h.text);
            hit = evTexts.some((t) => ht.includes(t.slice(0, 50)) || t.includes(ht.slice(0, 50)));
          }
          if (hit) {
            firstAfter = i + 1;
            break;
          }
        }
        if (firstAfter === 1) after.recallAt1 += 1;
        if (firstAfter > 0 && firstAfter <= 5) after.recallAt5 += 1;
        if (firstAfter > 0) {
          after.recallAt10 += 1;
          after.mrr += 1 / firstAfter;
        }
      }
    } finally {
      index.close();
    }
  }
  for (const r of [before, after]) {
    r.recallAt1 = roundPct(r.qa, r.recallAt1);
    r.recallAt5 = roundPct(r.qa, r.recallAt5);
    r.recallAt10 = roundPct(r.qa, r.recallAt10);
    r.mrr = r.qa > 0 ? Math.round((r.mrr / r.qa) * 1000) / 1000 : 0;
    r.avgLatencyMs = r.qa > 0 ? Math.round((r.avgLatencyMs / r.qa) * 100) / 100 : 0;
  }
  return {
    before,
    after,
    note: "LoCoMo10 category 1~4 with evidence; offline lexical only (no remote embedding); before=old full-scan lexical scanner, after=unified FTS5 index query",
  };
}

function roundPct(total: number, hit: number): number {
  return total > 0 ? Math.round((hit / total) * 1000) / 10 : 0;
}

async function main(): Promise<void> {
  const t0 = Date.now();
  const golden = await evalGolden();
  const locomo = evalLocomo();
  const result = {
    generatedAt: new Date().toISOString(),
    elapsedMs: Date.now() - t0,
    golden,
    locomo,
  };
  const outPath = join(process.cwd(), "..", "scratch", "eval-recall-golden-result.json");
  writeFileSync(outPath, JSON.stringify(result, null, 2), "utf8");

  const fmt = (name: string, r: GoldenRun) => {
    const p = r.positives;
    return (
      `${name}: 正例命中 ${p.hit}/${p.total} (${roundPct(p.total, p.hit)}%) · 线索判定 ${p.cueCorrect}/${p.total} · ` +
      `噪声误注入 ${r.noise.injected}/${r.noise.total} · 注入 token 均值 ${r.avgTokensInjected} · 全case均值 ${r.avgTokensPerCase} · 平均耗时 ${r.avgLatencyMs}ms`
    );
  };
  console.log("── 中文 golden 集（36 条）──");
  console.log(fmt("before(多源旧路径)", golden.before));
  console.log(fmt("after (单一索引)  ", golden.after));
  console.log("before byCategory:", JSON.stringify(golden.before.byCategory));
  console.log("after  byCategory:", JSON.stringify(golden.after.byCategory));
  console.log("── LoCoMo10（公开真实对话基准）──");
  console.log("before:", JSON.stringify(locomo.before));
  console.log("after :", JSON.stringify(locomo.after));
  console.log("result written:", outPath);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
