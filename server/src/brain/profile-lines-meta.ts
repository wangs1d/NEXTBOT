/**
 * 画像行新鲜度元数据（sidecar，2026-09-29 P1-1「越用越准」）。
 *
 * USER_PROFILE.md 是纯 markdown，行级元数据（首次出现/最近证实/出现次数）
 * 落同目录 profile-lines-meta.json。深度合成据此把久未被对话证实的行显式
 * 交给 LLM 裁决（删除或保留），防止陈旧事实（前公司/前任/旧项目）永久占坑。
 *
 * 设计约束：meta 是画像的从属物——画像行消失即回收 meta；meta 丢失/损坏
 * 只影响新鲜度判断，不影响画像本身（rebuild 可从画像全文重建）。
 */
import { readFile } from "node:fs/promises";
import { statSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { contentRevision } from "../agentic-memory/claim-metadata.js";
import { writeTextAtomic } from "../storage/atomic-text.js";
import { mergeClaimMetadata, independentEvidenceCount, type ClaimMetadata } from "../agentic-memory/claim-metadata.js";
import { dirname, join } from "node:path";
import { UserProfileStore } from "../services/user-personalization/user-profile-store.js";
import {
  calendarDate,
  freshnessTier,
  inferFreshnessDomain,
  relativeAgeLabel,
  type FreshnessTier,
} from "../agentic-memory/time-anchor.js";

const META_FILENAME = "profile-lines-meta.json";

export type ProfileLineMeta = {
  /** Stable handle for API/UI edits. It survives a line text change. */
  claimId: string;
  line: string;
  section: string;
  firstSeenAt: string;
  lastConfirmedAt: string;
  seenCount: number;
  metadata?: ClaimMetadata;
};

type MetaFile = Record<string, ProfileLineMeta>;

function lineKey(section: string, line: string): string {
  return `${section}::${line.trim()}`;
}

function metaPath(actorId: string): string {
  return join(dirname(new UserProfileStore().profilePath(actorId)), META_FILENAME);
}

/** Include both files, including deletion, without reading full profiles on the hot path. */
export function profileFilesRevision(actorId: string): string {
  return contentRevision([new UserProfileStore().profilePath(actorId), metaPath(actorId)].map((path) => {
    try { const stat = statSync(path, { bigint: true }); return [stat.size.toString(), stat.mtimeNs.toString(), stat.ctimeNs.toString()]; }
    catch { return null; }
  }));
}

async function loadMeta(actorId: string): Promise<MetaFile> {
  try {
    const parsed = JSON.parse(await readFile(metaPath(actorId), "utf8"));
    if (!parsed || typeof parsed !== "object") return {};
    const source = parsed as Record<string, unknown>;
    const meta: MetaFile = {};
    const used = new Set<string>();
    let migrated = false;
    for (const [key, value] of Object.entries(source)) {
      if (!value || typeof value !== "object") continue;
      const row = value as Partial<ProfileLineMeta>;
      if (typeof row.line !== "string" || typeof row.section !== "string") continue;
      let claimId = typeof row.claimId === "string" && row.claimId.trim() ? row.claimId.trim() : "";
      if (!claimId || used.has(claimId)) {
        claimId = randomUUID();
        migrated = true;
      }
      used.add(claimId);
      meta[key] = { ...(row as ProfileLineMeta), claimId };
    }
    if (migrated) await saveMeta(actorId, meta);
    return meta;
  } catch {
    return {};
  }
}

async function saveMeta(actorId: string, meta: MetaFile): Promise<void> {
  const path = metaPath(actorId);
  await writeTextAtomic(path, JSON.stringify(meta));
}

type ParsedProfile = { section: string; line: string }[];

/** 解析画像 md → [{section, line}]（只取「- 」内容行，保留原文本） */
export function parseProfileLines(profile: string): ParsedProfile {
  const out: ParsedProfile = [];
  let section = "";
  for (const raw of profile.split("\n")) {
    const t = raw.trim();
    if (t.startsWith("## ")) {
      section = t.slice(3).trim();
      continue;
    }
    if (t.startsWith("- ")) out.push({ section, line: t.slice(2).trim() });
  }
  return out;
}

/**
 * 与画像全文同步元数据并"证实"指定行（每轮 LLM 抽取落位后调用）：
 *  - confirmedLines 命中的行：lastConfirmedAt=now，seenCount+1；
 *  - 画像中存在但 meta 没有的行（用户编辑/首次建账）：补录，firstSeen=now
 *    （保守起点：新行的陈旧判定从现在起算，不会立刻被当陈旧行）；
 *  - 画像中已消失的行：meta 同步回收。
 */
export async function touchProfileLines(
  actorId: string,
  profile: string,
  confirmedLines: string[],
  claims: ReadonlyMap<string, ClaimMetadata> = new Map(),
  preservedClaimIds: ReadonlyMap<string, string> = new Map(),
  now: string = new Date().toISOString(),
): Promise<void> {
  const meta = await loadMeta(actorId);
  const confirmed = new Set(confirmedLines.map((l) => l.trim()).filter(Boolean));
  const seenKeys = new Set<string>();
  for (const { section, line } of parseProfileLines(profile)) {
    const key = lineKey(section, line);
    seenKeys.add(key);
    const preservedClaimId = preservedClaimIds.get(line);
    let prev = meta[key];
    if (!prev && preservedClaimId) {
      const oldKey = Object.keys(meta).find((candidate) => meta[candidate]?.claimId === preservedClaimId);
      if (oldKey) {
        prev = meta[oldKey];
        if (oldKey !== key) delete meta[oldKey];
        if (prev) meta[key] = prev;
      }
    }
    const isConfirmed = confirmed.has(line);
    if (prev) {
      prev.line = line;
      prev.section = section;
      if (isConfirmed) {
        prev.lastConfirmedAt = now;
        const incoming = claims.get(line);
        if (incoming) {
          prev.metadata = prev.metadata ? mergeClaimMetadata(prev.metadata, incoming) : incoming;
          prev.seenCount = independentEvidenceCount(prev.metadata);
        } else if (!prev.metadata) prev.seenCount = Math.max(1, prev.seenCount);
      }
    } else {
      meta[key] = {
        claimId: preservedClaimId || randomUUID(),
        line,
        section,
        firstSeenAt: now,
        lastConfirmedAt: now,
        seenCount: claims.has(line) ? independentEvidenceCount(claims.get(line)!) : isConfirmed ? 1 : 0,
        ...(claims.has(line) ? { metadata: claims.get(line)! } : {}),
      };
    }
  }
  for (const key of Object.keys(meta)) {
    if (!seenKeys.has(key)) delete meta[key];
  }
  await saveMeta(actorId, meta);
}

/**
 * 一次性存量迁移：为旧画像补建 meta（claimId + 时间）。
 * 时间用画像文件 mtime 而不是「现在」——避免打开页面时把旧记录漂新成刚记录。
 */
export async function rebuildProfileMeta(actorId: string, profile: string, fallbackAt?: string): Promise<void> {
  let at = fallbackAt;
  if (!at) {
    try {
      const mtime = statSync(new UserProfileStore().profilePath(actorId)).mtime;
      at = mtime.toISOString();
    } catch {
      at = new Date(0).toISOString();
    }
  }
  await touchProfileLines(actorId, profile, [], new Map(), new Map(), at);
}

/** 超过 staleMs 未被对话证实的行（深度合成把它们列为裁决候选） */
export async function listStaleLines(
  actorId: string,
  profile: string,
  staleMs: number,
): Promise<ProfileLineMeta[]> {
  const meta = await loadMeta(actorId);
  const now = Date.now();
  const current = new Set(
    parseProfileLines(profile).map(({ section, line }) => lineKey(section, line)),
  );
  return Object.values(meta)
    .filter((m) => {
      const key = lineKey(m.section, m.line);
      if (!current.has(key)) return false;
      const age = now - new Date(m.lastConfirmedAt).getTime();
      return Number.isFinite(age) && age >= staleMs;
    })
    .sort((a, b) => a.lastConfirmedAt.localeCompare(b.lastConfirmedAt));
}

/**
 * 按稳定 claimId 更新行元数据（Memory Center：固定 / 确认 / 暂不使用）。
 * 返回更新后的元数据；claimId 不属于该 actor 时返回 null。
 */
export async function updateProfileLineMeta(
  actorId: string,
  claimId: string,
  patch: { pinned?: boolean; suppressed?: boolean; confirm?: boolean },
): Promise<ProfileLineMeta | null> {
  const targetId = claimId.trim();
  if (!actorId || !targetId) return null;
  const meta = await loadMeta(actorId);
  const entry = Object.values(meta).find((m) => m.claimId === targetId);
  if (!entry) return null;
  const now = new Date().toISOString();
  const metadata: ClaimMetadata = { ...(entry.metadata ?? { epistemicStatus: "self_reported", verification: "grounded", evidence: [] }) };
  if (patch.pinned === true) {
    metadata.pinned = true;
    metadata.pinnedAt = now;
    metadata.userConfirmedAt = now;
  } else if (patch.pinned === false) {
    metadata.pinned = false;
    delete metadata.pinnedAt;
  }
  if (patch.suppressed === true) metadata.suppressed = true;
  else if (patch.suppressed === false) delete metadata.suppressed;
  if (patch.confirm) metadata.userConfirmedAt = now;
  entry.metadata = metadata;
  if (patch.confirm) entry.lastConfirmedAt = now;
  await saveMeta(actorId, meta);
  return entry;
}

/** 某行元数据（按 claimId；找不到返回 null）。 */
export async function readProfileLineMetaByClaimId(actorId: string, claimId: string): Promise<ProfileLineMeta | null> {
  const meta = await loadMeta(actorId);
  return Object.values(meta).find((m) => m.claimId === claimId) ?? null;
}

/** 管理页读：全部行元数据（按最近证实倒序） */
export async function readProfileMeta(actorId: string): Promise<ProfileLineMeta[]> {
  return Object.values(await loadMeta(actorId)).sort((a, b) =>
    b.lastConfirmedAt.localeCompare(a.lastConfirmedAt),
  );
}

/**
 * 给画像 markdown 的每个「- 」行追加时间锚（只读，不写盘）：
 * - 有 meta：`（YYYY-MM-DD 记录，相对年龄[，分层提示]）`
 * - 超过 90 天附「较早记录可能已变化」；超过 180 天附「很久未确认可能已失效」
 * - 缺 meta 的存量旧行：`（旧记录，记录时间未知）`，绝不用当前时间冒充「刚刚记录」
 * 返回新字符串，不修改入参。
 */
export function annotateProfileWithTimeAnchors(
  profile: string,
  meta: readonly ProfileLineMeta[],
  now = Date.now(),
): string {
  if (!profile) return profile;
  const byKey = new Map<string, ProfileLineMeta>();
  for (const m of meta) byKey.set(lineKey(m.section, m.line), m);
  let section = "";
  const out: string[] = [];
  for (const raw of profile.split("\n")) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("## ")) {
      section = trimmed.slice(3).trim();
      out.push(raw);
      continue;
    }
    if (!trimmed.startsWith("- ")) {
      out.push(raw);
      continue;
    }
    const line = trimmed.slice(2).trim();
    const m = byKey.get(lineKey(section, line));
    const at = m?.lastConfirmedAt || m?.firstSeenAt;
    if (!at) {
      out.push(`${raw.trimEnd()}（旧记录，记录时间未知）`);
      continue;
    }
    const date = calendarDate(at);
    const relative = relativeAgeLabel(at, now);
    const tier: FreshnessTier = freshnessTier(at, now, {
      domain: inferFreshnessDomain(line, section),
      seenCount: m?.seenCount ?? 1,
      firstSeenAt: m?.firstSeenAt,
    });
    const hint = tier === "archive"
      ? "，很久未确认可能已失效"
      : tier === "cold"
        ? "，较早记录可能已变化"
        : "";
    out.push(`${raw.trimEnd()}（${date} 记录，${relative}${hint}）`);
  }
  return out.join("\n");
}
