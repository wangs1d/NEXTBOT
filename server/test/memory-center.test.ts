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
import { UserProfileAggregator } from "../src/brain/user-profile-aggregator.js";
import {
  configureMemoryWriteService,
  createMemoryWriteService,
} from "../src/services/memory-write-service.js";
import { UserProfileStore, defaultUserProfileMarkdown } from "../src/services/user-personalization/user-profile-store.js";
import { installTestIdentity } from "./support/test-identity.js";

test("memory-center: 统一读模型 + 确认/固定/暂不使用/遗忘 + revision 递增", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memory-center-"));
  const prevProfileDir = process.env.AGENT_USER_PROFILE_DIR;
  const prevEvent = process.env.AGENT_EVENT_MEMORY;
  const prevMemory = process.env.AGENT_AGENTIC_MEMORY_ENABLED;
  process.env.AGENT_USER_PROFILE_DIR = dir;
  process.env.AGENT_EVENT_MEMORY = "0";
  process.env.AGENT_AGENTIC_MEMORY_ENABLED = "0";
  const db = new Database(":memory:");
  const facts = new StructuredFactStore(db);
  const understandings = new UserUnderstandingStore(db);
  registerMemoryComponents({ factStore: facts, understandingStore: understandings });
  const writerFile = join(dir, "memory-write.db");
  const writer = createMemoryWriteService({ filePath: writerFile });
  configureMemoryWriteService(writer);
  const app = Fastify();
  registerMemoryCenterRoutes(app);
  registerProfileManageRoutes(app);
  installTestIdentity(app, () => "mc-user", "token");
  const getCenter = async (actor = "mc-user") => {
    const res = await app.inject({ method: "GET", url: "/api/memory-center" });
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  };
  const post = (url: string, payload: Record<string, unknown> = {}) =>
    app.inject({ method: "POST", url, payload });

  try {
    await new UserProfileStore().write("mc-user", defaultUserProfileMarkdown("mc-user"));
    const empty = await getCenter();
    assert.equal(empty.ok, true);
    assert.equal(empty.learning.enabled, true);
    assert.ok(Array.isArray(empty.profile.confirmed));
    assert.ok(Array.isArray(empty.persona.core));
    assert.ok(Array.isArray(empty.memories.longTerm));

    // 1) 写入事实并确认中心可见（稳定 factId）
    const addedFact = await post("/api/profile/manage/fact", { field: "居住地", value: "杭州" });
    assert.equal(addedFact.statusCode, 200);
    const center1 = await getCenter();
    const factItem = center1.profile.confirmed.find((i: any) => i.type === "fact" && i.text === "居住地：杭州");
    assert.ok(factItem, "事实应出现在已确认列表");
    assert.ok(factItem.claimId);
    assert.notEqual(center1.revision, empty.revision, "数据变化后 revision 必须变化");
    assert.ok(factItem.sourceLabel, "来源标签不能为空");

    // 2) 固定 → 元数据落库 → 自动抽取不得覆盖
    const pinned = await post(`/api/memory/claims/${factItem.claimId}/pin`, { pinned: true });
    assert.equal(pinned.statusCode, 200);
    assert.equal(facts.getActiveFactById("mc-user", factItem.claimId)?.metadata?.pinned, true);
    const aggregator = new UserProfileAggregator();
    await aggregator.applyProfileOpsFromUnified("mc-user", [{
      op: "UPDATE",
      section: "basic",
      line: "居住地：成都",
      match: "居住地",
      metadata: {
        epistemicStatus: "self_reported",
        verification: "grounded",
        evidence: [{ id: "e1", sourceRef: "turn:x", sourceEventId: "turn:x", quote: "我住成都", start: 0, end: 4 }],
      },
    }]);
    assert.equal(facts.getFact("mc-user", "居住地")?.value, "杭州", "固定的事实不应被自动学习覆盖");

    // 3) 画像行：固定后自动 UPDATE 被跳过，用户手动 correct 可以改
    const addedLine = await post("/api/profile/manage/line", { op: "ADD", section: "interest", line: "喜欢游泳" });
    assert.equal(addedLine.statusCode, 200);
    const center2 = await getCenter();
    const lineItem = center2.profile.confirmed.find((i: any) => i.type === "line" && i.text === "喜欢游泳");
    assert.ok(lineItem?.claimId, "画像行应带稳定 claimId");
    const linePinned = await post(`/api/memory/claims/${lineItem.claimId}/pin`, { pinned: true });
    assert.equal(linePinned.statusCode, 200);
    await aggregator.applyProfileOpsFromUnified("mc-user", [{
      op: "UPDATE",
      section: "interest",
      line: "喜欢跑步",
      match: "喜欢游泳",
      metadata: {
        epistemicStatus: "self_reported",
        verification: "grounded",
        evidence: [{ id: "e2", sourceRef: "turn:y", sourceEventId: "turn:y", quote: "我喜欢跑步", start: 0, end: 5 }],
      },
    }]);
    const afterAuto = await new UserProfileStore().read("mc-user");
    assert.ok(afterAuto.includes("喜欢游泳"), "固定的画像行不应被自动学习覆盖");
    assert.ok(!afterAuto.includes("喜欢跑步"));

    const corrected = await post(`/api/memory/claims/${lineItem.claimId}/correct`, { value: "喜欢跑步" });
    assert.equal(corrected.statusCode, 200, corrected.body);
    const afterManual = await new UserProfileStore().read("mc-user");
    assert.ok(afterManual.includes("喜欢跑步"), "用户手动纠正应生效");

    // 4) 暂不使用：软抑制标记 + 抑制表
    const suppressed = await post(`/api/memory/claims/${lineItem.claimId}/suppress`, { suppressed: true });
    assert.equal(suppressed.statusCode, 200, suppressed.body);
    const center3 = await getCenter();
    assert.equal(center3.profile.confirmed.find((i: any) => i.claimId === lineItem.claimId)?.suppressed, true);

    // 5) 遗忘：事实下线 + 历史可见
    const forgotten = await post(`/api/memory/claims/${factItem.claimId}/forget`, {});
    assert.equal(forgotten.statusCode, 200, forgotten.body);
    assert.equal(facts.getActiveFacts("mc-user").some((f) => f.field === "居住地"), false);
    const center4 = await getCenter();
    assert.equal(center4.profile.confirmed.some((i: any) => i.claimId === factItem.claimId), false);
    assert.notEqual(center4.revision, center3.revision);

    // 6) 导入记忆：预览解析（不落库）+ 空输入 400 + 未启用长期记忆时确认 503
    const impPreview = await post("/api/memory-center/memories/import", {
      markdown: "# 关于用户\n## 偏好\n- 用户偏好简短回答。\n- 用户有高血压，在吃药。\n- 用户住在贵州兴义。",
    });
    assert.equal(impPreview.statusCode, 200, impPreview.body);
    const imp = impPreview.json();
    assert.equal(imp.ok, true);
    assert.deepEqual(imp.facts.map((f: any) => f.text), ["用户偏好简短回答。", "用户住在贵州兴义。"]);
    assert.equal(imp.counts.skippedSensitive, 1);
    assert.equal(imp.counts.fresh, 2);
    const impBad = await post("/api/memory-center/memories/import", { markdown: "" });
    assert.equal(impBad.statusCode, 400);
    const impConfirm = await post("/api/memory-center/memories/import", {
      confirm: true,
      facts: ["用户住在贵州兴义。"],
    });
    assert.equal(impConfirm.statusCode, 503);
  } finally {
    await app.close();
    configureMemoryWriteService(null);
    registerMemoryComponents({ factStore: undefined, understandingStore: undefined });
    db.close();
    if (prevProfileDir === undefined) delete process.env.AGENT_USER_PROFILE_DIR;
    else process.env.AGENT_USER_PROFILE_DIR = prevProfileDir;
    if (prevEvent === undefined) delete process.env.AGENT_EVENT_MEMORY;
    else process.env.AGENT_EVENT_MEMORY = prevEvent;
    if (prevMemory === undefined) delete process.env.AGENT_AGENTIC_MEMORY_ENABLED;
    else process.env.AGENT_AGENTIC_MEMORY_ENABLED = prevMemory;
    await rm(dir, { recursive: true, force: true });
  }
});

test("memory-center: 暂停学习后候选进入待处理，不自动写入；恢复后可确认", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memory-center-learn-"));
  const prevProfileDir = process.env.AGENT_USER_PROFILE_DIR;
  const prevEvent = process.env.AGENT_EVENT_MEMORY;
  const prevMemory = process.env.AGENT_AGENTIC_MEMORY_ENABLED;
  process.env.AGENT_USER_PROFILE_DIR = dir;
  process.env.AGENT_EVENT_MEMORY = "0";
  process.env.AGENT_AGENTIC_MEMORY_ENABLED = "0";
  const db = new Database(":memory:");
  const facts = new StructuredFactStore(db);
  const understandings = new UserUnderstandingStore(db);
  registerMemoryComponents({ factStore: facts, understandingStore: understandings });
  let applied = 0;
  const writer = createMemoryWriteService({
    filePath: join(dir, "memory-write.db"),
    applyProfileCandidate: async () => {
      applied += 1;
      return { success: true, claimId: `claim-${applied}` };
    },
  });
  configureMemoryWriteService(writer);
  const app = Fastify();
  registerMemoryCenterRoutes(app);
  installTestIdentity(app, () => "mc-learn", "token");
  const post = (url: string, payload: Record<string, unknown> = {}) =>
    app.inject({ method: "POST", url, payload });

  try {
    await new UserProfileStore().write("mc-learn", defaultUserProfileMarkdown("mc-learn"));
    const off = await post("/api/memory/settings/learning", { enabled: false });
    assert.equal(off.statusCode, 200, off.body);
    assert.equal(off.json().learning.enabled, false);

    const accepted = await writer.submitCandidates(writer.convertFromProfileOps("mc-learn", [{
      op: "ADD",
      section: "basic",
      line: "称呼：小王",
      evidenceQuote: "我叫小王",
      metadata: {
        epistemicStatus: "self_reported",
        verification: "grounded",
        evidence: [{ id: "ev", sourceRef: "turn:1", sourceEventId: "turn:1", quote: "我叫小王", start: 0, end: 4 }],
      },
    }], [{ sourceId: "turn:1", quote: "我叫小王", observedAt: new Date().toISOString(), sourceType: "user_text" }]));
    assert.equal(accepted.length, 1);
    const processed = await writer.processCandidateQueue("mc-learn");
    assert.equal(applied, 0, "暂停学习时不能自动写入");
    assert.equal(processed.counts.pendingReview, 1);

    const center = (await app.inject({ method: "GET", url: "/api/memory-center" })).json();
    assert.equal(center.learning.pendingCount, 1);
    const pending = center.profile.pending.find((p: any) => p.id === accepted[0]);
    assert.ok(pending, "待处理候选应出现在待确认列表");
    assert.equal(pending.reason, "自动学习已暂停");

    // 恢复学习后显式确认可提交
    const on = await post("/api/memory/settings/learning", { enabled: true });
    assert.equal(on.statusCode, 200);
    const confirmed = await post(`/api/memory/claims/${accepted[0]}/confirm`, {});
    assert.equal(confirmed.statusCode, 200, confirmed.body);
    assert.equal(applied, 1);
    assert.ok((await writer.getUserCandidateStatus("mc-learn")).pendingReview.length === 0);
  } finally {
    await app.close();
    configureMemoryWriteService(null);
    registerMemoryComponents({ factStore: undefined, understandingStore: undefined });
    db.close();
    if (prevProfileDir === undefined) delete process.env.AGENT_USER_PROFILE_DIR;
    else process.env.AGENT_USER_PROFILE_DIR = prevProfileDir;
    if (prevEvent === undefined) delete process.env.AGENT_EVENT_MEMORY;
    else process.env.AGENT_EVENT_MEMORY = prevEvent;
    if (prevMemory === undefined) delete process.env.AGENT_AGENTIC_MEMORY_ENABLED;
    else process.env.AGENT_AGENTIC_MEMORY_ENABLED = prevMemory;
    await rm(dir, { recursive: true, force: true });
  }
});
