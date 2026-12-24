import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  MemoryDocStore,
  countMemoryDocItems,
  normalizeMemoryDocInput,
  parseMemoryDoc,
  pickMemoryDocLines,
  serializeMemoryDoc,
} from "../src/agentic-memory/memory-doc.js";
import { openSqlite } from "../src/storage/sqlite.js";

function withStore(tag: string) {
  const dir = mkdtempSync(join(tmpdir(), `memdoc-${tag}-`));
  const db = openSqlite(join(dir, "doc.db"));
  const store = new MemoryDocStore(db);
  return { store, cleanup: () => { try { db.close(); } catch { /* ignore */ } rmSync(dir, { recursive: true, force: true }); } };
}

test("memory-doc: 只认四节，规范序列化，重复条目合并", () => {
  const ok = normalizeMemoryDocInput("## 我们的约定\n- 周日晚上过一遍下周安排\n- 周日晚上过一遍下周安排\n\n## 一起走过的\n12.20 一起去了万峰林");
  assert.equal(ok.ok, true);
  assert.equal(ok.text, "## 我们的约定\n- 周日晚上过一遍下周安排\n\n## 一起走过的\n- 12.20 一起去了万峰林");
  assert.equal(countMemoryDocItems(ok.text), 2);

  const bad = normalizeMemoryDocInput("## 关于他\n- 他喜欢喝咖啡");
  assert.equal(bad.ok, false);
  assert.match(bad.error ?? "", /我们的约定/);

  assert.equal(serializeMemoryDoc(parseMemoryDoc("").bySection), "");
});

test("memory-doc: 保存带 revision 冲突保护、删除行可追溯、清空", () => {
  const { store, cleanup } = withStore("save");
  try {
    const first = store.getOrSeed("actor-a");
    const saved = store.save("actor-a", "## 我们的约定\n- 每周日过下周安排", first.revision);
    assert.equal(saved.ok, true);
    if (!saved.ok) return;
    assert.equal(saved.snapshot.itemCount, 1);
    assert.equal(saved.snapshot.revision, first.revision + 1);

    const stale = store.save("actor-a", "## 我们的约定\n- 被别处覆盖", first.revision);
    assert.equal(stale.ok, false);
    if (!stale.ok) assert.equal(stale.conflict, true);

    const forgot = store.forgetLines("actor-a", "每周日");
    assert.equal(forgot.removed, 1);
    assert.equal(forgot.snapshot.text, "");

    const reset = store.reset("actor-a");
    assert.equal(reset.text, "");
    assert.equal(reset.itemCount, 0);
  } finally {
    cleanup();
  }
});

test("memory-doc: 导入只收我们之间的四节，档案句 / 敏感 / 重复跳过", () => {
  const { store, cleanup } = withStore("import");
  try {
    const res = store.importText(
      "actor-b",
      `## 我们的约定
- 他说以后查机票先看中转
## 一起走过的
- 12.20 一起挑了两张壁纸
- 他喜欢喝美式咖啡
- 12.20 一起挑了两张壁纸
## 只有我们懂的
- 「你老婆」这个梗
## 不知道的节
- 这段不该进`,
    );
    assert.equal(res.ok, true);
    assert.equal(res.added, 3);
    assert.equal(res.skippedProfile, 1);
    assert.equal(res.skippedDuplicate, 0); // 同一次导入里的重复行在解析阶段已合并
    const text = res.snapshot?.text ?? "";
    assert.match(text, /## 我们的约定/);
    assert.match(text, /## 只有我们懂的/);
    assert.doesNotMatch(text, /美式咖啡/);
    assert.doesNotMatch(text, /这段不该进/);

    const again = store.importText("actor-b", res.snapshot?.text ?? "");
    assert.equal(again.added, 0);
    assert.equal(again.skippedDuplicate, 3);
  } finally {
    cleanup();
  }
});

test("memory-doc: 召回只挑相关行", () => {
  const text = "## 一起走过的\n- 12.20 一起去万峰林看油菜花\n- 12.05 帮他拆了周报\n## 我们的约定\n- 「查机票」时优先选最便宜的中转";
  const lines = pickMemoryDocLines(text, "周末去万峰林堵不堵", 3);
  assert.deepEqual(lines, ["12.20 一起去万峰林看油菜花"]);
});