import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify from "fastify";

import { registerMemoryCenterRoutes } from "../src/routes/http/memory-center.js";
import { registerMemoryComponents } from "../src/agentic-memory/index.js";
import { installTestIdentity } from "./support/test-identity.js";
import { MemoryPrimaryStore } from "../src/memory-primary/store.js";
import { MemoryPrimaryService } from "../src/memory-primary/service.js";

test("导入记忆：预览标出已记过 → 确认写入长期记忆（幂等 / 去重 / 跳敏感）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memory-import-route-"));
  const prevProfileDir = process.env.AGENT_USER_PROFILE_DIR;
  const prevEvent = process.env.AGENT_EVENT_MEMORY;
  const prevMemory = process.env.AGENT_AGENTIC_MEMORY_ENABLED;
  const prevProvider = process.env.AGENT_MEMORY_INDEX_PROVIDER;
  const prevMemDir = process.env.AGENT_AGENTIC_MEMORY_DIR;
  process.env.AGENT_USER_PROFILE_DIR = dir;
  process.env.AGENT_EVENT_MEMORY = "0";
  process.env.AGENT_AGENTIC_MEMORY_ENABLED = "1";
  process.env.AGENT_MEMORY_INDEX_PROVIDER = "sqlite";
  process.env.AGENT_AGENTIC_MEMORY_DIR = join(dir, "agentic-memory");
  // 2026-12-27：长期记忆唯一权威 = memory-primary；导入直写主库（事务内不依赖 native-index）
  const primaryStore = new MemoryPrimaryStore(":memory:");
  const primaryService = new MemoryPrimaryService(primaryStore, { embed: async () => null });
  registerMemoryComponents({ primary: primaryService, factStore: null, understandingStore: null });

  const app = Fastify();
  registerMemoryCenterRoutes(app);
  installTestIdentity(app, () => "imp-user", "token");
  const post = (payload: Record<string, unknown>) =>
    app.inject({ method: "POST", url: "/api/memory-center/memories/import", payload });

  try {
    const markdown = [
      "# 关于用户",
      "## 偏好",
      "- 用户偏好精简直接的回答。",
      "- 用户有高血压，在吃药。",
      "- 用户住在贵州兴义。",
    ].join("\n");

    // 1) 预览：解析出两条，敏感 1 条被跳过
    const preview = await post({ markdown });
    assert.equal(preview.statusCode, 200, preview.body);
    const p1 = preview.json();
    assert.equal(p1.ok, true);
    assert.deepEqual(
      p1.facts.map((f: { text: string }) => f.text),
      ["用户偏好精简直接的回答。", "用户住在贵州兴义。"],
    );
    assert.equal(p1.facts.every((f: { duplicate: boolean }) => f.duplicate === false), true);
    assert.equal(p1.counts.fresh, 2);
    assert.equal(p1.counts.skippedSensitive, 1);

    // 2) 确认写入：两条都进长期记忆
    const confirm = await post({
      confirm: true,
      facts: p1.facts.map((f: { text: string }) => f.text),
      idempotencyKey: "imp-test-1",
    });
    assert.equal(confirm.statusCode, 200, confirm.body);
    const c1 = confirm.json();
    assert.equal(c1.ok, true);
    assert.equal(c1.written, 2);
    assert.equal(c1.skippedDuplicate, 0);

    // 3) 再预览：两条都标已记过；重复确认不重复写入（幂等）
    const previewAgain = (await post({ markdown })).json();
    assert.equal(
      previewAgain.facts.every((f: { duplicate: boolean }) => f.duplicate === true),
      true,
    );
    assert.equal(previewAgain.counts.fresh, 0);
    const confirmAgain = (
      await post({
        confirm: true,
        facts: p1.facts.map((f: { text: string }) => f.text),
        idempotencyKey: "imp-test-1",
      })
    ).json();
    assert.equal(confirmAgain.ok, true);
    assert.equal(confirmAgain.written, 0);
    assert.equal(confirmAgain.skippedDuplicate, 2);

    // 4) 读模型里看得到导入的两条，来源标签是「从别的 AI 导入」
    const center = await app.inject({ method: "GET", url: "/api/memory-center" });
    assert.equal(center.statusCode, 200, center.body);
    const longTerm = center.json().memories.longTerm as Array<{ text: string; sourceLabel?: string }>;
    const imported = longTerm.filter((m) => m.sourceLabel === "从别的 AI 导入");
    assert.deepEqual(
      imported.map((m) => m.text).sort(),
      ["用户偏好精简直接的回答。", "用户住在贵州兴义。"].sort(),
    );
  } finally {
    await app.close();
    primaryStore.close();
    if (prevProfileDir === undefined) delete process.env.AGENT_USER_PROFILE_DIR;
    else process.env.AGENT_USER_PROFILE_DIR = prevProfileDir;
    if (prevEvent === undefined) delete process.env.AGENT_EVENT_MEMORY;
    else process.env.AGENT_EVENT_MEMORY = prevEvent;
    if (prevMemory === undefined) delete process.env.AGENT_AGENTIC_MEMORY_ENABLED;
    else process.env.AGENT_AGENTIC_MEMORY_ENABLED = prevMemory;
    if (prevProvider === undefined) delete process.env.AGENT_MEMORY_INDEX_PROVIDER;
    else process.env.AGENT_MEMORY_INDEX_PROVIDER = prevProvider;
    if (prevMemDir === undefined) delete process.env.AGENT_AGENTIC_MEMORY_DIR;
    else process.env.AGENT_AGENTIC_MEMORY_DIR = prevMemDir;
    // sqlite WAL 文件在进程内仍被句柄占用：清理失败不影响断言结果
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});