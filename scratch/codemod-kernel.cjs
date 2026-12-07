/**
 * 一次性 codemod：把 clamp / clamp01 / sleep 的重复实现收敛到 kernel。
 * 只替换「实现体可证明等价」的版本，其余原样保留并在报告里列出，交人工判断。
 */
const fs = require("node:fs");
const path = require("node:path");

const SRC = path.resolve(__dirname, "../server/src");
const KERNEL = path.join(SRC, "kernel");

const RULES = [
  {
    name: "clamp",
    kernelFile: "math.ts",
    // 允许：普通 Math.min(max, Math.max(min, x)) / Math.max(min, Math.min(max, x))
    isPlain: (body) =>
      !/Number\.isFinite|Number\.isNaN/.test(body) &&
      /return\s+Math\.(min|max)\(/.test(body),
    guarded: (body) =>
      /!Number\.isFinite\(/.test(body) && /return\s+Math\.(min|max)\(/.test(body),
    kernelSymbol: { plain: "clamp", guarded: "clampFinite" },
  },
  {
    name: "clamp01",
    kernelFile: "math.ts",
    isPlain: (body) =>
      !/Number\.isFinite/.test(body) &&
      (/return\s+Math\.min\(1,\s*Math\.max\(0,/.test(body) ||
        /return\s+Math\.max\(0,\s*Math\.min\(1,/.test(body) ||
        /return\s+clamp\(\w+,\s*0,\s*1\)/.test(body) ||
        /return\s+\w+\s*<\s*0\s*\?\s*0\s*:/.test(body) ||
        (/if\s*\(\s*\w+\s*<\s*0\s*\)\s*return\s+0/.test(body) &&
          /if\s*\(\s*\w+\s*>\s*1\s*\)\s*return\s+1/.test(body))),
    guarded: (body) =>
      /!Number\.isFinite\(/.test(body) && /return\s+0;/.test(body),
    kernelSymbol: { plain: "clamp01", guarded: "clamp01Finite" },
  },
  {
    name: "sleep",
    kernelFile: "async.ts",
    isPlain: (body) =>
      /setTimeout\((?:resolve|r),\s*ms\)/.test(body) && !/\.unref\(/.test(body),
    guarded: () => false,
    kernelSymbol: { plain: "sleep", guarded: null },
  },
];

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === "node_modules" || e.name === "kernel") continue;
      walk(p, out);
    } else if (e.name.endsWith(".ts") && !e.name.endsWith(".test.ts")) {
      out.push(p);
    }
  }
  return out;
}

/** 从函数头前括号开始，按花括号配平找到块结束下标（含 }）。 */
function findBlockEnd(src, from) {
  let i = src.indexOf("{", from);
  if (i < 0) return -1;
  let depth = 0;
  for (; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function relImport(fromFile, targetAbs) {
  let rel = path.relative(path.dirname(fromFile), targetAbs).replace(/\\/g, "/");
  if (!rel.startsWith(".")) rel = "./" + rel;
  return rel.replace(/\.ts$/, ".js");
}

const report = { applied: [], skipped: [] };

for (const file of walk(SRC)) {
  let src = fs.readFileSync(file, "utf8");
  let changed = false;
  const needed = new Map(); // kernelFile -> Set(symbol)

  for (const rule of RULES) {
    // 反复查找同名定义（一个文件可能只有一处）
    for (let guard = 0; guard < 5; guard++) {
      const re = new RegExp(`(^|\\n)([ \\t]*)(export\\s+)?(async\\s+)?function ${rule.name}\\(`);
      const m = re.exec(src);
      if (!m) break;

      const declStart = m.index + m[1].length;
      const end = findBlockEnd(src, declStart);
      if (end < 0) break;

      const block = src.slice(declStart, end);
      const body = block.slice(block.indexOf("{") + 1);
      const isExported = Boolean(m[3]);

      let symbol = null;
      if (rule.isPlain(body)) symbol = rule.kernelSymbol.plain;
      else if (rule.guarded(body)) symbol = rule.kernelSymbol.guarded;

      if (!symbol) {
        report.skipped.push({
          file: path.relative(SRC, file),
          name: rule.name,
          reason: "实现体不匹配已知等价形态",
          head: block.split("\n").slice(0, 3).join(" | ").slice(0, 90),
        });
        break;
      }

      const replacement = isExported
        ? `export { ${symbol} } from "${relImport(file, path.join(KERNEL, rule.kernelFile))}";`
        : "";

      // 连同紧邻其上的 /** */ 文档注释一起删。
      // 注意 (?!\*\/) 守卫：非贪婪 + 任意字符会从文件里最早的 /** 一路吞到本函数
      // 前的最后一个 */，把中间整段代码一并删掉（首版 codemod 就栽在这里，误删
      // memory-cortex.ts 195 行）。守卫保证注释体内不允许出现 */，只会匹配紧邻的块。
      let cutFrom = declStart;
      const before = src.slice(0, declStart);
      const docMatch = /\/\*\*(?:(?!\*\/)[\s\S])*\*\/[ \t]*$/.exec(before);
      if (docMatch && docMatch.index + docMatch[0].length === declStart) {
        cutFrom = docMatch.index;
      }

      // 吃掉块后的一个换行，避免留下空行
      let cutTo = end;
      if (src[cutTo] === "\n") cutTo++;

      src = src.slice(0, cutFrom) + (replacement ? replacement + "\n" : "") + src.slice(cutTo);

      if (!isExported) {
        if (!needed.has(rule.kernelFile)) needed.set(rule.kernelFile, new Map());
        // 记 localName -> kernelSymbol：本地名必须保留，否则文件里所有调用点全断
        needed.get(rule.kernelFile).set(rule.name, symbol);
      }
      report.applied.push({ file: path.relative(SRC, file), name: rule.name, symbol });
      changed = true;
    }
  }

  if (changed && needed.size) {
    // 在最后一个顶层 import 之后插入
    const lines = src.split("\n");
    let lastImport = -1;
    for (let i = 0; i < lines.length; i++) {
      if (/^import\s/.test(lines[i]) || /^} from\s/.test(lines[i])) lastImport = i;
    }
    const inserts = [];
    for (const [kf, syms] of needed) {
      // 本地名与 kernel 导出名不同（如 clamp01 本地是带兜底版）时用 as 别名导入，
      // 保证本文件既有调用点零改动且语义不变。
      const specs = [...syms.entries()]
        .map(([local, sym]) => (local === sym ? local : `${sym} as ${local}`))
        .sort();
      inserts.push(`import { ${specs.join(", ")} } from "${relImport(file, path.join(KERNEL, kf))}";`);
    }
    if (lastImport >= 0) lines.splice(lastImport + 1, 0, ...inserts);
    else lines.unshift(...inserts, "");
    src = lines.join("\n");
    fs.writeFileSync(file, src, "utf8");
  } else if (changed) {
    fs.writeFileSync(file, src, "utf8");
  }
}

console.log("=== 已替换 ===");
const bySym = {};
for (const a of report.applied) bySym[a.symbol] = (bySym[a.symbol] || 0) + 1;
console.log(bySym, "总计", report.applied.length);
console.log("\n=== 跳过（需人工判断）===");
for (const s of report.skipped) console.log(`${s.file} :: ${s.name} :: ${s.reason} :: ${s.head}`);
