import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { mkdtemp, readdir, readFile, rm, writeFile, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  isEvalActorId,
  latestEvalActivity,
  purgeExpiredEvalActors,
} from "../src/agentic-memory/eval-actor-purge.js";

function fixtureDb(): Database.Database {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE structured_facts(id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, value TEXT, updated_at TEXT)`);
  return db;
}

const OLD = "2020-01-01T00:00:00.000Z";

test("TTL：过期的测试 actor 被清，活跃的与真实账号保留", async () => {
  const db = fixtureDb();
  const dir = await mkdtemp(join(tmpdir(), "eval-ttl-"));
  try {
    db.exec(`INSERT INTO structured_facts VALUES('f1','profile-battery-1','x','${OLD}')`);
    db.exec(`INSERT INTO structured_facts VALUES('f2','probe-recent','x','${new Date().toISOString()}')`);
    db.exec(`INSERT INTO structured_facts VALUES('f3','2378709729@qq.com','x','${OLD}')`);

    assert.equal(latestEvalActivity(db, "profile-battery-1"), OLD, "活动时间取最新时间戳");
    assert.equal(latestEvalActivity(db, "不存在的actor"), null, "无记录返回 null");

    const summary = await purgeExpiredEvalActors({ db, ttlMs: 30 * 60_000 });
    assert.equal(summary.dbActors, 1, "只清过期的测试号");
    assert.equal(summary.dbRows, 1);
    const count = (id: string) => (db.prepare("SELECT COUNT(*) c FROM structured_facts WHERE actor_id=?").get(id) as { c: number }).c;
    assert.equal(count("profile-battery-1"), 0, "过期测试号已擦除");
    assert.equal(count("probe-recent"), 1, "活跃测试号不被中途清掉");
    assert.equal(count("2378709729@qq.com"), 1, "真实账号永不命中");
    assert.ok(db.prepare("SELECT 1 FROM memory_actor_clear_barriers WHERE actor_id='profile-battery-1'").get(), "保留擦除墓碑");
  } finally {
    db.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("TTL：user-facts / WAL / checkpoint 按最后写入时间清理", async () => {
  const db = fixtureDb();
  const dir = await mkdtemp(join(tmpdir(), "eval-ttl-fs-"));
  try {
    const factsDir = join(dir, "user-facts");
    await rm(factsDir, { force: true });
    const { mkdir } = await import("node:fs/promises");
    await mkdir(factsDir, { recursive: true });
    const oldFile = join(factsDir, "probe-old.json");
    const freshFile = join(factsDir, "e2e-fresh.json");
    await writeFile(oldFile, "{}", "utf8");
    await writeFile(freshFile, "{}", "utf8");
    const oldDate = new Date(Date.now() - 3600_000);
    await utimes(oldFile, oldDate, oldDate);

    const walDir = join(dir, "turn-wal");
    await mkdir(walDir, { recursive: true });
    const wal = join(walDir, "2026-12-02.jsonl");
    const nowIso = new Date().toISOString();
    await writeFile(
      wal,
      [
        JSON.stringify({ ts: OLD, actorId: "probe-old", userText: "旧测试轮" }),
        JSON.stringify({ ts: nowIso, actorId: "probe-running", userText: "正在跑的测试轮" }),
        JSON.stringify({ ts: OLD, actorId: "2378709729@qq.com", userText: "真实旧轮" }),
      ].join("\n") + "\n",
      "utf8",
    );

    const summary = await purgeExpiredEvalActors({ db, dataDir: dir, ttlMs: 30 * 60_000 });
    assert.equal(summary.userFactFiles, 1, "过期测试记忆文件被删");
    assert.equal(summary.walLines, 1, "过期测试轮被删");
    const names = await readdir(factsDir);
    assert.deepEqual(names.sort(), ["e2e-fresh.json"], "活跃测试文件保留");
    const lines = (await readFile(wal, "utf8")).trim().split("\n");
    assert.equal(lines.length, 2, "只剩活跃测试轮与真实旧轮");
    assert.ok(lines.every((l) => !l.includes("probe-old")));
    assert.ok(lines.some((l) => l.includes("2378709729@qq.com")), "真实旧轮永不删");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test("白名单：探针访客与测试契约命中，真实账号/随机 guest 不命中", () => {
  for (const id of [
    "guest_slowafter2",
    "guest_slowprobe5",
    "guest_timingafter17",
    "inst_probe_token_mwb00qro",
    "test:foo",
    "probe:bar",
    "e2e-session-1",
  ]) {
    assert.equal(isEvalActorId(id), true, `${id} 应命中`);
  }
  for (const id of ["guest_k3j9x2", "2378709729@qq.com", "local_user", "u2"]) {
    assert.equal(isEvalActorId(id), false, `${id} 不应命中`);
  }
});

test("TTL：长期记忆图里过期的测试 actor 被级联清除", async () => {
  const recent = new Date().toISOString();
  const activity = new Map<string, string>([
    ["guest_slowafter2", OLD],
    ["probe:fresh", recent],
    ["real_actor_1", OLD],
  ]);
  const cleared: string[] = [];
  const summary = await purgeExpiredEvalActors({
    ttlMs: 30 * 60_000,
    humanMemory: {
      listActorActivity: () => activity,
      clearActorMemory: (id: string) => {
        cleared.push(id);
        return 3;
      },
    },
  });
  assert.deepEqual(cleared, ["guest_slowafter2"], "只清过期的测试 actor");
  assert.equal(summary.humanActors, 1);
  assert.equal(summary.humanNodes, 3);
});
