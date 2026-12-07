#!/usr/bin/env node
/**
 * 架构红线门禁（arch-guard）
 *
 * 为什么不用 ESLint：本仓库此前没有任何 lint 设施，一次性引入 eslint +
 * typescript-eslint 会在 1600+ 文件上产出上万条历史告警，等于没设门禁。
 * 这里用零依赖的源码扫描 + **棘轮基线**（ratchet baseline）实现同等的约束力：
 *
 *   · 每条规则记录"当前违规数"，写进 arch-baseline.json
 *   · 违规数 > 基线 → 退出码 1（新债进不来）
 *   · 违规数 < 基线 → 提示更新基线（旧债还清了要记账）
 *
 * 这就是大型仓库治理技术债的标准做法：不是禁止存量，而是让存量只降不升。
 *
 * 用法：
 *   node scripts/arch-guard.mjs                 检查（CI 默认）
 *   node scripts/arch-guard.mjs --write-baseline 重新生成基线（还债后执行）
 *   node scripts/arch-guard.mjs --detail         打印违规文件明细
 */
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, relative, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const SRC = join(ROOT, "server/src");
const BASELINE_PATH = join(ROOT, "scripts/arch-baseline.json");

/**
 * 规则表。每条规则 = 一条"业务层不得直连底层能力"的架构约束。
 * scope: 只在业务目录生效的路径前缀排除。
 */
const RULES = [
  {
    id: "direct-fs-write",
    title: "业务层直接写文件",
    hint: "改用 kernel/json-store（readJson/writeJson/writeJsonStrict）或 storage/atomic-json",
    pattern: /(?<![\w.])(writeFileSync|writeFile)\(/g,
    excludeDirs: ["kernel", "storage", "config", "scripts"],
  },
  {
    id: "direct-sqlite",
    title: "业务层直连 better-sqlite3",
    hint: "改用 storage/sqlite 的 openSqlite（统一连接与迁移）",
    pattern: /new Database\(/g,
    excludeDirs: ["kernel", "storage"],
  },
  {
    id: "raw-console",
    title: "裸 console 输出",
    hint: "改用 kernel/log（结构化、可分级、可静音）",
    pattern: /console\.(log|warn|error|info|debug)\(/g,
    excludeDirs: ["kernel", "scripts"],
  },
  {
    id: "direct-env",
    title: "直读 process.env",
    hint: "改用 config（启动即校验，缺失 fail-fast）",
    pattern: /process\.env\./g,
    excludeDirs: ["kernel", "config", "scripts"],
  },
  {
    id: "raw-setInterval",
    title: "裸 setInterval 调度",
    hint: "改用 services/background-scheduler（可观测、可取消、可统一关停）",
    pattern: /(?<![\w.])setInterval\(/g,
    excludeDirs: ["kernel", "scripts"],
    excludeFiles: ["services/background-scheduler.ts"],
  },
  {
    id: "hardcoded-timezone",
    title: "硬编码时区 Asia/Shanghai",
    hint: "改用 resolveClock(actorId).timezone —— 时区是设备属性，不能猜",
    pattern: /["']Asia\/Shanghai["']/g,
    excludeDirs: ["scripts"],
  },
  {
    id: "local-clamp-def",
    title: "本地重复定义 clamp/clamp01",
    hint: "从 kernel/math 导入（NaN 语义已统一，别再各写一份）",
    pattern: /function (?:clamp|clamp01)\s*\(/g,
    excludeDirs: ["kernel"],
  },
  {
    id: "local-sleep-def",
    title: "本地重复定义 sleep",
    hint: "从 kernel/async 导入（unref 语义已统一）",
    pattern: /function sleep\s*\(/g,
    excludeDirs: ["kernel"],
  },
];

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    // .d.ts 只是类型声明，不承载实现，不计入架构债
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts") && !entry.name.endsWith(".test.ts")) {
      out.push(full);
    }
  }
  return out;
}

function isExcluded(relPath, rule) {
  const topDir = relPath.split("/")[0];
  if (rule.excludeDirs?.includes(topDir)) return true;
  // 任意层级的同名目录也排除（如 services/foo/scripts）
  if (rule.excludeDirs?.some((d) => relPath.split("/").includes(d))) return true;
  if (rule.excludeFiles?.some((f) => relPath.endsWith(f))) return true;
  return false;
}

function scan() {
  const files = walk(SRC).map((f) => ({ abs: f, rel: relative(SRC, f).split("\\").join("/") }));
  const results = new Map();

  for (const rule of RULES) {
    const hits = [];
    for (const file of files) {
      if (isExcluded(file.rel, rule)) continue;
      const text = readFileSync(file.abs, "utf8");
      const matches = text.match(rule.pattern);
      if (matches?.length) hits.push({ file: file.rel, count: matches.length });
    }
    hits.sort((a, b) => b.count - a.count);
    results.set(rule.id, {
      total: hits.reduce((n, h) => n + h.count, 0),
      files: hits.length,
      hits,
    });
  }
  return results;
}

const argv = process.argv.slice(2);
const writeBaseline = argv.includes("--write-baseline");
const showDetail = argv.includes("--detail");

const results = scan();
const baseline = existsSync(BASELINE_PATH) ? JSON.parse(readFileSync(BASELINE_PATH, "utf8")) : {};

if (writeBaseline) {
  const next = {};
  for (const rule of RULES) {
    const r = results.get(rule.id);
    next[rule.id] = { total: r.total, files: r.files };
  }
  writeFileSync(BASELINE_PATH, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  console.log(`[arch-guard] 基线已写入 ${relative(ROOT, BASELINE_PATH)}`);
  process.exit(0);
}

let failed = 0;
const rows = [];
for (const rule of RULES) {
  const r = results.get(rule.id);
  const base = baseline[rule.id];
  let status = "OK";
  if (!base) status = "新增规则";
  else if (r.total > base.total) {
    status = "↑ 恶化";
    failed++;
  } else if (r.total < base.total) status = "↓ 改善";
  rows.push({ rule, ...r, base: base?.total ?? "-", status });
}

const pad = (s, n) => String(s).padEnd(n, " ");
console.log("\n架构红线检查（棘轮基线：只许降，不许升）\n");
console.log(
  `${pad("规则", 26)}${pad("当前", 8)}${pad("基线", 8)}${pad("文件", 8)}状态`,
);
console.log("-".repeat(64));
for (const row of rows) {
  console.log(
    `${pad(row.rule.id, 26)}${pad(row.total, 8)}${pad(row.base, 8)}${pad(row.files, 8)}${row.status}`,
  );
}

if (showDetail) {
  for (const row of rows) {
    if (row.rule.id === "raw-console") continue; // 噪声太大，默认不展开
    console.log(`\n[${row.rule.id}] ${row.rule.title}`);
    console.log(`  修法：${row.rule.hint}`);
    for (const h of row.hits.slice(0, 8)) console.log(`  ${h.count.toString().padStart(3)}  ${h.file}`);
    if (row.hits.length > 8) console.log(`  ... 另有 ${row.hits.length - 8} 个文件`);
  }
}

console.log("");
if (failed > 0) {
  console.log(`[arch-guard] 失败：${failed} 条规则违规数超过基线。新债必须清掉再提交。`);
  console.log("[arch-guard] 查看明细：node scripts/arch-guard.mjs --detail");
  process.exit(1);
}
console.log("[arch-guard] 通过：没有新增架构债。");
