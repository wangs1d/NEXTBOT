/**
 * 数据保留策略：服务端只做「有限窗口」的中转，**每个目录都必须有 TTL、
 * 到期自动清理**；真正长期保存的是各设备本地（媒体归档 + 加密历史文件）。
 *
 * 目录与窗口（2026-12-21 定档，用户口径：优先本地为主，服务端只做短期中转）：
 *   images/          AI 生成图      7 天   （本地已归档，服务端只做多端同步窗口）
 *   images-thumbs/   缩略图派生缓存 7 天   （随时可从原图重建）
 *   user-images/     用户发的照片   30 天  （与 WAL 同窗口；本地 sent_media 是永久副本）
 *   voice-messages/  语音 mp3       30 天  （本地已归档，服务端只做同步窗口）
 *   user-files/      产出文件       30 天  （本地按需缓存，丢失可重下）
 *   turn-wal/        对话 WAL       30 天  （见 runTurnWalRetentionOnce）
 *
 * 原则：
 *   - 只删本服务自己命名的文件；目录里其他东西一律不动；
 *   - **服务端不承担长期保存**：所有目录都有 TTL，到期自动清理；
 *   - 体积占比大的内容（图片、语音、文件、对话文本）一律以设备本地为长期副本，
 *     服务端窗口只保证「换设备/重装能拉回」，不做永久仓库；
 *   - 窗口一律不短于 30 天：短于 30 天会让「换设备」这条主路径失效。
 *
 * 由 backgroundScheduler 每天跑一次，默认启动 5 分钟后先跑一轮（覆盖长期未重启的情况）。
 */

import { readdir, stat, unlink } from "node:fs/promises";
import { join } from "node:path";

import { getDataDir, resolveDataPath } from "../config/data-dir.js";
import { getShortTermMemoryConfig } from "./short-term-memory-config.js";
import { backgroundScheduler } from "./background-scheduler.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** 保留天数可由环境变量覆盖（运维免改代码）；非法值回退默认。 */
function envDays(key: string, fallback: number): number {
  const n = Number.parseInt(process.env[key] ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** AI 生成图保留天数（本地归档后服务端只做短期中转）。 */
export const IMAGE_RETENTION_DAYS = envDays("NEXTBOT_IMAGE_RETENTION_DAYS", 7);
/** 用户照片保留天数（与 WAL 同窗口；本地 sent_media 是永久副本）。 */
export const USER_IMAGE_RETENTION_DAYS = envDays("NEXTBOT_USER_IMAGE_RETENTION_DAYS", 30);
/** 语音 / 产出文件保留天数（本地已归档，服务端只做多端同步窗口）。 */
export const SYNC_MEDIA_RETENTION_DAYS = envDays("NEXTBOT_SYNC_MEDIA_RETENTION_DAYS", 30);
/** 对话 WAL 保留天数（换设备/重装的可拉回窗口；更早历史只有本地有）。 */
export const WAL_RETENTION_DAYS = envDays("NEXTBOT_WAL_RETENTION_DAYS", 30);

/**
 * 原图命名：`<ts>-<uuid8>.{png,webp,jpg,jpeg}`；
 * 另收旧版识别图命名 `vision-<ts>-<n>.{jpg,png,webp}`——线上仍有 1 个
 * 2026-11-10 的 vision- 文件因不匹配旧白名单而一直没被清过（2026-12-21 修）。
 */
const IMAGE_FILE_RE =
  /^(?:\d+-[a-f0-9]{8}\.(?:png|webp|jpe?g)|vision-\d+-\d+\.(?:png|jpe?g|webp))$/i;
/** 缩略图命名：`<ts>-<uuid8>@<width>.webp` */
const THUMB_FILE_RE = /^\d+-[a-f0-9]{8}@\d+\.webp$/i;
/** 语音消息：`<msgId>.mp3`（用户上传与 TTS 合成共用同一目录）。 */
const VOICE_FILE_RE = /\.(?:mp3|m4a|wav|ogg|webm)$/i;
/** 产出文件：常见文档/表格/压缩包扩展名；未知命名不动（只删本服务命名的）。 */
const USER_FILE_RE =
  /\.(?:pdf|docx?|xlsx?|pptx?|csv|tsv|md|txt|rtf|odt|ods|odp|zip|tar|gz|7z|png|jpe?g|webp|gif|bmp|mp3|m4a|wav|mp4|mov|webm|srt|vtt)$/i;
/** WAL 日期文件：`YYYY-MM-DD.jsonl` */
const WAL_DAY_FILE_RE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;

export type RetentionRule = {
  /** data/ 下的目录绝对路径 */
  root: string;
  retentionDays: number;
  /** 文件名白名单；缺省时按图片/缩略图命名匹配（兼容旧 roots 调用）。 */
  nameRe?: RegExp;
};

/** 默认规则表（生产每日任务用）。 */
export function defaultRetentionRules(): RetentionRule[] {
  const data = getDataDir();
  return [
    { root: join(data, "images"), retentionDays: IMAGE_RETENTION_DAYS, nameRe: IMAGE_FILE_RE },
    { root: join(data, "images-thumbs"), retentionDays: IMAGE_RETENTION_DAYS, nameRe: THUMB_FILE_RE },
    { root: join(data, "user-images"), retentionDays: USER_IMAGE_RETENTION_DAYS, nameRe: IMAGE_FILE_RE },
    { root: join(data, "voice-messages"), retentionDays: SYNC_MEDIA_RETENTION_DAYS, nameRe: VOICE_FILE_RE },
    { root: join(data, "user-files"), retentionDays: SYNC_MEDIA_RETENTION_DAYS, nameRe: USER_FILE_RE },
  ];
}

export type MediaRetentionStats = {
  scanned: number;
  deleted: number;
  failed: number;
  freedBytes: number;
  dryRun: boolean;
  /** 各目录明细（key = 目录名）：删除文件数。 */
  perRoot: Record<string, number>;
};

/**
 * 执行一次媒体保留期清理。
 *
 * `rules` 供生产规则表注入；`roots` 为旧签名兼容（按 7 天 + 图片/缩略图命名清理）。
 */
export async function runMediaRetentionOnce(
  opts: { now?: number; dryRun?: boolean; roots?: string[]; rules?: RetentionRule[] } = {},
): Promise<MediaRetentionStats> {
  const now = opts.now ?? Date.now();
  const dryRun = opts.dryRun === true;
  const rules: RetentionRule[] =
    opts.rules ??
    (opts.roots
      ? opts.roots.map((root) => ({ root, retentionDays: IMAGE_RETENTION_DAYS }))
      : defaultRetentionRules());

  const stats: MediaRetentionStats = {
    scanned: 0,
    deleted: 0,
    failed: 0,
    freedBytes: 0,
    dryRun,
    perRoot: {},
  };

  for (const rule of rules) {
    const cutoff = now - rule.retentionDays * DAY_MS;
    const shortName = rule.root.split(/[\\/]/).pop() ?? rule.root;
    let actors: string[];
    try {
      actors = await readdir(rule.root);
    } catch {
      continue; // 目录不存在（还没产生过此类数据）
    }

    for (const actor of actors) {
      const dir = join(rule.root, actor);
      let files: string[];
      try {
        if (!(await stat(dir)).isDirectory()) continue;
        files = await readdir(dir);
      } catch {
        continue;
      }

      for (const name of files) {
        const known = rule.nameRe
          ? rule.nameRe.test(name)
          : IMAGE_FILE_RE.test(name) || THUMB_FILE_RE.test(name);
        if (!known) continue;
        const full = join(dir, name);
        stats.scanned += 1;
        try {
          const st = await stat(full);
          if (!st.isFile()) continue;
          if (st.mtimeMs > cutoff) continue;
          if (!dryRun) await unlink(full);
          stats.deleted += 1;
          stats.freedBytes += st.size;
          stats.perRoot[shortName] = (stats.perRoot[shortName] ?? 0) + 1;
        } catch {
          // 单个文件被占用/权限问题：跳过，下一天再试
          stats.failed += 1;
        }
      }
    }
  }

  return stats;
}

export type WalRetentionStats = {
  scanned: number;
  deleted: number;
  failed: number;
  dryRun: boolean;
};

/**
 * 对话 WAL 保留期清理：按文件名日期删除超过 WAL_RETENTION_DAYS 的
 * `YYYY-MM-DD.jsonl`（记账日期即文件名，不看 mtime）。账号目录下其他文件
 * （序号计数器等）一律不动。
 */
export async function runTurnWalRetentionOnce(
  opts: { now?: number; dryRun?: boolean; root?: string } = {},
): Promise<WalRetentionStats> {
  const now = opts.now ?? Date.now();
  const dryRun = opts.dryRun === true;
  const base = opts.root ?? resolveDataPath(getShortTermMemoryConfig().walDir);
  const cutoff = now - WAL_RETENTION_DAYS * DAY_MS;

  const stats: WalRetentionStats = { scanned: 0, deleted: 0, failed: 0, dryRun };
  const actorsDir = join(base, "actors");
  let actors: string[];
  try {
    actors = await readdir(actorsDir);
  } catch {
    return stats; // 还没写过 WAL
  }

  for (const actor of actors) {
    const dir = join(actorsDir, actor);
    let files: string[];
    try {
      if (!(await stat(dir)).isDirectory()) continue;
      files = await readdir(dir);
    } catch {
      continue;
    }
    for (const name of files) {
      if (!WAL_DAY_FILE_RE.test(name)) continue;
      stats.scanned += 1;
      const dayMs = Date.parse(`${name.slice(0, 10)}T00:00:00Z`);
      if (!Number.isFinite(dayMs)) continue;
      if (dayMs >= cutoff) continue; // 窗口内保留
      const full = join(dir, name);
      try {
        const st = await stat(full);
        if (!st.isFile()) continue;
        if (!dryRun) await unlink(full);
        stats.deleted += 1;
      } catch {
        stats.failed += 1;
      }
    }
  }

  return stats;
}

let started = false;

/** 启动每日数据保留任务（媒体目录 + WAL）；重复调用幂等。 */
export function startMediaRetention(): void {
  if (started) return;
  started = true;
  backgroundScheduler.schedule({
    name: "data-retention.daily",
    intervalMs: DAY_MS,
    firstDelayMs: 5 * 60_000,
    run: async () => {
      const s = await runMediaRetentionOnce();
      const wal = await runTurnWalRetentionOnce();
      const perRoot = Object.entries(s.perRoot)
        .map(([k, v]) => `${k}=${v}`)
        .join(" ");
      console.log(
        `[data-retention] 媒体清理完成` +
          ` scanned=${s.scanned} deleted=${s.deleted} failed=${s.failed}` +
          ` freed=${(s.freedBytes / 1024 / 1024).toFixed(1)}MB` +
          (perRoot ? ` perRoot(${perRoot})` : ""),
      );
      console.log(
        `[data-retention] WAL 清理完成（保留 ${WAL_RETENTION_DAYS} 天）` +
          ` scanned=${wal.scanned} deleted=${wal.deleted} failed=${wal.failed}`,
      );
    },
  });
}
