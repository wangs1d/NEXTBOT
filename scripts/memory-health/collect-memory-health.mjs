#!/usr/bin/env node
// 记忆健康快照：本地一键执行
//   node scripts/memory-health/collect-memory-health.mjs
// 干的事：
//   1. 把 server-collect.cjs 推到线上服务器执行（只读生产库；召回自检在 /tmp 库副本上跑，结束即删副本）
//   2. 服务器端同时清理历史遗留临时副本、轮转 nextbot-pre-* 部署前备份（保留最新 3 份；完整事故备份永不自动删）
//   3. 快照落到 docs/memory-health/snapshots/<时间>.json（本地保留：最多 120 份且不超过 120 天，自动清理旧快照）
//   4. 重生成 docs/memory-health/README.md（最新指标 + 趋势表，随仓库一起观察）
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..");
const OUT_DIR = path.join(REPO, "docs", "memory-health");
const SNAP_DIR = path.join(OUT_DIR, "snapshots");
const HOST = process.env.NEXTBOT_SSH_HOST || "root@47.98.122.29";
const HELPER = path.join(HERE, "server-collect.cjs");
const REMOTE_HELPER = "/tmp/mh-collect.cjs";
const MAX_SNAPSHOTS = 120;
const MAX_AGE_DAYS = 120;

fs.mkdirSync(SNAP_DIR, { recursive: true });

/* 1. 远程采集 */
execFileSync("scp", ["-q", HELPER, `${HOST}:${REMOTE_HELPER}`], { stdio: "inherit" });
let stdout = "";
try {
  stdout = execFileSync(
    "ssh",
    [HOST, `NODE_PATH=/opt/nextbot/node_modules NODE_OPTIONS=--max-old-space-size=512 /usr/local/bin/node ${REMOTE_HELPER}`],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
  );
} finally {
  try {
    execFileSync("ssh", [HOST, `rm -f ${REMOTE_HELPER}`], { stdio: "ignore" });
  } catch {
    /* ignore */
  }
}
const snapshot = JSON.parse(stdout);
const stamp = snapshot.collectedAt.replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");

/* 2. 本地落盘 + 留存策略（有界） */
const snapFile = path.join(SNAP_DIR, `${stamp}.json`);
fs.writeFileSync(snapFile, JSON.stringify(snapshot, null, 2), "utf8");
pruneSnapshots();

function pruneSnapshots() {
  const files = fs
    .readdirSync(SNAP_DIR)
    .filter((f) => /^\d{8}-\d{6}\.json$/.test(f))
    .map((f) => ({ f, p: path.join(SNAP_DIR, f), t: fs.statSync(path.join(SNAP_DIR, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  const cutoff = Date.now() - MAX_AGE_DAYS * 86_400_000;
  const removed = [];
  files.forEach((item, idx) => {
    if (idx >= MAX_SNAPSHOTS || item.t < cutoff) {
      fs.rmSync(item.p, { force: true });
      removed.push(item.f);
    }
  });
  return removed;
}

/* 3. 渲染 README（最新 + 趋势） */
function spark(values) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (nums.length === 0) return "—";
  const min = Math.min(...nums);
  const max = Math.max(...nums);
  const bars = "▁▂▃▄▅▆▇█";
  return values
    .map((v) => {
      if (typeof v !== "number" || !Number.isFinite(v)) return "·";
      if (max === min) return "▄";
      return bars[Math.min(7, Math.floor(((v - min) / (max - min)) * 7))];
    })
    .join("");
}

function fmt(v, suffix = "") {
  if (v == null || v === "") return "—";
  return `${v}${suffix}`;
}

function renderReadme() {
  const files = fs
    .readdirSync(SNAP_DIR)
    .filter((f) => /^\d{8}-\d{6}\.json$/.test(f))
    .sort();
  const snaps = files.map((f) => {
    try {
      return JSON.parse(fs.readFileSync(path.join(SNAP_DIR, f), "utf8"));
    } catch {
      return null;
    }
  }).filter(Boolean);
  const latest = snapshots_last(snaps);
  const s = latest;
  const db = s.db || {};
  const svc = s.service || {};
  const st = db.byStage || {};
  const ev = s.recallEval || {};
  const nl = s.nightly || {};
  const lines = [];
  lines.push("# NextBot 记忆健康快照");
  lines.push("");
  lines.push(`> 由 \`node scripts/memory-health/collect-memory-health.mjs\` 自动生成；采集时间 ${s.collectedAt}（UTC）。只读生产库，不改数据。`);
  lines.push("");
  lines.push("## 最新快照");
  lines.push("");
  lines.push("| 指标 | 数值 | 说明 |");
  lines.push("|---|---|---|");
  lines.push(`| 节点总数 | **${fmt(db.nodes)}** | 主账号 ${fmt(db.mainActorNodes)}；版本记录 ${fmt(db.versions)} |`);
  lines.push(`| 档位分布 | active ${fmt(st.active)} / downranked ${fmt(st.downranked)} / cold ${fmt(st.cold)} / soft_deleted ${fmt(st.soft_deleted ?? 0)} / hard_deleted ${fmt(st.hard_deleted ?? 0)} | 像人化的记忆活跃度 |`);
  lines.push(`| 派生层占比 | **${db.derivedRatio != null ? (db.derivedRatio * 100).toFixed(1) : "—"}%** | ${fmt(db.derivedNodes)} 条（知识提炼 + 联想）；已打 derived 标记 ${fmt(db.derivedTagged)} 条；预算 ≤15% |`);
  lines.push(`| 记忆强度分位（主账号） | p10 ${fmt(db.strength?.p10)} / p50 ${fmt(db.strength?.p50)} / p90 ${fmt(db.strength?.p90)} / max ${fmt(db.strength?.max)} | 统一强度 S（0-1） |`);
  lines.push(`| 联想图边 | **${fmt(db.edges)}**（max 度 ${fmt(db.maxDegree)}，均值 ${fmt(db.avgDegree)}，孤立节点 ${fmt(db.isolatedNodes)}） | 关系：${Object.entries(db.edgeRelations || {}).map(([k, v]) => `${k} ${v}`).join(" / ") || "—"}；单节点上限语义 16 + 情绪 8 |`);
  lines.push(`| 指纹 / 向量 / 摘要 | maxFp ${fmt(db.maxFpChars)} 字符 · maxVec ${fmt(db.maxVecChars)} 字符 · maxSummary ${fmt(db.maxSummaryChars)} 字符 | 哈希化指纹 ${fmt(db.hashFingerprints)}/${fmt(db.nodes)}；量化向量 ${fmt(db.quantizedVectors)}/${fmt(db.nodes)}；遗留 JSON 向量 ${fmt(db.legacyJsonVectors)} |`);
  lines.push(`| 存储 | ${fmt(db.dbMB, " MB")}（WAL ${fmt(db.walMB, " MB")}） | 磁盘剩余 ${fmt(svc.diskFreeGB, " GB")} |`);
  lines.push(`| 服务进程 | ${fmt(svc.activeState)}，重启 ${fmt(svc.nRestarts)} 次，内存 ${fmt(svc.memoryMB, " MB")}（峰值 ${fmt(svc.peakMB, " MB")}） | 启动于 ${fmt(svc.startedAt)} |`);
  lines.push(`| 召回自检（抽样 ${fmt(ev.sampled)} 条） | Recall@5 **${ev.hitAt5 != null ? (ev.hitAt5 * 100).toFixed(0) + "%" : "—"}** / Recall@10 **${ev.hitAt10 != null ? (ev.hitAt10 * 100).toFixed(0) + "%" : "—"}**（含孪生等价命中；精确命中自身 ${ev.exactHitAt5 != null ? (ev.exactHitAt5 * 100).toFixed(0) + "%" : "—"}） | ${ev.method || ev.error || ""} |`);
  lines.push(`| 最近一次夜间任务 | ${fmt(nl.lastRunAt)} | 累计处理账号 ${fmt(nl.actorsProcessed)}；主账号水位 ${fmt(nl.processedDay)} |`);
  if (nl.mainActor) {
    const m = nl.mainActor;
    lines.push(`| 主账号夜报 | 降档/清理 ${fmt(m.dailyCleanupCount)} · 合并 ${fmt(m.weeklyMergedCount)} · 提炼 ${fmt(m.knowledgePromotedCount)} · 回放加固 ${fmt(m.reinforcedCount ?? 0)} · 预算归档 ${fmt(m.budgetArchivedCount ?? 0)} · 硬删 ${fmt(m.purgedHardDeleted ?? 0)} | 计划 ${fmt(m.plannedActions)} / 执行 ${fmt(m.executedActions)}；压缩率 ${fmt(m.compressionRate)} |`);
  }
  lines.push("");
  if (ev.misses && ev.misses.length) {
    lines.push("召回自检未进 Top10 的样例（供排查）：");
    for (const m of ev.misses) lines.push(`- \`${m.id}\`（派生=${m.derived}，摘要长度 ${m.len}）`);
    lines.push("");
  }
  lines.push("## 趋势（每次采集一行，旧的在上）");
  lines.push("");
  lines.push("| 采集时间(UTC) | 节点 | active | downranked | cold | soft_del | 派生% | 边 | maxDeg | 孤立 | DB MB | 内存 MB | 重启 | Recall@5 | Recall@10 |");
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const x of snaps) {
    const d = x.db || {};
    const g = d.byStage || {};
    const e = x.recallEval || {};
    lines.push(
      `| ${x.collectedAt.replace("T", " ").slice(0, 19)} | ${fmt(d.nodes)} | ${fmt(g.active)} | ${fmt(g.downranked)} | ${fmt(g.cold)} | ${fmt(g.soft_deleted ?? 0)} | ${d.derivedRatio != null ? (d.derivedRatio * 100).toFixed(1) : "—"} | ${fmt(d.edges)} | ${fmt(d.maxDegree)} | ${fmt(d.isolatedNodes)} | ${fmt(d.dbMB)} | ${fmt(x.service?.memoryMB)} | ${fmt(x.service?.nRestarts)} | ${e.hitAt5 != null ? (e.hitAt5 * 100).toFixed(0) + "%" : "—"} | ${e.hitAt10 != null ? (e.hitAt10 * 100).toFixed(0) + "%" : "—"} |`,
    );
  }
  lines.push("");
  lines.push("趋势迷你图：");
  lines.push("");
  if (snaps.length >= 2) {
    lines.push(`- 内存 MB：\`${spark(snaps.map((x) => x.service?.memoryMB))}\``);
    lines.push(`- 边数：\`${spark(snaps.map((x) => x.db?.edges))}\``);
    lines.push(`- 派生占比：\`${spark(snaps.map((x) => x.db?.derivedRatio))}\``);
    lines.push(`- 召回 Recall@5：\`${spark(snaps.map((x) => x.recallEval?.hitAt5))}\``);
  } else {
    lines.push("（再采集一次后出现）");
  }
  lines.push("");
  lines.push("## 留存与清理");
  lines.push("");
  lines.push(`- 线上库副本：召回自检用的 \`/tmp/mh-eval-*\` 在每次采集结束时强制删除；采集器每次还会清扫遗留的 \`/tmp/memsim*\`、\`/tmp/mh-eval-*\` 等自建临时文件。`);
  lines.push(`- 线上部署前备份：\`/root/backup/nextbot-pre-*\` 只保留最新 3 份，旧的自动删除；事故完整备份 \`/root/backup/human-memory-20261221-1303/\` 不在自动清理范围。`);
  lines.push(`- 本地快照：\`docs/memory-health/snapshots/\` 最多保留 ${MAX_SNAPSHOTS} 份且不超过 ${MAX_AGE_DAYS} 天，超出自动删除。`);
  lines.push("");
  fs.writeFileSync(path.join(OUT_DIR, "README.md"), lines.join("\n"), "utf8");
  return latest;
}

function snapshots_last(snaps) {
  if (!snaps.length) throw new Error("no snapshots");
  return snaps[snaps.length - 1];
}

renderReadme();
const db = snapshot.db || {};
const ev = snapshot.recallEval || {};
console.log(`[memory-health] snapshot -> ${path.relative(REPO, snapFile)}`);
console.log(`[memory-health] nodes=${db.nodes} active=${db.byStage?.active} edges=${db.edges} derived=${(db.derivedRatio * 100).toFixed(1)}% mem=${snapshot.service?.memoryMB}MB restarts=${snapshot.service?.nRestarts} recall@5=${ev.hitAt5} recall@10=${ev.hitAt10}`);
console.log(`[memory-health] server cleanup removed: ${(snapshot.cleanup || []).join(", ") || "none"}`);
console.log(`[memory-health] dashboard -> ${path.relative(REPO, path.join(OUT_DIR, "README.md"))}`);