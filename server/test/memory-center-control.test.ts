import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import Fastify from "fastify";

import { registerMemoryCenterRoutes } from "../src/routes/http/memory-center.js";
import { registerProfileManageRoutes } from "../src/routes/http/profile-manage.js";
import { registerMemoryComponents } from "../src/agentic-memory/index.js";
import { StructuredFactStore } from "../src/agentic-memory/structured-fact-store.js";
import { UserUnderstandingStore } from "../src/agentic-memory/user-understanding-store.js";
import { getEventMemoryStore } from "../src/agentic-memory/event-store.js";
import { UserProfileStore, defaultUserProfileMarkdown } from "../src/services/user-personalization/user-profile-store.js";
import { insertFollowUp, listFollowUps } from "../src/services/followup-store.js";
import { installTestIdentity } from "./support/test-identity.js";

test("memory-center 第六阶段：导出 JSON/Markdown + 分类清空（按 actor 隔离）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memory-center-control-"));
  const prevProfileDir = process.env.AGENT_USER_PROFILE_DIR;
  const prevEvent = process.env.AGENT_EVENT_MEMORY;
  const prevMemory = process.env.AGENT_AGENTIC_MEMORY_ENABLED;
  const prevAgenticDb = process.env.AGENT_AGENTIC_MEMORY_DB;
  process.env.AGENT_USER_PROFILE_DIR = dir;
  process.env.AGENT_AGENTIC_MEMORY_DB = join(dir, "agentic.db");
  process.env.AGENT_EVENT_MEMORY = "0";
  process.env.AGENT_AGENTIC_MEMORY_ENABLED = "0";

  const db = new Database(":memory:");
  const facts = new StructuredFactStore(db);
  const understandings = new UserUnderstandingStore(db);
  registerMemoryComponents({ factStore: facts, understandingStore: understandings });

  let currentActor = "mc-ctrl";
  const app = Fastify();
  registerMemoryCenterRoutes(app);
  registerProfileManageRoutes(app);
  installTestIdentity(app, () => currentActor, "token");
  const post = (url: string, payload: Record<string, unknown> = {}) =>
    app.inject({ method: "POST", url, payload });
  const get = (url: string) => app.inject({ method: "GET", url });

  try {
    await new UserProfileStore().write("mc-ctrl", defaultUserProfileMarkdown("mc-ctrl"));
    await post("/api/profile/manage/fact", { field: "居住地", value: "杭州" });

    // 理解默认直接生效：needs_review 也不再挂起等确认
    understandings.applyUnderstanding({
      actorId: "mc-ctrl",
      topic: "玩笑",
      note: "用户说自己是熬夜冠军（自嘲）",
      kind: "joke",
      confidence: 0.7,
      sourceRef: "test:direct",
      metadata: { epistemicStatus: "inferred", verification: "needs_review", evidence: [] },
    });
    assert.equal(understandings.getActiveUnderstandings("mc-ctrl").some((n) => n.topic === "玩笑"), true);

    // 事件与承诺（两个 actor，验证清空按 actor 隔离）
    const events = getEventMemoryStore();
    assert.ok(events, "事件存储应可用");
    events!.recordTurn({ actorId: "mc-ctrl", userText: "昨天去了西湖", assistantText: "听起来不错", ts: "2026-12-19T10:00:00.000Z", messageId: "m1", sessionId: "s1" });
    events!.recordTurn({ actorId: "mc-other", userText: "昨天去了黄山", assistantText: "好的", ts: "2026-12-19T10:00:00.000Z", messageId: "m2", sessionId: "s2" });
    const now = Date.now();
    assert.equal(insertFollowUp(undefined, {
      id: "fu_test_ctrl", actorId: "mc-ctrl", event: "下午面试", eventAt: now, followAt: now,
      sensitivity: "normal", sourceRef: "test", category: "interview", status: "active", confidence: 0.8,
    }), true);
    assert.equal(insertFollowUp(undefined, {
      id: "fu_test_other", actorId: "mc-other", event: "上午体检", eventAt: now, followAt: now,
      sensitivity: "normal", sourceRef: "test", category: "medical", status: "active", confidence: 0.8,
    }), true);

    // 1) 导出 JSON
    const before = (await get("/api/memory-center")).json();
    const jsonRes = await get("/api/memory-center/export");
    assert.equal(jsonRes.statusCode, 200, jsonRes.body);
    const jsonBody = jsonRes.json();
    assert.equal(jsonBody.ok, true);
    assert.equal(jsonBody.exportVersion, 1);
    assert.ok(typeof jsonBody.revision === "string" && jsonBody.revision.length > 0);
    assert.equal(jsonBody.data.actorId, undefined, "导出不重复暴露 actorId");
    assert.ok(jsonBody.data.profile.confirmed.some((item: any) => item.text === "居住地：杭州"));
    assert.equal(jsonBody.data.profile.pending.length, 0, "画像页不再有待确认板块");

    // 2) 导出 Markdown
    const mdRes = await get("/api/memory-center/export?format=markdown");
    assert.equal(mdRes.statusCode, 200, mdRes.body);
    assert.match(String(mdRes.headers["content-type"]), /text\/markdown/);
    assert.match(String(mdRes.headers["content-disposition"]), /attachment/);
    assert.ok(mdRes.body.includes("# NextBot 记忆导出"));
    assert.ok(mdRes.body.includes("居住地：杭州"));
    assert.ok(!mdRes.body.includes("### 待确认"));
    assert.ok(mdRes.body.includes("昨天去了西湖"));
    assert.ok(mdRes.body.includes("下午面试"));

    // 3) 非法参数
    assert.equal((await get("/api/memory-center/export?format=xml")).statusCode, 400);
    assert.equal((await post("/api/memory-center/clear", { scope: "everything" })).statusCode, 400);

    // 4) 待确认清空入口已随架构删除；画像页始终无待确认积压
    const clearedPending = await post("/api/memory-center/clear", { scope: "pending" });
    assert.equal(clearedPending.statusCode, 400);
    const afterPending = (await get("/api/memory-center")).json();
    assert.equal(afterPending.profile.pending.length, 0);
    assert.equal(afterPending.profile.confirmed.some((item: any) => item.text === "居住地：杭州"), true);

    // 5) 清空事件：只清当前 actor，另一个 actor 事件保留
    const clearedEpisodic = await post("/api/memory-center/clear", { scope: "episodic" });
    assert.equal(clearedEpisodic.statusCode, 200, clearedEpisodic.body);
    assert.equal(clearedEpisodic.json().cleared.episodic, 1);
    assert.equal((await get("/api/memory-center")).json().memories.episodic.length, 0);
    assert.equal(events!.recallEvents({ actorId: "mc-other", limit: 10 }).length, 1, "其他用户的事件不得被清");

    // 6) 清空承诺跟进：只清当前 actor
    const clearedCommitments = await post("/api/memory-center/clear", { scope: "commitments" });
    assert.equal(clearedCommitments.statusCode, 200, clearedCommitments.body);
    assert.equal(clearedCommitments.json().cleared.commitments, 1);
    assert.equal(listFollowUps(undefined, "mc-ctrl", { status: "any" }).length, 0);
    assert.equal(listFollowUps(undefined, "mc-other", { status: "any" }).length, 1, "其他用户的承诺不得被清");

    // 7) 清空长期记忆：记忆系统未启用时安全失败（503），不误报成功
    const clearedLongTerm = await post("/api/memory-center/clear", { scope: "long_term" });
    assert.equal(clearedLongTerm.statusCode, 503);
  } finally {
    await app.close();
    registerMemoryComponents({ factStore: undefined, understandingStore: undefined });
    getEventMemoryStore()?.close();
    db.close();
    if (prevProfileDir === undefined) delete process.env.AGENT_USER_PROFILE_DIR;
    else process.env.AGENT_USER_PROFILE_DIR = prevProfileDir;
    if (prevEvent === undefined) delete process.env.AGENT_EVENT_MEMORY;
    else process.env.AGENT_EVENT_MEMORY = prevEvent;
    if (prevMemory === undefined) delete process.env.AGENT_AGENTIC_MEMORY_ENABLED;
    else process.env.AGENT_AGENTIC_MEMORY_ENABLED = prevMemory;
    if (prevAgenticDb === undefined) delete process.env.AGENT_AGENTIC_MEMORY_DB;
    else process.env.AGENT_AGENTIC_MEMORY_DB = prevAgenticDb;
    await rm(dir, { recursive: true, force: true });
  }
});