import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AgentMemorySyncService } from "../src/services/agent-memory-sync-service.js";

test("KV 启动清理：删除全部已退役槽位（含旧摘要/回顾），保留仍在用键", async () => {
  const dir = await mkdtemp(join(tmpdir(), "kv-retire-"));
  const file = join(dir, "agent-memory-sync.json");
  await writeFile(
    file,
    JSON.stringify({
      sessions: {
        u1: {
          revision: 4,
          entries: {
            memory_facts: "- 居住地：兴义",
            memory_preferences: "喜欢清淡",
            memory_open_loops: "- 周五交合同",
            memory_commitments: "- 提醒喝水",
            memory_summary: "用户最近在准备搬家",
            memory_summary_forgotten: "- 旧摘要污染行",
            session_recap: "[11:15] Agent: 旧回顾",
            agent_name: "小北",
          },
        },
      },
    }),
    "utf8",
  );
  try {
    const svc = new AgentMemorySyncService(file);
    await svc.load();
    await svc.flush();
    const persisted = JSON.parse(await readFile(file, "utf8")) as {
      sessions: Record<string, { entries: Record<string, unknown> }>;
    };
    const entries = persisted.sessions.u1!.entries;
    for (const key of [
      "memory_facts",
      "memory_preferences",
      "memory_open_loops",
      "memory_commitments",
      "memory_summary",
      "memory_summary_forgotten",
      "session_recap",
    ]) {
      assert.equal(key in entries, false, `${key} 应被删除`);
    }
    assert.equal(entries.agent_name, "小北", "仍在用的身份键必须保留");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
