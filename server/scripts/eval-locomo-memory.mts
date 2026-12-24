/**
 * LOCOMO 公开基准（snap-research/locomo locomo10.json）真实链路评测（逐轮生产粒度写入版）。
 *
 * 写入粒度与生产一致：每条对话消息作为一条真实 L0 事件，逐条走生产 extractUnified + writeDecided，
 * 抽取结果缓存到磁盘（docs/cache/locomo-turns-sample{idx}-v3.json），检索对照迭代不重花抽取费用。
 * 模拟长期会话跨越数月：对生成的情景执行生产 promoteEpisode（等价夜间巩固），避免临时情景 TTL 过期。
 *
 * 三臂共享同一主库、同一 top-12 行上下文预算、同一作答与裁判模型（deepseek-flash）：
 * - before：改造前扁平 primary.search top-12（窄 includeHistory 正则）。
 * - before_l0：扁平 primary.search + L0 原文词法交错 top-12（同等 L0 原文访问权对照臂）。
 * - after：新架构统一候选（queryGraph 多跳 + buildPrimarySyncCandidates 双时态 + searchPrimaryRecallCandidates 含 L0 原文溯源）top-12。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { loadServerEnv } = await import("../src/config/load-server-env.js");
loadServerEnv();

const args = process.argv.slice(2);
const outIdx = args.indexOf("--out");
const outPath = outIdx >= 0 ? args[outIdx + 1]! : path.resolve("../docs/locomo-conv26-results.json");
const sampleIdx = Number(process.env.LOCOMO_SAMPLE_INDEX ?? 0);

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nb-locomo-eval-"));
process.env.AGENT_MEMORY_UNIFIED_EXTRACT_ENABLED = "1";
process.env.AGENT_MEMORY_CONSOLIDATION_DEBOUNCE_MS = "600000";
process.env.NEXTBOT_DATA_DIR = tmpDir;
process.env.PA_DATA_DIR = tmpDir;
process.env.AGENT_AGENTIC_MEMORY_DIR = path.join(tmpDir, "agentic_memory");

const OpenAI = (await import("openai")).default;
const { extractUnified } = await import("../src/agentic-memory/unified-extractor.js");
const { registerPlatformLlmConfig } = await import("../src/external-model/unified-llm.js");
const { MemoryPrimaryStore } = await import("../src/memory-primary/store.js");
const { MemoryPrimaryService, factText, parseAsOf, isPastQuery } = await import("../src/memory-primary/service.js");
const { NarrativeMemoryFacade } = await import("../src/services/narrative-memory-port.js");
const { buildPrimarySyncCandidates, searchPrimaryRecallCandidates, searchSourceEventVerbatimCandidates } = await import("../src/agent/primary-memory-candidates.js");

const apiKey = process.env.OPENAI_API_KEY!;
const baseURL = "https://api.deepseek.com/v1";
const model = "deepseek-flash";
registerPlatformLlmConfig(() => ({ apiKey, baseURL, model }));

const oai = new OpenAI({ apiKey, baseURL, maxRetries: 3, timeout: 90_000 });
const unifiedClient = {
  chat: {
    completions: {
      create: (body: Record<string, unknown>, opts?: unknown) =>
        oai.chat.completions.create({ ...body, reasoning_effort: "low" } as never, opts as never),
    },
  },
} as never;

async function chat(prompt: string, maxTokens = 1200): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const r = await oai.chat.completions.create({
        model, temperature: 0, max_tokens: maxTokens, reasoning_effort: "low",
        messages: [{ role: "user", content: prompt }],
      } as never);
      const txt = (r.choices[0]?.message?.content ?? "").trim();
      if (txt) return txt;
      if (attempt < 4) continue;
      return txt;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (attempt === 4) return `ERROR: ${msg.slice(0, 120)}`;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
  return "";
}

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
function parseLocomoDate(s: string): string {
  const m = s.match(/(\d{1,2}):(\d{2})\s*(am|pm)\s+on\s+(\d{1,2})\s+([A-Za-z]+),?\s*(\d{4})/i);
  if (!m) return "2023-05-08T12:00:00.000Z";
  let hour = Number(m[1]) % 12;
  if (m[3].toLowerCase() === "pm") hour += 12;
  const day = Number(m[4]);
  const mon = MONTHS[m[5]!.slice(0, 3).toLowerCase()] ?? 5;
  const year = Number(m[6]);
  return new Date(Date.UTC(year, mon - 1, day, hour, Number(m[2]))).toISOString();
}

const cachePath = path.resolve(`../docs/cache/locomo-turns-sample${sampleIdx}-v3.json`);

async function main() {
  const data = JSON.parse(fs.readFileSync("E:/ws-project/NextBot/eval-data/locomo10.json", "utf8"));
  const sample = data[sampleIdx];
  const sampleId: string = sample.sample_id;
  const actor = `locomo-${sampleId}-user`;
  const conv = sample.conversation;
  const sessionNums = Object.keys(conv)
    .map((k) => (/^session_(\d+)$/.test(k) ? Number(k.match(/\d+/)![0]) : null))
    .filter((x): x is number => x !== null)
    .sort((a, b) => a - b);

  interface FlatTurn { session: number; iso: string; diaId: string; speaker: string; text: string; full: string }
  const flatTurns: FlatTurn[] = [];
  for (const n of sessionNums) {
    const iso = parseLocomoDate(String(conv[`session_${n}_date_time`] ?? ""));
    for (const t of (conv[`session_${n}`] as Array<{ speaker: string; dia_id: string; text: string }>)) {
      flatTurns.push({ session: n, iso, diaId: t.dia_id, speaker: t.speaker, text: t.text, full: `${t.speaker}: ${t.text}` });
    }
  }
  console.log(`LOCOMO ${sampleId}: sessions=${sessionNums.length}, turns=${flatTurns.length}, qa=${sample.qa.length}`);

  const primaryStore = new MemoryPrimaryStore(path.join(tmpDir, "primary.db"));
  let clockIso = flatTurns[0]!.iso;
  const primary = new MemoryPrimaryService(primaryStore, { now: () => clockIso });
  const facade = new NarrativeMemoryFacade(null, null, null, null, null, undefined, primary);

  let extractions: Array<Awaited<ReturnType<typeof extractUnified>>> | null = null;
  if (fs.existsSync(cachePath)) {
    extractions = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    console.log(`[cache] loaded ${extractions!.length} turn extractions from cache`);
  }
  const tIngest0 = Date.now();
  if (!extractions) {
    const arr: Array<Awaited<ReturnType<typeof extractUnified>>> = new Array(flatTurns.length).fill(null);
    let nextIdx = 0;
    const workers = Array.from({ length: 12 }, async () => {
      while (nextIdx < flatTurns.length) {
        const i = nextIdx++;
        const ft = flatTurns[i]!;
        const sourceRef = `locomo:${sampleId}:s${ft.session}`;
        arr[i] = await extractUnified(ft.full, {
          client: unifiedClient, model, actorId: actor, now: new Date(ft.iso),
          sourceRef, sourceEventId: ft.diaId,
          sources: [{ id: ft.diaId, text: ft.full, sourceRef, observedAt: ft.iso, role: "user" }],
        });
        if ((i + 1) % 40 === 0) console.log(`[extract-turn] ${i + 1}/${flatTurns.length} (${((Date.now() - tIngest0) / 1000).toFixed(0)}s)`);
      }
    });
    await Promise.all(workers);
    extractions = arr;
    fs.mkdirSync(path.dirname(cachePath), { recursive: true });
    fs.writeFileSync(cachePath, JSON.stringify(extractions, null, 2));
  }

  for (let i = 0; i < flatTurns.length; i++) {
    const ft = flatTurns[i]!;
    clockIso = new Date(Date.parse(ft.iso) + i * 1000).toISOString();
    const u = extractions[i] ?? undefined;
    await facade.writeDecided(actor, ft.full, `locomo:${sampleId}:s${ft.session}`, {
      context: "main", highSignal: true, sourceRole: "user",
      sourceEventId: ft.diaId, eventTime: ft.iso, observedAt: ft.iso,
      evidenceSources: [{ id: ft.diaId, sourceEventId: ft.diaId, text: ft.full, sourceRef: `locomo:${sampleId}:s${ft.session}`, role: "user", eventTime: ft.iso, observedAt: ft.iso }],
    }, u);
  }
  for (const ep of primary.listEpisodes(actor, { includeExpired: true })) primary.promoteEpisode(actor, ep.id);
  clockIso = "2024-06-30T12:00:00.000Z";
  const lastSessionIso = flatTurns[flatTurns.length - 1]!.iso;

  let embeddedTotal = 0;
  for (let i = 0; i < 80; i++) {
    const r = await primary.flushVectorOutbox(64).catch(() => ({ embedded: 0, failed: 0 }));
    embeddedTotal += r.embedded;
    if (r.embedded === 0) break;
  }

  const activeFacts = primary.listFacts(actor, { status: "active", limit: 5000 }).length;
  const allFacts = primary.store.listRecallFacts(actor, { includeHistory: true, limit: 5000 }).length;
  const l0Count = primary.store.listEvents(actor, 5000).length;
  const permEp = primary.listEpisodes(actor).length;
  console.log(`[ingest] L0=${l0Count}, activeL1=${activeFacts}, allL1=${allFacts}, permanentEpisodes=${permEp}, embeddedOutbox=${embeddedTotal}, wallMs=${Date.now() - tIngest0}`);

  const renderSearch = (items: Awaited<ReturnType<typeof primary.search>>) =>
    items.map((it) => {
      if (it.kind === "fact" && it.fact) {
        const f = it.fact;
        const ent = f.entity !== "user" ? `${f.entity} | ` : "";
        return `(${f.observedAt.slice(0, 10)}) ${ent}${factText(f)}`;
      }
      if (it.episode) return `(${it.episode.occurredAt.slice(0, 10)}) ${it.episode.summary}`;
      return it.text;
    });

  const BUDGET_LINES = 12;
  async function retrieveBefore(q: string): Promise<string[]> {
    const found = await primary.search(actor, q, {
      limit: BUDGET_LINES, includeHistory: /以前|之前|曾经|过去/.test(q), includeAsked: true,
    }).catch(() => []);
    return renderSearch(found).slice(0, BUDGET_LINES);
  }

  async function retrieveBeforeL0(q: string): Promise<string[]> {
    const found = await primary.search(actor, q, {
      limit: BUDGET_LINES, includeHistory: false, includeAsked: true,
    }).catch(() => []);
    const l0 = searchSourceEventVerbatimCandidates(primary, actor, q, { limit: 8 }).map((c) => c.text);
    const a = renderSearch(found);
    const lines: string[] = [];
    let ia = 0, ib = 0;
    while (lines.length < BUDGET_LINES && (ia < a.length || ib < l0.length)) {
      if (ib < l0.length) lines.push(l0[ib++]!);
      if (ia < a.length) lines.push(a[ia++]!);
    }
    return lines.slice(0, BUDGET_LINES);
  }

  async function retrieveAfter(q: string): Promise<string[]> {
    const asOf = parseAsOf(q, Date.parse(clockIso)) ?? undefined;
    const lines: string[] = [];
    // 多跳关系链（最多 2 条置顶，避免淹没情景证据）
    for (const p of primary.queryGraph(actor, q, { maxHops: 4, asOf, limit: 2 })) {
      const dates = [...new Set(p.facts.map((f) => f.observedAt.slice(0, 10)))].join("/");
      lines.push(`关系链（${p.hops}跳，日期 ${dates}）：${p.text}`);
    }
    const sync = buildPrimarySyncCandidates(primary, actor, q);
    const asyncC = await searchPrimaryRecallCandidates(primary, actor, q, { limit: BUDGET_LINES }).catch(() => []);
    const ordered = [
      ...sync.candidates.filter((c) => c.reason === "primary_bitemporal_asof"),
      ...asyncC,
      ...sync.candidates.filter((c) => c.reason !== "primary_bitemporal_asof"),
    ];
    for (const c of ordered) {
      if (lines.length >= BUDGET_LINES) break;
      if (lines.some((x) => x.slice(0, 24) === c.text.slice(0, 24))) continue;
      lines.push(c.text);
    }
    // 不足预算时用扩展历史的混合 search 补齐
    if (lines.length < BUDGET_LINES) {
      const found = await primary.search(actor, q, {
        limit: BUDGET_LINES, includeHistory: isPastQuery(q) || /\b(when|where|previously|before|used to|last year|originally)\b/i.test(q),
        includeAsked: true, ...(asOf ? { asOf } : {}),
      }).catch(() => []);
      for (const l of renderSearch(found)) {
        if (lines.length >= BUDGET_LINES) break;
        if (!lines.some((x) => x.replace(/^\([^)]*\)\s*/, "").slice(0, 22) === l.replace(/^\([^)]*\)\s*/, "").slice(0, 22))) lines.push(l);
      }
    }
    return lines.slice(0, BUDGET_LINES);
  }

  type QaRow = { category: number; question: string; answer: unknown; evidence?: string[] };
  const qas: QaRow[] = sample.qa;
  interface ArmRes { pass: boolean; answer: string; ctx: string[] }
  const results: Array<QaRow & { before: ArmRes; before_l0: ArmRes; after: ArmRes }> = new Array(qas.length);
  let cursor = 0;

  async function answerOne(q: string, ctx: string[]): Promise<string> {
    const block = ctx.length ? ctx.map((l) => `- ${l}`).join("\n") : "(no relevant memories retrieved)";
    const prompt = [
      `You are answering questions about past conversations between ${conv.speaker_a} and ${conv.speaker_b}.`,
      `Reference date (latest conversation date): ${lastSessionIso.slice(0, 10)}.`,
      "Each line's leading date shows when the message/fact was observed or recorded. Resolve relative dates like 'yesterday', 'last week', 'two months ago' relative to that date.",
      "Answer ONLY from the retrieved memory context below. Keep the answer very short (a phrase, name, date, or short list, under 20 words). If the context does not support an answer, say \"I don't know\".",
      "", "Retrieved memory:", block, "", `Question: ${q}`, "Short answer:",
    ].join("\n");
    return chat(prompt, 1200);
  }

  async function judgeOne(q: string, gold: string, pred: string): Promise<boolean> {
    const prompt = `Evaluate whether the predicted answer is correct for the question compared with the gold answer.\n- Be lenient with phrasing, capitalization, date formats (e.g. "May 7, 2023" == "7 May 2023"), and paraphrases, but strict about key facts.\n- For multi-part gold answers, partial answers are NOT fully correct; require the main facts to match.\n- If gold answer is "Not mentioned" or adversarial unanswerable, a prediction that says unknown / not mentioned is CORRECT.\nQuestion: ${q}\nGold answer: ${gold}\nPredicted answer: ${pred}\nReply with ONLY "CORRECT" or "WRONG".`;
    let out = "";
    for (let t = 0; t < 3; t++) {
      out = await chat(prompt, 600);
      if (/^(CORRECT|WRONG)\b/i.test(out)) break;
    }
    return /^CORRECT\b/i.test(out);
  }

  async function runArm(q: string, gold: string, ctx: string[]): Promise<ArmRes> {
    const ans = await answerOne(q, ctx);
    const ok = await judgeOne(q, gold, ans);
    return { pass: ok, answer: ans, ctx };
  }

  const workers = Array.from({ length: 12 }, async () => {
    while (cursor < qas.length) {
      const idx = cursor++;
      const qa = qas[idx]!;
      const gold = typeof qa.answer === "string" ? qa.answer : JSON.stringify(qa.answer);
      const [bCtx, blCtx, aCtx] = await Promise.all([retrieveBefore(qa.question), retrieveBeforeL0(qa.question), retrieveAfter(qa.question)]);
      const [b, bl, a] = await Promise.all([
        runArm(qa.question, gold, bCtx), runArm(qa.question, gold, blCtx), runArm(qa.question, gold, aCtx),
      ]);
      results[idx] = { ...qa, before: b, before_l0: bl, after: a };
      if ((idx + 1) % 20 === 0 || idx + 1 === qas.length) {
        const done = results.filter(Boolean);
        const m = done.filter((r) => r.category !== 5);
        const pct = (k: "before" | "before_l0" | "after") => `${m.filter((r) => r[k].pass).length}/${m.length} (${(m.filter((r) => r[k].pass).length / (m.length || 1) * 100).toFixed(1)}%)`;
        console.log(`[qa] ${idx + 1}/${qas.length} done; cat1-4 partial -> before=${pct("before")} before_l0=${pct("before_l0")} after=${pct("after")}`);
      }
    }
  });
  await Promise.all(workers);

  const byCategory: Record<string, { n: number; beforeAcc: number; beforeL0Acc: number; afterAcc: number; beforePass: number; beforeL0Pass: number; afterPass: number }> = {};
  for (const cat of [1, 2, 3, 4, 5]) {
    const sub = results.filter((r) => r.category === cat);
    byCategory[String(cat)] = {
      n: sub.length,
      beforePass: sub.filter((r) => r.before.pass).length,
      beforeL0Pass: sub.filter((r) => r.before_l0.pass).length,
      afterPass: sub.filter((r) => r.after.pass).length,
      beforeAcc: sub.length ? +(sub.filter((r) => r.before.pass).length / sub.length * 100).toFixed(2) : 0,
      beforeL0Acc: sub.length ? +(sub.filter((r) => r.before_l0.pass).length / sub.length * 100).toFixed(2) : 0,
      afterAcc: sub.length ? +(sub.filter((r) => r.after.pass).length / sub.length * 100).toFixed(2) : 0,
    };
  }
  const mainRows = results.filter((r) => r.category !== 5);
  const accOf = (rows: typeof results, k: "before" | "before_l0" | "after") => +(rows.filter((r) => r[k].pass).length / (rows.length || 1) * 100).toFixed(2);
  const summary = {
    dataset: "LOCOMO locomo10.json",
    sampleId, granularity: "per-turn production extractUnified + writeDecided",
    judgeModel: model, answerModel: model, extractionModel: model, budgetLines: BUDGET_LINES,
    scope: `${sampleId} 全部 ${results.length} 题（主指标 cat1-4 共 ${mainRows.length} 题，cat5 对抗题 ${results.length - mainRows.length} 题单列）`,
    arms: { before: "改造前扁平 primary.search top-12", before_l0: "扁平检索+L0原文词法交错 top-12（同等L0访问权）", after: "新架构图多跳+双时态+统一混合检索含L0原文溯源 top-12" },
    ingestion: { turns: flatTurns.length, l0Count, activeFacts, allL1Facts: allFacts, permanentEpisodes: permEp, embeddedOutbox: embeddedTotal },
    mainCat1to4: {
      n: mainRows.length,
      beforePass: mainRows.filter((r) => r.before.pass).length,
      beforeL0Pass: mainRows.filter((r) => r.before_l0.pass).length,
      afterPass: mainRows.filter((r) => r.after.pass).length,
      beforeAcc: accOf(mainRows, "before"), beforeL0Acc: accOf(mainRows, "before_l0"), afterAcc: accOf(mainRows, "after"),
    },
    allCat1to5: { n: results.length, beforeAcc: accOf(results, "before"), beforeL0Acc: accOf(results, "before_l0"), afterAcc: accOf(results, "after") },
    byCategory,
  };

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify({ summary, results }, null, 2));
  console.log("FINAL_SUMMARY", JSON.stringify(summary, null, 2));
  primaryStore.close();
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  process.exit(0);
}

main().catch((e) => {
  console.error("FATAL", e);
  process.exit(1);
});
