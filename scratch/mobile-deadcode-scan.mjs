// 手机端 Dart 死代码可达性分析 v2（支持条件导入、去注释、级联）
import fs from 'fs';
import path from 'path';

const ROOT = 'E:/ws-project/NextBot/client/flutter_app';
const PKG = 'nextbot';

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (['build', '.dart_tool', '.git', 'third_party', 'web'].includes(e.name)) continue;
      walk(p, out);
    } else if (e.name.endsWith('.dart')) out.push(p);
  }
  return out;
}

const norm = (p) => path.resolve(p).replace(/\\/g, '/');

function stripComments(src) {
  // 简易去除行注释与块注释（保留字符串内的 //，够用）
  let out = '';
  let i = 0;
  let q = null;
  while (i < src.length) {
    const c = src[i], n = src[i + 1];
    if (q) {
      out += c;
      if (c === '\\') { out += n ?? ''; i += 2; continue; }
      if (c === q) q = null;
      i++;
      continue;
    }
    if (c === "'" || c === '"') { q = c; out += c; i++; continue; }
    if (c === '/' && n === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
    if (c === '/' && n === '*') { i += 2; while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++; i += 2; continue; }
    out += c; i++;
  }
  return out;
}

function specsOf(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const src = stripComments(raw);
  const specs = [];
  // 按分号切语句，取 directive 语句里的所有字符串字面量
  for (const stmt of src.split(';')) {
    const s = stmt.trim();
    if (!/^(import|export|part)\b/.test(s)) continue;
    const strs = [...s.matchAll(/['"]([^'"\n]+)['"]/g)].map((m) => m[1]);
    for (const x of strs) if (!x.startsWith('dart:') && !x.startsWith('package:flutter')) specs.push(x);
  }
  return specs;
}

const libFiles = walk(path.join(ROOT, 'lib'));
const testFiles = walk(path.join(ROOT, 'test'));
const itFiles = walk(path.join(ROOT, 'integration_test'));
const allFiles = [...libFiles, ...testFiles, ...itFiles];
const known = new Set(allFiles.map(norm));

const deps = new Map();
for (const f of allFiles) deps.set(norm(f), []);

for (const f of allFiles) {
  const targets = [];
  for (const s of specsOf(f)) {
    if (s.startsWith('package:')) {
      const rest = s.slice(8);
      const slash = rest.indexOf('/');
      if (rest.slice(0, slash) !== PKG) continue;
      targets.push(norm(path.join(ROOT, 'lib', rest.slice(slash + 1))));
    } else {
      targets.push(norm(path.join(path.dirname(f), s)));
    }
  }
  deps.set(norm(f), targets.filter((t) => known.has(t)));
}

const inDeg = new Map();
const inBy = new Map();
for (const [f, ts] of deps) {
  for (const t of new Set(ts)) {
    inDeg.set(t, (inDeg.get(t) || 0) + 1);
    if (!inBy.has(t)) inBy.set(t, []);
    inBy.get(t).push(f);
  }
}

function reach(roots) {
  const seen = new Set();
  const stack = roots.map(norm);
  while (stack.length) {
    const cur = stack.pop();
    if (seen.has(cur) || !known.has(cur)) continue;
    seen.add(cur);
    for (const t of deps.get(cur) || []) if (!seen.has(t)) stack.push(t);
  }
  return seen;
}

const prodRoots = libFiles.filter((f) => /^main.*\.dart$/.test(path.basename(f)));
const testRoots = [...testFiles, ...itFiles];
const prodReach = reach(prodRoots);
const testReach = reach(testRoots);
const allReach = reach([...prodRoots, ...testRoots]);

const rel = (f) => path.relative(ROOT, f).replace(/\\/g, '/');
const size = (f) => fs.statSync(f).size;
const mt = (f) => fs.statSync(f).mtime.toISOString().slice(0, 10);

const build = (arr) =>
  arr
    .map((f) => ({
      rel: rel(f),
      bytes: size(f),
      mtime: mt(f),
      inDeg: inDeg.get(norm(f)) || 0,
      referencedBy: (inBy.get(norm(f)) || []).map(rel),
    }))
    .sort((a, b) => b.bytes - a.bytes);

const rootsSet = new Set([...prodRoots, ...testRoots].map(norm));
const orphan = [];
const testOnly = [];
for (const f of allFiles) {
  const n = norm(f);
  if (rootsSet.has(n)) continue;
  if (!allReach.has(n)) orphan.push(f);
  else if (!prodReach.has(n)) testOnly.push(f);
}

const report = {
  counts: { lib: libFiles.length, test: testFiles.length, it: itFiles.length },
  reachable: { fromProd: prodReach.size, fromTests: testReach.size, fromAll: allReach.size },
  orphan: build(orphan),
  testOnly: build(testOnly),
};
fs.writeFileSync('E:/ws-project/NextBot/scratch/deadcode-report.json', JSON.stringify(report, null, 2), 'utf8');

console.log(`lib=${libFiles.length} test=${testFiles.length} it=${itFiles.length} prodReach=${prodReach.size} allReach=${allReach.size}`);
console.log(`\n=== ORPHAN ${orphan.length} ===`);
for (const x of report.orphan) console.log(`${(x.bytes / 1024).toFixed(1).padStart(7)}KB deg=${x.inDeg} ${x.mtime} ${x.rel}${x.inDeg ? '  <- ' + x.referencedBy.join(',') : ''}`);
console.log(`\n=== TEST-ONLY ${testOnly.length} ===`);
for (const x of report.testOnly) console.log(`${(x.bytes / 1024).toFixed(1).padStart(7)}KB deg=${x.inDeg} ${x.mtime} ${x.rel}  <- ${x.referencedBy.join(',')}`);
