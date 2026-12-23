/**
 * 导入记忆（对齐 Meta Muse「导入记忆」）：
 *   别的 AI 按迁移提示词整理出的 Markdown 记忆快照 → 解析成一条条可确认的持久事实
 *   （每条只写一个基于事实的句子；跳过敏感内容；可在写入前预览 / 去重）。
 *
 * 只做纯函数解析，不碰存储；写入由 /api/memory-center/memories/import 路由落到 Mem0 长期记忆。
 */
import { classifySensitiveText } from "../agentic-memory/claim-sensitivity.js";

export const MEMORY_IMPORT_MAX_FACTS = 60;
export const MEMORY_IMPORT_MAX_INPUT_CHARS = 60_000;
export const MEMORY_IMPORT_MAX_FACT_CHARS = 200;

export type ExtractedImportFacts = {
  facts: string[];
  /** 因命中健康 / 财务 / 心理等敏感词而没收录的条数 */
  skippedSensitive: number;
  /** 重复或格式不合格被丢掉的条数 */
  skippedInvalid: number;
};

function stripMarkdownInline(raw: string): string {
  return raw
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/^\s*["“「『]?\s*/, "")
    .replace(/\s*["”」』]?\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** 归一化一条事实：去掉列表符号 / 编号 / 标题尾巴，压空白，限长。 */
export function normalizeImportFact(raw: string): string {
  let text = String(raw ?? "").trim();
  text = text.replace(/^(?:[-*+•·]|\d+[.)、])\s+/, "");
  text = stripMarkdownInline(text);
  if (text.length > MEMORY_IMPORT_MAX_FACT_CHARS) {
    text = `${text.slice(0, MEMORY_IMPORT_MAX_FACT_CHARS - 1)}…`;
  }
  return text;
}

export function importFactKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s，。、；;：:,.!?！？“”"'「」『』（）()\-—…]/g, "");
}
const dedupeKey = importFactKey;

/**
 * Markdown 记忆快照 → 事实句列表。
 * - 有列表项（`- ` / `* ` / `1. `）时只取列表项，跳过 `#` 标题与正文说明；
 * - 没有列表项时退化为「每个非空非标题行一句」。
 */
export function extractImportFacts(markdown: string): ExtractedImportFacts {
  const input = String(markdown ?? "").slice(0, MEMORY_IMPORT_MAX_INPUT_CHARS);
  const lines = input.split(/\r?\n/);

  const bulletRe = /^\s*(?:[-*+•·]|\d+[.)、])\s+(.+)$/;
  const bullets: string[] = [];
  const plain: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (!t) continue;
    if (/^#{1,6}\s/.test(t)) continue; // 章节标题不是事实句
    if (/^[-*_]{3,}$/.test(t)) continue; // 分隔线
    const m = bulletRe.exec(t);
    if (m) {
      bullets.push(m[1]!);
    } else {
      plain.push(t);
    }
  }
  const source = bullets.length > 0 ? bullets : plain;

  const facts: string[] = [];
  const seen = new Set<string>();
  let skippedSensitive = 0;
  let skippedInvalid = 0;
  for (const raw of source) {
    const text = normalizeImportFact(raw);
    if (text.length < 2) {
      skippedInvalid++;
      continue;
    }
    if (classifySensitiveText(text) !== "normal") {
      skippedSensitive++;
      continue;
    }
    const key = dedupeKey(text);
    if (!key || seen.has(key)) {
      skippedInvalid++;
      continue;
    }
    seen.add(key);
    facts.push(text);
    if (facts.length >= MEMORY_IMPORT_MAX_FACTS) break;
  }
  return { facts, skippedSensitive, skippedInvalid };
}

/** 确认写入时清洗客户端回传的事实列表（以预览为准，客户端可能删掉了几条）。 */
export function sanitizeConfirmedFacts(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const text = normalizeImportFact(item);
    if (text.length < 2) continue;
    const key = dedupeKey(text);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= MEMORY_IMPORT_MAX_FACTS) break;
  }
  return out;
}