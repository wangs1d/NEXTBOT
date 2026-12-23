/**
 * 数据保留期清理单测：
 *   - 只删本服务命名的旧文件，其余一律保留；
 *   - 每个目录都有自己的 TTL（生成图 7 天 / 用户照片、语音、文件 30 天 / WAL 30 天）；
 *   - 用户口径（2026-12-21）：优先本地为主，服务端只做短期中转，窗口 ≥ 30 天。
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  IMAGE_RETENTION_DAYS,
  SYNC_MEDIA_RETENTION_DAYS,
  USER_IMAGE_RETENTION_DAYS,
  WAL_RETENTION_DAYS,
  defaultRetentionRules,
  runMediaRetentionOnce,
  runTurnWalRetentionOnce,
} from "../src/services/media-retention-service.js";

const DAY = 24 * 60 * 60 * 1000;
const IMAGE_RE = /^\d+-[a-f0-9]{8}\.(?:png|webp)$/i;

function touch(path: string, ageDays: number): void {
  const t = (Date.now() - ageDays * DAY) / 1000;
  utimesSync(path, t, t);
}

test("媒体保留：删除 7 天前的原图与缩略图，保留新图与非本服务文件", async () => {
  const root = mkdtempSync(join(tmpdir(), "media-retention-"));
  const images = join(root, "images");
  const thumbs = join(root, "images-thumbs");
  mkdirSync(join(images, "actor-a"), { recursive: true });
  mkdirSync(join(thumbs, "actor-a"), { recursive: true });

  const oldImg = join(images, "actor-a", "1700000000000-aaaaaaaa.png");
  const newImg = join(images, "actor-a", "1790000000000-bbbbbbbb.webp");
  const userNote = join(images, "actor-a", "readme.txt");
  const oldThumb = join(thumbs, "actor-a", "1700000000000-aaaaaaaa@400.webp");
  const newThumb = join(thumbs, "actor-a", "1790000000000-bbbbbbbb@400.webp");
  // 旧版识别图命名（2026-12-21）：线上遗留的 vision-*.jpg 也必须能到期清理。
  const oldVision = join(images, "actor-a", "vision-1794248318539-0.jpg");
  for (const f of [oldImg, newImg, userNote, oldThumb, newThumb, oldVision]) {
    writeFileSync(f, "x");
  }

  touch(oldImg, 8);
  touch(newImg, 1);
  touch(userNote, 30);
  touch(oldThumb, 8);
  touch(newThumb, 1);
  touch(oldVision, 8);

  const stats = await runMediaRetentionOnce({ roots: [images, thumbs] });
  assert.equal(stats.deleted, 3, "应删除旧原图 + 旧缩略图 + 旧 vision 图");
  assert.equal(existsSync(oldImg), false);
  assert.equal(existsSync(oldThumb), false);
  assert.equal(existsSync(oldVision), false, "旧版 vision- 命名不能成为永久漏网文件");
  assert.equal(existsSync(newImg), true);
  assert.equal(existsSync(newThumb), true);
  assert.equal(existsSync(userNote), true, "非本服务命名的文件不能删");
});

test("媒体保留：dryRun 只统计不删除", async () => {
  const root = mkdtempSync(join(tmpdir(), "media-retention-dry-"));
  const images = join(root, "images");
  mkdirSync(join(images, "actor-a"), { recursive: true });
  const oldImg = join(images, "actor-a", "1700000000000-cccccccc.png");
  writeFileSync(oldImg, "x");
  touch(oldImg, 9);

  const stats = await runMediaRetentionOnce({ roots: [images], dryRun: true });
  assert.equal(stats.deleted, 1);
  assert.equal(existsSync(oldImg), true);
});

test("用户照片：走 30 天窗口，8 天前不能被生成图的 7 天规则带走", async () => {
  const root = mkdtempSync(join(tmpdir(), "user-images-retention-"));
  const userImages = join(root, "user-images");
  mkdirSync(join(userImages, "actor-a"), { recursive: true });

  const d8 = join(userImages, "actor-a", "1700000000000-aaaaaaaa.webp");
  const d29 = join(userImages, "actor-a", "1700000000000-bbbbbbbb.webp");
  const d31 = join(userImages, "actor-a", "1700000000000-cccccccc.webp");
  for (const f of [d8, d29, d31]) writeFileSync(f, "x");
  touch(d8, 8);
  touch(d29, 29);
  touch(d31, 31);

  const stats = await runMediaRetentionOnce({
    rules: [
      { root: userImages, retentionDays: USER_IMAGE_RETENTION_DAYS, nameRe: IMAGE_RE },
    ],
  });
  assert.equal(USER_IMAGE_RETENTION_DAYS, 30);
  assert.equal(stats.deleted, 1, "只删超过 30 天的");
  assert.equal(existsSync(d8), true, "8 天前的用户照片必须保留（换设备还能拉回）");
  assert.equal(existsSync(d29), true);
  assert.equal(existsSync(d31), false);
});

test("语音与产出文件：30 天窗口，未知命名不动", async () => {
  const root = mkdtempSync(join(tmpdir(), "sync-media-retention-"));
  const voice = join(root, "voice-messages");
  const files = join(root, "user-files");
  mkdirSync(join(voice, "actor-a"), { recursive: true });
  mkdirSync(join(files, "actor-a"), { recursive: true });

  const oldVoice = join(voice, "actor-a", "1700000000000-aaaaaaaa.mp3");
  const newVoice = join(voice, "actor-a", "1790000000000-bbbbbbbb.mp3");
  const oldFile = join(files, "actor-a", "report.pdf");
  const unknown = join(files, "actor-a", "cursor.json");
  for (const f of [oldVoice, newVoice, oldFile, unknown]) writeFileSync(f, "x");
  touch(oldVoice, 31);
  touch(newVoice, 8);
  touch(oldFile, 31);
  touch(unknown, 120);

  const stats = await runMediaRetentionOnce({
    rules: [
      { root: voice, retentionDays: SYNC_MEDIA_RETENTION_DAYS, nameRe: /\.mp3$/i },
      {
        root: files,
        retentionDays: SYNC_MEDIA_RETENTION_DAYS,
        nameRe: /\.(?:pdf|docx?|xlsx?|csv)$/i,
      },
    ],
  });
  assert.equal(SYNC_MEDIA_RETENTION_DAYS, 30);
  assert.equal(stats.deleted, 2);
  assert.equal(existsSync(oldVoice), false);
  assert.equal(existsSync(newVoice), true);
  assert.equal(existsSync(oldFile), false);
  assert.equal(existsSync(unknown), true, "不在白名单里的文件不能删");
});

test("默认规则表：每个服务端数据目录都必须有 TTL", () => {
  const rules = defaultRetentionRules();
  const byDir = new Map(
    rules.map((r) => [r.root.split(/[\\/]/).pop() ?? r.root, r.retentionDays]),
  );
  assert.equal(byDir.get("images"), IMAGE_RETENTION_DAYS);
  assert.equal(byDir.get("images-thumbs"), IMAGE_RETENTION_DAYS);
  assert.equal(byDir.get("user-images"), USER_IMAGE_RETENTION_DAYS);
  assert.equal(byDir.get("voice-messages"), SYNC_MEDIA_RETENTION_DAYS);
  assert.equal(byDir.get("user-files"), SYNC_MEDIA_RETENTION_DAYS);
  for (const days of byDir.values()) {
    assert.ok(Number.isFinite(days) && days > 0, "不允许出现无 TTL 的目录");
  }
  assert.equal(WAL_RETENTION_DAYS, 30);
  assert.ok(
    USER_IMAGE_RETENTION_DAYS >= 30 && SYNC_MEDIA_RETENTION_DAYS >= 30 && WAL_RETENTION_DAYS >= 30,
    "同步窗口不能短于 30 天（否则换设备这条主路径失效）",
  );
});

test("WAL：按文件名日期删除窗口外的日期文件，计数器与其他文件不动", async () => {
  const root = mkdtempSync(join(tmpdir(), "wal-retention-"));
  const dir = join(root, "actors", "actor-a");
  mkdirSync(dir, { recursive: true });

  const old = join(dir, "2025-01-01.jsonl");
  const keep = join(dir, "2026-12-20.jsonl");
  const counter = join(dir, "order-counters.json");
  const other = join(dir, "notes.txt");
  for (const f of [old, keep, counter, other]) writeFileSync(f, "x");

  const stats = await runTurnWalRetentionOnce({ root });
  assert.equal(stats.scanned, 2, "只扫描日期文件");
  assert.equal(stats.deleted, 1);
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(keep), true);
  assert.equal(existsSync(counter), true, "序号计数器不能被删");
  assert.equal(existsSync(other), true);
});

test("WAL：dryRun 只统计；目录不存在时安全返回", async () => {
  const root = mkdtempSync(join(tmpdir(), "wal-retention-dry-"));
  const dir = join(root, "actors", "actor-a");
  mkdirSync(dir, { recursive: true });
  const old = join(dir, "2025-01-01.jsonl");
  writeFileSync(old, "x");

  const dry = await runTurnWalRetentionOnce({ root, dryRun: true });
  assert.equal(dry.deleted, 1);
  assert.equal(existsSync(old), true);

  const empty = await runTurnWalRetentionOnce({ root: join(root, "missing") });
  assert.equal(empty.scanned, 0);
  assert.equal(empty.deleted, 0);
});
