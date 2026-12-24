#!/usr/bin/env node
// 工作区清理：白名单 + 保留窗口 + 默认 dry-run。
//
// 只清「可再生的产物」——构建缓存、日志、一次性诊断快照。
// 数据、源码、依赖、部署产物一律不碰（见 PROTECTED），它们删了不能自愈。
//
//   node scripts/clean-workspace.mjs                 报告，不动手
//   node scripts/clean-workspace.mjs --apply         执行 soft
//   node scripts/clean-workspace.mjs --apply --level=deep
//   node scripts/clean-workspace.mjs --apply --auto  每周 soft，每月头 7 天 deep
//   node scripts/clean-workspace.mjs --json          机器可读（给定时任务汇报）
//
// 保留窗口：日志默认保留 7 天（--keep-days=N 可改），诊断快照按归档不删；
// 视频制作产物（videos/ 下的视频文件）按 TTL 到期直接删除（--video-ttl-days=N 可改）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const value = (name, fallback) => {
  const hit = argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const APPLY = flag('apply');
const JSON_OUT = flag('json');
const KEEP_LOG_DAYS = Number(value('keep-days', '7'));
const VIDEO_TTL_DAYS = Number(value('video-ttl-days', '7'));
const requested = value('level', 'soft');
const LEVEL = flag('auto')
  ? new Date().getDate() <= 7
    ? 'deep'
    : 'soft'
  : requested;

/** 绝不整块删除的东西：删了不能自愈，或者删了要重新下载/部署。 */
const PROTECTED = [
  'data',
  'server/dist',
  'windows_dist',
  'scratch',
  'node_modules',
  'client/flutter_app/assets',
  'client/flutter_app/third_party',
];

/** 构建缓存。deep 才清 —— 清了下次构建要多花几分钟重新编译。 */
const BUILD_CACHES = [
  'client/flutter_app/build',
  'client/flutter_app/.dart_tool',
  'client/flutter_app/android/.gradle',
  'client/flutter_app/android/app/build',
  'client/flutter_app/windows/flutter/ephemeral',
];
// 注意：根目录 `build/` 是 cdp 探针脚本与素材（不是构建产物），不要收进来。

/** 一次性临时产物。日志目录只按保留窗口裁剪，不整目录删。 */
const SCRATCH_DIRS = ['.tmp-build'];
const LOG_DIRS = ['logs'];
/** 视频制作产物目录：视频文件按 TTL 到期直接删除（不入库，避免误推送与占盘）。 */
const VIDEO_DIRS = ['videos'];
const VIDEO_EXT_RE = /\.(?:mp4|mov|mkv|webm|avi)$/i;
const TMP_GLOBS = [/^tmp-.*\.(png|jpg|jpeg|json)$/i];

/** 根目录一次性诊断快照：归档到 scratch，不直接删（--purge 才删）。 */
const DIAGNOGlobS = [
  /^diag_.*\.json$/i,
  /^prod_.*\.json$/i,
  /^pulse_.*\.json$/i,
  /^sensors_.*\.json$/i,
  /^push(t)?test\.json$/i,
  /^ui\.xml$/i,
];

const inside = (p) => {
  const rel = path.relative(ROOT, p).replace(/\\/g, '/');
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

const isProtected = (rel) =>
  PROTECTED.some((p) => rel === p || rel.startsWith(`${p}/`));

const sizeOf = (target) => {
  let total = 0;
  const walk = (p) => {
    let st;
    try {
      st = fs.lstatSync(p);
    } catch {
      return;
    }
    if (st.isSymbolicLink()) return;
    if (!st.isDirectory()) {
      total += st.size;
      return;
    }
    let entries = [];
    try {
      entries = fs.readdirSync(p);
    } catch {
      return;
    }
    for (const name of entries) walk(path.join(p, name));
  };
  walk(target);
  return total;
};

const kb = (bytes) => {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.max(0, Math.round(bytes / 1024))} KB`;
};

const results = [];
const record = (action, rel, bytes, note = '') =>
  results.push({ action, path: rel, bytes, note });

const removeTree = (abs, rel) => {
  const bytes = sizeOf(abs);
  if (!APPLY) return record('would-delete', rel, bytes);
  try {
    fs.rmSync(abs, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    record('deleted', rel, bytes);
  } catch (e) {
    // 只读文件（gradle 缓存常见）逐个放开权限再试一次
    try {
      fs.chmodSync(abs, 0o777);
      fs.rmSync(abs, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
      record('deleted', rel, bytes, 'after chmod');
    } catch (again) {
      record('failed', rel, bytes, again.code || again.message);
    }
  }
};

const keepRecent = (rel, keepDays) => {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return;
  const cutoff = Date.now() - keepDays * 86400_000;
  // 按天轮转的日志会在子目录里累积（logs/autostart/server-YYYY-MM-DD.log），
  // 只扫顶层等于没扫，所以递归三层。
  const walk = (dir, depth) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const p = path.join(dir, name);
      let st;
      try {
        st = fs.lstatSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (depth > 0) walk(p, depth - 1);
        continue;
      }
      if (!/\.log$/i.test(name)) continue;
      if (st.mtimeMs >= cutoff) continue;
      const bytes = st.size;
      const relPath = path.relative(ROOT, p).replace(/\\/g, '/');
      if (APPLY) {
        try {
          fs.rmSync(p, { force: true });
          record('deleted', relPath, bytes, `older than ${keepDays}d`);
        } catch (e) {
          record('failed', relPath, bytes, e.code || e.message);
        }
      } else {
        record('would-delete', relPath, bytes, `older than ${keepDays}d`);
      }
    }
  };
  walk(abs, 3);
};

const purgeStaleVideos = (rel, keepDays) => {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return;
  const cutoff = Date.now() - keepDays * 86400_000;
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const p = path.join(dir, name);
      let st;
      try {
        st = fs.lstatSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(p);
        continue;
      }
      if (!VIDEO_EXT_RE.test(name)) continue;
      if (st.mtimeMs >= cutoff) continue;
      const bytes = st.size;
      const relPath = path.relative(ROOT, p).replace(/\\/g, '/');
      if (APPLY) {
        try {
          fs.rmSync(p, { force: true });
          record('deleted', relPath, bytes, `older than ${keepDays}d (video TTL)`);
        } catch (e) {
          record('failed', relPath, bytes, e.code || e.message);
        }
      } else {
        record('would-delete', relPath, bytes, `older than ${keepDays}d (video TTL)`);
      }
    }
  };
  walk(abs);
};

const archiveDiagnostics = () => {
  const month = new Date().toISOString().slice(0, 7);
  const destRel = `scratch/diagnostics-archive/${month}`;
  for (const name of fs.readdirSync(ROOT)) {
    const abs = path.join(ROOT, name);
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    if (!DIAGNOGlobS.some((re) => re.test(name))) continue;
    const bytes = st.size;
    if (!APPLY) {
      record('would-archive', name, bytes, destRel);
      continue;
    }
    try {
      fs.mkdirSync(path.join(ROOT, destRel), { recursive: true });
      fs.renameSync(abs, path.join(ROOT, destRel, name));
      record('archived', name, bytes, destRel);
    } catch (e) {
      record('failed', name, bytes, e.code || e.message);
    }
  }
};

// ---- 执行 ----
for (const rel of SCRATCH_DIRS) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs) || isProtected(rel)) continue;
  removeTree(abs, rel);
}

for (const name of fs.readdirSync(ROOT)) {
  if (!TMP_GLOBS.some((re) => re.test(name))) continue;
  const abs = path.join(ROOT, name);
  if (!fs.lstatSync(abs).isFile()) continue;
  const bytes = fs.statSync(abs).size;
  if (APPLY) {
    try {
      fs.rmSync(abs, { force: true });
      record('deleted', name, bytes, 'temp artifact');
    } catch (e) {
      record('failed', name, bytes, e.code || e.message);
    }
  } else {
    record('would-delete', name, bytes, 'temp artifact');
  }
}

archiveDiagnostics();

for (const rel of LOG_DIRS) keepRecent(rel, KEEP_LOG_DAYS);

for (const rel of VIDEO_DIRS) purgeStaleVideos(rel, VIDEO_TTL_DAYS);

if (LEVEL === 'deep') {
  for (const rel of BUILD_CACHES) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs) || isProtected(rel)) continue;
    removeTree(abs, rel);
  }
}

// ---- 报告 ----
const sum = (kinds) =>
  results.filter((r) => kinds.includes(r.action)).reduce((a, r) => a + r.bytes, 0);

const freed = sum(['deleted']);
const pending = sum(['would-delete', 'would-archive']);
const failed = results.filter((r) => r.action === 'failed');
const archived = sum(['archived', 'would-archive']);

/** 只统计不动手的项，让报告能说明「还有哪些大块头」。 */
const inventory = [];
for (const rel of PROTECTED) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) continue;
  inventory.push({ path: rel, bytes: sizeOf(abs) });
}
inventory.sort((a, b) => b.bytes - a.bytes);

if (JSON_OUT) {
  console.log(
    JSON.stringify(
      {
        level: LEVEL,
        apply: APPLY,
        keepLogDays: KEEP_LOG_DAYS,
        videoTtlDays: VIDEO_TTL_DAYS,
        freedBytes: freed,
        pendingBytes: pending,
        archivedBytes: archived,
        failed: failed.length,
        actions: results,
        protectedInventory: inventory.slice(0, 8),
      },
      null,
      2,
    ),
  );
} else {
  const title = APPLY ? `已清理（${LEVEL}）` : `预演（${LEVEL}，加 --apply 才真删）`;
  console.log(`\n${title}  root=${ROOT}\n`);
  const width = Math.max(4, ...results.map((r) => r.path.length));
  for (const r of results.sort((a, b) => b.bytes - a.bytes)) {
    const tag =
      r.action === 'deleted'
        ? '删'
        : r.action === 'archived'
          ? '归档'
          : r.action === 'failed'
            ? '失败'
            : r.action === 'would-archive'
              ? '待归档'
              : '待删';
    console.log(
      `  ${tag}  ${r.path.padEnd(width)}  ${kb(r.bytes).padStart(9)}  ${r.note}`,
    );
  }
  if (!results.length) console.log('  已经很干净，没有可清理项。');
  console.log(
    `\n  合计：${APPLY ? '释放' : '可释放'} ${kb(APPLY ? freed : pending)}` +
      (archived ? `，归档 ${kb(archived)}` : '') +
      (failed.length ? `，${failed.length} 项失败（多半是文件被占用）` : ''),
  );
  console.log('\n  保留不动（删了不能自愈）：');
  for (const item of inventory.slice(0, 6)) {
    console.log(`    - ${item.path.padEnd(28)} ${kb(item.bytes)}`);
  }
  if (LEVEL !== 'deep') {
    console.log('\n  构建缓存留在 deep 档：--level=deep（清了下次构建会慢几分钟）');
  }
  console.log('');
}

process.exit(failed.length && APPLY ? 1 : 0);
