import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";

import {
  AppendSlotKv,
  AppendSlotStore,
  migrateAppendSlotsFromKv,
  type LegacySlotKv,
} from "../src/agentic-memory/append-slot-kv.js";

function fakeLegacy(entries: Record<string, unknown>) {
  const state = { revision: 3, entries: { ...entries } };
  const legacy: LegacySlotKv = {
    getSnapshot(_actor, keys) {
      const out: Record<string, unknown> = {};
      for (const key of keys ?? Object.keys(state.entries)) {
        if (key in state.entries) out[key] = state.entries[key];
      }
      return { revision: state.revision, entries: out };
    },
    setEntry(_actor, key, value) {
      state.entries[key] = value;
      state.revision += 1;
    },
    listSessionIds: () => ["a"],
    async applyPatch(_actor, basis, patches) {
      if (basis !== state.revision) return { ok: false };
      for (const patch of patches) {
        if (patch.op === "delete") delete state.entries[patch.key];
        else state.entries[patch.key] = patch.value;
      }
      state.revision += 1;
      return { ok: true };
    },
  };
  return { legacy, state };
}

test("append-slot：SQLite 单行读写覆盖三类追加槽位", () => {
  const db = new Database(":memory:");
  const store = new AppendSlotStore(db);
  try {
    store.set("a", "recall_anchors", [{ query: "q", items: [] }]);
    store.set("a", "memory_strength", { f1: { score: 0.2, hits: 1 } });
    store.set("b", "recall_anchors", [{ query: "other" }]);
    assert.deepEqual(store.get("a", "recall_anchors"), [{ query: "q", items: [] }]);
    assert.equal(store.get("a", "memory_strength") !== undefined, true);
    assert.deepEqual(store.get("b", "recall_anchors"), [{ query: "other" }]);
    assert.equal(store.has("a", "session_epitome"), false);
    assert.equal(store.deleteActor("a"), 2, "只删该 actor 的行");
    assert.deepEqual(store.get("b", "recall_anchors"), [{ query: "other" }]);
  } finally {
    db.close();
  }
});

test("append-slot：适配器优先 SQLite，缺失时回落旧 KV 并回填", () => {
  const db = new Database(":memory:");
  const store = new AppendSlotStore(db);
  const { legacy, state } = fakeLegacy({ recall_anchors: [{ query: "legacy" }], agent_name: "小北" });
  try {
    const kv = new AppendSlotKv(store, legacy);
    // 旧 KV 有、SQLite 没有 → 返回旧值并回填
    assert.deepEqual(kv.getSnapshot("a", ["recall_anchors"])?.entries.recall_anchors, [{ query: "legacy" }]);
    assert.deepEqual(store.get("a", "recall_anchors"), [{ query: "legacy" }], "已回填 SQLite");
    // 之后写入走 SQLite，不再碰旧 KV
    kv.setEntry("a", "recall_anchors", [{ query: "new" }]);
    assert.deepEqual(kv.getSnapshot("a", ["recall_anchors"])?.entries.recall_anchors, [{ query: "new" }]);
    assert.deepEqual(state.entries.recall_anchors, [{ query: "legacy" }], "旧 KV 未被改写");
    // 非追加型槽位不迁：agent_name 仍按旧 KV 读（不在白名单）
    assert.equal(kv.getSnapshot("a", ["agent_name"])?.entries.agent_name, undefined);
  } finally {
    db.close();
  }
});

test("append-slot：启动迁移搬入 SQLite 并删除旧键，可重跑", async () => {
  const db = new Database(":memory:");
  const store = new AppendSlotStore(db);
  const { legacy, state } = fakeLegacy({
    recall_anchors: [{ query: "q" }],
    memory_strength: { f: { score: 1, hits: 2 } },
    agent_name: "小北",
  });
  try {
    const first = await migrateAppendSlotsFromKv(legacy, store);
    assert.equal(first.moved, 2);
    assert.equal(first.cleared, 2);
    assert.deepEqual(store.get("a", "recall_anchors"), [{ query: "q" }]);
    assert.equal(state.entries.agent_name, "小北", "非追加型槽位保留");
    assert.equal("recall_anchors" in state.entries, false, "旧键已删");

    const second = await migrateAppendSlotsFromKv(legacy, store);
    assert.equal(second.moved, 0, "幂等：已迁过不再搬");
    assert.equal(second.cleared, 0);
  } finally {
    db.close();
  }
});
