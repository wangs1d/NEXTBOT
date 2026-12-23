/**
 * 旧记忆库 → 独立事实主库 的一次性迁移（可重复执行，幂等）。
 *
 * 数据来源（只读）：
 *   1. data/agentic_memory/agentic-memory.db#structured_facts → L1 事实（活跃+历史链）
 *   2. data/agentic_memory/agentic-memory.db#life_episodes      → L2 情景（永久事件）
 *   3. data/human-memory.sqlite#hm_nodes                        → 仅通过严格质量闸门的
 *      用户原话事实 → L1；时间线流水、问句、委派包装、主题词、联想、测试账号全部不迁
 *
 * 迁移原则：宁缺毋滥。测试/评测/探针账号（eval-/probe-/profile-battery-/e2e- 等）
 * 一律不进真实用户主库；旧库里没有证据链的脏数据不冒充事实。
 */

import { existsSync } from "node:fs";

import type { Database as SqliteDatabase } from "better-sqlite3";

import { openSqlite } from "../storage/sqlite.js";
import type { MemoryPrimaryService } from "./service.js";
import { isJunkUtterance, isSyntheticActor, normalizeValueKey } from "./service.js";
import type { FactTemporal } from "./types.js";

export interface LegacyMigrationReport {
  generatedAt: string;
  primaryDbPath: string;
  legacy: {
    structuredFacts: {
      total: number;
      syntheticSkipped: number;
      migratedActive: number;
      migratedHistory: number;
      duplicateMerged: number;
      markedSuperseded: number;
      invalidSkipped: number;
    };
    episodes: {
      total: number;
      syntheticSkipped: number;
      junkSkipped: number;
      migrated: number;
      alreadyPresent: number;
      emptySkipped: number;
    };
    hmNodes: {
      total: number;
      active: number;
      syntheticSkipped: number;
      junkSkipped: number;
      untypedSkipped: number;
      migrated: number;
    };
  };
}

function openReadOnly(path: string): SqliteDatabase | null {
  if (!existsSync(path)) return null;
  try {
    return openSqlite(path, { readonly: true });
  } catch {
    return null;
  }
}

function tableExists(db: SqliteDatabase, table: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(table));
}

function colNames(db: SqliteDatabase, table: string): Set<string> {
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

function str(v: unknown): string {
  return typeof v === "string" ? v : v === null || v === undefined ? "" : String(v);
}

/** structured_facts.field → 规范化 predicate（去掉「指代·」前缀；保留业务谓词名）。 */
export function mapLegacyPredicate(field: string): string {
  const f = field.trim();
  if (f.startsWith("指代·")) return f.slice("指代·".length);
  const aliasMap: Record<string, string> = {
    工作地: "工作地",
    配偶: "配偶",
    子女: "子女",
    在考证书: "在考证书",
    考证: "在考证书",
  };
  return aliasMap[f] ?? f;
}

function mapLegacyTemporal(raw: string, status: string): FactTemporal {
  if (status === "planned") return "upcoming";
  if (raw === "upcoming" || raw === "past" || raw === "current") return raw;
  return "current";
}

function legacyPolarity(field: string, value: string): "positive" | "negative" {
  if (/^(不喜欢|讨厌|不爱|忌口|过敏|禁忌|厌恶)/.test(value.trim())) return "negative";
  if (/不喜欢|讨厌|忌口|过敏|禁忌/.test(field)) return "negative";
  return "positive";
}

/** hm_nodes.summary 的严格事实抽取：仅接受明确的第一人称稳定陈述。 */
export function extractFactFromHmSummary(summary: string): { predicate: string; value: string; polarity: "positive" | "negative" } | null {
  const s = summary.trim().replace(/[。！!]+$/, "");
  if (s.length < 5 || s.length > 120) return null;
  if (isJunkUtterance(s)) return null;
  const rules: Array<{ re: RegExp; predicate: string; polarity?: "positive" | "negative" }> = [
    { re: /^(?:我的名字(?:是|叫))([^，。,\s]{1,20})$/, predicate: "姓名" },
    { re: /^我叫([^，。,\s]{1,20})$/, predicate: "姓名" },
    { re: /^(?:你可以)?叫我([^，。,\s]{1,20})$/, predicate: "称呼" },
    { re: /^我(?:现在|目前)?住在(.{2,40})$/, predicate: "居住地" },
    { re: /^我老家(?:是|在)(.{2,30})$/, predicate: "家乡" },
    { re: /^我(?:今年)?(\d{1,3})岁$/, predicate: "年龄" },
    { re: /^我的生日(?:是|在)(.{3,30})$/, predicate: "生日" },
    { re: /^我(?:是|是一名|是个|是一个)(.{2,40})$/, predicate: "职业" },
    { re: /^我在(.{2,40})工作$/, predicate: "公司" },
    { re: /^我喜欢(?:吃|喝|去|玩|看|听)?(.{1,40})$/, predicate: "喜欢", polarity: "positive" },
    { re: /^我不喜欢(?:吃|喝|去|玩|看|听)?(.{1,40})$/, predicate: "不喜欢", polarity: "negative" },
    { re: /^我养了?(?:一只|一条|一个)?(.{1,30})$/, predicate: "宠物" },
  ];
  for (const r of rules) {
    const m = s.match(r.re);
    if (m && m[1]?.trim()) {
      return { predicate: r.predicate, value: m[1].trim(), polarity: r.polarity ?? "positive" };
    }
  }
  return null;
}

/** 旧 life_episodes 里大量是「用户问：…（路由：direct）」「Tool interaction succeeded…」「EvolutionLoop」等包装/工具日志，不是事件。 */
export function isLegacyEpisodeNoise(summary: string): boolean {
  const s = summary.trim();
  if (!s) return true;
  if (isJunkUtterance(s)) return true;
  return /^用户问[：:]|^Tool interaction|^EvolutionLoop|^\{"line"|^主题_|^活跃目标[：:]|^动作_|^委派子\s*Agent|^User correction received/i.test(s);
}

/** 旧库里混入的评测/探针账号（profile-uv-* 等），迁移时与 synthetic 一样跳过。 */
function isLegacyEvalActor(actorId: string): boolean {
  return isSyntheticActor(actorId) || /^profile-uv-/i.test(actorId.trim());
}

export function migrateLegacyMemory(
  service: MemoryPrimaryService,
  opts: { legacyAgenticDbPath: string; legacyHumanDbPath?: string; now?: () => string; dryRun?: boolean },
): LegacyMigrationReport {
  const now = opts.now ?? (() => new Date().toISOString());
  const report: LegacyMigrationReport = {
    generatedAt: now(),
    primaryDbPath: service.store.path,
    legacy: {
      structuredFacts: {
        total: 0,
        syntheticSkipped: 0,
        migratedActive: 0,
        migratedHistory: 0,
        duplicateMerged: 0,
        markedSuperseded: 0,
        invalidSkipped: 0,
      },
      episodes: { total: 0, syntheticSkipped: 0, junkSkipped: 0, migrated: 0, alreadyPresent: 0, emptySkipped: 0 },
      hmNodes: { total: 0, active: 0, syntheticSkipped: 0, junkSkipped: 0, untypedSkipped: 0, migrated: 0 },
    },
  };

  // ─────────────── 1) structured_facts ───────────────
  const legacyDb = openReadOnly(opts.legacyAgenticDbPath);
  if (legacyDb && tableExists(legacyDb, "structured_facts")) {
    const cols = colNames(legacyDb, "structured_facts");
    const orderBy = cols.has("updated_at") ? "updated_at ASC, created_at ASC" : "id ASC";
    const rows = legacyDb
      .prepare(`SELECT * FROM structured_facts ORDER BY ${orderBy}`)
      .all() as Array<Record<string, unknown>>;
    report.legacy.structuredFacts.total = rows.length;

    // 先活跃行（让最新值成为当前 active），再历史行
    const isActiveRow = (status: string) => status === "active" || status === "planned";
    const ordered = [...rows].sort((a, b) => Number(isActiveRow(str(b.status))) - Number(isActiveRow(str(a.status))));

    for (const row of ordered) {
      const actorId = str(row.actor_id).trim();
      if (!actorId) continue;
      if (isLegacyEvalActor(actorId)) {
        report.legacy.structuredFacts.syntheticSkipped += 1;
        continue;
      }
      const field = str(row.field).trim();
      const value = str(row.value).trim();
      const status = str(row.status).trim() || "active";
      if (!field || !value) {
        report.legacy.structuredFacts.invalidSkipped += 1;
        continue;
      }
      if (status === "superseded") {
        // 历史值：直接以 superseded 行写入，不参与当前唯一索引
        if (opts.dryRun) {
          report.legacy.structuredFacts.migratedHistory += 1;
          continue;
        }
        const predicate = mapLegacyPredicate(field);
        const existed = service.store
          .findFacts(actorId, { predicate, status: "superseded", limit: 100 })
          .some((f) => f.valueKey === normalizeValueKey(value) && f.sourceRef === `legacy:structured_facts:${str(row.id)}`);
        if (!existed) {
          const id = `fact:legacy:${str(row.id) || `${actorId}:${predicate}:${normalizeValueKey(value)}`}`;
          const ts = str(row.created_at) || now();
          service.store.insertFact({
            id,
            actorId,
            entity: str(row.entity) || "user",
            predicate,
            value,
            valueKey: normalizeValueKey(value),
            polarity: legacyPolarity(field, value),
            category: null,
            valueArity: "single",
            temporal: mapLegacyTemporal(str(row.temporal), status),
            status: "superseded",
            validFrom: str(row.valid_from) || ts,
            validTo: str(row.valid_to) || str(row.superseded_at) || str(row.updated_at) || ts,
            observedAt: str(row.observed_at) || ts,
            confidence: Number.isFinite(Number(row.confidence)) ? Math.max(0, Math.min(1, Number(row.confidence))) : 0.8,
            epistemic: "self_reported",
            usagePolicy: "background",
            pinned: 0,
            supersedesId: null,
            supersededBy: str(row.superseded_by) || null,
            supersededAt: str(row.superseded_at) || null,
            sourceEventId: null,
            sourceRef: `legacy:structured_facts:${str(row.id)}`,
            metadataJson: JSON.stringify({ migratedFrom: "structured_facts", legacyId: str(row.id) }),
            createdAt: ts,
            updatedAt: str(row.updated_at) || ts,
          });
          service.store.upsertFts("fact", id, actorId, `${predicate}：${value}`);
          report.legacy.structuredFacts.migratedHistory += 1;
        }
        continue;
      }
      if (!isActiveRow(status)) {
        report.legacy.structuredFacts.invalidSkipped += 1;
        continue;
      }
      if (opts.dryRun) {
        report.legacy.structuredFacts.migratedActive += 1;
        continue;
      }
      const predicate = mapLegacyPredicate(field);
      const outcome = service.recordFact(actorId, {
        entity: str(row.entity) || "user",
        predicate,
        value,
        polarity: legacyPolarity(field, value),
        temporal: mapLegacyTemporal(str(row.temporal), status),
        validFrom: str(row.valid_from) || null,
        validTo: str(row.valid_to) || null,
        observedAt: str(row.observed_at) || str(row.updated_at) || str(row.created_at) || now(),
        confidence: Number.isFinite(Number(row.confidence)) ? Math.max(0, Math.min(1, Number(row.confidence))) : 0.8,
        pinned: Number(row.confirm_count ?? 1) >= 3,
        sourceRef: `legacy:structured_facts:${str(row.id)}`,
        metadata: { migratedFrom: "structured_facts", legacyId: str(row.id) },
        manual: true,
      });
      if (!outcome.ok) {
        report.legacy.structuredFacts.invalidSkipped += 1;
        continue;
      }
      if (outcome.created) report.legacy.structuredFacts.migratedActive += 1;
      else if (outcome.updated) report.legacy.structuredFacts.duplicateMerged += 1;
      if (outcome.superseded.length > 0) report.legacy.structuredFacts.markedSuperseded += outcome.superseded.length;
    }
  }

  // ─────────────── 2) life_episodes ───────────────
  if (legacyDb && tableExists(legacyDb, "life_episodes")) {
    const rows = legacyDb.prepare(`SELECT * FROM life_episodes ORDER BY created_at ASC`).all() as Array<Record<string, unknown>>;
    report.legacy.episodes.total = rows.length;
    for (const row of rows) {
      const actorId = str(row.actor_id).trim();
      if (!actorId) continue;
      if (isLegacyEvalActor(actorId)) {
        report.legacy.episodes.syntheticSkipped += 1;
        continue;
      }
      const summary = (str(row.observation) || str(row.interpretation) || str(row.lesson)).replace(/\s+/g, " ").trim();
      if (!summary) {
        report.legacy.episodes.emptySkipped += 1;
        continue;
      }
      if (isLegacyEpisodeNoise(summary)) {
        report.legacy.episodes.junkSkipped += 1;
        continue;
      }
      const id = `episode:legacy:${str(row.id)}`;
      if (service.store.getEpisode(actorId, id)) {
        report.legacy.episodes.alreadyPresent += 1;
        continue;
      }
      if (opts.dryRun) {
        report.legacy.episodes.migrated += 1;
        continue;
      }
      const occurredAt = str(row.created_at) || now();
      const tags: string[] = (() => {
        try {
          const t = JSON.parse(str(row.tags_json) || "[]");
          return Array.isArray(t) ? t.filter((x): x is string => typeof x === "string") : [];
        } catch {
          return [];
        }
      })();
      const confidence = Number(row.confidence);
      const rowObj = {
        id,
        actorId,
        occurredAt,
        summary: summary.slice(0, 600),
        participantsJson: null,
        topicsJson: tags.length ? JSON.stringify(tags.slice(0, 6)) : null,
        salience: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0.6,
        permanent: 1,
        expiresAt: null,
        status: "active",
        consolidatedInto: null,
        sourceEventIdsJson: str(row.source_memory_id) ? JSON.stringify([str(row.source_memory_id)]) : null,
        metadataJson: JSON.stringify({ migratedFrom: "life_episodes", legacyId: str(row.id), sourceKind: str(row.source_kind) }),
        createdAt: occurredAt,
        updatedAt: str(row.updated_at) || occurredAt,
      };
      service.store.insertEpisode(rowObj);
      service.store.upsertFts("episode", id, actorId, `${summary} ${tags.join(" ")}`.trim());
      report.legacy.episodes.migrated += 1;
    }
  }
  legacyDb?.close();

  // ─────────────── 3) hm_nodes（严格闸门） ───────────────
  if (opts.legacyHumanDbPath && tableExistsSafe(opts.legacyHumanDbPath, "hm_nodes")) {
    const humanDb = openReadOnly(opts.legacyHumanDbPath);
    if (humanDb) {
      const rows = humanDb.prepare(`SELECT json FROM hm_nodes`).all() as Array<{ json: string }>;
      report.legacy.hmNodes.total = rows.length;
      for (const raw of rows) {
        let node: Record<string, unknown>;
        try {
          node = JSON.parse(raw.json) as Record<string, unknown>;
        } catch {
          continue;
        }
        const stage = str(node.deletionStage) || "active";
        if (stage !== "active") continue;
        report.legacy.hmNodes.active += 1;
        const actorId = str(node.actorId).trim();
        const summary = str(node.summary).trim();
        if (!actorId || !summary) continue;
        if (isLegacyEvalActor(actorId)) {
          report.legacy.hmNodes.syntheticSkipped += 1;
          continue;
        }
        const source = str(node.source);
        if (
          /^(system|tool|conversation:timeline|write_association|association|evolution:|memory:dream|memory:user_profile|journal:)/.test(source)
        ) {
          report.legacy.hmNodes.junkSkipped += 1;
          continue;
        }
        if (isJunkUtterance(summary)) {
          report.legacy.hmNodes.junkSkipped += 1;
          continue;
        }
        const extracted = extractFactFromHmSummary(summary);
        if (!extracted) {
          report.legacy.hmNodes.untypedSkipped += 1;
          continue;
        }
        if (opts.dryRun) {
          report.legacy.hmNodes.migrated += 1;
          continue;
        }
        const outcome = service.recordFact(actorId, {
          predicate: extracted.predicate,
          value: extracted.value,
          polarity: extracted.polarity,
          observedAt: str(node.createdAt) || now(),
          sourceRef: `legacy:hm_nodes:${str(node.id)}`,
          metadata: { migratedFrom: "hm_nodes", legacyId: str(node.id) },
          manual: true,
        });
        if (outcome.ok && outcome.created) report.legacy.hmNodes.migrated += 1;
        else if (outcome.ok) report.legacy.hmNodes.untypedSkipped += 1;
      }
      humanDb.close();
    }
  }

  return report;
}

function tableExistsSafe(dbPath: string, table: string): boolean {
  const db = openReadOnly(dbPath);
  if (!db) return false;
  try {
    return tableExists(db, table);
  } finally {
    db.close();
  }
}