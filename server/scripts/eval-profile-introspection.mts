/**
 * 画像元问题（"你对我的了解"）端到端实测（离线，真实数据只读副本）。
 *
 * 复现 prompt 链路的关键四层（全部走真实生产代码，不模拟）：
 *   L1 触发层：detectRecallCue + planMemoryRecall（cue 判定 / gate / 预算）
 *   L2 检索层：unifiedRecallSync（隐式自动召回，本地词法；线上另有异步语义路）
 *   L2.5 画像层：profile-introspection 模块（改动前该模块不存在 → 0 候选）
 *   L3 注入层：compileMemoryContext（唯一裁决：预算 / 去重 / 行数上限）
 *
 * 运行：cd server && npx tsx scripts/eval-profile-introspection.mts [--actor xxx]
 * 输出：控制台对比报告 + data/eval-profile-introspection-latest.json
 */

import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadServerEnv } from "../src/config/load-server-env.js";
import { getDataDir } from "../src/config/data-dir.js";

loadServerEnv();

import { detectRecallCue } from "../src/agent/recall-cue.js";
import { planMemoryRecall } from "../src/agent/recall-planner.js";
import { unifiedRecallSync } from "../src/agent/unified-recall.js";
import { compileMemoryContext, type MemoryCompileTrace } from "../src/agent/memory-context-compiler.js";
import type { MemoryContextCandidate } from "../src/agent/memory-context-candidate.js";
import { createMemoryPrimaryService, resolvePrimaryMemoryDbPath } from "../src/memory-primary/index.js";
import { buildProfileView } from "../src/memory-primary/profile-view.js";

const DEFAULT_ACTOR = "2378709729@qq.com";

function argValue(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const actorId = argValue("actor") ?? DEFAULT_ACTOR;

// 画像元问题候选层：改动前模块不存在 → introspectionCandidates 恒 0（真实旧行为）。
let collectProfileIntrospectionCandidates: ((primary: unknown, actorId: string, query: string) => MemoryContextCandidate[]) | null = null;
try {
  const mod = await import("../src/agent/profile-introspection.js");
  collectProfileIntrospectionCandidates = (mod as { collectProfileIntrospectionCandidates?: typeof collectProfileIntrospectionCandidates }).collectProfileIntrospectionCandidates ?? null;
} catch {
  /* 改动前：模块不存在，代表旧行为 */
}

const CASES = [
  { label: "元问题①", query: "你可以看看你对我的了解" },
  { label: "元问题②", query: "你了解我吗？说说你觉得我是个什么样的人" },
  { label: "点查对照", query: "我现在住在哪里？" },
  { label: "负对照", query: "明天北京天气怎么样" },
];

// 真实 primary db → tmp 只读副本
const sourceDb = resolvePrimaryMemoryDbPath();
if (!existsSync(sourceDb)) {
  console.error(`未找到主库: ${sourceDb}`);
  process.exit(1);
}
const tmpDir = join(tmpdir(), `eval-profile-introspection-${process.pid}`);
await mkdir(tmpDir, { recursive: true });
const tmpDb = join(tmpDir, "memory-primary-copy.sqlite3");
await copyFile(sourceDb, tmpDb);
const primary = createMemoryPrimaryService(tmpDb, { embed: async () => null });

// 画像夹具：真实账号画像存量过少（<8 条）时，向**副本库**种一组典型画像事实，
// 让注入层对比有信息量（真实库只读，不受影响）。
const SEED_PROFILE_FACTS: Array<{ predicate: string; value: string; sensitive?: boolean }> = [
  { predicate: "称呼", value: "王哥" },
  { predicate: "姓名", value: "王铭川" },
  { predicate: "年龄", value: "34" },
  { predicate: "居住地", value: "贵州兴义" },
  { predicate: "职业", value: "独立开发者，做 NextBot" },
  { predicate: "作息", value: "通常凌晨 1 点后睡，上午 9 点起" },
  { predicate: "咖啡口味", value: "冰美式，不加糖" },
  { predicate: "饮食禁忌", value: "不吃香菜" },
  { predicate: "饮食偏好", value: "偏好酸汤火锅和牛肉粉" },
  { predicate: "配偶", value: "小杨" },
  { predicate: "宠物", value: "养了一只橘猫叫煤球" },
  { predicate: "工作计划", value: "Q1 要上线安卓差量更新" },
  { predicate: "运动习惯", value: "每周打两次羽毛球" },
  { predicate: "阅读偏好", value: "最近在看《cluster》和记忆系统论文" },
  { predicate: "沟通偏好", value: "直接给结论，不要客套" },
  { predicate: "兴趣话题", value: "关注 LLM agent 记忆架构与 Flutter" },
  { predicate: "消费偏好", value: "数码产品买旗舰，日常消费节俭" },
  { predicate: "过敏史", value: "青霉素过敏", sensitive: true },
  { predicate: "常去城市", value: "深圳出差多" },
  { predicate: "性格自评", value: "急性子，讨厌低效会议" },
  { predicate: "手机型号", value: "华为 Mate 60" },
  { predicate: "健身目标", value: "2027 年春天前减重 5 公斤" },
];

try {
  const view = buildProfileView(primary, actorId);
  if (view.facts.length < 8) {
    for (const f of SEED_PROFILE_FACTS) {
      try {
        primary.recordFact(actorId, { predicate: f.predicate, value: f.value, manual: true, confidence: 0.9 });
      } catch { /* 夹具写入失败跳过 */ }
    }
  }
  const seededView = buildProfileView(primary, actorId);
  const profileFacts = seededView.facts;
  console.log(`\nactor=${actorId} 主库画像事实存量=${profileFacts.length} 条（db 副本=${tmpDb}）`);
  console.log(`画像层模块: ${collectProfileIntrospectionCandidates ? "已装配（改动后）" : "未装配（改动前旧行为）"}\n`);

  const results: Array<Record<string, unknown>> = [];
  for (const c of CASES) {
    const cue = detectRecallCue(c.query);
    const plan = planMemoryRecall({ text: c.query, understanding: undefined });
    let unifiedCount = 0;
    let unifiedTokens = 0;
    try {
      const r = unifiedRecallSync({
        actorId,
        query: c.query,
        scene: "prompt",
        deps: { skipSemantic: true, skipPrimary: true, primary: null },
      });
      unifiedCount = r.candidates.length;
      unifiedTokens = r.tokens;
    } catch (err) {
      console.log(`  unifiedRecallSync 失败（忽略）: ${err}`);
    }
    const introspection = collectProfileIntrospectionCandidates
      ? collectProfileIntrospectionCandidates(primary, actorId, c.query)
      : [];
    const compiled = compileMemoryContext({}, Date.now(), plan.budgetChars, {
      candidates: [...introspection] as MemoryContextCandidate[],
    });
    const injected = [compiled.memory.memoryCurrentState, compiled.memory.memoryRecall].filter(Boolean).join("\n\n");
    const trace: MemoryCompileTrace = compiled.trace;
    const row = {
      case: c.label,
      query: c.query,
      cue: cue?.kind ?? "null→implicit",
      recallGate: `${plan.trigger ? "触发" : "不触发"}/${plan.reason}`,
      budgetChars: plan.budgetChars,
      unifiedCandidates: unifiedCount,
      unifiedTokens,
      introspectionCandidates: introspection.length,
      compiledChars: compiled.chars,
      compiledLines: trace.finalIds.length,
      droppedBudget: trace.decisions.filter((d) => d.reason === "budget" || d.reason === "item_limit").length,
      injectedPreview: injected ? injected.slice(0, 400) : "(空——Agent 只能靠短上下文兜)",
    };
    results.push(row);
    console.log(
      `[${row.case}] "${row.query}"\n` +
        `  cue=${row.cue} gate=${row.recallGate} budget=${row.budgetChars}\n` +
        `  隐式召回候选=${row.unifiedCandidates}(tok=${row.unifiedTokens}) 画像候选=${row.introspectionCandidates}\n` +
        `  编译注入=${row.compiledLines} 行 / ${row.compiledChars} 字（因预算截断 ${row.droppedBudget} 条）`,
    );
    if (injected) console.log(`  注入预览: ${row.injectedPreview.replace(/\n/g, " | ").slice(0, 300)}…`);
    console.log("");
  }

  const out = { actorId, profileFactCount: profileFacts.length, introspectionModuleLoaded: !!collectProfileIntrospectionCandidates, ranAt: new Date().toISOString(), results };
  const outDir = getDataDir();
  await mkdir(outDir, { recursive: true });
  const outPath = join(outDir, "eval-profile-introspection-latest.json");
  await writeFile(outPath, JSON.stringify(out, null, 2), "utf8");
  console.log(`已写出: ${outPath}`);
} finally {
  rm(tmpDir, { recursive: true, force: true }).catch(() => {});
}
