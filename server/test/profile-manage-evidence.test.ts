import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import Fastify from "fastify";
import { registerProfileManageRoutes } from "../src/routes/http/profile-manage.js";
import { installTestIdentity } from "./support/test-identity.js";
import { registerMemoryComponents } from "../src/agentic-memory/index.js";
import { StructuredFactStore } from "../src/agentic-memory/structured-fact-store.js";
import { UserUnderstandingStore } from "../src/agentic-memory/user-understanding-store.js";
import { makeEvidence } from "../src/agentic-memory/claim-metadata.js";
import { MemoryLifecycleOpStore, setMemoryLifecycleOpStoreForTests } from "../src/agentic-memory/memory-lifecycle-ops.js";
import { registerMemoryLifecycleExecutor } from "../src/agentic-memory/memory-lifecycle-controller.js";

test("profile management: evidence-bearing edit/correction and actor-scoped pending review", async () => {
  const dir = await mkdtemp(join(tmpdir(), "profile-manage-evidence-"));
  const previous = process.env.AGENT_USER_PROFILE_DIR;
  process.env.AGENT_USER_PROFILE_DIR = dir;
  const db = new Database(":memory:");
  const facts = new StructuredFactStore(db);
  const understandings = new UserUnderstandingStore(db);
  registerMemoryComponents({ factStore: facts, understandingStore: understandings });
  setMemoryLifecycleOpStoreForTests(new MemoryLifecycleOpStore(db));
  registerMemoryLifecycleExecutor("supersede:primary", async () => ({ persisted: true }));
  const app = Fastify();
  registerProfileManageRoutes(app);
  // 身份（2026-12-12）：路由不再读 body.actorId，改为按请求切换裁决身份。
  let currentActor = "u";
  installTestIdentity(app, () => currentActor, "token");
  const post = (url: string, payload: Record<string, unknown>) => app.inject({ method: "POST", url, payload });
  try {
    const first = await post("/api/profile/manage/fact", { field: "居住地", value: "杭州" });
    assert.equal(first.statusCode, 200);
    assert.equal(facts.getFact("u", "居住地")?.metadata?.verification, "grounded");
    const correction = await post("/api/profile/manage/fact", { field: "居住地", value: "成都", changeKind: "correction" });
    assert.equal(correction.statusCode, 200);
    assert.ok(!facts.getRecallFacts("u").some((fact) => fact.value === "杭州"));
    const quote = "我写邮件时喜欢正式语气";
    // 画像/理解默认直接记下：needs_review 也不再挂起等确认
    const direct = understandings.applyUnderstanding({ actorId: "u", topic: "语气", note: "写邮件时喜欢正式语气", kind: "preference",
      metadata: { epistemicStatus: "unverified", verification: "needs_review", scope: "邮件", evidence: [makeEvidence({ id: "e", text: quote, role: "user" }, quote)!] } })!.note;
    const active = understandings.getActiveUnderstandings("u").find((note) => note.id === direct.id);
    assert.ok(active, "理解应直接生效");
    assert.equal(active!.metadata?.scope, "邮件");
    // 待确认审阅接口已随架构删除
    assert.equal((await post("/api/profile/manage/claim/review", { id: direct.id, action: "confirm" })).statusCode, 404);
    const result = (await app.inject({ method: "GET", url: "/api/profile/manage?sessionId=s" })).json();
    assert.equal(result.facts[0].metadata.verification, "grounded");
    assert.equal(result.pendingClaims.length, 0);
    assert.equal(result.injectionTrace, null);
  } finally {
    await app.close(); registerMemoryComponents({ factStore: undefined, understandingStore: undefined });
    setMemoryLifecycleOpStoreForTests(null); db.close();
    if (previous === undefined) delete process.env.AGENT_USER_PROFILE_DIR; else process.env.AGENT_USER_PROFILE_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
