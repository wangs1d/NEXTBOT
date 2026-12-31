// 今日看板 v2 单测（2026-12-30）：
// 看板恢复结构化：日程槽（现在/下一件/进度）+ 轮播（快递 → 账单 → 重要日子），
// 同时继续产出常驻通知旧字段（title/text/lines）。这里用假数据源把每条规则钉死。
import assert from "node:assert/strict";
import { test } from "node:test";

import { buildTodayBoard, type BoardTaskView, type TodayBoardDeps } from "../src/services/today-board.js";
import type { BillParcelEntry } from "../src/services/bill-parcel-ledger.js";
import type { ImportantDay } from "../src/services/important-days-shared.js";

// 固定本地时钟：2026-12-30（周三）15:18
const NOW = new Date(2026, 11, 30, 15, 18, 0).getTime();

function at(h: number, m = 0): number {
  return new Date(2026, 11, 30, h, m, 0).getTime();
}

function taskView(partial: Partial<BoardTaskView> & { occurrences: string[] }): BoardTaskView {
  return {
    taskId: "t1",
    sessionId: "s1",
    description: "desc",
    kind: "reminder",
    recurrence: "none",
    timezone: "Asia/Shanghai",
    runAt: new Date(at(15)).toISOString(),
    nextRunAt: null,
    status: "active",
    createdAt: new Date(at(8)).toISOString(),
    updatedAt: new Date(at(8)).toISOString(),
    firedOccurrences: [],
    ...partial,
  } as BoardTaskView;
}

function deps(over: Partial<TodayBoardDeps> = {}): TodayBoardDeps {
  return {
    scheduleTasks: { listTaskViewsForActor: () => [] },
    ledger: { list: () => [] },
    importantDates: { upcoming: () => [] },
    ...over,
  };
}

function entry(partial: Partial<BillParcelEntry>): BillParcelEntry {
  return {
    id: "e1",
    category: "parcel",
    source: "sms",
    actorId: "u1",
    title: "快递",
    amount: null,
    billType: null,
    trackingNo: null,
    pickupCode: null,
    carrier: null,
    occurredAt: NOW,
    excerpt: "",
    ...partial,
  };
}

test("看板 v2: 进行中（带时长）+ 下一件", () => {
  const views = [
    taskView({ taskId: "a", shortTitle: "牙医", location: "口腔医院 3 楼", durationMinutes: 60, occurrences: [new Date(at(15)).toISOString()] }),
    taskView({ taskId: "b", shortTitle: "健身", description: "力量训练日", occurrences: [new Date(at(17)).toISOString()] }),
  ];
  const board = buildTodayBoard(deps({ scheduleTasks: { listTaskViewsForActor: () => views } }), "u1", NOW);
  assert.equal(board.v, 2);
  assert.equal(board.greeting, "下午好");
  assert.equal(board.now?.title, "牙医");
  assert.equal(board.now?.place, "口腔医院 3 楼");
  assert.equal(board.now?.endMs, at(16));
  assert.equal(board.next?.title, "健身");
  assert.equal(board.next?.startMs, at(17));
  assert.deepEqual(board.progress, { done: 0, total: 2 });
  assert.ok(board.say.includes("牙医") && board.say.includes("健身"));
  // 常驻通知兼容字段
  assert.equal(board.title, "17:00 健身");
  assert.ok(board.text.includes("今天没有别的事了"));
  assert.equal(board.nextEvent?.taskId, "b");
});

test("看板 v2: 只有下一件（无进行中）", () => {
  const views = [
    taskView({ taskId: "b", shortTitle: "健身", durationMinutes: 30, occurrences: [new Date(at(17)).toISOString()] }),
  ];
  const board = buildTodayBoard(deps({ scheduleTasks: { listTaskViewsForActor: () => views } }), "u1", NOW);
  assert.equal(board.now, null);
  assert.equal(board.next?.title, "健身");
  assert.ok(board.say.includes("17:00"));
});

test("看板 v2: 已触发的实例计入进度，trivia 不进日程槽", () => {
  const views = [
    taskView({ taskId: "a", shortTitle: "晨跑", occurrences: [new Date(at(9)).toISOString()], lastRunAt: new Date(at(9, 1)).toISOString(), firedOccurrences: [new Date(at(9)).toISOString()] }),
    taskView({ taskId: "h", shortTitle: "喝水", category: "trivia", occurrences: [new Date(at(16)).toISOString()] }),
    taskView({ taskId: "b", shortTitle: "健身", occurrences: [new Date(at(17)).toISOString()] }),
  ];
  const board = buildTodayBoard(deps({ scheduleTasks: { listTaskViewsForActor: () => views } }), "u1", NOW);
  assert.equal(board.next?.title, "健身"); // 16:00 的喝水被过滤
  assert.deepEqual(board.progress, { done: 1, total: 2 });
});

test("看板 v2: 空态", () => {
  const board = buildTodayBoard(deps(), "u1", NOW);
  assert.equal(board.now, null);
  assert.equal(board.next, null);
  assert.equal(board.ticker.length, 0);
  assert.equal(board.progress, null);
  assert.ok(board.say.includes("今天没什么事"));
  assert.equal(board.title, "有事随时叫我");
  assert.equal(board.text, "管家在");
});

test("看板 v2: 轮播池 快递 → 账单 → 重要日子，金额不上看板", () => {
  const ledger = {
    list: (q: { category?: string }) =>
      q.category === "parcel"
        ? [entry({ id: "p1", category: "parcel", pickupCode: "8823", carrier: "丰巢", occurredAt: at(14) })]
        : [entry({ id: "b1", category: "bill", billType: "花呗", amount: 320, title: "花呗还款 320元", occurredAt: at(0) + 2 * 24 * 3600_000 })],
  };
  const days: ImportantDay[] = [{ id: "d1", name: "妈妈", date: "12-31", type: "birthday", daysUntil: 1 }];
  const board = buildTodayBoard(
    deps({ ledger: ledger as TodayBoardDeps["ledger"], importantDates: { upcoming: () => days } }),
    "u1",
    NOW,
  );
  assert.deepEqual(board.ticker.map((t) => t.kind), ["parcel", "bill", "anniversary"]);
  assert.equal(board.ticker[0].text, "丰巢 1 件待取 · 取件码 8823");
  assert.equal(board.ticker[0].route, "parcel");
  assert.equal(board.ticker[1].text, "花呗 2 天后到期");
  assert.equal(board.ticker[1].route, "bill");
  assert.equal(board.ticker[2].text, "明天是妈妈生日");
  assert.ok(!JSON.stringify(board).includes("320"), "金额不上看板");
});

test("看板 v2: 今天没有下一件时看未来 24 小时内最近一件", () => {
  const tomorrow = taskView({
    taskId: "c",
    shortTitle: "航班",
    occurrences: [new Date(2026, 11, 31, 8, 0, 0).toISOString()],
  });
  const today = taskView({ taskId: "a", shortTitle: "晨跑", occurrences: [new Date(at(8)).toISOString()] });
  const all = [today, tomorrow];
  const board = buildTodayBoard(
    deps({
      scheduleTasks: {
        listTaskViewsForActor: (_a, _s, range) => {
          const from = Date.parse(range?.from ?? "");
          const to = Date.parse(range?.to ?? "");
          return all.filter((v) =>
            v.occurrences.some((iso) => {
              const t = Date.parse(iso);
              return t >= from && t < to;
            }),
          );
        },
      },
    }),
    "u1",
    NOW,
  );
  assert.equal(board.now, null);
  assert.equal(board.next?.title, "航班");
  assert.equal(board.next?.startMs, new Date(2026, 11, 31, 8, 0, 0).getTime());
});