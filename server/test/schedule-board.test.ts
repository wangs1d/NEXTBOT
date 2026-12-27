/**
 * 日程页看板服务端权威链路测试（2026-12-24）：
 *  1. important-date-extractor：日期归一、显式生日/纪念日抽句
 *  2. ImportantDateService：KV 幂等写入 / 更新 / 删除级联 / 年度提醒物化 / 对话与扫描写入
 *  3. buildScheduleBoard：近日要事 / 出门准备 / 重要的日子 / 待定时间 四卡派生与轮播顺序
 *  4. /schedule/board 路由：任务/待定/重要日子三源聚合，重要日子年度提醒不进普通日程
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import Fastify from "fastify";

import {
  extractImportantDatesFromText,
  normalizeImportantDate,
} from "../src/services/important-date-extractor.js";
import {
  ImportantDateService,
  nextAnnualOccurrenceLocal,
  resolveImportantDateOccurrenceInYear,
} from "../src/services/important-date-service.js";
import { ImportantDateStore } from "../src/services/important-date-store.js";
import { ImportantDateScanService } from "../src/services/important-date-scan-service.js";
import {
  actionPillLabel,
  buildScheduleBoard,
  computePrep,
  heuristicPrepMinutes,
  type BoardTaskView,
} from "../src/services/schedule-board-service.js";
import {
  addPendingScheduleTask,
  ScheduleTaskService,
} from "../src/services/schedule-task-service.js";
import { registerScheduleRoutes } from "../src/routes/http/schedule.js";
import type { HttpRouteDeps } from "../src/routes/http/types.js";

const ACTOR = "actor-board-test";
const TZ = "Asia/Shanghai";
const HERE = dirname(fileURLToPath(import.meta.url));

// ─────────────────────── SQLite 独立库（每个测试临时文件隔离） ───────────────────────

function makeStore(): ImportantDateStore {
  return new ImportantDateStore({ dbPath: join(tmpdir(), `nb-important-dates-${randomUUID()}.db`) });
}

function tmpScheduleFile(): string {
  return join(tmpdir(), `nb-board-schedule-${randomUUID()}.json`);
}

// ─────────────────────── 1. 抽取器 ───────────────────────

test("extractor：normalizeImportantDate 各种写法归一为 MM-DD，非法拒绝", () => {
  assert.equal(normalizeImportantDate("2026-05-20"), "05-20");
  assert.equal(normalizeImportantDate("5-20"), "05-20");
  assert.equal(normalizeImportantDate("5/20"), "05-20");
  assert.equal(normalizeImportantDate("5月20号"), "05-20");
  assert.equal(normalizeImportantDate("5月20日"), "05-20");
  assert.equal(normalizeImportantDate("2-29"), "02-29");
  assert.equal(normalizeImportantDate("2-30"), null);
  assert.equal(normalizeImportantDate("13-01"), null);
  assert.equal(normalizeImportantDate(""), null);
  assert.equal(normalizeImportantDate(null), null);
});

test("extractor：从原话抽出生日/纪念日（含关系归一）", () => {
  const mom = extractImportantDatesFromText("我妈生日是5月20号，别忘了");
  assert.equal(mom.length, 1);
  assert.equal(mom[0]!.name, "妈妈");
  assert.equal(mom[0]!.type, "birthday");
  assert.equal(mom[0]!.date, "05-20");
  assert.equal(mom[0]!.relationship, "母亲");
  assert.ok(mom[0]!.confidence >= 0.5);

  const wed = extractImportantDatesFromText("我们的结婚纪念日是10月1日");
  assert.equal(wed.length, 1);
  assert.equal(wed[0]!.name, "结婚纪念日");
  assert.equal(wed[0]!.type, "anniversary");
  assert.equal(wed[0]!.date, "10-01");
  assert.equal(wed[0]!.relationship, "伴侣");

  // 没有显式日期 / 没有关键词 → 不猜
  assert.equal(extractImportantDatesFromText("我妈生日快到了").length, 0);
  assert.equal(extractImportantDatesFromText("明天下午三点开会").length, 0);

  // 真实口语（生产数据原文）：「每年」「的」「年份生日」「账本固化前缀」都要能抽
  const real = extractImportantDatesFromText("记一下，我妈的生日是每年5月20号，到时候别忘了提醒我");
  assert.equal(real.length, 1);
  assert.equal(real[0]!.name, "妈妈");
  assert.equal(real[0]!.date, "05-20");
  assert.equal(real[0]!.type, "birthday");
  const ledgerStyle = extractImportantDatesFromText(
    "[日志固化 2026-09-29 23:56·用户] 记一下，我妈的生日是每年5月20号，到时候别忘了提醒我",
  );
  assert.equal(ledgerStyle.length, 1);
  assert.equal(ledgerStyle[0]!.name, "妈妈");
  const self = extractImportantDatesFromText("我生日是1998年3月12日");
  assert.equal(self.length, 1);
  assert.equal(self[0]!.name, "我");
  assert.equal(self[0]!.date, "03-12");
  const lunar = extractImportantDatesFromText("我妈生日是农历5月20号");
  assert.equal(lunar.length, 1);
  assert.equal(lunar[0]!.date, "05-20");
  assert.equal(lunar[0]!.calendar, "lunar");
  assert.equal(extractImportantDatesFromText("我妈生日是阳历5月20号")[0]!.calendar, undefined);
  // 纪念日起始年（「2020年结婚」→ sinceYear）
  const wedSince = extractImportantDatesFromText("我们2020年结婚，结婚纪念日是10月1日");
  assert.equal(wedSince.length, 1);
  assert.equal(wedSince[0]!.sinceYear, 2020);
  assert.equal(wedSince[0]!.type, "anniversary");
});

// ─────────────────────── 2. 重要日子服务 ───────────────────────

test("重要日子服务：upsert 幂等、更新纠正、删除级联提醒，并返回 upcoming", async () => {
  const store = makeStore();
  const tasks = new ScheduleTaskService({ persistPath: tmpScheduleFile() });
  const now = () => new Date("2027-12-20T02:00:00Z"); // 北京时间 12-20 10:00（晚于真实时钟，年度提醒触发时刻在未来）
  const svc = new ImportantDateService({ store, scheduleTaskService: tasks, now, timezone: TZ });

  const r1 = await svc.upsert(ACTOR, { name: "妈妈", type: "birthday", date: "12-24", relationship: "母亲", source: "conversation" });
  assert.equal(r1.created, true);
  assert.equal(r1.duplicate, false);
  assert.equal(r1.record.date, "12-24");

  // 重复提及 → duplicate，不新建
  const dup = await svc.upsert(ACTOR, { name: "妈妈", type: "birthday", date: "12-24", relationship: "母亲", source: "conversation" });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.created, false);
  assert.equal(svc.list(ACTOR).length, 1);

  // 年度提醒物化：一条 source=important_date、yearly、带提前一周 + 前一天两段
  const linked = tasks.listAllTasks().filter((t) => t.source === "important_date");
  assert.equal(linked.length, 1);
  assert.equal(linked[0]!.sourceRefId, r1.record.id);
  assert.equal(linked[0]!.recurrence, "yearly");
  assert.equal(linked[0]!.nextRunAt, "2027-12-24T01:00:00.000Z"); // 北京时间 09:00 触发
  assert.match(linked[0]!.reminderMessage ?? "", /今天是妈妈?的生日/);
  const advanceStages = (linked[0]!.reminderPlan?.stages ?? []).filter((s) => s.role === "advance");
  assert.deepEqual(advanceStages.map((s) => s.offsetMinutes), [10080, 1440]);
  assert.deepEqual(advanceStages.map((s) => s.label), ["提前一周", "前一天"]);
  assert.equal(linked[0]!.reminderPlan?.shape, "event");

  // 日期纠正 → 同一条更新，提醒任务同步改期而不是再建一条
  const r2 = await svc.upsert(ACTOR, { name: "妈妈", type: "birthday", date: "12-26", relationship: "母亲", source: "conversation" });
  assert.equal(r2.created, false);
  assert.equal(r2.duplicate, false);
  assert.equal(r2.record.id, r1.record.id);
  assert.equal(r2.record.date, "12-26");
  assert.equal(svc.list(ACTOR).length, 1);
  const linkedAfter = tasks.listAllTasks().filter((t) => t.source === "important_date");
  assert.equal(linkedAfter.length, 1, "同一重要日子只对应一条年度提醒");
  assert.equal(linkedAfter[0]!.nextRunAt, "2027-12-26T01:00:00.000Z");

  // upcoming（30 天窗口）：12-26 → 还有 6 天
  const upcoming = svc.upcoming(ACTOR, { now: now(), windowDays: 30, max: 10 });
  assert.equal(upcoming.length, 1);
  assert.equal(upcoming[0]!.daysUntil, 6);
  assert.equal(upcoming[0]!.relationship, "母亲");

  // 删除 → 级联撤销年度提醒
  const removed = await svc.remove(ACTOR, r1.record.id);
  assert.equal(removed, true);
  assert.equal(svc.list(ACTOR).length, 0);
  assert.equal(tasks.listAllTasks().filter((t) => t.source === "important_date" && t.status !== "cancelled").length, 0);
  assert.equal(await svc.remove(ACTOR, "not-exist"), false);
});

test("重要日子服务：对话实时写入 ingestLLM 过滤低置信与非法日期；scanText 幂等记 scan", async () => {
  const store = makeStore();
  const now = () => new Date("2026-12-20T02:00:00Z");
  const svc = new ImportantDateService({ store, now, timezone: TZ });

  const written = await svc.ingestLLM(
    ACTOR,
    [
      { name: "妈妈", type: "birthday", date: "5月20日", relationship: "母亲", confidence: 0.9 },
      { name: "低置信", type: "birthday", date: "06-01", confidence: 0.2 },
      { name: "非法日期", type: "birthday", date: "2月30日", confidence: 0.9 },
    ],
    "conv-1",
  );
  assert.equal(written.length, 1);
  assert.equal(written[0]!.name, "妈妈");
  assert.equal(written[0]!.date, "05-20");
  assert.equal(written[0]!.source, "conversation");
  assert.equal(written[0]!.sourceRef, "conv-1");

  // 后台扫描：同一句重复扫不新增
  const s1 = await svc.scanText(ACTOR, "我爸生日是3月8号", { sourceRef: "nightly_scan" });
  assert.equal(s1.length, 1);
  assert.equal(s1[0]!.name, "爸爸");
  assert.equal(s1[0]!.relationship, "父亲");
  assert.equal(s1[0]!.source, "scan");
  const s2 = await svc.scanText(ACTOR, "我爸生日是3月8号", { sourceRef: "nightly_scan" });
  assert.equal(s2.length, 0, "幂等命中不重复回报条数");
  assert.equal(svc.list(ACTOR).length, 2, "扫描幂等，不产生重复记录");
  assert.equal(store.countForActor(ACTOR), 2);
  // 落库在独立 SQLite 表，不再写 AgentMemorySyncService KV
  assert.equal(store.listByActor(ACTOR).find((x) => x.name === "爸爸")!.source, "scan");
});

test("重要日子服务：后台扫描不覆盖对话写入的来源/备注；提醒被删后重复扫描自愈补建；外部不能直改/直删提醒任务", async () => {
  const store = makeStore();
  const tasks = new ScheduleTaskService({ persistPath: tmpScheduleFile() });
  const now = () => new Date("2027-12-20T02:00:00Z");
  const svc = new ImportantDateService({ store, scheduleTaskService: tasks, now, timezone: TZ });

  // 对话里明确写入（source=conversation，带备注）
  const conv = await svc.upsert(ACTOR, {
    name: "妈妈",
    type: "birthday",
    date: "05-20",
    relationship: "母亲",
    notes: "她喜欢康乃馨",
    source: "conversation",
  });
  assert.equal(conv.created, true);

  // 后台扫描同一句：低优先级来源不得覆盖对话记录（source/备注保持原样），不新增提醒任务
  const before = JSON.stringify(store.get(ACTOR, conv.record.id));
  const scanned = await svc.scanText(ACTOR, "记一下，我妈的生日是每年5月20号", { sourceRef: "ledger:abc" });
  assert.equal(scanned.length, 0);
  const after = svc.list(ACTOR);
  assert.equal(after[0]!.source, "conversation");
  assert.equal(after[0]!.notes, "她喜欢康乃馨");
  assert.equal(JSON.stringify(store.get(ACTOR, conv.record.id)), before);
  assert.equal(tasks.listAllTasks().filter((t) => t.source === "important_date").length, 1);

  // 单一主：重要日子物化的年度提醒，外部 updateTask/deleteTask 被拒（只能由重要日子库内部维护）
  const linked = tasks.listAllTasks().find((t) => t.source === "important_date")!;
  await assert.rejects(
    () => tasks.updateTask(linked.taskId, { runAt: "2027-12-31T01:00:00" }),
    /重要日子库统一管理/,
  );
  await assert.rejects(() => tasks.deleteTask(linked.taskId), /重要日子库统一管理/);

  // 模拟任务丢失（内部级联删除）：再次扫描（即便幂等命中）自动补建提醒任务
  await tasks.deleteTask(linked.taskId, { internal: true });
  assert.equal(
    tasks.listAllTasks().filter((t) => t.source === "important_date" && t.status !== "cancelled").length,
    0,
  );
  await svc.scanText(ACTOR, "记一下，我妈的生日是每年5月20号", { sourceRef: "ledger:def" });
  const relinked = tasks.listAllTasks().filter((t) => t.source === "important_date" && t.status !== "cancelled");
  assert.equal(relinked.length, 1);
  assert.equal(relinked[0]!.sourceRefId, conv.record.id);
  assert.equal(relinked[0]!.recurrence, "yearly");

  // 记录侧提醒开关是唯一主控：关掉 → 提醒撤销；打开 → 重建
  const off = await svc.setRemindEnabled(ACTOR, conv.record.id, false);
  assert.equal(off!.remindEnabled, false);
  assert.equal(
    tasks.listAllTasks().filter((t) => t.source === "important_date" && t.status !== "cancelled").length,
    0,
  );
  const on = await svc.setRemindEnabled(ACTOR, conv.record.id, true);
  assert.equal(on!.remindEnabled, true);
  assert.equal(
    tasks.listAllTasks().filter((t) => t.source === "important_date" && t.status !== "cancelled").length,
    1,
  );
});

test("重要日子服务：并发 upsert 不丢更新（按 actor 串行 + 唯一约束）", async () => {
  const store = makeStore();
  const svc = new ImportantDateService({ store, now: () => new Date("2027-12-20T02:00:00Z"), timezone: TZ });
  await Promise.all([
    svc.upsert(ACTOR, { name: "妈妈", type: "birthday", date: "05-20", source: "conversation" }),
    svc.upsert(ACTOR, { name: "爸爸", type: "birthday", date: "03-08", source: "conversation" }),
    svc.upsert(ACTOR, { name: "老婆", type: "birthday", date: "07-12", source: "conversation" }),
    svc.upsert(ACTOR, { name: "结婚纪念日", type: "anniversary", date: "10-01", source: "manual" }),
    svc.upsert(ACTOR, { name: "妈妈", type: "birthday", date: "05-20", notes: "喜欢康乃馨", source: "conversation" }),
  ]);
  assert.equal(svc.list(ACTOR).length, 4);
  assert.equal(store.countForActor(ACTOR), 4);
  assert.equal(svc.list(ACTOR).find((r) => r.name === "妈妈")!.notes, "喜欢康乃馨");
});

test("重要日子服务：农历换算（下次公历日期 / 年度提醒 / upcoming / 农历一次性任务）", async () => {
  const store = makeStore();
  const tasks = new ScheduleTaskService({ persistPath: tmpScheduleFile() });
  let current = new Date("2027-05-01T02:00:00Z"); // 北京时间 2027-05-01 10:00
  const now = () => current;
  const svc = new ImportantDateService({ store, scheduleTaskService: tasks, now, timezone: TZ });

  const expectedYmd = resolveImportantDateOccurrenceInYear(2027, "05-20", "lunar")!;
  assert.match(expectedYmd, /^2027-\d{2}-\d{2}$/);

  const res = await svc.upsert(ACTOR, {
    name: "妈妈",
    type: "birthday",
    date: "05-20",
    calendar: "lunar",
    relationship: "母亲",
    source: "conversation",
  });
  assert.equal(res.record.calendar, "lunar");

  // 年度提醒 runAt 按农历换算后的真实公历日期（北京时间 09:00），而不是把 05-20 当公历
  const linked = tasks.listAllTasks().find((t) => t.source === "important_date")!;
  assert.equal(linked.nextRunAt, `${expectedYmd}T01:00:00.000Z`);
  // 农历每年公历日期会变 → 用一次性任务（下次由 refreshReminders 续物化），避免按公历周年错日触发
  assert.equal(linked.recurrence, "none");

  // upcoming：daysUntil 基于真实公历日期
  const up = svc.upcoming(ACTOR, { now: now(), windowDays: 120, max: 10 });
  assert.equal(up.length, 1);
  assert.equal(up[0]!.calendar, "lunar");
  assert.equal(up[0]!.nextSolarDate, expectedYmd);
  const expectedDays = Math.round(
    (Date.UTC(Number(expectedYmd.slice(0, 4)), Number(expectedYmd.slice(5, 7)) - 1, Number(expectedYmd.slice(8, 10))) -
      Date.UTC(2027, 4, 1)) /
      86_400_000,
  );
  assert.equal(up[0]!.daysUntil, expectedDays);

  // 晚览读侧（ImportantDaysStoreLike）：getSnapshot 带 nextSolarDate，readUpcomingImportantDays 按公历算
  const { readUpcomingImportantDays } = await import("../src/services/important-days-shared.js");
  const shared = readUpcomingImportantDays(svc, ACTOR, { now: now(), windowDays: 120, max: 10 });
  assert.equal(shared.length, 1);
  assert.equal(shared[0]!.daysUntil, expectedDays);
  assert.equal(shared[0]!.nextSolarDate, expectedYmd);

  // 一次性任务触发完成（农历生日当天已过）→ refreshReminders 自动续物化下一年度
  await tasks.completeTask(linked.taskId);
  assert.equal(tasks.listAllTasks().find((t) => t.taskId === linked.taskId)!.status, "completed");
  // 触发完成时时钟已过本次农历生日（当天 10:00）→ 自愈补建的是下一年度
  current = new Date(`${expectedYmd}T02:00:00.000Z`);
  const healed = await svc.refreshReminders([ACTOR]);
  assert.equal(healed, 1);
  const rearmed = tasks
    .listAllTasks()
    .filter((t) => t.source === "important_date" && t.status !== "cancelled" && t.taskId !== linked.taskId);
  assert.equal(rearmed.length, 1);
  assert.equal(rearmed[0]!.recurrence, "none");
  assert.ok(Date.parse(rearmed[0]!.runAt) > Date.parse(linked.runAt));
});

test("重要日子服务：晚发现当天（已过 9 点）→ runAt 提到 1 分钟后当天就推；不会顺延到明年", async () => {
  const store = makeStore();
  const tasks = new ScheduleTaskService({ persistPath: tmpScheduleFile() });
  const now = () => new Date("2027-12-25T03:00:00Z"); // 北京时间 2027-12-25 11:00（生日当天 9 点已过）
  const svc = new ImportantDateService({ store, scheduleTaskService: tasks, now, timezone: TZ });

  const res = await svc.upsert(ACTOR, { name: "妈妈", type: "birthday", date: "12-25", source: "conversation" });
  assert.equal(res.created, true);
  const linked = tasks.listAllTasks().find((t) => t.source === "important_date")!;
  // 原本 nextAnnualOccurrenceLocal 会滚到 2028-12-25；晚发现应把本次触发提到 now+1min（本地 11:01 → 03:01Z）
  assert.equal(linked.nextRunAt, "2027-12-25T03:01:00.000Z");
  assert.match(linked.reminderMessage ?? "", /今天是妈妈?的生日/);
  // 当天的发生日期已记入 notifiedOccurrence（幂等，不会反复推迟）
  assert.equal(svc.get(ACTOR, res.record.id)!.notifiedOccurrence, "2027-12-25");
});

test("重要日子服务：晚发现 1..7 天且提前段全错过 → 走同一条 reminderHandler 立即补推一次（去重）", async () => {
  const store = makeStore();
  const tasks = new ScheduleTaskService({ persistPath: tmpScheduleFile() });
  const fired: Array<{ taskId: string; message: string; adHoc?: boolean }> = [];
  tasks.setReminderHandler(async (task, message, options) => {
    fired.push({ taskId: task.taskId, message, adHoc: options?.adHoc });
  });
  const now = () => new Date("2027-12-24T03:00:00Z"); // 北京时间 12-24 11:00；生日 12-25，前一天预告 9 点已过
  const svc = new ImportantDateService({ store, scheduleTaskService: tasks, now, timezone: TZ });

  const res = await svc.upsert(ACTOR, { name: "妈妈", type: "birthday", date: "12-25", source: "conversation" });
  // 年度主提醒仍在明天 9 点（2027-12-25 09:00 北京 → 01:00Z）
  const linked = tasks.listAllTasks().find((t) => t.source === "important_date")!;
  assert.equal(linked.nextRunAt, "2027-12-25T01:00:00.000Z");
  // 立即补推一次：还有 1 天，走 deliverAdHocReminder → reminderHandler（adHoc=true）
  assert.equal(fired.length, 1);
  assert.equal(fired[0]!.adHoc, true);
  assert.match(fired[0]!.message, /还有1天就是妈妈生日/);
  assert.equal(svc.get(ACTOR, res.record.id)!.notifiedOccurrence, "2027-12-25");

  // 同一条记录再更新备注（非幂等命中）触发二次同步：同一 occurrence 不重复补推
  await svc.upsert(ACTOR, {
    name: "妈妈",
    type: "birthday",
    date: "12-25",
    notes: "喜欢康乃馨",
    source: "conversation",
  });
  assert.equal(fired.length, 1, "晚发现即时补推按 occurrence 去重");
});

test("nextAnnualOccurrenceLocal：今天已过顺延明年、2/29 clamp 到月末", () => {
  const now = new Date("2026-12-24T02:00:00Z"); // 北京 12-24 10:00
  assert.equal(nextAnnualOccurrenceLocal("12-24", now, TZ, 9), "2027-12-24T09:00:00");
  assert.equal(nextAnnualOccurrenceLocal("12-25", now, TZ, 9), "2026-12-25T09:00:00");
  const leap = new Date("2026-01-10T02:00:00Z");
  assert.equal(nextAnnualOccurrenceLocal("02-29", leap, TZ, 9), "2026-02-28T09:00:00");
  assert.throws(() => nextAnnualOccurrenceLocal("bad", now, TZ, 9));
});

// ─────────────────────── 2.5 统一抽取产物解析（LLM → 重要日子 / 待定草稿） ───────────────────────

test("统一抽取解析：parseImportantDates 归一日期/去前缀/过滤低置信；parsePendingPlans 滤问句", async () => {
  const { parseImportantDates, parsePendingPlans } = await import("../src/agentic-memory/unified-extractor.js");
  const days = parseImportantDates([
    { name: "我的妈妈", type: "birthday", date: "5月20日", relationship: "母亲", confidence: 0.9 },
    { name: "结婚纪念日", date: "2026-10-01", confidence: 0.85 },
    { name: "低置信", date: "06-01", confidence: 0.3 },
    { name: "坏日期", date: "2月30日", confidence: 0.9 },
  ]);
  assert.equal(days.length, 2);
  assert.equal(days[0]!.name, "妈妈");
  assert.equal(days[0]!.date, "05-20");
  assert.equal(days[0]!.type, "birthday");
  assert.equal(days[1]!.name, "结婚纪念日");
  assert.equal(days[1]!.type, "anniversary");
  assert.equal(days[1]!.date, "10-01");

  const plans = parsePendingPlans([
    { title: "和小林约看展", note: "还没定日子", confidence: 0.8 },
    { title: "什么时候吃饭？", confidence: 0.8 },
    { title: "周末请爸妈吃饭", confidence: 0.7 },
    { title: "第三条", confidence: 0.7 },
  ]);
  assert.equal(plans.length, 2, "最多 2 条，问句被过滤");
  assert.equal(plans[0]!.title, "和小林约看展");
  assert.equal(plans[0]!.note, "还没定日子");
  assert.equal(plans[1]!.title, "周末请爸妈吃饭");
});

// ─────────────────────── 3. 看板聚合 ───────────────────────

function view(partial: Partial<BoardTaskView> & { taskId: string; title: string; at: string }): BoardTaskView {
  const rec: ScheduleTaskRecordLike = {
    taskId: partial.taskId,
    sessionId: ACTOR,
    title: partial.title,
    shortTitle: partial.shortTitle,
    description: partial.description ?? "",
    kind: partial.kind ?? "reminder",
    category: "itinerary",
    status: partial.status ?? "active",
    recurrence: partial.recurrence ?? "none",
    runAt: partial.runAt ?? partial.at,
    nextRunAt: partial.nextRunAt ?? partial.at,
    timezone: TZ,
    location: partial.location,
    source: partial.source,
    reminderPlan: partial.reminderPlan,
    remindBeforeMinutes: partial.remindBeforeMinutes,
    createdAt: partial.createdAt ?? "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
  return {
    ...rec,
    occurrences: partial.occurrences ?? [partial.at],
    firedOccurrences: partial.firedOccurrences ?? [],
  } as BoardTaskView;
}
type ScheduleTaskRecordLike = Omit<BoardTaskView, "occurrences" | "firedOccurrences">;

test("看板：actionPillLabel 与 heuristicPrepMinutes 口径", () => {
  assert.equal(actionPillLabel("订餐厅还没定"), "让它订");
  assert.equal(actionPillLabel("记得带身份证"), "提醒我");
  assert.equal(actionPillLabel("准备材料"), "帮我准备");
  assert.equal(actionPillLabel("下周的手续帮我跑一趟"), "让它办");
  assert.equal(actionPillLabel("普通备注"), undefined);
  assert.equal(heuristicPrepMinutes("去机场接人"), 90);
  assert.equal(heuristicPrepMinutes("高铁 出发"), 45);
  assert.equal(heuristicPrepMinutes("去医院复查"), 40);
  assert.equal(heuristicPrepMinutes("朋友聚餐"), 25);
  assert.equal(heuristicPrepMinutes("健身房"), 15);
  assert.equal(heuristicPrepMinutes("随便"), 20);
});

test("看板：四卡派生（近日要事排序/出门准备/重要日子/待定）与轮播顺序", () => {
  // 2026-12-19 16:42 北京时间（周六）
  const now = new Date("2026-12-19T08:42:00Z");
  // 今日 17:10 聚餐（10 分钟前出发口径 → 17:10 - 25min = 16:45，距 now 3 分钟 → urgent）
  const dinnerAt = "2026-12-19T09:10:00.000Z"; // 北京 17:10
  const tasks: BoardTaskView[] = [
    view({
      taskId: "t-dinner",
      title: "和同事聚餐",
      at: dinnerAt,
      location: "国贸餐厅",
      description: "订位子还没定",
      kind: "event",
    }),
    // 明天：车险到期（有行动线索）
    view({ taskId: "t-insurance", title: "车险到期续保", at: "2026-12-21T02:00:00.000Z", description: "去年 4,200 元", source: "manual" }),
    // 5 天后：平安夜家庭聚餐（备注有行动线索 → 排在有线索的后面？有线索排前：两者都有线索，按时间升序）
    view({ taskId: "t-eve", title: "平安夜 · 家庭聚餐", at: "2026-12-24T10:00:00.000Z", description: "记得订餐厅" }),
    // 普通日程，无行动线索
    view({ taskId: "t-plain", title: "取快递", at: "2026-12-20T04:00:00.000Z", description: "" }),
    // 已取消 / 重要日子物化的年度提醒：都不进
    view({ taskId: "t-cancel", title: "取消的", at: "2026-12-20T06:00:00.000Z", status: "cancelled" }),
    view({ taskId: "t-imp", title: "妈妈生日", at: "2026-12-24T01:00:00.000Z", source: "important_date" }),
    // 今天已过的日程：不进 today 的 current，也不进 next7
    view({ taskId: "t-past", title: "上午例会", at: "2026-12-19T02:00:00.000Z", status: "completed" }),
  ];
  const tentative = [
    {
      taskId: "p1",
      sessionId: ACTOR,
      title: "和小林约看展",
      shortTitle: "和小林约看展",
      description: "还没定日子",
      kind: "reminder",
      category: "itinerary",
      status: "active",
      recurrence: "none",
      runAt: "2026-12-18T00:00:00.000Z",
      nextRunAt: null,
      timezone: TZ,
      timeState: "tentative",
      createdAt: "2026-12-18T01:00:00.000Z",
      updatedAt: "2026-12-18T01:00:00.000Z",
    },
    {
      taskId: "p2",
      sessionId: ACTOR,
      title: "周末请爸妈吃饭",
      shortTitle: "周末请爸妈吃饭",
      description: "还没定时间",
      kind: "reminder",
      category: "itinerary",
      status: "active",
      recurrence: "none",
      runAt: "2026-12-17T00:00:00.000Z",
      nextRunAt: null,
      timezone: TZ,
      timeState: "tentative",
      createdAt: "2026-12-17T01:00:00.000Z",
      updatedAt: "2026-12-17T01:00:00.000Z",
    },
    {
      taskId: "p3",
      sessionId: ACTOR,
      title: "第三条待定",
      shortTitle: "第三条待定",
      kind: "reminder",
      category: "itinerary",
      status: "active",
      recurrence: "none",
      runAt: "2026-12-16T00:00:00.000Z",
      nextRunAt: null,
      timezone: TZ,
      timeState: "tentative",
      createdAt: "2026-12-16T01:00:00.000Z",
      updatedAt: "2026-12-16T01:00:00.000Z",
    },
  ] as unknown as Array<ConstructorParameters<typeof buildScheduleBoard>[0]["tentativeTasks"] extends Array<infer T> | undefined ? T : never>;

  const importantDays = [
    { id: "d-a", name: "妈妈", type: "birthday" as const, date: "12-24", daysUntil: 5, relationship: "母亲", notes: "喜欢养花" },
    { id: "d-b", name: "结婚纪念日", type: "anniversary" as const, date: "02-14", daysUntil: 57 },
    { id: "d-c", name: "朋友", type: "birthday" as const, date: "12-20", daysUntil: 1 },
  ];

  const board = buildScheduleBoard({ tasks, tentativeTasks: tentative, importantDays, now, timezone: TZ });

  // 今日今日卡：只含今天的未取消条目（含已完成的上午例会）
  assert.deepEqual(board.today.map((t) => t.taskId), ["t-past", "t-dinner"]);
  assert.equal(board.today.find((t) => t.taskId === "t-past")!.completed, true);
  assert.equal(board.today.find((t) => t.taskId === "t-dinner")!.completed, false);

  // 出门准备：下一件 17:10 聚餐，25 分钟（聚餐启发式）→ 16:45 出发，3 分钟后出发 → urgent
  assert.ok(board.prep);
  assert.equal(board.prep!.taskId, "t-dinner");
  assert.equal(board.prep!.departMinutes, 25);
  assert.equal(board.prep!.departAt, "2026-12-19T08:45:00.000Z");
  assert.equal(board.prep!.urgent, true);

  // 近日要事：明天起 7 天内，不同事件且彼此间隔 ≥24h；有行动线索优先、时间升序；
  // t-insurance 距 t-plain 仅 14 小时，被间隔规则过滤，不再塞进近日要事
  const next7Ids = board.next7.items.map((i) => i.taskId);
  assert.deepEqual(next7Ids, ["t-eve", "t-plain"]);
  assert.equal(board.next7.total, 2);
  assert.equal(board.next7.items.find((i) => i.taskId === "t-eve")!.pillLabel, "让它订");
  // 重要日子年度提醒 / 已取消不进
  assert.ok(!next7Ids.includes("t-imp"));
  assert.ok(!next7Ids.includes("t-cancel"));
  assert.ok(!next7Ids.includes("t-insurance"));

  // 重要的日子：30 天窗口内（明天「朋友生日」 + 5 天后「妈妈生日」），按剩余天数升序；
  // 名字不带「生日」的 birthday 加后缀
  assert.deepEqual(board.importantDays.map((d) => d.id), ["d-c", "d-a"]);
  assert.equal(board.importantDays[0]!.label, "朋友生日");
  assert.equal(board.importantDays[1]!.label, "妈妈生日");
  assert.equal(board.importantDays[1]!.daysUntil, 5);

  // 待定时间：只展示前 2 条，total 记全量
  assert.equal(board.pending.total, 3);
  assert.deepEqual(board.pending.items.map((p) => p.title), ["和小林约看展", "周末请爸妈吃饭"]);

  // 轮播顺序：prep urgent 置顶 → next7 → mem → todo（prep 已置顶，不再重复）
  assert.deepEqual(board.slotOrder, ["prep", "next7", "mem", "todo"]);
});

test("看板：近日要事去重 + 时间间隔（周期任务只留最近一次、同标题不重复、24h 内不塞第二件）", () => {
  const now = new Date("2026-12-25T09:00:00Z"); // 北京 12-25 17:00
  const tasks: BoardTaskView[] = [
    // 同一周期任务在 7 天窗口内展开出 6 个实例：只应保留最近一次 12-26 11:00
    view({
      taskId: "swim",
      title: "去游泳",
      at: "2026-12-26T03:00:00.000Z",
      occurrences: [
        "2026-12-26T03:00:00.000Z",
        "2026-12-27T03:00:00.000Z",
        "2026-12-29T03:00:00.000Z",
        "2026-12-30T03:00:00.000Z",
        "2026-12-31T03:00:00.000Z",
        "2027-01-01T03:00:00.000Z",
      ],
    }),
    // 另一个任务但同标题（带标点）：视为同一事件，不再入选
    view({ taskId: "swim-copy", title: "去游泳！", at: "2026-12-28T03:00:00.000Z" }),
    // 与「取快递」仅隔 12 小时：同一天扎堆，只保留较早且有行动线索的那条
    view({ taskId: "pickup", title: "取快递", at: "2026-12-27T06:00:00.000Z", description: "记得带身份证" }),
    view({ taskId: "dinner", title: "朋友聚餐", at: "2026-12-27T14:00:00.000Z" }),
    // 距离 12-26 11:00 超过 24h 的不同事件：应保留
    view({ taskId: "train", title: "坐高铁去贵阳", at: "2026-12-29T01:00:00.000Z", description: "提前 30 分钟" }),
  ];
  const board = buildScheduleBoard({ tasks, now, timezone: TZ });
  assert.deepEqual(
    board.next7.items.map((i) => [i.taskId, i.at]),
    [
      ["pickup", "2026-12-27T06:00:00.000Z"],
      ["swim", "2026-12-26T03:00:00.000Z"],
      ["train", "2026-12-29T01:00:00.000Z"],
    ],
    "去游泳只出现最近一次；同标题副本与 24h 内的聚餐被过滤；有线索的取快递排前",
  );
  assert.equal(board.next7.total, 3);
  assert.equal(board.next7.items.filter((i) => i.title === "去游泳").length, 1);
  // 保留项之间时间间隔都 ≥24h
  const times = board.next7.items.map((i) => Date.parse(i.at));
  for (let i = 0; i < times.length; i++) {
    for (let j = i + 1; j < times.length; j++) {
      assert.ok(Math.abs(times[i]! - times[j]!) >= 24 * 60 * 60 * 1000);
    }
  }
});

test("看板：importantDays 过滤 30 天窗口外；tentative 不入 today/next7；非 urgent prep 排 next7 后", () => {
  const now = new Date("2026-12-19T01:00:00Z"); // 北京 09:00
  const tasks = [
    view({ taskId: "t1", title: "下午去医院体检", at: "2026-12-19T07:00:00Z", description: "带医保卡" }),
    view({ taskId: "t2", title: "明天开会", at: "2026-12-20T02:00:00Z" }),
  ];
  const board = buildScheduleBoard({
    tasks,
    now,
    timezone: TZ,
    importantDays: [
      { id: "far", name: "远", type: "birthday", date: "02-01", daysUntil: 40 },
      { id: "near", name: "近", type: "custom", date: "12-25", daysUntil: 6 },
    ],
  });
  assert.equal(board.prep!.taskId, "t1");
  assert.equal(board.prep!.urgent, false);
  assert.equal(board.prep!.departMinutes, 40); // 医院 → 40 分钟
  assert.deepEqual(board.slotOrder, ["next7", "prep", "mem"]);
  assert.deepEqual(board.importantDays.map((d) => d.id), ["near"]);
  assert.equal(board.importantDays[0]!.label, "近"); // custom 不加后缀

  // 待定草稿不进普通条目
  const withTentative = buildScheduleBoard({
    tasks,
    tentativeTasks: [
      {
        taskId: "p1",
        sessionId: ACTOR,
        title: "待定草稿",
        description: "还没定",
        kind: "reminder",
        category: "itinerary",
        status: "active",
        recurrence: "none",
        runAt: "2026-12-19T02:00:00Z",
        nextRunAt: null,
        timezone: TZ,
        timeState: "tentative",
        createdAt: "2026-12-18T02:00:00Z",
        updatedAt: "2026-12-18T02:00:00Z",
      } as never,
    ],
    now,
    timezone: TZ,
  });
  assert.ok(!withTentative.today.some((t) => t.title === "待定草稿"));
  assert.equal(withTentative.pending.total, 1);
});

test("看板：computePrep 备注「HH:MM 出发」与「N 分钟」优先于启发式", () => {
  const at = Date.parse("2026-12-19T10:00:00Z"); // 北京 18:00
  const hm = computePrep(
    { taskId: "x", atMs: at, title: "晚饭", location: "餐厅", note: "17:20 出发", completed: false },
    Date.parse("2026-12-19T08:00:00Z"),
    TZ,
  );
  assert.equal(hm.departMinutes, 40);
  assert.equal(hm.departAtMs, Date.parse("2026-12-19T09:20:00Z"));
  assert.equal(hm.urgent, false);

  const mins = computePrep(
    { taskId: "y", atMs: at, title: "看展", location: "", note: "提前 30 分钟", completed: false },
    Date.parse("2026-12-19T08:00:00Z"),
    TZ,
  );
  assert.equal(mins.departMinutes, 30);

  const lead = computePrep(
    { taskId: "z", atMs: at, title: "健身", location: "", note: "", completed: false, departLeadMinutes: 50 },
    Date.parse("2026-12-19T08:00:00Z"),
    TZ,
  );
  assert.equal(lead.departMinutes, 50);
});

test("待定草稿：tentative 不进普通列表/调度，确认时间后 confirmed 进入普通日程", async () => {
  const tasks = new ScheduleTaskService({ persistPath: tmpScheduleFile() });
  const draft = await tasks.createTask({
    sessionId: ACTOR,
    title: "周末请爸妈吃饭",
    shortTitle: "周末请爸妈吃饭",
    description: "还没定时间",
    kind: "reminder",
    category: "itinerary",
    recurrence: "none",
    timezone: TZ,
    reminderMessage: "还没定时间",
    timeState: "tentative",
  });
  assert.equal(draft.timeState, "tentative");
  assert.equal(draft.nextRunAt, null);
  assert.equal(tasks.listTentativeTasksBySession(ACTOR).length, 1);
  assert.equal(tasks.listTasksBySession(ACTOR).length, 0, "待定草稿不进普通日程列表");

  // 同标题再建一条普通任务不被待定草稿拦成重复
  const runAt = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString();
  const confirmed = await tasks.updateTask(draft.taskId, {
    runAt,
    recurrence: "none",
    timeState: "confirmed",
  });
  assert.equal(confirmed.timeState, "confirmed");
  assert.equal(confirmed.nextRunAt, runAt);
  assert.equal(tasks.listTentativeTasksBySession(ACTOR).length, 0);
  assert.equal(tasks.listTasksBySession(ACTOR).length, 1);
});

test("待定草稿：相似标题去重 + 超龄/超量清理 + 共享写入入口 addPendingScheduleTask", async () => {
  let current = new Date("2027-12-20T02:00:00Z");
  const tasks = new ScheduleTaskService({ persistPath: tmpScheduleFile(), now: () => current });

  const a = await addPendingScheduleTask(tasks, { sessionId: ACTOR, title: "周末请爸妈吃饭" });
  const b = await addPendingScheduleTask(tasks, { sessionId: ACTOR, title: "周末请爸妈吃饭！" });
  assert.equal(b.duplicate, true);
  assert.equal(b.task.taskId, a.task.taskId, "去标点/空白归一后视为同一草稿");
  assert.equal(tasks.listTentativeTasksBySession(ACTOR).length, 1);

  // 超量：连续写 25 条不同标题（每条间隔 1 分钟）→ 只保留最新 20 条
  for (let i = 0; i < 25; i++) {
    current = new Date(current.getTime() + 60_000);
    await addPendingScheduleTask(tasks, { sessionId: ACTOR, title: `待定事项-${i}` });
  }
  assert.ok(tasks.listTentativeTasksBySession(ACTOR).length <= 20);
  assert.equal(tasks.listTentativeTasksBySession(ACTOR).length, 20);

  // 超龄：时间推进 15 天后新增一条 → 之前的草稿全部超龄取消，只剩最新的
  current = new Date(current.getTime() + 15 * 24 * 60 * 60_000);
  await addPendingScheduleTask(tasks, { sessionId: ACTOR, title: "新的待定事项" });
  const left = tasks.listTentativeTasksBySession(ACTOR);
  assert.equal(left.length, 1);
  assert.equal(left[0]!.title, "新的待定事项");
});

test("前后端契约夹具单一来源：buildScheduleBoard(固定输入) 输出 == shared/fixtures/schedule-board.fixture.json", () => {
  const fixturePath = join(HERE, "..", "..", "shared", "fixtures", "schedule-board.fixture.json");
  const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as {
    input: { now: string; timezone: string; tasks: unknown[]; tentativeTasks: unknown[]; importantDays: unknown[] };
    board: unknown;
  };
  const built = buildScheduleBoard({
    tasks: fixture.input.tasks as BoardTaskView[],
    tentativeTasks: fixture.input.tentativeTasks as never,
    importantDays: fixture.input.importantDays as never,
    now: new Date(fixture.input.now),
    timezone: fixture.input.timezone,
  });
  // 字段集 + 值逐项一致：服务端一旦新增/改名/删除字段而夹具没更新，这里直接红；
  // Flutter 主测试读同一份夹具，两边不会再各写一份 mock。
  assert.deepEqual(built, fixture.board);
  assert.deepEqual(Object.keys(built).sort(), Object.keys(fixture.board as object).sort());
});

// ─────────────────────── 4. /schedule/board 路由 ───────────────────────

test("/schedule/board：聚合任务/待定/重要日子三类真数据，重要日子年度提醒不进普通 tasks", async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  app.addHook("onRequest", async (request) => {
    (request as unknown as { accessIdentity: { actorId: string; source: "token"; placeholder: boolean } }).accessIdentity = {
      actorId: ACTOR,
      source: "token",
      placeholder: false,
    };
  });
  const store = makeStore();
  const tasks = new ScheduleTaskService({ persistPath: tmpScheduleFile() });
  const importantDateService = new ImportantDateService({ store, scheduleTaskService: tasks });
  // 生产装配层注入唯一实例；路由层不再自己 new 一份（同进程单实例共享写锁）
  const deps = {
    scheduleTaskService: tasks,
    importantDateService,
  } as unknown as HttpRouteDeps;
  registerScheduleRoutes(app, deps);

  // 1) 写一条重要日子（12-24，明天/未来 30 天内取决于今天；用动态日期保证在窗口内）
  const d = new Date();
  d.setDate(d.getDate() + 5);
  const mmdd = `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const created = await app.inject({
    method: "POST",
    url: "/schedule/important-dates",
    payload: { name: "妈妈", type: "birthday", date: mmdd, relationship: "母亲", notes: "喜欢养花" },
  });
  assert.equal(created.statusCode, 200);
  assert.equal((created.json() as { created: boolean }).created, true);

  // 2) 年度提醒任务已物化（source=important_date）
  assert.equal(tasks.listAllTasks().filter((x) => x.source === "important_date").length, 1);

  // 3) 建一条待定草稿 + 一条普通日程
  await tasks.createTask({
    sessionId: ACTOR,
    title: "周末请爸妈吃饭",
    shortTitle: "周末请爸妈吃饭",
    description: "还没定时间",
    kind: "reminder",
    category: "itinerary",
    recurrence: "none",
    timezone: TZ,
    reminderMessage: "周末请爸妈吃饭",
    timeState: "tentative",
  });
  const tomorrow = new Date();
  tomorrow.setDate(tomorrow.getDate() + 1);
  tomorrow.setHours(10, 0, 0, 0);
  const normal = await tasks.createTask({
    sessionId: ACTOR,
    title: "明天取快递",
    description: "带身份证",
    kind: "reminder",
    category: "itinerary",
    runAt: tomorrow.toISOString(),
    recurrence: "none",
    timezone: TZ,
  });
  assert.ok(normal.taskId);

  // 4) 拉看板（30 天窗口）
  const from = new Date().toISOString().slice(0, 10);
  const toDate = new Date();
  toDate.setDate(toDate.getDate() + 30);
  const to = toDate.toISOString().slice(0, 10);
  const res = await app.inject({
    method: "GET",
    url: `/schedule/board?sessionId=${encodeURIComponent(ACTOR)}&from=${from}&to=${to}&timezone=${encodeURIComponent(TZ)}`,
  });
  assert.equal(res.statusCode, 200);
  const body = res.json() as {
    ok: boolean;
    tasks: Array<{ title?: string; source?: string }>;
    board: {
      next7: { total: number; items: Array<{ title: string }> };
      importantDays: Array<{ label: string; daysUntil: number; relationship?: string }>;
      pending: { total: number; items: Array<{ title: string; note?: string }> };
      slotOrder: string[];
    };
  };
  assert.equal(body.ok, true);
  // 普通列表不含重要日子物化的年度提醒
  assert.ok(!body.tasks.some((x) => x.source === "important_date"));
  assert.ok(body.tasks.some((x) => x.title === "明天取快递"));
  // 重要日子进卡
  assert.equal(body.board.importantDays.length, 1);
  assert.equal(body.board.importantDays[0]!.label, "妈妈生日");
  assert.equal(body.board.importantDays[0]!.daysUntil, 5);
  assert.equal(body.board.importantDays[0]!.relationship, "母亲");
  // 待定草稿进卡且不进近日要事
  assert.equal(body.board.pending.total, 1);
  assert.equal(body.board.pending.items[0]!.title, "周末请爸妈吃饭");
  assert.ok(!body.board.next7.items.some((x) => x.title === "周末请爸妈吃饭"));
  assert.ok(body.board.slotOrder.includes("mem"));
  assert.ok(body.board.slotOrder.includes("todo"));

  // 4.5) 看板 ETag：同内容带 if-none-match 命中 → 304 空体；ETag 随响应头返回
  const etag = String(res.headers["etag"] ?? "");
  assert.match(etag, /^"[0-9a-f]{40}"$/);
  const notModified = await app.inject({
    method: "GET",
    url: `/schedule/board?sessionId=${encodeURIComponent(ACTOR)}&from=${from}&to=${to}&timezone=${encodeURIComponent(TZ)}`,
    headers: { "if-none-match": etag },
  });
  assert.equal(notModified.statusCode, 304);
  assert.equal(notModified.body, "");

  // 4.6) 记录侧提醒开关接口：关 → 撤销物化任务；开 → 重建
  const listBeforeToggle = await app.inject({ method: "GET", url: "/schedule/important-dates" });
  const idBeforeToggle = (listBeforeToggle.json() as { items: Array<{ id: string }> }).items[0]!.id;
  const toggledOff = await app.inject({
    method: "PATCH",
    url: `/schedule/important-dates/${idBeforeToggle}`,
    payload: { remindEnabled: false },
  });
  assert.equal(toggledOff.statusCode, 200);
  assert.equal(
    tasks.listAllTasks().filter((x) => x.source === "important_date" && x.status !== "cancelled").length,
    0,
  );
  const toggledOn = await app.inject({
    method: "PATCH",
    url: `/schedule/important-dates/${idBeforeToggle}`,
    payload: { remindEnabled: true },
  });
  assert.equal(toggledOn.statusCode, 200);
  assert.equal(
    tasks.listAllTasks().filter((x) => x.source === "important_date" && x.status !== "cancelled").length,
    1,
  );

  // 5) 查询重要日子接口返回同一条
  const list = await app.inject({ method: "GET", url: "/schedule/important-dates" });
  assert.equal(list.statusCode, 200);
  const listBody = list.json() as { items: Array<{ id: string; name: string; date: string }>; upcoming: Array<{ name: string }> };
  assert.equal(listBody.items.length, 1);
  assert.equal(listBody.items[0]!.name, "妈妈");
  assert.equal(listBody.upcoming.length, 1);

  // 6) 删除重要日子 → 年度提醒级联撤销
  const del = await app.inject({ method: "DELETE", url: `/schedule/important-dates/${listBody.items[0]!.id}` });
  assert.equal(del.statusCode, 200);
  assert.equal(
    tasks.listAllTasks().filter((x) => x.source === "important_date" && x.status !== "cancelled").length,
    0,
  );
  const del2 = await app.inject({ method: "DELETE", url: `/schedule/important-dates/${listBody.items[0]!.id}` });
  assert.equal(del2.statusCode, 404);

  // 7) 非法日期 → 400
  const bad = await app.inject({
    method: "POST",
    url: "/schedule/important-dates",
    payload: { name: "坏数据", date: "2-30" },
  });
  assert.equal(bad.statusCode, 400);
});

test("ImportantDateScanService：账本按 (created_at,id) 水位线增量扫 + 事实补扫 + 真实 sourceRef", async () => {
  // 真实账号形态（不是 test/probe/fixture 前缀，否则扫描器按测试身份过滤）
  const SCAN_ACTOR = "2378709729@qq.com";
  const store = makeStore();
  const tasks = new ScheduleTaskService({ persistPath: tmpScheduleFile() });
  const now = () => new Date("2027-12-20T02:00:00Z");
  const svc = new ImportantDateService({ store, scheduleTaskService: tasks, now, timezone: TZ });

  interface Row {
    id: string;
    claim: string;
    createdAt: string;
  }
  let rows: Row[] = [
    { id: "l1", claim: "记一下，我妈的生日是每年5月20号，到时候别忘了提醒我", createdAt: "2026-09-29T15:56:00.000Z" },
    { id: "l2", claim: "今天天气不错", createdAt: "2026-09-30T01:00:00.000Z" },
    { id: "l3", claim: "【助手】你妈妈的生日是5月20号", createdAt: "2026-09-30T02:00:00.000Z" },
  ];
  const cursorCalls: Array<string | null> = [];
  const ledger = {
    listActorIds: () => [SCAN_ACTOR, ""],
    listSinceCursor(actorId: string, after: { createdAt: string | null; id: string | null }, limit = 500) {
      if (actorId !== SCAN_ACTOR) return [];
      cursorCalls.push(after.id ?? null);
      return rows
        .filter(
          (r) =>
            !after.createdAt ||
            r.createdAt > after.createdAt ||
            (r.createdAt === after.createdAt && r.id > (after.id ?? "")),
        )
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
        .slice(0, limit);
    },
  };
  const factStore = {
    getActiveFacts: (actorId: string) =>
      actorId === SCAN_ACTOR ? [{ id: "f1", field: "备注", value: "老婆生日是7月12号" }] : [],
    getTailFacts: () => [],
  };
  const scanner = new ImportantDateScanService({
    importantDateService: svc,
    ledger,
    factStore,
    log: () => {},
  });

  // 第一轮：扫账本 l1..l3（l2 无关键词、l3 是助手转述都跳过）+ 事实 f1
  const first = await scanner.scanAll();
  assert.equal(first.actors, 1);
  assert.equal(first.written, 2);
  const mom = svc.list(SCAN_ACTOR).find((r) => r.name === "妈妈")!;
  assert.equal(mom.source, "scan");
  assert.equal(mom.sourceRef, "ledger:l1", "溯源保留真实账本 id，不再写 nightly_scan");
  const wife = svc.list(SCAN_ACTOR).find((r) => r.name === "老婆")!;
  assert.equal(wife.sourceRef, "fact:f1");
  // 水位线推进到最后一条（即便它没命中关键词/被跳过），下轮不再重扫老记录
  const wm = svc.getScanWatermark(SCAN_ACTOR)!;
  assert.equal(wm.ledgerCreatedAt, "2026-09-30T02:00:00.000Z");
  assert.equal(wm.ledgerId, "l3");
  assert.equal(cursorCalls[0], null);
  assert.equal(cursorCalls.length, 1, "首批不足 batchSize，一次读完不再多取");
  // 扫描写入同时物化了年度提醒
  assert.equal(tasks.listAllTasks().filter((t) => t.source === "important_date").length, 2);

  // 第二轮：无新增 → 不重扫（从水位线之后取，0 条）；事实重复扫幂等不新增
  const callsBefore = cursorCalls.length;
  const second = await scanner.scanAll();
  assert.equal(second.written, 0);
  assert.equal(cursorCalls[callsBefore], "l3");
  assert.equal(svc.list(SCAN_ACTOR).length, 2);

  // 第三轮：新增一条带纪念日的账本记录 → 只增量扫到新增这条
  rows = [
    ...rows,
    { id: "l4", claim: "我们的结婚纪念日是10月1日", createdAt: "2026-10-01T03:00:00.000Z" },
  ];
  const third = await scanner.scanAll();
  assert.equal(third.written, 1);
  const wed = svc.list(SCAN_ACTOR).find((r) => r.name === "结婚纪念日")!;
  assert.equal(wed.sourceRef, "ledger:l4");
  assert.equal(wed.date, "10-01");
  assert.equal(svc.getScanWatermark(SCAN_ACTOR)!.ledgerId, "l4");
});