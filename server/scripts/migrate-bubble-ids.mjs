#!/usr/bin/env node
/**
 * 一次性存量清理（2026-12-20 ID 统一）：
 * 把 turn-wal 下所有 jsonl 行里的 bubbles[].id 重写为规范形态：
 *   - 第 1 泡 → `assistant-<用户消息id>`
 *   - 第 N 泡 → `assistant-<用户消息id>-b<N>`
 * 旧 -b1 / -bf / -hist-N / 任意非规范 id 全部清除。
 *
 * 用法：node migrate-bubble-ids.mjs /root/.local/share/Nextbot/data/turn-wal [--dry-run]
 */
import { readdir, readFile, writeFile, copyFile } from "node:fs/promises";
import { join } from "node:path";

const root = process.argv[2];
const shardsRoot = process.argv[3] && !process.argv[3].startsWith("--") ? process.argv[3] : "";
const dryRun = process.argv.includes("--dry-run");
if (!root) {
  console.error("usage: migrate-bubble-ids.mjs <turn-wal-dir> [shards-dir] [--dry-run]");
  process.exit(1);
}

function baseFromAny(id) {
  const s = String(id ?? "").trim();
  if (!s.startsWith("assistant-")) return "";
  const rest = s.slice("assistant-".length);
  const m = /^(.+?)(?:-b\d+|-bf|-hist-\d+)$/.exec(rest);
  return `assistant-${m ? m[1] : rest}`;
}

function normalizeRow(o) {
  if (!o || typeof o !== "object" || !Array.isArray(o.bubbles) || o.bubbles.length === 0) {
    return false;
  }
  const msgId = typeof o.messageId === "string" ? o.messageId.trim() : "";
  const base = msgId
    ? msgId.startsWith("assistant-")
      ? msgId
      : `assistant-${msgId}`
    : baseFromAny(o.bubbles[0]?.id);
  if (!base) return false;
  let changed = false;
  o.bubbles = o.bubbles.map((b, i) => {
    if (!b || typeof b !== "object") return b;
    const nextId = i === 0 ? base : `${base}-b${i + 1}`;
    if (b.id !== nextId) changed = true;
    return { ...b, id: nextId };
  });
  return changed;
}

async function walk(dir) {
  const out = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
  }
  return out;
}

async function walkExt(dir, suffix) {
  const out = [];
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walkExt(p, suffix)));
    else if (e.isFile() && e.name.endsWith(suffix)) out.push(p);
  }
  return out;
}

const files = await walkExt(root, ".jsonl");
if (shardsRoot) files.push(...(await walkExt(shardsRoot, ".json")));
let filesChanged = 0;
let rowsChanged = 0;
let bubblesChanged = 0;
const stamp = new Date().toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
for (const file of files) {
  try {
    if (file.endsWith(".jsonl")) {
      const raw = await readFile(file, "utf8");
      let fileChanged = false;
      const lines = raw.split("\n").map((line) => {
        if (!line.trim()) return line;
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          return line;
        }
        const before = Array.isArray(obj.bubbles)
          ? obj.bubbles.map((b) => b?.id).join(",")
          : "";
        if (!normalizeRow(obj)) return line;
        fileChanged = true;
        rowsChanged += 1;
        const after = obj.bubbles.map((b) => b?.id).join(",");
        if (before !== after) bubblesChanged += 1;
        return JSON.stringify(obj);
      });
      if (!fileChanged) continue;
      filesChanged += 1;
      if (dryRun) {
        console.log(`[dry-run] would rewrite ${file}`);
        continue;
      }
      await copyFile(file, `${file}.bak-idunify-${stamp}`);
      await writeFile(file, lines.join("\n"), "utf8");
      console.log(`rewritten ${file}`);
    } else if (shardsRoot && file.endsWith(".json") && file.startsWith(shardsRoot)) {
      const raw = await readFile(file, "utf8");
      let obj;
      try {
        obj = JSON.parse(raw);
      } catch {
        continue;
      }
      let changed = 0;
      const visit = (node) => {
        if (Array.isArray(node)) {
          for (const it of node) visit(it);
          return;
        }
        if (!node || typeof node !== "object") return;
        if (Array.isArray(node.bubbles) && node.bubbles.length > 0) {
          const before = node.bubbles.map((b) => b?.id).join(",");
          if (normalizeRow(node)) {
            changed += 1;
            const after = node.bubbles.map((b) => b?.id).join(",");
            if (before !== after) bubblesChanged += 1;
          }
        }
        for (const v of Object.values(node)) visit(v);
      };
      visit(obj);
      if (!changed) continue;
      filesChanged += 1;
      rowsChanged += changed;
      if (dryRun) {
        console.log(`[dry-run] would rewrite ${file} (${changed})`);
        continue;
      }
      await copyFile(file, `${file}.bak-idunify-${stamp}`);
      await writeFile(file, JSON.stringify(obj, null, 2) + "\n", "utf8");
      console.log(`rewritten ${file} (${changed})`);
    }
  } catch (e) {
    console.error(`skip ${file}: ${e.message}`);
  }
}
console.log(
  JSON.stringify({ dryRun, scannedFiles: files.length, filesChanged, rowsChanged, bubblesChanged }),
);