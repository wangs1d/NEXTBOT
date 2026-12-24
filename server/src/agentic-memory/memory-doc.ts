/**
 * 「记忆」文件（内部名 memory-doc）：只记「我和他之间」的一份 Markdown 文档。
 *
 * 边界（见 docs/design/agent-memory-redesign/设计说明.md）：
 *   - 关于他本人的事实 / 偏好归「画像」（field-taxonomy.ts），这里不重复记；
 *   - 这里只放四节：我们的约定 / 一起走过的 / 只有我们懂的 / 我记得的第一次；
 *   - 纯 Markdown 文本，整篇可手改（PUT），旧版本进 history 可追溯；
 *   - 原对话（memory_events / hm_turns）只作整理输入与溯源，不再原话上屏。
 *
 * 存储：agentic-memory.db 的 memory_docs / memory_doc_history 两张表，按 actor_id 隔离。
 */

import { randomUUID } from "node:crypto";

import type { Database as SqliteDatabase } from "better-sqlite3";

import { openAgenticSqlite } from "./sqlite-store.js";
import { actorIdVariants } from "./actor-key.js";
import { classifySensitiveText } from "./claim-sensitivity.js";
import { getMemoryPrimaryService } from "../memory-primary/index.js";
import { getDailyJournalService } from "../services/daily-journal-service.js";
import { deriveMilestones, type MemoryMilestone } from "../services/memory-milestones.js";

export const MEMORY_DOC_SECTIONS = ["我们的约定", "一起走过的", "只有我们懂的", "我记得的第一次"] as const;
export type MemoryDocSection = (typeof MEMORY_DOC_SECTIONS)[number];

export interface MemoryDocSnapshot {
  ok: true;
  text: string;
  revision: number;
  updatedAt: string;
  itemCount: number;
  sourceCount: number;
  /** 明显属于画像（「关于他本人」）的句子，只提示不拦保存。 */
  profileHints?: string[];
}

export interface MemoryDocParseResult {
  ok: boolean;
  bySection: Record<MemoryDocSection, string[]>;
  /** 不认识的章节标题（保存时报错，导入时跳过）。 */
  unknownHeadings: string[];
  error?: string;
}

interface MemoryDocRow {
  actor_id: string;
  text: string;
  revision: number;
  source_count: number;
  created_at: string;
  updated_at: string;
}

const MAX_ITEMS_PER_SECTION = 80;
const MAX_ITEM_CHARS = 240;
const MAX_DOC_CHARS = 12000;
const HISTORY_KEEP = 30;

/** 「关于他本人」的档案句（属于画像页，不该写进「记忆」）。 */
const PROFILE_LIKE_RES: RegExp[] = [
  /^他(很|比较|特别|最|平时|一般|每天|通常)?(喜欢|爱吃|爱喝|爱看|爱玩|讨厌|不喜欢|不吃|不喝)/,
  /^他(住在|住|老家在?|来自|今年\s*\d+\s*岁|\d+\s*岁|生日是|生日在)/,
  /^他(的)?(职业|工作|公司|单位|岗位|作息|生日|年龄|身高|体重|住址|老家|手机号|微信号|身份证)/,
  /^(用户|对方)?(姓名|年龄|职业|生日)是/,
  /^他怎么称呼|^称呼他/,
];

function isProfileLike(sentence: string): boolean {
  const s = sentence.trim();
  if (!s) return false;
  return PROFILE_LIKE_RES.some((re) => re.test(s));
}

function emptySections(): Record<MemoryDocSection, string[]> {
  return { 我们的约定: [], 一起走过的: [], 只有我们懂的: [], 我记得的第一次: [] };
}

function normalizeHeading(raw: string): string {
  return raw
    .replace(/^[#>*\-\s]+/g, "")
    .replace(/[*_`#]/g, "")
    .replace(/[：:]\s*$/, "")
    .trim();
}

function matchSection(raw: string): MemoryDocSection | null {
  const h = normalizeHeading(raw);
  if (!h) return null;
  for (const s of MEMORY_DOC_SECTIONS) {
    if (h === s) return s;
  }
  // 宽容别名（导入别的 AI 产出时常见）
  if (h === "约定" || h === "我们的约定" || h === "约定事项") return "我们的约定";
  if (h === "一起走过" || h === "一起的经历" || h === "共同经历" || h === "一起做过的事") return "一起走过的";
  if (h === "只有我们懂" || h === "我们的梗" || h === "内部梗" || h === "默契") return "只有我们懂的";
  if (h === "第一次" || h === "我们的第一次" || h === "里程碑") return "我记得的第一次";
  return null;
}

function stripItemPrefix(line: string): string {
  return line
    .replace(/^\s*(?:[-*•·]|\d+[.、)])\s+/, "")
    .replace(/^\s*>\s*/, "")
    .trim();
}

function clipItem(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= MAX_ITEM_CHARS ? flat : `${flat.slice(0, MAX_ITEM_CHARS)}…`;
}

/** 把整篇 Markdown 解析成四节。非标题行按条目收进当前节；第一个标题之前的内容忽略。 */
export function parseMemoryDoc(raw: string): MemoryDocParseResult {
  const bySection = emptySections();
  const unknownHeadings: string[] = [];
  const lines = String(raw ?? "").replace(/\r\n?/g, "\n").split("\n");
  let current: MemoryDocSection | null = null;
  let inUnknown = false;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const headingMatch = trimmed.match(/^#{1,6}\s+(.+?)\s*#*$/) ?? trimmed.match(/^\*\*(.+?)\*\*[：:]?$/);
    if (headingMatch) {
      const title = normalizeHeading(headingMatch[1] ?? "");
      const matched = matchSection(title);
      if (matched) {
        current = matched;
        inUnknown = false;
      } else {
        current = null;
        inUnknown = true;
        if (title) unknownHeadings.push(title);
      }
      continue;
    }
    if (inUnknown) continue;
    if (!current) continue;
    const item = clipItem(stripItemPrefix(trimmed));
    if (item) bySection[current].push(item);
  }
  // 同节去重（保序）
  for (const s of MEMORY_DOC_SECTIONS) {
    const seen = new Set<string>();
    bySection[s] = bySection[s].filter((item) => {
      const key = item.replace(/\s+/g, "");
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, MAX_ITEMS_PER_SECTION);
  }
  return { ok: unknownHeadings.length === 0, bySection, unknownHeadings };
}

/** 四节 → 规范 Markdown（空节不输出；全空为空串）。 */
export function serializeMemoryDoc(bySection: Record<MemoryDocSection, string[]>): string {
  const blocks: string[] = [];
  for (const section of MEMORY_DOC_SECTIONS) {
    const items = (bySection[section] ?? []).map((t) => clipItem(t)).filter(Boolean);
    if (items.length === 0) continue;
    blocks.push(`## ${section}\n${items.map((t) => `- ${t}`).join("\n")}`);
  }
  return blocks.join("\n\n");
}

export function countMemoryDocItems(text: string): number {
  const parsed = parseMemoryDoc(text);
  return MEMORY_DOC_SECTIONS.reduce((n, s) => n + parsed.bySection[s].length, 0);
}

/** 编辑保存时只接受四节；不认识的标题直接报错，避免用户写丢内容。 */
export function normalizeMemoryDocInput(raw: string): { ok: boolean; text: string; error?: string } {
  const parsed = parseMemoryDoc(raw);
  if (parsed.unknownHeadings.length > 0) {
    return {
      ok: false,
      text: "",
      error: `只支持这四节：${MEMORY_DOC_SECTIONS.join(" / ")}（不认识：${parsed.unknownHeadings.join("、")}）`,
    };
  }
  const text = serializeMemoryDoc(parsed.bySection);
  if (text.length > MAX_DOC_CHARS) {
    return { ok: false, text: "", error: "内容太长了，精简一些再保存" };
  }
  return { ok: true, text };
}

/** 记忆 → Prompt 召回用：按词面重叠挑相关行（不整篇灌进 Prompt）。 */
export function pickMemoryDocLines(text: string, query: string, limit = 4): string[] {
  const q = String(query ?? "").trim();
  if (!text || !q) return [];
  const tokens = new Set<string>();
  for (const word of q.toLowerCase().match(/[a-z0-9]{2,}/g) ?? []) tokens.add(word);
  const cjk = q.replace(/[^\u4e00-\u9fff]/g, "");
  for (let i = 0; i + 1 < cjk.length; i += 1) tokens.add(cjk.slice(i, i + 2));
  if (tokens.size === 0) return [];
  const lines = text
    .split("\n")
    .map((l) => stripItemPrefix(l))
    .filter((l) => l && !l.startsWith("##"));
  const scored = lines
    .map((line) => {
      const lower = line.toLowerCase();
      let score = 0;
      for (const token of tokens) if (lower.includes(token)) score += 1;
      return { line, score };
    })
    .filter((s) => s.score >= 2)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((s) => s.line);
  return scored;
}

function mmdd(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${String(d.getMonth() + 1).padStart(2, "0")}.${String(d.getDate()).padStart(2, "0")}`;
}

/** 首次打开时的初始稿：只从「我们之间」的结构化来源拼，不搬对话原话。 */
export function composeInitialMemoryDoc(actorId: string): { text: string; sourceCount: number } {
  const bySection = emptySections();
  let sourceCount = 0;

  // ① 我们的约定 ← 已生效的程序性规则（他教我怎么做事的方式）
  try {
    const store = getMemoryPrimaryService().store;
    const seen = new Set<string>();
    for (const variant of actorIdVariants(actorId)) {
      for (const p of store.listProcedures(variant, "active", 60)) {
        const instruction = String(p.instruction ?? "").trim();
        if (!instruction) continue;
        const key = instruction.replace(/\s+/g, "");
        if (seen.has(key)) continue;
        seen.add(key);
        const trigger = String(p.triggerKey || p.triggerText || "").trim();
        const line = trigger && !instruction.includes(trigger)
          ? `「${trigger}」时：${instruction}`
          : instruction;
        if (isProfileLike(line) || classifySensitiveText(line) !== "normal") continue;
        bySection["我们的约定"].push(clipItem(line));
        sourceCount += 1;
      }
      if (seen.size > 0) break;
    }
  } catch {
    /* 主库未启用：约定留空 */
  }

  // ② 我记得的第一次 ← 里程碑（只留标签与日期，不带对话原话）
  try {
    const turns = getDailyJournalService()?.listTurns(actorId, 5000) ?? [];
    let milestones: MemoryMilestone[] = deriveMilestones(turns);
    if (milestones.length === 0) milestones = [];
    for (const m of milestones) {
      const date = mmdd(m.date);
      const label = String(m.label ?? "").trim();
      if (!label || !date) continue;
      bySection["我记得的第一次"].push(`${date} · ${label}`);
      sourceCount += 1;
    }
  } catch {
    /* 轮次账本不可用：第一次留空 */
  }

  return { text: serializeMemoryDoc(bySection), sourceCount };
}

export class MemoryDocStore {
  private readonly db: SqliteDatabase;

  constructor(db?: SqliteDatabase) {
    this.db = db ?? openAgenticSqlite();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_docs (
        actor_id     TEXT PRIMARY KEY,
        text         TEXT NOT NULL DEFAULT '',
        revision     INTEGER NOT NULL DEFAULT 1,
        source_count INTEGER NOT NULL DEFAULT 0,
        created_at   TEXT NOT NULL,
        updated_at   TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_doc_history (
        id         TEXT PRIMARY KEY,
        actor_id   TEXT NOT NULL,
        text       TEXT NOT NULL,
        revision   INTEGER NOT NULL,
        reason     TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mdoc_history_actor ON memory_doc_history(actor_id, created_at DESC);
    `);
  }

  private rowOf(actorId: string): MemoryDocRow | undefined {
    return this.db.prepare("SELECT * FROM memory_docs WHERE actor_id = ?").get(actorId) as MemoryDocRow | undefined;
  }

  private snapshotOf(row: MemoryDocRow): MemoryDocSnapshot {
    const parsed = parseMemoryDoc(row.text);
    const hints = new Set<string>();
    for (const s of MEMORY_DOC_SECTIONS) {
      for (const item of parsed.bySection[s]) if (isProfileLike(item)) hints.add(item);
    }
    return {
      ok: true,
      text: row.text,
      revision: row.revision,
      updatedAt: row.updated_at,
      itemCount: countMemoryDocItems(row.text),
      sourceCount: row.source_count,
      ...(hints.size > 0 ? { profileHints: [...hints].slice(0, 5) } : {}),
    };
  }

  private writeHistory(actorId: string, text: string, revision: number, reason: string, now: string): void {
    this.db
      .prepare("INSERT INTO memory_doc_history (id, actor_id, text, revision, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(randomUUID(), actorId, text, revision, reason, now);
    // 只留最近 30 条
    this.db
      .prepare(
        `DELETE FROM memory_doc_history WHERE actor_id = ? AND id NOT IN (
           SELECT id FROM memory_doc_history WHERE actor_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
         )`,
      )
      .run(actorId, actorId, HISTORY_KEEP);
  }

  /** 读取；没有则用初始稿建一份（幂等）。 */
  getOrSeed(actorId: string): MemoryDocSnapshot {
    const existing = this.rowOf(actorId);
    if (existing) return this.snapshotOf(existing);
    const seed = composeInitialMemoryDoc(actorId);
    const now = new Date().toISOString();
    this.db
      .prepare(
        "INSERT OR IGNORE INTO memory_docs (actor_id, text, revision, source_count, created_at, updated_at) VALUES (?, ?, 1, ?, ?, ?)",
      )
      .run(actorId, seed.text, seed.sourceCount, now, now);
    const row = this.rowOf(actorId)!;
    return this.snapshotOf(row);
  }

  /** 只读当前文本（不存在返回空串，不触发建表以外的写入）。 */
  peekText(actorId: string): string {
    return this.rowOf(actorId)?.text ?? "";
  }

  /** 编辑保存：baseRevision 不一致返回 conflict（不覆盖别处的新稿）。 */
  save(
    actorId: string,
    rawText: string,
    baseRevision?: number,
    reason = "edit",
  ): { ok: true; snapshot: MemoryDocSnapshot } | { ok: false; conflict?: true; error: string; snapshot?: MemoryDocSnapshot } {
    const normalized = normalizeMemoryDocInput(rawText);
    if (!normalized.ok) return { ok: false, error: normalized.error ?? "内容不合法" };
    const row = this.getOrSeed(actorId);
    const currentRow = this.rowOf(actorId)!;
    if (typeof baseRevision === "number" && Number.isFinite(baseRevision) && baseRevision !== currentRow.revision) {
      return { ok: false, conflict: true, error: "已在别处更新", snapshot: row };
    }
    if (normalized.text === currentRow.text) return { ok: true, snapshot: row };
    const now = new Date().toISOString();
    const nextRevision = currentRow.revision + 1;
    this.db
      .prepare("UPDATE memory_docs SET text = ?, revision = ?, updated_at = ? WHERE actor_id = ?")
      .run(normalized.text, nextRevision, now, actorId);
    this.writeHistory(actorId, currentRow.text, currentRow.revision, reason, now);
    return { ok: true, snapshot: this.snapshotOf(this.rowOf(actorId)!) };
  }

  /** 清空这份记忆（画像 / 原对话不动）。 */
  reset(actorId: string): MemoryDocSnapshot {
    this.getOrSeed(actorId);
    const currentRow = this.rowOf(actorId)!;
    const now = new Date().toISOString();
    const nextRevision = currentRow.revision + 1;
    this.db
      .prepare("UPDATE memory_docs SET text = '', revision = ?, updated_at = ? WHERE actor_id = ?")
      .run(nextRevision, now, actorId);
    this.writeHistory(actorId, currentRow.text, currentRow.revision, "reset", now);
    return this.snapshotOf(this.rowOf(actorId)!);
  }

  /** 删掉包含 query 的条目（「忘掉 xx」）；原对话仍在。 */
  forgetLines(actorId: string, query: string): { snapshot: MemoryDocSnapshot; removed: number } {
    const q = String(query ?? "").trim();
    const row = this.getOrSeed(actorId);
    if (!q) return { snapshot: row, removed: 0 };
    const parsed = parseMemoryDoc(row.text);
    let removed = 0;
    for (const s of MEMORY_DOC_SECTIONS) {
      const kept: string[] = [];
      for (const item of parsed.bySection[s]) {
        if (item.includes(q)) removed += 1;
        else kept.push(item);
      }
      parsed.bySection[s] = kept;
    }
    if (removed === 0) return { snapshot: row, removed: 0 };
    const nextText = serializeMemoryDoc(parsed.bySection);
    const currentRow = this.rowOf(actorId)!;
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE memory_docs SET text = ?, revision = ?, updated_at = ? WHERE actor_id = ?")
      .run(nextText, currentRow.revision + 1, now, actorId);
    this.writeHistory(actorId, currentRow.text, currentRow.revision, "forget", now);
    return { snapshot: this.snapshotOf(this.rowOf(actorId)!), removed };
  }

  /** 导入别的 AI 产出的回答：只收四节里「我们之间」的条目；档案句 / 敏感 / 重复跳过。 */
  importText(
    actorId: string,
    rawText: string,
  ): {
    ok: boolean;
    error?: string;
    snapshot?: MemoryDocSnapshot;
    added: number;
    skippedProfile: number;
    skippedDuplicate: number;
    skippedSensitive: number;
  } {
    const raw = String(rawText ?? "");
    if (raw.trim().length < 4) {
      return { ok: false, error: "把别的 AI 整理好的回复粘贴进来再试", added: 0, skippedProfile: 0, skippedDuplicate: 0, skippedSensitive: 0 };
    }
    const parsed = parseMemoryDoc(raw);
    const incoming = MEMORY_DOC_SECTIONS.reduce((n, s) => n + parsed.bySection[s].length, 0);
    if (incoming === 0) {
      return {
        ok: false,
        error: `没读出四节（${MEMORY_DOC_SECTIONS.join(" / ")}）里的内容`,
        added: 0,
        skippedProfile: 0,
        skippedDuplicate: 0,
        skippedSensitive: 0,
      };
    }
    const current = this.getOrSeed(actorId);
    const cur = parseMemoryDoc(current.text);
    const existingKeys = new Set<string>();
    for (const s of MEMORY_DOC_SECTIONS) {
      for (const item of cur.bySection[s]) existingKeys.add(`${s}::${item.replace(/\s+/g, "")}`);
    }
    let added = 0;
    let skippedProfile = 0;
    let skippedDuplicate = 0;
    let skippedSensitive = 0;
    for (const section of MEMORY_DOC_SECTIONS) {
      for (const item of parsed.bySection[section]) {
        if (isProfileLike(item)) {
          skippedProfile += 1;
          continue;
        }
        if (classifySensitiveText(item) !== "normal") {
          skippedSensitive += 1;
          continue;
        }
        const key = `${section}::${item.replace(/\s+/g, "")}`;
        if (existingKeys.has(key)) {
          skippedDuplicate += 1;
          continue;
        }
        if (cur.bySection[section].length >= MAX_ITEMS_PER_SECTION) continue;
        cur.bySection[section].push(item);
        existingKeys.add(key);
        added += 1;
      }
    }
    if (added === 0) {
      return { ok: true, snapshot: current, added, skippedProfile, skippedDuplicate, skippedSensitive };
    }
    const nextText = serializeMemoryDoc(cur.bySection);
    const normalized = normalizeMemoryDocInput(nextText);
    if (!normalized.ok) {
      return { ok: false, error: normalized.error ?? "内容不合法", added: 0, skippedProfile, skippedDuplicate, skippedSensitive };
    }
    const row = this.rowOf(actorId)!;
    const now = new Date().toISOString();
    this.db
      .prepare("UPDATE memory_docs SET text = ?, revision = ?, source_count = source_count + ?, updated_at = ? WHERE actor_id = ?")
      .run(normalized.text, row.revision + 1, added, now, actorId);
    this.writeHistory(actorId, row.text, row.revision, "import", now);
    return { ok: true, snapshot: this.snapshotOf(this.rowOf(actorId)!), added, skippedProfile, skippedDuplicate, skippedSensitive };
  }
}

let _store: MemoryDocStore | null = null;

export function getMemoryDocStore(): MemoryDocStore {
  if (!_store) _store = new MemoryDocStore();
  return _store;
}

/** 测试用：重置单例。 */
export function resetMemoryDocStoreForTests(): void {
  try {
    _store = null;
  } catch {
    /* ignore */
  }
}