/**
 * 统一记忆召回内核 · 两场景前后实测（可重复执行）
 *
 * 场景①（过度召回）：用户问「我叫什么名字」
 *   改造前：旧 prefetch 主库链路（buildPrimarySyncCandidates + searchPrimaryRecallCandidates）
 *           把 search 返回的全部 active 事实不论相关度固定标 relevance=0.86 进 prompt，
 *           生日/年龄/职业/居住地等全部被注入。
 *   改造后：MemoryRecallKernel 槽位硬约束（slot=姓名）+ 常驻称呼，只注入 称呼 + 姓名。
 *
 * 场景②（召回缺失）：用户问「我持仓最重的是哪个股票」（工具调用 brain.recall）
 *   改造前：持仓事实只存在于旧 structured_facts（画像写入路径），主库非空后一次性迁移不再执行，
 *           主库只有 2 条事实 → brain.recall（只查主库）查不到 → 回答「不知道」。
 *   改造后：启动增量同步把旧画像事实幂等补迁入主库（单值槽位唯一/带 category=finance），
 *           MemoryRecallKernel 槽位约束（slot=持仓，谓词同义词「重仓股」归槽）命中持仓事实；
 *           prompt 预取（scene=prompt）与工具（scene=tool）走同一内核都拿得到，且不夹带生日/年龄。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { MemoryPrimaryService } from "../src/memory-primary/service.js";
import { MemoryPrimaryStore } from "../src/memory-primary/store.js";
import { getMemoryRecallKernel, planMemoryQuery, selectByTopP, setRecallRerankerForTest } from "../src/memory-primary/recall-kernel.js";
import { queryProfileView, queryProfileViewDynamic } from "../src/memory-primary/profile-view.js";
import { getMemoryWriteGateway } from "../src/memory-primary/write-gateway.js";
import { canonicalSlotForPredicate } from "../src/memory-primary/profile-slots.js";
import { primaryFactCandidate, recallResultToPromptCandidates } from "../src/agent/primary-memory-candidates.js";
import type { MemoryContextCandidate } from "../src/agent/memory-context-candidate.js";
import { compileMemoryContext } from "../src/agent/memory-context-compiler.js";
import { registerMemoryComponents } from "../src/agentic-memory/index.js";
import { unifiedRecall } from "../src/agent/unified-recall.js";

const NOW = "2026-12-25T10:00:00.000Z";
const ACTOR = "scenario-user-king";

// 测试用 Agent 精排替身：模拟真实 LLM 对 query↔候选做动态相关性判断（生产走 unified LLM reranker）。
setRecallRerankerForTest(async (query, texts) =>
  texts.map((text, index) => {
    let relevance = 0;
    if (/名字|姓名|叫什么/.test(query)) {
      if (/姓名：/.test(text)) relevance = 1;
      else if (/称呼：/.test(text)) relevance = 0.3;
    } else if (/持仓|重仓|股票|仓位/.test(query)) {
      if (/茅台|宁德|航天|持仓：|重仓股：|主要仓位：/.test(text)) relevance = 1;
    }
    return { index, relevance };
  }),
);

interface SeedFact {
  predicate: string;
  value: string;
  category?: string | null;
  /** 模拟真实用户原话证据（FTS 会同步索引原话，动态 query 可直接词面命中） */
  statement?: string;
}

/** 测试用确定性词法向量：按中文单字/英文词哈希到 64 维，让 BM25+向量混合检索在无远端 embedding 时也能跑通。 */
function lexicalEmbed(inputs: string[]): Promise<number[][]> {
  const dim = 64;
  return Promise.resolve(inputs.map((text) => {
    const v = new Array<number>(dim).fill(0);
    const s = text.toLowerCase();
    for (const ch of s.match(/[\u4e00-\u9fa5]/g) ?? []) {
      const h = ch.codePointAt(0)! % dim;
      v[h] += 1;
    }
    for (const w of s.match(/[a-z0-9]{2,}/g) ?? []) {
      let sum = 0;
      for (let i = 0; i < w.length; i++) sum = (sum * 31 + w.charCodeAt(i)) % 100000;
      v[sum % dim] += 1;
    }
    const norm = Math.sqrt(v.reduce((a, b) => a + b * b, 0)) || 1;
    return v.map((x) => x / norm);
  }));
}

function newPrimary(dbPath: string): MemoryPrimaryService {
  return new MemoryPrimaryService(new MemoryPrimaryStore(dbPath), {
    now: () => NOW,
    embed: lexicalEmbed,
  });
}

function seedPrimary(primary: MemoryPrimaryService, facts: SeedFact[]): void {
  for (const f of facts) {
    let sourceEventId: string | undefined;
    if (f.statement) {
      sourceEventId = primary.recordEvent(ACTOR, {
        speakerRole: "user",
        text: f.statement,
        eventTime: "2026-12-20T08:00:00.000Z",
        observedAt: "2026-12-20T08:00:00.000Z",
      }).id;
    }
    const res = primary.recordFact(ACTOR, {
      entity: "user",
      predicate: f.predicate,
      value: f.value,
      temporal: "current",
      confidence: 0.95,
      category: f.category ?? null,
      manual: true,
      observedAt: "2026-12-20T08:00:00.000Z",
      sourceRef: "scenario_seed",
      ...(sourceEventId
        ? { sourceEventId, evidence: { quote: f.statement!, eventId: sourceEventId, speakerRole: "user" as const } }
        : {}),
    });
    assert.equal(res.ok, true, `seed ${f.predicate} failed`);
  }
}

/** 改造前旧链路（测试内复刻历史行为）：search 命中即固定 relevance 0.86 全量注入 + 常驻称呼，无槽位/相关度门控。 */
async function legacyPrefetch(primary: MemoryPrimaryService, query: string): Promise<MemoryContextCandidate[]> {
  const out = new Map<string, MemoryContextCandidate>();
  const active = primary.listFacts(ACTOR, { status: "active", limit: 500 });
  for (const f of active) {
    if (f.predicate === "称呼" && f.temporal === "current") {
      out.set(f.id, primaryFactCandidate(primary, ACTOR, f, { relevance: 1, reason: "resident_address_primary", explicit: true, required: true }));
    }
  }
  // 复刻历史行为：旧 search 无相关性门控，只要 query 命中就按固定 0.86 把当时全部 active 事实一并返回
  for (const f of active) {
    if (out.has(f.id)) continue;
    out.set(f.id, primaryFactCandidate(primary, ACTOR, f, { relevance: 0.86, reason: "primary_search_semantic", explicit: false }));
  }
  return [...out.values()]
    .sort((a, b) => Number(!!b.required) - Number(!!a.required) || Number(!!b.explicit) - Number(!!a.explicit) || b.relevance - a.relevance)
    .slice(0, 10);
}

/** 改造后：统一召回内核 → prompt typed 候选（复刻新 prefetch 主库段）。 */
async function kernelPrefetch(primary: MemoryPrimaryService, query: string): Promise<{ candidates: MemoryContextCandidate[]; hitIds: string[] }> {
  const result = await getMemoryRecallKernel(primary).recall({ actorId: ACTOR, query, scene: "prompt", limit: 10 });
  const candidates = recallResultToPromptCandidates(primary, ACTOR, result);
  return { candidates, hitIds: result.hits.map((h) => h.text) };
}

function renderBlock(candidates: MemoryContextCandidate[]): string {
  const compiled = compileMemoryContext({}, Date.parse(NOW), undefined, { candidates });
  return [compiled.memory.memoryCurrentState, compiled.memory.memoryRecall].filter(Boolean).join("\n") || "（空：未注入任何记忆）";
}

function listFacts(candidates: MemoryContextCandidate[]): string {
  return candidates.map((c) => `${c.text} [relevance=${c.relevance}${c.explicit ? ",explicit" : ""}${c.required ? ",required" : ""}]`).join(" | ");
}

test("场景① 问「我叫什么名字」：改造前过度召回全画像 → 改造后只返回 称呼+姓名", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-scenario1-"));
  const primary = newPrimary(join(dir, "memory-primary.db"));
  seedPrimary(primary, [
    { predicate: "称呼", value: "大哥" },
    { predicate: "姓名", value: "王铭川", statement: "我叫王铭川" },
    { predicate: "年龄", value: "31岁" },
    { predicate: "生日", value: "1995年3月8日" },
    { predicate: "职业", value: "软件工程师" },
    { predicate: "居住地", value: "贵州省兴义市" },
    { predicate: "爱好", value: "跑步、摄影" },
    { predicate: "宠物", value: "柯基「豆包」" },
    { predicate: "持仓最重", value: "贵州茅台（600519，占仓位45%）" },
  ]);
  const query = "我叫什么名字";

  // 改造前
  const before = await legacyPrefetch(primary, query);
  const beforeBlock = renderBlock(before);
  console.log("\n[场景① 改造前] 候选 =", listFacts(before));
  console.log("[场景① 改造前] 注入 prompt =\n" + beforeBlock);

  // 改造后
  const plan = await planMemoryQuery(primary, ACTOR, query);
  const { candidates: after, hitIds } = await kernelPrefetch(primary, query);
  const afterBlock = renderBlock(after);
  console.log("[场景① 改造后] plan =", JSON.stringify(plan));
  console.log("[场景① 改造后] 候选 =", listFacts(after));
  console.log("[场景① 改造后] 注入 prompt =\n" + afterBlock + "\n");

  // 改造前确实过度召回
  assert.match(beforeBlock, /生日/);
  assert.match(beforeBlock, /年龄/);
  assert.match(beforeBlock, /职业/);
  assert.ok(before.length >= 7, `旧链路应把整画像都塞进 prompt，实际 ${before.length}`);

  // 动态召回：不靠槽位/整词规则约束，plan 不带硬槽位；相关性由 Agent 精排判断
  assert.deepEqual(plan.slots, []);
  assert.equal(plan.mode, "semantic");
  assert.equal(afterBlock.includes("王铭川"), true);
  assert.equal(afterBlock.includes("大哥"), true);
  for (const leaked of ["生日", "年龄", "31岁", "1995", "职业", "软件工程师", "居住地", "兴义", "爱好", "宠物", "持仓", "茅台"]) {
    assert.equal(afterBlock.includes(leaked), false, `改造后不应注入「${leaked}」：${afterBlock}`);
  }
  assert.equal(after.length, 2);
  assert.ok(hitIds.some((t) => t.includes("王铭川")));

  primary.store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("场景② 问「我持仓最重的是哪个股票」：统一内核命中主库持有的持仓事实且不夹带其他槽位", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-scenario2-"));
  const primary = newPrimary(join(dir, "memory-primary.db"));
  // 单一写入：夜间/画像写入直接落主库（含 finance 分类的「重仓股」归槽 持仓）。
  seedPrimary(primary, [
    { predicate: "称呼", value: "大哥" },
    { predicate: "姓名", value: "王铭川", statement: "我叫王铭川" },
    { predicate: "年龄", value: "31岁" },
    { predicate: "生日", value: "1995年3月8日" },
    { predicate: "职业", value: "软件工程师" },
    { predicate: "居住地", value: "贵州省兴义市" },
    { predicate: "重仓股", value: "贵州茅台（600519，占持仓45%）", category: "finance" },
  ]);
  const query = "我持仓最重的是哪个股票";

  const holdingsFact = primary.listFacts(ACTOR, { status: "active", limit: 100 }).find((f) => /茅台/.test(f.value));
  assert.ok(holdingsFact, "主库应有持仓事实");
  assert.equal(holdingsFact!.category, "finance", "统一写入网关应按画像分类表打标 finance");
  console.log("[场景② 主库] 持仓事实 =", `${holdingsFact!.predicate}：${holdingsFact!.value} [category=${holdingsFact!.category}]`);

  // ── 改造后：同一内核，工具场景（brain.recall）──
  const plan = await planMemoryQuery(primary, ACTOR, query);
  const toolResult = await getMemoryRecallKernel(primary).recall({ actorId: ACTOR, query, scene: "tool", limit: 10 });
  const toolTexts = toolResult.hits.map((h) => h.text);
  console.log("[场景② 改造后] plan =", JSON.stringify(plan));
  console.log("[场景② 改造后] brain.recall（内核 tool）=", toolTexts.join(" | "));
  assert.deepEqual(plan.slots, []);
  assert.equal(plan.mode, "semantic");
  assert.ok(toolTexts.some((t) => /贵州茅台/.test(t)), "工具召回必须命中持仓");
  // 只允许 称呼(工具随附) + 持仓；不夹带生日/年龄/职业/居住地
  for (const leaked of ["生日", "年龄", "31岁", "1995", "职业", "软件工程师", "居住地", "兴义"]) {
    assert.equal(toolTexts.some((t) => t.includes(leaked)), false, `工具结果不应夹带「${leaked}」：${toolTexts.join(" | ")}`);
  }

  // ── 改造后：同一内核，prompt 预取场景（即使模型不调工具也能直接答）──
  const { candidates: promptCands } = await kernelPrefetch(primary, query);
  const promptBlock = renderBlock(promptCands);
  console.log("[场景② 改造后] 注入 prompt =\n" + promptBlock + "\n");
  assert.match(promptBlock, /贵州茅台/);
  assert.equal(/生日|年龄|31岁|1995|职业|软件工程师|兴义/.test(promptBlock), false);

  // ── 画像视图 = 主库投影（画像面板 / profile.query 同源）──
  const financeView = queryProfileView(primary, ACTOR, { tag: "finance" });
  assert.equal(financeView.matchedBy, "tag");
  assert.ok(financeView.facts.some((f) => /贵州茅台/.test(f.value)));
  const byKeyword = await queryProfileViewDynamic(primary, ACTOR, { keyword: "持仓最重" });
  assert.equal(byKeyword.matchedBy, "search");
  assert.ok(byKeyword.facts.some((f) => /贵州茅台/.test(f.value)));

  primary.store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("真实接线：unifiedRecall 直接调用两个场景（主库已注册）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-wire-"));
  const primary = newPrimary(join(dir, "memory-primary.db"));
  seedPrimary(primary, [
    { predicate: "称呼", value: "大哥" },
    { predicate: "姓名", value: "王铭川", statement: "我叫王铭川" },
    { predicate: "年龄", value: "31岁" },
    { predicate: "生日", value: "1995年3月8日" },
    { predicate: "职业", value: "软件工程师" },
    { predicate: "居住地", value: "贵州省兴义市" },
    { predicate: "重仓股", value: "贵州茅台（600519，占持仓45%）" },
  ]);
  registerMemoryComponents({ primary });
  try {
    const w1 = await unifiedRecall({ actorId: ACTOR, query: "我叫什么名字", scene: "prompt", scope: "all", limit: 8, disableImplicit: true, deps: { primary, skipSemantic: true, persistence: null, gateway: null, windowText: "" } });
    const b1 = w1.hits.map((h) => h.text).join("\n");
    console.log("\n[接线实测·场景①] 注入 =\n" + b1);
    assert.match(b1, /王铭川/);
    // 2026-12-31：称呼（大哥）不再由 unifiedRecall 随附——resident_address 命中
    // 会以满分占住 recall@1 与条目名额（基准实测每个 query top1 都被「称呼」占据）。
    // 称呼由稳定层【常驻画像】承担 + builder 恒带字段保真检查兜底。
    assert.doesNotMatch(b1, /大哥/);
    assert.equal(/生日|年龄|31岁|1995|职业|软件工程师|居住地|兴义|茅台/.test(b1), false, b1);

    const w2 = await unifiedRecall({ actorId: ACTOR, query: "我持仓最重的是哪个股票", scene: "tool", scope: "primary", limit: 8, deps: { primary, skipSemantic: true } });
    const b2 = w2.hits.map((h) => h.text).join("\n");
    console.log("[接线实测·场景②] 注入 =\n" + b2);
    assert.match(b2, /贵州茅台/);
    assert.equal(/生日|年龄|31岁|1995|职业|软件工程师|居住地|兴义/.test(b2), false, b2);
  } finally {
    registerMemoryComponents({ primary: null });
    primary.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("统一写入网关：同槽位同义谓词只保留一条 active current（持仓 vs 重仓股）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-gateway-"));
  const primary = newPrimary(join(dir, "memory-primary.db"));
  const gateway = getMemoryWriteGateway(primary);
  const r1 = gateway.writeFact(ACTOR, { predicate: "重仓股", value: "贵州茅台（600519）", manual: true, sourceRef: "scenario" });
  assert.equal(r1.ok, true);
  const r2 = gateway.writeFact(ACTOR, { predicate: "持仓最重", value: "宁德时代（300750）", manual: true, sourceRef: "scenario" });
  assert.equal(r2.ok, true);
  assert.equal(r1.ok && r2.ok ? r2.superseded.length : -1, 1, "同槽位旧同义谓词应退为历史");
  const active = primary.listFacts(ACTOR, { status: "active", limit: 100 }).filter((f) => /茅台|宁德/.test(f.value));
  assert.equal(active.length, 1);
  assert.match(active[0]!.value, /宁德时代/);

  // 语义模式（无明确槽位）不会顺带泄露敏感财务事实
  const vague = await getMemoryRecallKernel(primary).recall({ actorId: ACTOR, query: "最近有什么推荐", scene: "prompt" });
  assert.equal(vague.hits.some((h) => /宁德|茅台/.test(h.text)), false, "未明确问起财务时不得召回持仓");

  primary.store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("动态内核：全新谓词「主要仓位」不在任何槽位/别名表中，也能靠 query + Agent 精排召回", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-dynamic-newpred-"));
  const primary = newPrimary(join(dir, "memory-primary.db"));
  seedPrimary(primary, [
    { predicate: "称呼", value: "大哥" },
    { predicate: "年龄", value: "31岁" },
    { predicate: "主要仓位", value: "航天电子（600879）" },
  ]);
  const res = await getMemoryRecallKernel(primary).recall({ actorId: ACTOR, query: "我主要仓位是什么", scene: "tool", limit: 10 });
  const text = res.hits.map((h) => h.text).join(" | ");
  assert.match(text, /航天电子/);
  assert.equal(res.hits.some((h) => /31岁/.test(h.text)), false, `不应夹带年龄：${text}`);
  primary.store.close();
  rmSync(dir, { recursive: true, force: true });
});

test("Top-P 动态保留：分数集中只留 1 条，多条并列高分保留多条，且受 floor/max 约束", () => {
  const opts = { p: 0.85, tau: 0.1, min: 1, max: 4, floor: 0.6 };
  const concentrated = [{ id: "a", s: 1 }, { id: "b", s: 0.2 }, { id: "c", s: 0.1 }];
  assert.deepEqual(selectByTopP(concentrated, (x) => x.s, opts).map((x) => x.id), ["a"]);
  const tied = [{ id: "a", s: 1 }, { id: "b", s: 1 }, { id: "c", s: 1 }, { id: "d", s: 1 }, { id: "e", s: 0.2 }];
  assert.deepEqual(selectByTopP(tied, (x) => x.s, opts).map((x) => x.id), ["a", "b", "c", "d"]);
  const allLow = [{ id: "a", s: 0.5 }, { id: "b", s: 0.4 }];
  assert.deepEqual(selectByTopP(allLow, (x) => x.s, opts), []);
});

test("回归：旧夜间抽取的整句自由文本不能因为含「股票」归到持仓单值槽位并顶掉真实持仓", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-slot-guard-"));
  const primary = newPrimary(join(dir, "memory-primary.db"));
  const gateway = getMemoryWriteGateway(primary);
  const real = gateway.writeFact(ACTOR, { predicate: "持仓", value: "航天电子，近期亏损腰斩、闲钱紧张", manual: true, sourceRef: "scenario" });
  assert.equal(real.ok, true);
  const noise = gateway.writeFact(ACTOR, {
    predicate: "用户持有A股股票有股票持",
    value: "用户持有A股股票，有股票持仓",
    manual: false,
    epistemic: "inferred",
    confidence: 0.55,
    sourceRef: "nightly-extract",
  });
  // 记忆板块写入准入（2026-12-31）：自动通道的整句自由谓词直接拒收，不再落画像事实
  assert.equal(noise.ok, false);
  assert.equal(noise.ok ? "" : noise.reason, "non_profile_board_field");
  assert.notEqual(canonicalSlotForPredicate("用户持有A股股票有股票持"), "持仓");
  assert.equal(primary.listFacts(ACTOR, { status: "all", limit: 100 }).length, 1, "噪声不应产生任何事实行");
  const active = primary.listFacts(ACTOR, { status: "active", limit: 100 }).filter((f) => f.predicate === "持仓");
  assert.equal(active.length, 1);
  assert.match(active[0]!.value, /航天电子/);

  primary.store.close();
  rmSync(dir, { recursive: true, force: true });
});