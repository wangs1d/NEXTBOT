/**
 * 历史翻页选择器契约（2026-12-21）：`selectOlderHistoryPage` 是「上滑加载」
 * 的核心纯函数，主聊天只管把游标喂给它。这里逐条钉死边界行为：
 *
 *   1. 首屏（cursor=null）取最近一页，hasMoreOlder 如实反映「前面还有没有」；
 *   2. 用回传的 oldestCursor 翻下一页，与上一页**互不重叠**（键值边界互斥）；
 *   3. 游标比最老一组还老时回空页（不能退回最新页，否则客户端原地打转）；
 *   4. 单组大于 limit 时至少回一组（不能让翻页永远空转）；
 *   5. WAL 被裁剪导致下标漂移时退回按键值定位，宁可重复也不跳过。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

const dataDir = `${process.env.TMP ?? "/tmp"}/nextbot-older-paging-${Date.now()}`;
process.env.NEXTBOT_DATA_DIR = dataDir;

const { selectOlderHistoryPage } = await import("../src/routes/http/chat-data.js");

type Group = { seq: number | null; items: string[]; key: number };

/** 造 n 组，每组 size 条，键值按 key 递增（模拟 order/ts 时间线）。 */
function makeGroups(n: number, size = 2, base = 1_700_000_000_000): Group[] {
  return Array.from({ length: n }, (_, i) => ({
    seq: i + 1,
    items: Array.from({ length: size }, (_, j) => `g${i}-i${j}`),
    key: base + i * 1000,
  }));
}

test("首屏取最近一页，hasMoreOlder 与游标一致", () => {
  const groups = makeGroups(10, 2);
  const page = selectOlderHistoryPage(groups, null, 6);
  assert.equal(page.selected.length, 3, "6 条 = 3 组（每轮整组不可拆）");
  assert.equal(page.selected[0]!.items[0], "g7-i0", "首屏是最新的那一段");
  assert.equal(page.hasMoreOlder, true);
  assert.ok(page.oldestCursor);
  assert.equal(page.oldestCursor!.index, 7, "下标指向本页最老一组，供下一页续翻");
  assert.equal(page.oldestCursor!.order, groups[7]!.key);
  assert.equal(page.oldestCursor!.seq, 8);
});

test("按游标翻页：与上一页互不重叠，直到翻完", () => {
  const groups = makeGroups(10, 2);
  const seen: string[] = [];
  let cursor: { order: number; seq: number; index: number } | null = null;
  let pages = 0;
  for (; pages < 20; pages++) {
    const page = selectOlderHistoryPage(groups, cursor, 6);
    for (const group of page.selected) seen.push(...group.items);
    if (!page.hasMoreOlder) break;
    cursor = page.oldestCursor;
  }
  assert.ok(pages >= 3, `10 组 × 2 条按 6 条一页应翻多页（实际 ${pages + 1}）`);
  assert.equal(seen.length, 20, "每条消息恰好出现一次");
  assert.equal(new Set(seen).size, 20, "翻页不允许重叠");
});

test("游标比最老一组还老：回空页，不能把最新页当更早返回", () => {
  const groups = makeGroups(5, 2);
  const beforeOldest = {
    order: groups[0]!.key - 10_000,
    seq: 0,
    index: 0,
  };
  const page = selectOlderHistoryPage(groups, beforeOldest, 6);
  assert.equal(page.selected.length, 0, "没有更早的历史了");
  assert.equal(page.hasMoreOlder, false);
  assert.equal(page.oldestCursor, null);
});

test("单组超过 limit：整组返回，不让翻页空转", () => {
  const oneBig: Group = {
    seq: 1,
    items: Array.from({ length: 40 }, (_, i) => `big-${i}`),
    key: 1_000,
  };
  const groups: Group[] = [oneBig, { seq: 2, items: ["tail-1", "tail-2"], key: 2_000 }];

  // 首屏只取放得下的最新一组（整组不可拆）：2 条 < limit 5，属于正常收窄。
  const tail = selectOlderHistoryPage(groups, null, 5);
  assert.equal(tail.selected.length, 1);
  assert.deepEqual(tail.selected[0]!.items, ["tail-1", "tail-2"]);
  assert.equal(tail.hasMoreOlder, true, "前面还有那组超大的，必须告知");

  // 往前翻：单组 40 条 > limit 5 也要整组返回，否则这组永远翻不过去。
  const older = selectOlderHistoryPage(groups, tail.oldestCursor, 5);
  assert.equal(older.selected.length, 1);
  assert.equal(older.selected[0]!.items.length, 40);
  assert.equal(older.selected[0]!.items[0], "big-0");
  assert.equal(older.hasMoreOlder, false, "翻过这组就到头了");
  assert.equal(older.oldestCursor?.index, 0);
});

test("WAL 裁剪导致下标漂移：退回按键值定位，不跳过任何轮次", () => {
  const groups = makeGroups(6, 2);
  const page = selectOlderHistoryPage(groups, null, 4);
  const staleCursor = { ...page.oldestCursor! };
  // 模拟服务端裁剪掉最老两组：所有下标前移 2，游标里的 index 已失效
  const pruned = groups.slice(2).map((group) => ({ ...group }));
  const next = selectOlderHistoryPage(pruned, staleCursor, 4);
  // 键值定位：游标 order 对应的是「已被裁掉那组的后一组」，更早的部分只剩
  // 裁剪后仍在范围内的组——不能因为下标漂移把在范围内的组整段跳过。
  assert.ok(next.selected.length > 0, "下标失效也要按 order 找到边界");
  for (const group of next.selected) {
    assert.ok(
      group.key <= staleCursor.order,
      "回传的组必须不晚于游标（键值边界）",
    );
  }
});
