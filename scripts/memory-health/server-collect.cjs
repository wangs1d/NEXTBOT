// 记忆健康快照采集器（在服务器上运行，由 scripts/memory-health/collect-memory-health.mjs 通过 ssh 推上去执行）
// 只读生产库；召回自检在 /tmp/mh-eval-<pid> 的库副本上进行，结束即删；同时清理历史遗留临时副本并轮转本地备份目录。
"use strict";
const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");

const DATA = "/root/.local/share/Nextbot/data";
const DB = path.join(DATA, "human-memory.sqlite");
const MAIN_ACTOR = "2378709729@qq.com";
const log = (...a) => console.error("[mh-collect]", ...a);

function sh(cmd) {
  try {
    return execSync(cmd, { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

function median(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length * 0.5)];
}
function quantile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
}

/* ── 1. 副本与临时文件清理（有界留存） ── */
function cleanup() {
  const removed = [];
  const dirs = ["/tmp"].flatMap((root) => {
    try {
      return fs.readdirSync(root).map((n) => path.join(root, n));
    } catch {
      return [];
    }
  });
  for (const p of dirs) {
    const base = path.basename(p);
    const ours =
      base.startsWith("mh-eval-") ||
      base.startsWith("memsim") ||
      ["mh-collect.cjs", "check-mem.js", "sim-sleep.js", "sim-debug.js", "sim-debug2.js", "hlms.js", "mru.js", "mc.js", "memory-strength.js"].includes(base);
    if (!ours) continue;
    try {
      fs.rmSync(p, { recursive: true, force: true });
      removed.push(p);
    } catch {
      /* ignore */
    }
  }
  // 本地备份轮转：只轮转 nextbot-pre-* 部署前备份，保留最新 3 份；完整事故备份 human-memory-* 永不自动删除
  const backupRoot = "/root/backup";
  try {
    const preBackups = fs
      .readdirSync(backupRoot)
      .filter((n) => n.startsWith("nextbot-pre-"))
      .map((n) => ({ n, t: fs.statSync(path.join(backupRoot, n)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const old of preBackups.slice(3)) {
      fs.rmSync(path.join(backupRoot, old.n), { recursive: true, force: true });
      removed.push(path.join(backupRoot, old.n));
    }
  } catch {
    /* ignore */
  }
  return removed;
}

/* ── 2. 库内指标（只读） ── */
function dbMetrics() {
  const Database = require("/opt/nextbot/node_modules/better-sqlite3");
  const db = new Database(DB, { readonly: true });
  const nodes = db.prepare("SELECT json FROM hm_nodes").all().map((r) => JSON.parse(r.json));
  const edges = db.prepare("SELECT json FROM hm_edges").all().map((r) => JSON.parse(r.json));
  const versions = db.prepare("SELECT count(*) c FROM hm_versions").get().c;
  db.close();

  const { computeMemoryStrength } = require("/opt/nextbot/server/dist/memory/memory-strength.js");
  const byStage = {};
  const bySource = {};
  const actorNodes = {};
  let derived = 0, derivedTagged = 0, maxFp = 0, maxVec = 0, maxSummary = 0, fpHash = 0, vecQuant = 0, vecBig = 0;
  const strengths = [];
  const now = Date.now();
  for (const n of nodes) {
    const st = n.deletionStage || "?";
    byStage[st] = (byStage[st] || 0) + 1;
    const src = n.source === "system:knowledge_promotion" ? "knowledge_promotion" : n.source === "association" || n.source === "write_association" ? "association" : "raw";
    bySource[src] = (bySource[src] || 0) + 1;
    if (src !== "raw" || n.metadata?.derived === true) {
      derived++;
      if (n.metadata?.derived === true) derivedTagged++;
    }
    maxFp = Math.max(maxFp, String(n.semanticFingerprint || "").length);
    const v = String(n.vectorFingerprint || "");
    maxVec = Math.max(maxVec, v.length);
    if (v.startsWith("q1|")) vecQuant++;
    else if (v.length > 2048) vecBig++;
    maxSummary = Math.max(maxSummary, String(n.summary || "").length);
    if (/^[0-9a-f]{16}$/.test(n.semanticFingerprint || "")) fpHash++;
    if (n.actorId === MAIN_ACTOR) {
      strengths.push(computeMemoryStrength(n, now).strength);
      actorNodes[MAIN_ACTOR] = (actorNodes[MAIN_ACTOR] || 0) + 1;
    }
  }
  strengths.sort((a, b) => a - b);
  const deg = new Map();
  const rel = {};
  for (const e of edges) {
    rel[e.relation] = (rel[e.relation] || 0) + 1;
    deg.set(e.from, (deg.get(e.from) || 0) + 1);
    deg.set(e.to, (deg.get(e.to) || 0) + 1);
  }
  const degs = [...deg.values()].sort((a, b) => b - a);
  let zeroDeg = 0;
  for (const n of nodes) if (!deg.get(n.id) && n.deletionStage !== "hard_deleted") zeroDeg++;

  const stSize = (p) => {
    try {
      return fs.statSync(p).size;
    } catch {
      return 0;
    }
  };
  const round = (v, d = 4) => (v == null ? null : Number(v.toFixed(d)));
  return {
    nodes: nodes.length,
    mainActorNodes: actorNodes[MAIN_ACTOR] || 0,
    versions,
    byStage,
    bySource,
    derivedNodes: derived,
    derivedTagged,
    derivedRatio: nodes.length ? round(derived / nodes.length, 3) : 0,
    strength: {
      p10: round(quantile(strengths, 0.1), 3),
      p25: round(quantile(strengths, 0.25), 3),
      p50: round(quantile(strengths, 0.5), 3),
      p75: round(quantile(strengths, 0.75), 3),
      p90: round(quantile(strengths, 0.9), 3),
      max: round(strengths[strengths.length - 1], 3),
    },
    edges: edges.length,
    edgeRelations: rel,
    maxDegree: degs[0] || 0,
    avgDegree: deg.size ? round((edges.length * 2) / deg.size, 1) : 0,
    isolatedNodes: zeroDeg,
    maxFpChars: maxFp,
    maxVecChars: maxVec,
    maxSummaryChars: maxSummary,
    hashFingerprints: fpHash,
    quantizedVectors: vecQuant,
    legacyJsonVectors: vecBig,
    dbMB: round(stSize(DB) / 1048576, 2),
    walMB: round(stSize(DB + "-wal") / 1048576, 2),
  };
}

/* ── 3. 夜间报告 / 运行状态 ── */
function nightlyMetrics() {
  const out = { lastRunAt: null, actorsProcessed: 0, mainActor: null, recentRuns: [] };
  try {
    const arr = JSON.parse(fs.readFileSync(path.join(DATA, "nightly-memory-reports.json"), "utf8"));
    if (Array.isArray(arr)) {
      out.recentRuns = arr.slice(0, 8).map((r) => ({
        runAt: r.runAt,
        actors: (r.actorIds || []).length,
        knowledgePromoted: (r.reports || []).reduce((s, x) => s + (x.knowledgePromotedCount || 0), 0),
        cleanup: (r.reports || []).reduce((s, x) => s + (x.dailyCleanupCount || 0), 0),
      }));
      for (const r of arr) {
        if (out.lastRunAt === null || String(r.runAt) > String(out.lastRunAt)) out.lastRunAt = r.runAt;
        if ((r.actorIds || []).includes(MAIN_ACTOR) && !out.mainActor) {
          const rep = (r.reports || []).find((x) => x.actorId === MAIN_ACTOR);
          if (rep) {
            const { stageReports, ...rest } = rep;
            out.mainActor = { runAt: r.runAt, ...rest };
          }
        }
      }
      out.actorsProcessed = new Set(Object.values(arr.flatMap((r) => r.actorIds || []))).size;
    }
  } catch {
    /* ignore */
  }
  try {
    const state = JSON.parse(fs.readFileSync(path.join(DATA, "nightly-run-state.json"), "utf8"));
    out.processedDay = state.lastProcessedDay?.[MAIN_ACTOR] ?? null;
  } catch {
    /* ignore */
  }
  return out;
}

/* ── 4. 服务进程指标 ── */
function serviceMetrics() {
  const raw = sh("systemctl show nextbot.service -p ActiveState -p SubState -p NRestarts -p MemoryCurrent -p MemoryPeak -p ExecMainStartTimestamp");
  const kv = {};
  for (const line of raw.split("\n")) {
    const i = line.indexOf("=");
    if (i > 0) kv[line.slice(0, i)] = line.slice(i + 1);
  }
  return {
    activeState: kv.ActiveState || null,
    nRestarts: kv.NRestarts != null ? Number(kv.NRestarts) : null,
    memoryMB: kv.MemoryCurrent && kv.MemoryCurrent !== "[not set]" ? Number((Number(kv.MemoryCurrent) / 1048576).toFixed(1)) : null,
    peakMB: kv.MemoryPeak && kv.MemoryPeak !== "[not set]" ? Number((Number(kv.MemoryPeak) / 1048576).toFixed(1)) : null,
    startedAt: kv.ExecMainStartTimestamp || null,
    diskFreeGB: sh("df -BG --output=avail / | tail -1 | tr -d 'G '") || null,
  };
}

/* ── 5. 召回自检（库副本 + 真实 buildRecall，结束即删副本） ── */
async function evalRecall() {
  const dir = "/tmp/mh-eval-" + process.pid;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  try {
    for (const f of ["human-memory.sqlite", "human-memory.sqlite-wal", "human-memory.sqlite-shm", "human-memory-policy.json"]) {
      try {
        const src = path.join(DATA, f);
        if (fs.existsSync(src) && fs.statSync(src).size > 0) fs.copyFileSync(src, path.join(dir, f));
      } catch {
        /* ignore */
      }
    }
    const { HumanLikeMemoryService } = require("/opt/nextbot/server/dist/services/human-like-memory-service.js");
    const svc = new HumanLikeMemoryService(path.join(dir, "human-memory.json"), path.join(dir, "human-memory-policy.json"));
    await svc.load();
    try {
      const all = Object.values(svc.store.nodes).filter(
        (n) => n.actorId === MAIN_ACTOR && n.deletionStage === "active" && typeof n.summary === "string" && n.summary.length >= 16,
      );
      const raw = all.filter((n) => n.metadata?.derived !== true);
      const derived = all.filter((n) => n.metadata?.derived === true);
      const pick = (arr, k) => {
        const out = [];
        const step = Math.max(1, Math.floor(arr.length / k));
        for (let i = 0; i < arr.length && out.length < k; i += step) out.push(arr[i]);
        return out;
      };
      const sample = [...pick(raw, 16), ...pick(derived, 8)];
      let hit5 = 0, hit10 = 0, n = 0, exactHit5 = 0;
      const misses = [];
      // 等价命中：召回结果里出现本节点，或出现与它同语义指纹/同摘要前缀的孪生节点（重复被合并过也算召回成功）
      const isEquivalent = (target, rid) => {
        if (rid === target.id) return true;
        const other = svc.store.nodes[rid];
        if (!other) return false;
        if (target.semanticFingerprint && other.semanticFingerprint === target.semanticFingerprint) return true;
        return String(other.summary || "").slice(0, 24) === String(target.summary || "").slice(0, 24);
      };
      for (const node of sample) {
        try {
          const res = await svc.buildRecall(MAIN_ACTOR, node.summary.slice(0, 48), { crossDomain: true });
          const ids = res.recalledNodeIds || [];
          n++;
          const top5 = ids.slice(0, 5);
          const top10 = ids.slice(0, 10);
          if (top5.includes(node.id)) exactHit5++;
          if (top5.some((rid) => isEquivalent(node, rid))) hit5++;
          else if (top10.some((rid) => isEquivalent(node, rid))) hit10++;
          if (!top10.some((rid) => isEquivalent(node, rid)) && misses.length < 5) {
            misses.push({ id: node.id, derived: node.metadata?.derived === true, len: node.summary.length });
          }
        } catch {
          /* 单条失败跳过 */
        }
      }
      return {
        sampled: n,
        hitAt5: n ? Number((hit5 / n).toFixed(3)) : null,
        hitAt10: n ? Number(((hit5 + hit10) / n).toFixed(3)) : null,
        exactHitAt5: n ? Number((exactHit5 / n).toFixed(3)) : null,
        method: "查询=活跃节点摘要前48字符；在DB副本上跑真实 buildRecall(crossDomain)；同指纹/同摘要前缀的孪生节点计等价命中",
        misses,
      };
    } finally {
      try {
        await svc.shutdown();
      } catch {
        /* ignore */
      }
    }
  } catch (e) {
    return { error: String(e && e.message ? e.message : e) };
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

(async () => {
  // 服务模块加载时会有 console.log，统一导到 stderr，保证 stdout 只有 JSON
  const realLog = console.log;
  console.log = (...a) => console.error(...a);
  const snapshot = {
    collectedAt: new Date().toISOString(),
    host: "nextbot-prod",
  };
  snapshot.service = serviceMetrics();
  snapshot.db = dbMetrics();
  snapshot.nightly = nightlyMetrics();
  snapshot.recallEval = await evalRecall();
  snapshot.cleanup = cleanup();
  realLog(JSON.stringify(snapshot, null, 1));
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});