import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import Fastify from "fastify";

import { registerProfileManageRoutes } from "../src/routes/http/profile-manage.js";
import { registerMemoryComponents } from "../src/agentic-memory/index.js";
import { StructuredFactStore } from "../src/agentic-memory/structured-fact-store.js";
import { installTestIdentity } from "./support/test-identity.js";
import { UserProfileStore, defaultUserProfileMarkdown } from "../src/services/user-personalization/user-profile-store.js";

test("profile line claimId survives text edits, is actor scoped, and supports legacy match", async () => {
  const dir = await mkdtemp(join(tmpdir(), "profile-stable-ids-"));
  const previousDir = process.env.AGENT_USER_PROFILE_DIR;
  process.env.AGENT_USER_PROFILE_DIR = dir;
  const db = new Database(":memory:");
  const facts = new StructuredFactStore(db);
  registerMemoryComponents({ factStore: facts });
  const app = Fastify();
  registerProfileManageRoutes(app);
  let actor = "stable-a";
  installTestIdentity(app, () => actor, "token");
  const post = (url: string, payload: Record<string, unknown>) => app.inject({ method: "POST", url, payload });
  try {
    await new UserProfileStore().write("stable-a", defaultUserProfileMarkdown("stable-a"));
    const initial = (await app.inject({ method: "GET", url: "/api/profile/manage" })).json();
    const interest = initial.sections.find((section: { key: string }) => section.key === "interest");
    assert.ok(interest);

    const added = await post("/api/profile/manage/line", { op: "ADD", section: "interest", line: "喜欢游泳" });
    assert.equal(added.statusCode, 200);
    const afterAdd = (await app.inject({ method: "GET", url: "/api/profile/manage" })).json();
    const addedLine = afterAdd.sections.find((section: { key: string }) => section.key === "interest").lines
      .find((line: { text: string }) => line.text === "喜欢游泳");
    assert.match(addedLine.claimId, /^[0-9a-f-]{36}$/);
    const claimId = addedLine.claimId;

    const updated = await post("/api/profile/manage/line", {
      op: "UPDATE", section: "interest", claimId, line: "喜欢跑步",
    });
    assert.equal(updated.statusCode, 200);
    const afterUpdate = (await app.inject({ method: "GET", url: "/api/profile/manage" })).json();
    const updatedLine = afterUpdate.sections.find((section: { key: string }) => section.key === "interest").lines
      .find((line: { text: string }) => line.text === "喜欢跑步");
    assert.equal(updatedLine.claimId, claimId, "文本变化不能改变稳定句柄");

    actor = "stable-b";
    const crossActor = await post("/api/profile/manage/line", {
      op: "DELETE", section: "interest", claimId,
    });
    assert.equal(crossActor.statusCode, 404, "另一 actor 不能使用该 claimId");

    actor = "stable-a";
    const legacy = await post("/api/profile/manage/line", {
      op: "UPDATE", section: "interest", match: "喜欢跑步", line: "喜欢骑行",
    });
    assert.equal(legacy.statusCode, 200, "旧 match 句柄继续兼容");
  } finally {
    await app.close();
    registerMemoryComponents({ factStore: undefined });
    db.close();
    if (previousDir === undefined) delete process.env.AGENT_USER_PROFILE_DIR;
    else process.env.AGENT_USER_PROFILE_DIR = previousDir;
    await rm(dir, { recursive: true, force: true });
  }
});

test("factId correction and forgetting stay scoped to the selected fact", async () => {
  const dir = await mkdtemp(join(tmpdir(), "profile-fact-ids-"));
  const previousDir = process.env.AGENT_USER_PROFILE_DIR;
  process.env.AGENT_USER_PROFILE_DIR = dir;
  const db = new Database(":memory:");
  const facts = new StructuredFactStore(db);
  registerMemoryComponents({ factStore: facts });
  const app = Fastify();
  registerProfileManageRoutes(app);
  installTestIdentity(app, () => "fact-user", "token");
  const post = (url: string, payload: Record<string, unknown>) => app.inject({ method: "POST", url, payload });
  try {
    const first = await post("/api/profile/manage/fact", { field: "职业", value: "工程师" });
    assert.equal(first.statusCode, 200);
    const firstId = first.json().factId;
    assert.equal(typeof firstId, "string");

    const corrected = await post("/api/profile/manage/fact", { factId: firstId, value: "产品经理", changeKind: "correction" });
    assert.equal(corrected.statusCode, 200);
    assert.equal(facts.getFact("fact-user", "职业")?.value, "产品经理");
    assert.notEqual(corrected.json().factId, firstId);

    const forgotten = await post("/api/profile/manage/fact/forget", { factId: corrected.json().factId });
    assert.equal(forgotten.statusCode, 200);
    assert.equal(facts.getFact("fact-user", "职业"), null);
  } finally {
    await app.close();
    registerMemoryComponents({ factStore: undefined });
    db.close();
    if (previousDir === undefined) delete process.env.AGENT_USER_PROFILE_DIR;
    else process.env.AGENT_USER_PROFILE_DIR = previousDir;
    await rm(dir, { recursive: true, force: true });
  }
});
