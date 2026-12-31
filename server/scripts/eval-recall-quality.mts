/**
 * 统一召回质量基准（离线、确定性、真实主库副本）。
 *
 * 覆盖两条路：
 *  - 隐式（implicit）：普通对话轮自动召回（无 cue）
 *  - 显式（explicit_recall）："还记得/上次说"类线索词触发
 * 每个用例给定期望命中的事实 predicate，计算 recall@1/@5/@10；
 * 负例用例断言零注入（防串台）。
 *
 * 语义向量路（线上 embedding）不在本基准内——离线只测词法/概念扩展层，
 * 这正是可确定性回归的部分；向量层的漏召回缺口会在报告中标注。
 *
 * 运行：cd server && npx tsx scripts/eval-recall-quality.mts
 * 输出：控制台报告 + data/eval-recall-quality-latest.json
 */

import { copyFile, mkdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadServerEnv } from "../src/config/load-server-env.js";
import { getDataDir } from "../src/config/data-dir.js";

loadServerEnv();

import { unifiedRecall } from "../src/agent/unified-recall.js";
import { createMemoryPrimaryService, resolvePrimaryMemoryDbPath } from "../src/memory-primary/index.js";
import { buildProfileView } from "../src/memory-primary/profile-view.js";

const ACTOR = "benchmark-recall-actor";

const SEED_FACTS: Array<{ predicate: string; value: string }> = [
  { predicate: "称呼", value: "王哥" },
  { predicate: "姓名", value: "王铭川" },
  { predicate: "居住地", value: "贵州兴义" },
  { predicate: "职业", value: "独立开发者" },
  { predicate: "作息", value: "凌晨一点后睡，上午九点起" },
  { predicate: "咖啡口味", value: "冰美式，不加糖" },
  { predicate: "饮食禁忌", value: "不吃香菜" },
  { predicate: "饮食偏好", value: "偏好酸汤火锅和牛肉粉" },
  { predicate: "宠物", value: "养了一只橘猫叫煤球" },
  { predicate: "健身目标", value: "2027 年春天前减重 5 公斤" },
  { predicate: "常去城市", value: "深圳出差多" },
  { predicate: "阅读偏好", value: "最近在看记忆系统论文" },
  { predicate: "运动习惯", value: "每周打两次羽毛球" },
  { predicate: "沟通偏好", value: "直接给结论，不要客套" },
  { predicate: "手机型号", value: "华为 Mate 60" },
];

type RecallCase = {
  label: string;
  query: string;
  /** 期望命中的事实 predicate（recall@k 判定依据）；null = 负例（期望零注入） */
  expectPredicate: string | null;
};

const CASES: RecallCase[] = [
  // ── 隐式（implicit）正例 ──
  { label: "隐式·点查(词面重叠)", query: "我家猫叫什么名字", expectPredicate: "宠物" },
  { label: "隐式·点查(生活偏好)", query: "我平时咖啡都喝什么", expectPredicate: "咖啡口味" },
  { label: "隐式·点查(运动)", query: "我的运动习惯是怎样的", expectPredicate: "运动习惯" },
  { label: "隐式·概念组扩展", query: "我住在哪个城市", expectPredicate: "居住地" },
  { label: "隐式·工作类", query: "我的工作是什么", expectPredicate: "职业" },
  { label: "隐式·阅读", query: "我最近在看什么书", expectPredicate: "阅读偏好" },
  // ── 显式（explicit_recall）正例 ──
  { label: "显式·记得类", query: "还记得我说过健身目标吗", expectPredicate: "健身目标" },
  { label: "显式·上次说类", query: "上次说的出差城市是哪个", expectPredicate: "常去城市" },
  // ── 负例：期望零注入 ──
  { label: "负例·天气", query: "明天北京天气怎么样", expectPredicate: null },
  { label: "负例·写周报", query: "帮我写一份周报", expectPredicate: null },
  { label: "负例·快递", query: "帮我查一下顺丰快递单号", expectPredicate: null },
];

function main() {}

async function run(): Promise<void> {
  const sourceDb = resolvePrimaryMemoryDbPath();
  if (!existsSync(sourceDb)) {
    console.error(`未找到主库: ${sourceDb}`);
    process.exit(1);
  }
  const tmpDir = join(tmpdir(), `eval-recall-quality-${process.pid}`);
  await mkdir(tmpDir, { recursive: true });
  const tmpDb = join(tmpDir, "memory-primary-copy.sqlite3");
  await copyFile(sourceDb, tmpDb);
  const primary = createMemoryPrimaryService(tmpDb, { embed: async () => null });

  try {
    for (const f of SEED_FACTS) {
      primary.recordFact(ACTOR, { predicate: f.predicate, value: f.value, manual: true, confidence: 0.9 });
    }
    const view = buildProfileView(primary, ACTOR);
    console.log(`\n夹具画像事实=${view.facts.length} 条（db 副本=${tmpDb}）\n`);

    const rows: Array<Record<string, unknown>> = [];
    let hitsAt1 = 0;
    let hitsAt5 = 0;
    let hitsAt10 = 0;
    let posTotal = 0;
    let negViolations = 0;
    let injectTotal = 0;

    for (const c of CASES) {
      const r = await unifiedRecall({
        actorId: ACTOR,
        query: c.query,
        scene: "prompt",
        deps: { skipSemantic: true, primary, gateway: null, persistence: null, recallIndex: null, windowText: "" },
      });
      const cue = r.cue ?? "implicit";
      const top = r.hits.map((h) => ({ relevance: h.relevance, snippet: h.snippet, source: h.source }));
      const predicateOf = (text: string): string | null => {
        for (const f of SEED_FACTS) if (text.includes(`${f.predicate}：${f.value}`) || text.includes(f.value)) return f.predicate;
        return null;
      };
      const rank = top.findIndex((h) => predicateOf(h.snippet) === c.expectPredicate);
      const injected = r.candidates.length;
      injectTotal += injected;
      if (c.expectPredicate) {
        posTotal++;
        if (rank === 0) hitsAt1++;
        if (rank >= 0 && rank < 5) hitsAt5++;
        if (rank >= 0 && rank < 10) hitsAt10++;
      } else if (injected > 0) {
        negViolations++;
      }
      const row = {
        case: c.label,
        query: c.query,
        cue,
        expect: c.expectPredicate ?? "(零注入)",
        rank: rank === -1 ? null : rank + 1,
        injected,
        topPreview: top.slice(0, 3).map((h) => `${h.source}:${h.relevance.toFixed(2)}:${h.snippet.slice(0, 40)}`),
      };
      rows.push(row);
      console.log(
        `[${row.case}] cue=${cue} 注入=${injected} 期望命中位次=${row.rank ?? "未命中"}` +
          (row.topPreview.length ? `\n    top: ${row.topPreview.join("  ||  ")}` : ""),
      );
    }

    const summary = {
      recallAt1: posTotal ? hitsAt1 / posTotal : 0,
      recallAt5: posTotal ? hitsAt5 / posTotal : 0,
      recallAt10: posTotal ? hitsAt10 / posTotal : 0,
      positiveCases: posTotal,
      negativeCases: CASES.length - posTotal,
      negativeViolations: negViolations,
      totalInjected: injectTotal,
    };
    console.log(
      `\n汇总：recall@1=${(summary.recallAt1 * 100).toFixed(0)}% recall@5=${(summary.recallAt5 * 100).toFixed(0)}% ` +
        `recall@10=${(summary.recallAt10 * 100).toFixed(0)}%  负例违规=${negViolations}/${summary.negativeCases}  总注入=${injectTotal}`,
    );
    // 部署闸门（2026-12-31）：词法路召回质量低于阈值或负例串台 → 非零退出。
    // 部署前由 deploy-ecs.ps1 0.65 步调用；语义向量路在服务器侧由 eval-recall-quality.server.mjs 把关。
    const MIN_RECALL1 = 0.8;
    if (posTotal > 0 && (summary.recallAt1 < MIN_RECALL1 || summary.negativeViolations > 0)) {
      console.error(
        `闸门未过：recall@1=${summary.recallAt1.toFixed(2)} < ${MIN_RECALL1} 或负例违规 ${summary.negativeViolations} > 0`,
      );
      process.exitCode = 1;
    }
    const outDir = getDataDir();
    await mkdir(outDir, { recursive: true });
    const outPath = join(outDir, "eval-recall-quality-latest.json");
    await writeFile(outPath, JSON.stringify({ ranAt: new Date().toISOString(), summary, rows }, null, 2), "utf8");
    console.log(`已写出: ${outPath}`);
  } finally {
    rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

await run();
