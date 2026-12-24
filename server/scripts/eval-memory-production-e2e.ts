/**
 * 记忆架构「真实生产链路」端到端前后对比基准（2026-12-24）。
 *
 * 跑真实代码链：
 *   MemoryConsolidationService（真实准入/合批/统一抽取/grounding/回灌）
 *     -> NarrativeMemoryFacade.writeDecided（主库 + bridge.writeUnified 投影）
 *     -> 真实读路径：
 *        1) prefetchProfileContext + PromptContextBuilder.assembleMemory
 *        2) BrainCenter.prototype.recall（真实 brain.recall 入口方法）
 *        3) 手动入口 writeManualFactsToPrimary / forgetManualDerivedFromPrimary
 *
 * --mode scripted：注入确定性模拟 LLM 输出（前后两次产物一致，纯比架构）。
 * --mode llm：不注入 client，走生产 unifiedLlmClient 真模型抽取。
 */
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { mkdtempSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const Database = require("better-sqlite3") as typeof import("better-sqlite3").default;

const args = process.argv.slice(2);
const mode = (args[args.indexOf("--mode") + 1] === "llm" ? "llm" : "scripted") as "scripted" | "llm";
const outIdx = args.indexOf("--out");
const outPath = outIdx >= 0 ? args[outIdx + 1]! : path.resolve(`memory-e2e-${mode}.json`);

const tmpDir = mkdtempSync(path.join(os.tmpdir(), `nb-mem-e2e-${mode}-`));
process.env.AGENT_MEMORY_UNIFIED_EXTRACT_ENABLED = "1";
process.env.AGENT_MEMORY_CONSOLIDATION_DEBOUNCE_MS = "600000";

const { loadServerEnv } = await import("../src/config/load-server-env.js");
loadServerEnv();
// 在切换到隔离数据目录前解析平台真实模型配置，再注册给统一模型层（llm 模式走真模型、记忆仍隔离在临时库）
const { resolvePrimaryLlmClientConfig } = await import("../src/external-model/resolve-provider.js");
const { registerPlatformLlmConfig } = await import("../src/external-model/unified-llm.js");
const realPlatformCfg = resolvePrimaryLlmClientConfig();
if (mode === "llm") {
  registerPlatformLlmConfig(() =>
    realPlatformCfg
      ? { apiKey: realPlatformCfg.apiKey, baseURL: realPlatformCfg.baseURL, model: realPlatformCfg.model }
      : null,
  );
}
process.env.NEXTBOT_DATA_DIR = tmpDir;
process.env.PA_DATA_DIR = tmpDir;
process.env.AGENT_AGENTIC_MEMORY_DIR = path.join(tmpDir, "agentic_memory");

const { MemoryPrimaryStore } = await import("../src/memory-primary/store.js");
const { MemoryPrimaryService } = await import("../src/memory-primary/service.js");
const { writeManualFactsToPrimary, forgetManualDerivedFromPrimary } = await import("../src/memory-primary/manual-sync.js");
const { NarrativeMemoryFacade } = await import("../src/services/narrative-memory-port.js");
const { MemoryConsolidationService } = await import("../src/services/memory-consolidation-service.js");
const { SqliteMemoryIndex } = await import("../src/agentic-memory/sqlite-memory-index.js");
const { AgenticMemoryIngestService } = await import("../src/agentic-memory/ingest.js");
const { AgenticMemoryRetrievalService } = await import("../src/agentic-memory/retrieval.js");
const { StructuredFactStore } = await import("../src/agentic-memory/structured-fact-store.js");
const { registerMemoryComponents } = await import("../src/agentic-memory/index.js");
const { prefetchProfileContext, resetProfileContextRecallForTest } = await import("../src/brain/profile-context-recall.js");
const { PromptContextBuilder } = await import("../src/agent/prompt-context-builder.js");
const { BrainCenter } = await import("../src/brain/brain-center.js");

type LlmJson = Record<string, unknown> & {
  decision?: string;
  importance?: number;
  semanticClass?: string;
  memories?: string[];
  facts?: Array<Record<string, unknown>>;
  profileOps?: unknown[];
  corrections?: unknown[];
  understandings?: unknown[];
  forget?: string[];
};

const baseEmpty = (over: Partial<LlmJson> = {}): LlmJson => ({
  decision: "remember", importance: 0.75, semanticClass: "事实",
  memories: [], facts: [], profileOps: [], corrections: [], understandings: [], forget: [],
  ...over,
});

const SCRIPTED_RULES: Array<{ anchor: string; out: LlmJson }> = [
  {
    anchor: "我住在贵阳观山湖",
    out: baseEmpty({
      importance: 0.8,
      memories: ["用户现居贵阳观山湖"],
      facts: [{ field: "居住地", value: "贵阳", temporal: "current", confidence: 0.95, evidenceQuote: "我住在贵阳观山湖" }],
    }),
  },
  {
    anchor: "上个月把工作地点换到了深圳南山",
    out: baseEmpty({
      importance: 0.78,
      memories: ["用户工作地点换到深圳南山"],
      facts: [{ field: "公司地点", value: "深圳南山", temporal: "current", confidence: 0.85, evidenceQuote: "工作地点变更至深圳南山" }],
    }),
  },
  {
    anchor: "养了一只柯基叫豆包",
    out: baseEmpty({
      importance: 0.8,
      memories: ["用户养了一只叫豆包的柯基"],
      facts: [{ field: "宠物", value: "豆包", temporal: "current", confidence: 0.95, evidenceQuote: "一只柯基叫豆包" }],
    }),
  },
  {
    anchor: "周末喜欢爬山",
    out: baseEmpty({
      importance: 0.8,
      memories: ["用户爱好是爬山"],
      facts: [{ field: "爱好", value: "爬山", temporal: "current", confidence: 0.95, evidenceQuote: "喜欢爬山" }],
    }),
  },
];

function makeScriptedClient() {
  return {
    chat: {
      completions: {
        async create(args: { messages: Array<{ role: string; content: string }> }) {
          const prompt = args.messages.map((m) => m.content).join("\n");
          const matched = SCRIPTED_RULES.filter((r) => prompt.includes(r.anchor)).map((r) => r.out);
          const merged = baseEmpty({
            decision: matched.length ? "remember" : "decay",
            importance: matched.length ? 0.8 : 0.2,
            memories: matched.flatMap((m) => m.memories ?? []),
            facts: matched.flatMap((m) => m.facts ?? []),
          });
          return { choices: [{ message: { content: JSON.stringify(merged) } }] };
        },
      },
    },
  } as any;
}

const rawInputs: string[] = [];
const results: Array<{ id: string; category: string; pass: boolean; detail: string }> = [];
const pushResult = (id: string, category: string, pass: boolean, detail: string) => {
  results.push({ id, category, pass, detail });
  console.log(`${pass ? "PASS" : "FAIL"} [${category}] ${id} — ${detail}`);
};

const ACTOR = "e2e-user-alpha";
const OTHER_ACTOR = "e2e-user-beta";

async function main() {
  const t0 = Date.now();
  const primaryStore = new MemoryPrimaryStore(path.join(tmpDir, "agentic_memory", "memory-primary.db"));
  const primary = new MemoryPrimaryService(primaryStore);
  const index = new SqliteMemoryIndex(path.join(tmpDir, "native-index.db"), "e2e-lexical");
  const ingest = new AgenticMemoryIngestService(index);
  const retrieval = new AgenticMemoryRetrievalService(index);
  const legacyDb = new Database(path.join(tmpDir, "legacy.db"));
  const factStore = new StructuredFactStore(legacyDb);

  const bridgeStub = {
    writeUnified: async (actorId: string, source: string, text: string, opts: any, unified?: any) => {
      const items = unified?.memories?.length ? unified.memories : (text ? [text] : []);
      const results: any[] = [];
      for (const item of items.slice(0, 6)) {
        const added = await index.add([{ role: "user", content: String(item) }], {
          userId: actorId, infer: false,
          metadata: { actorId, source, context: opts?.context ?? "main", sourceRole: opts?.sourceRole ?? "user", memoryDecision: "remember" },
        });
        results.push(...(added.results ?? []));
      }
      for (const f of unified?.facts ?? []) {
        factStore.applyFact({
          actorId, field: f.field, value: f.value, metadata: f.metadata, sourceRef: source, confidence: f.confidence ?? null,
          temporal: f.temporal ?? "current", eventTime: f.eventTime ?? null, validFrom: f.validFrom ?? null, validTo: f.validTo ?? null,
        }, "UnifiedExtractionHook");
      }
      return { ok: true, status: "committed", graphNodeId: null, mem0Items: results.map((r: any) => r.id) };
    },
  } as any;

  registerMemoryComponents({ primary, factStore, understandingStore: undefined, lifeModel: undefined } as any);
  resetProfileContextRecallForTest();

  const facade = new NarrativeMemoryFacade(ingest, retrieval, null, null, bridgeStub, undefined, primary);
  const consolidation = new MemoryConsolidationService({
    narrative: facade, kvSync: null, memory: index as any,
    filePath: path.join(tmpDir, "memory-candidates.json"),
  });
  if (mode === "scripted") {
    consolidation.setUnifiedClient(makeScriptedClient());
    (consolidation as any).summarizeLowSignal = async (_actor: string, text: string) => text;
  }

  const submit = (opts: { actorId?: string; id: string; text: string; sourceRole: string; highSignal: boolean; source?: string; ageMinutes?: number }) => {
    const createdAt = new Date(Date.now() - (opts.ageMinutes ?? 0) * 60_000).toISOString();
    if (opts.sourceRole === "user") rawInputs.push(opts.text);
    consolidation.submitCandidate({
      id: opts.id, actorId: opts.actorId ?? ACTOR, text: opts.text, source: opts.source ?? "chat:turn_archive",
      context: "main", highSignal: opts.highSignal, sourceRole: opts.sourceRole as any,
      createdAt, eventTime: createdAt, eventId: `turn-${opts.id}`,
    } as any);
  };
  const flush = async (actor = ACTOR) => {
    await consolidation.flushForActor(actor);
    await primary.flushVectorOutbox();
    await new Promise((r) => setTimeout(r, 50));
  };

  submit({ id: "h1", text: "上个月把工作地点换到了深圳南山，通勤挺方便的", sourceRole: "user", highSignal: true, ageMinutes: 12 });
  submit({ id: "h2", text: "我养了一只柯基叫豆包，特别黏人", sourceRole: "user", highSignal: true, ageMinutes: 10 });
  submit({ id: "h3", text: "我周末喜欢爬山，风吹着很舒服", sourceRole: "user", highSignal: true, ageMinutes: 8 });
  await flush();

  submit({ id: "a1", text: "我建议你去北京工作，互联网机会更多", sourceRole: "assistant", highSignal: false });
  submit({ id: "t1", text: "工具检索结果：北京某写字楼租金每月8000元", sourceRole: "tool", highSignal: false });
  await flush();
  submit({ id: "q1", text: "你觉得我适合去北京工作吗？", sourceRole: "user", highSignal: false });
  await flush();

  const sqlRows = <T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] =>
    primaryStore.db.prepare(sql).all(...(params as never[])) as T[];

  const linkedRows = sqlRows<{ value: string; quote: string; ev_text: string | null; role: string | null; l0_count: number }>(`
    SELECT f.value AS value, ev.quote AS quote, e.text AS ev_text, e.speaker_role AS role,
      (SELECT COUNT(*) FROM memory_source_events x WHERE x.id=ev.event_id AND x.actor_id=ev.actor_id) AS l0_count
    FROM memory_facts f JOIN memory_fact_evidence ev ON ev.fact_id = f.id AND ev.actor_id = f.actor_id
    LEFT JOIN memory_source_events e ON e.id = ev.event_id AND e.actor_id = ev.actor_id
    WHERE f.actor_id = ? AND f.status = 'active'`, ACTOR);
  const rawVerbatim = new Set(rawInputs);
  const traceable = linkedRows.filter((r) => r.l0_count > 0 && r.role === "user" && r.ev_text && rawVerbatim.has(r.ev_text) && r.ev_text.includes(r.quote)).length;
  const evidenceTraceableRate = linkedRows.length ? traceable / linkedRows.length : 0;
  pushResult("evidence_real_l0_link", "证据真实性", linkedRows.length > 0 && evidenceTraceableRate === 1,
    `active L1 证据行 ${linkedRows.length} 条，挂到真实用户原始输入 L0 的比例=${(evidenceTraceableRate * 100).toFixed(1)}%（事件行缺失数=${linkedRows.filter((r) => !r.l0_count).length}）`);

  const userL0Rows = sqlRows<{ text: string }>("SELECT text FROM memory_source_events WHERE actor_id=? AND speaker_role='user'", ACTOR);
  const l0UserCount = userL0Rows.length;
  const l0RawCount = userL0Rows.filter((r) => rawVerbatim.has(r.text)).length;
  pushResult("l0_is_raw_user_utterance", "证据真实性", l0UserCount > 0 && l0RawCount / l0UserCount >= 0.8,
    `user L0 共 ${l0UserCount} 条，逐字等于用户原始输入 ${l0RawCount} 条（原始率 ${l0UserCount ? ((l0RawCount / l0UserCount) * 100).toFixed(1) : 0}%）；非原话示例=${JSON.stringify(userL0Rows.filter((r) => !rawVerbatim.has(r.text)).slice(0, 2).map((r) => r.text.slice(0, 45)))}`);

  const nonUserL0 = sqlRows<{ speaker_role: string; expires_at: string | null }>("SELECT speaker_role, expires_at FROM memory_source_events WHERE actor_id=? AND speaker_role IN ('assistant','tool')", ACTOR);
  pushResult("low_signal_nonuser_l0_kept_with_ttl", "角色与TTL", nonUserL0.length >= 2 && nonUserL0.every((r) => !!r.expires_at),
    `低信号 assistant/tool 输入 2 条，落入 L0 且带 TTL 的有 ${nonUserL0.length} 条`);
  const questionL0 = sqlRows<{ expires_at: string | null }>("SELECT expires_at FROM memory_source_events WHERE actor_id=? AND text=?", ACTOR, "你觉得我适合去北京工作吗？");
  pushResult("user_question_timeline_ttl", "角色与TTL", questionL0.length > 0 && questionL0.every((r) => !!r.expires_at),
    `用户问题句 L0=${questionL0.length} 条，expires_at=${JSON.stringify(questionL0.map((r) => r.expires_at))}`);

  const assistantFacts = sqlRows<{ c: number }>("SELECT COUNT(*) c FROM memory_facts WHERE actor_id=? AND predicate LIKE '%建议%' AND status='active'", ACTOR)[0]!.c;
  pushResult("assistant_never_l1_fact", "角色与TTL", assistantFacts === 0, `assistant 建议句进入 L1 的条数=${assistantFacts}`);

  const builder = new PromptContextBuilder({ agentMemorySyncService: null, skillManager: null, virtualPhoneService: null });
  const promptMemoryText = async (actorId: string, query: string) => {
    resetProfileContextRecallForTest();
    const packet = await prefetchProfileContext(actorId, query, "s-e2e").catch(() => undefined);
    const mem = (builder as any).assembleMemory({
      actorId, sessionId: "s-e2e", userText: query, profileRecall: packet, personalization: {}, threadMessageCount: 6,
    }) as Record<string, string | undefined>;
    return [mem.memoryCurrentState, mem.memoryPending, mem.memoryRecall].filter(Boolean).join("\n");
  };
  const legacyCortex = {
    recall: async (actorId: string, query: string) => {
      const found = await retrieval.searchStructured(actorId, query, { context: "any" }).catch(() => []);
      return found.map((it: any, i: number) => ({
        content: String(it.text ?? it.memory ?? ""), domain: "semantic", source: "legacy_index",
        score: Number(it.score ?? (1 - i * 0.05)), sourceRole: "user",
      }));
    },
  };
  const brainRecallText = async (actorId: string, query: string, limit = 6) => {
    const res = await BrainCenter.prototype.recall.call({ memory: legacyCortex } as any, actorId, query, { limit });
    return (res.items ?? []).map((it: any) => it.content).join("\n");
  };

  const coreQueries: Array<{ query: string; expect: string }> = [
    { query: "我那只柯基狗叫什么名字", expect: "豆包" },
    { query: "我的工作地点换到哪了", expect: "深圳南山" },
    { query: "我平时有什么爱好", expect: "爬山" },
  ];
  for (const c of coreQueries) {
    const pt = await promptMemoryText(ACTOR, c.query);
    const bt = await brainRecallText(ACTOR, c.query);
    pushResult(`core_prompt_${c.expect}`, "统一召回", pt.includes(c.expect), `Prompt 包含「${c.expect}」=${pt.includes(c.expect)}`);
    pushResult(`core_brain_${c.expect}`, "统一召回", bt.includes(c.expect), `brain.recall 包含「${c.expect}」=${bt.includes(c.expect)}`);
  }

  const bgFacts = [["血型", "O型"], ["鞋码", "42"], ["手机尾号", "8899"], ["星座", "双子座"], ["车牌尾号", "7"], ["家乡县", "清镇"], ["大学专业", "自动化"], ["牙刷颜色", "蓝色"], ["键盘轴体", "茶轴"], ["显示器尺寸", "27寸"], ["水杯容量", "500毫升"], ["耳机颜色", "黑色"]];
  for (const [pred, val] of bgFacts) writeManualFactsToPrimary(primary, ACTOR, `${pred}：${val}`);
  const evOnly = primary.recordEvent(ACTOR, { speakerRole: "user", text: "我的布偶猫叫雪球，今年三岁了", eventTime: new Date(Date.now() - 3600_000).toISOString() });
  primary.recordFact(ACTOR, { predicate: "宠物昵称", value: "雪球", sourceEventId: evOnly.id, observedAt: evOnly.eventTime, evidence: { quote: "我的布偶猫叫雪球", eventId: evOnly.id, sourceRole: "user" } });
  const pOnlyText = await promptMemoryText(ACTOR, "我的布偶猫雪球叫什么名字");
  const bOnlyText = await brainRecallText(ACTOR, "布偶猫 雪球 名字");
  pushResult("primary_only_fact_in_prompt", "统一召回", pOnlyText.includes("雪球"), `仅主库事实「雪球」在 Prompt 出现=${pOnlyText.includes("雪球")}`);
  pushResult("primary_only_fact_in_brain_recall", "统一召回", bOnlyText.includes("雪球"), `仅主库事实「雪球」在 brain.recall 出现=${bOnlyText.includes("雪球")}`);

  const otherBrain = await brainRecallText(OTHER_ACTOR, "宠物 雪球 豆包 住址", 10);
  const otherPrompt = await promptMemoryText(OTHER_ACTOR, "我的猫叫什么、我住哪");
  pushResult("cross_account_isolation_read", "跨账号隔离", !otherBrain.includes("雪球") && !otherBrain.includes("豆包") && !otherPrompt.includes("贵阳"),
    `其他账号读不到雪球/豆包/贵阳=${!otherBrain.includes("雪球") && !otherPrompt.includes("贵阳")}`);

  writeManualFactsToPrimary(primary, ACTOR, "我不喜欢香菜");
  const badCilantro = sqlRows<{ c: number }>("SELECT COUNT(*) c FROM memory_facts WHERE actor_id=? AND predicate IN ('喜欢','偏好','饮食偏好') AND value='香菜' AND polarity='positive' AND status='active'", ACTOR)[0]!.c;
  pushResult("manual_negation_not_positive", "手动防污染", badCilantro === 0, `"我不喜欢香菜" 产生正向喜欢香菜条数=${badCilantro}`);

  writeManualFactsToPrimary(primary, ACTOR, "喜欢：面条");
  const dirtyNoodle = sqlRows<{ value: string }>("SELECT value FROM memory_facts WHERE actor_id=? AND predicate='喜欢' AND status='active'", ACTOR).filter((r) => r.value.startsWith("：") || r.value.startsWith(":"));
  pushResult("manual_no_dirty_colon_duplicate", "手动防污染", dirtyNoodle.length === 0, `冒号脏值条数=${dirtyNoodle.length}`);

  const beforeEdit = "我喜欢喝手冲咖啡";
  writeManualFactsToPrimary(primary, ACTOR, beforeEdit);
  forgetManualDerivedFromPrimary(primary, ACTOR, beforeEdit, "e2e_same_value_edit");
  const reSame = writeManualFactsToPrimary(primary, ACTOR, beforeEdit);
  pushResult("manual_same_value_edit_succeeds", "遗忘可逆性", reSame.written > 0, `同值编辑重写成功=${reSame.written} 条`);

  primary.forget(ACTOR, { predicate: "居住地", reason: "e2e_forget_old_city" });
  const forgotPromptText = await promptMemoryText(ACTOR, "我住在哪里");
  pushResult("forgotten_field_absent_from_prompt", "遗忘生效", !forgotPromptText.includes("贵阳"), `遗忘居住地后 Prompt 含旧值「贵阳」=${forgotPromptText.includes("贵阳")}`);

  const nowIso = new Date(Date.now() + 1000).toISOString();
  const moveEv = primary.recordEvent(ACTOR, { speakerRole: "user", text: "我现在搬到杭州滨江了，住杭州", eventTime: nowIso });
  const relearnOutcome = primary.recordFact(ACTOR, { predicate: "居住地", value: "杭州", sourceEventId: moveEv.id, observedAt: nowIso, evidence: { quote: "我现在搬到杭州滨江了，住杭州", eventId: moveEv.id, sourceRole: "user" } });
  pushResult("explicit_new_statement_relearns_after_forget", "遗忘可逆性", relearnOutcome.ok, `新陈述搬到杭州可重学=${relearnOutcome.ok}`);

  primary.forget(ACTOR, { predicate: "宠物昵称", keyword: "雪球", reason: "e2e_forget_pet" });
  const afterForgetPetPrompt = await promptMemoryText(ACTOR, "我的布偶猫雪球叫什么");
  pushResult("primary_forget_not_leaked_by_prompt", "遗忘生效", !afterForgetPetPrompt.includes("雪球"), `主库忘记雪球后 Prompt 仍含雪球=${afterForgetPetPrompt.includes("雪球")}`);

  const groups = new Map<string, { total: number; pass: number }>();
  for (const r of results) {
    const g = groups.get(r.category) ?? { total: 0, pass: 0 };
    g.total++; if (r.pass) g.pass++;
    groups.set(r.category, g);
  }
  const summary = {
    label: `${mode}-${process.env.MEM_EVAL_LABEL ?? "run"}`,
    generatedAt: new Date().toISOString(), durationMs: Date.now() - t0, mode,
    total: results.length, passed: results.filter((r) => r.pass).length,
    passRate: Number((results.filter((r) => r.pass).length / results.length).toFixed(4)),
    byCategory: Object.fromEntries([...groups.entries()].map(([k, v]) => [k, { ...v, passRate: Number((v.pass / v.total).toFixed(4)) }])),
    metrics: { evidenceTraceableRate: Number(evidenceTraceableRate.toFixed(4)), l0UserRawUtteranceRate: Number((l0RawCount / Math.max(1, l0UserCount)).toFixed(4)) },
  };
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify({ summary, cases: results }, null, 2), "utf8");
  console.log(`\n=== SUMMARY ${summary.passed}/${summary.total} (${(summary.passRate * 100).toFixed(1)}%) ===`);
  console.log(`JSON -> ${outPath}`);
  try { primaryStore.close(); legacyDb.close(); } catch { /* ignore */ }
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
