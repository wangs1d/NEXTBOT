/**
 * 票务/预约短信 → 日程（sms-schedule-extractor）：
 *   火车票（购票/改签/退票同订单号串联）、航班、酒店、预约的规则抽取，
 *   以及「缺日期/缺时刻/营销短信」宁可漏也不误建。
 *
 * 日期全部用「今天 +N 天」动态生成（与邮件票务测试同口径），避免时间炸弹。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  extractSmsScheduleDrafts,
  resolveSmsDate,
} from "../src/services/sms-schedule-extractor.js";
import { MailScheduleBridge } from "../src/services/mail-schedule-extractor.js";
import { ScheduleTaskService } from "../src/services/schedule-task-service.js";
import type { ProactiveIntent } from "../src/proactivity/proactivity-types.js";

const TRIP_BASE = Date.now() + 20 * 24 * 3600_000;
const cnDate = (offsetDays: number): string => {
  const d = new Date(TRIP_BASE + offsetDays * 24 * 3600_000);
  return `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日`;
};
const isoDay = (offsetDays: number): string =>
  new Date(TRIP_BASE + offsetDays * 24 * 3600_000).toISOString().slice(0, 10);

test("短信火车票：车次/日期/时刻/区间/订单号全部抽出", () => {
  const drafts = extractSmsScheduleDrafts({
    text: `【12306】您已购${cnDate(0)} G101次 北京南站 至 南京南站，09:15开，订单号E987654321，请提前取票。`,
    atMs: Date.now(),
  });
  assert.equal(drafts.length, 1);
  const d = drafts[0]!;
  assert.equal(d.source, "sms");
  assert.equal(d.intent, "create");
  assert.equal(d.matchKey, "rail-12306:E987654321");
  assert.equal(d.title, "【火车票】G101次 北京南站→南京南站");
  assert.equal(d.location, "北京南站");
  assert.equal(d.runAtIso, new Date(Date.parse(`${isoDay(0)}T01:15:00Z`)).toISOString());
});

test("短信火车票：改签/退票与购票共享同一 matchKey", () => {
  const buy = extractSmsScheduleDrafts({
    text: `${cnDate(0)} G101次 北京南站 至 南京南站 09:15开 订单号E987654321`,
  })[0]!;
  const re = extractSmsScheduleDrafts({
    text: `改签成功：${cnDate(1)} G102次 北京南站 至 南京南站 10:30开 订单号E987654321`,
  })[0]!;
  const refund = extractSmsScheduleDrafts({ text: `退票成功，订单号E987654321，票款将原路退回。` })[0]!;
  assert.equal(re.intent, "reschedule");
  assert.equal(re.matchKey, buy.matchKey);
  assert.equal(refund.intent, "cancel");
  assert.equal(refund.matchKey, buy.matchKey);
});

test("短信航班：航班号 + 日期 + 起飞时刻 + 航线", () => {
  const drafts = extractSmsScheduleDrafts({
    text: `【携程】订单号C12345678 航班号MU5101 起飞时间：${cnDate(1)} 08:00 起飞 上海虹桥机场 至 北京首都机场`,
  });
  assert.equal(drafts.length, 1);
  const d = drafts[0]!;
  assert.equal(d.matchKey, "flight-ticket:C12345678");
  assert.equal(d.title, "【航班】MU5101 上海虹桥机场→北京首都机场");
  assert.equal(d.runAtIso, new Date(Date.parse(`${isoDay(1)}T00:00:00Z`)).toISOString());
});

test("短信酒店：缺入住时刻按 14:00 落日程", () => {
  const drafts = extractSmsScheduleDrafts({
    text: `【华住】预订成功：上海全季酒店虹桥店，入住日期：${cnDate(2)}，订单号H88888888`,
  });
  assert.equal(drafts.length, 1);
  const d = drafts[0]!;
  assert.equal(d.matchKey, "hotel-confirm:H88888888");
  assert.ok(d.title.includes("全季酒店"));
  assert.equal(d.runAtIso, new Date(Date.parse(`${isoDay(2)}T06:00:00Z`)).toISOString());
});

test("短信预约：日期 + 时刻 + 场所", () => {
  const drafts = extractSmsScheduleDrafts({
    text: `【市第一医院】您预约的体检时间为${cnDate(3)} 09:30，请提前 30 分钟到院。`,
  });
  assert.equal(drafts.length, 1);
  const d = drafts[0]!;
  assert.equal(d.intent, "create");
  assert.equal(d.title, "【预约】市第一医院");
  assert.equal(d.location, "市第一医院");
  assert.equal(d.runAtIso, new Date(Date.parse(`${isoDay(3)}T01:30:00Z`)).toISOString());
});

test("宁漏不误：缺日期/缺时刻/营销短信/验证码不产草案", () => {
  assert.equal(
    extractSmsScheduleDrafts({ text: "【某平台】预约成功，点击链接领取优惠券，退订回T" }).length,
    0,
  );
  assert.equal(extractSmsScheduleDrafts({ text: "您的验证码是 123456，5 分钟内有效。" }).length, 0);
  assert.equal(extractSmsScheduleDrafts({ text: `${cnDate(1)} G101次 北京南站 至 南京南站 订单号E987654321` }).length, 0, "缺开车时刻");
  assert.equal(extractSmsScheduleDrafts({ text: "退票成功，票款将原路退回。" }).length, 0, "无订单号无法可靠取消");
});

test("无年份日期按当前年推断；跨年（明显早于现在）按明年", () => {
  const dec = Date.parse("2026-12-20T00:00:00+08:00");
  const d = resolveSmsDate("1月5日 09:00 开会", dec);
  assert.deepEqual(d, { year: 2027, month: 1, day: 5 });
  const jun = Date.parse("2026-06-01T00:00:00+08:00");
  assert.deepEqual(resolveSmsDate("6月20日 09:00", jun), { year: 2026, month: 6, day: 20 });
});

type Harness = { bridge: MailScheduleBridge; tasks: ScheduleTaskService; intents: ProactiveIntent[] };

async function withBridge(fn: (h: Harness) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "sms-schedule-"));
  const prev = process.env.SCHEDULE_TASKS_FILE;
  process.env.SCHEDULE_TASKS_FILE = join(dir, "schedule-tasks.json");
  const tasks = new ScheduleTaskService();
  const intents: ProactiveIntent[] = [];
  const bridge = new MailScheduleBridge({
    tasks,
    notify: (intent) => intents.push(intent),
    now: () => new Date(),
  });
  try {
    await fn({ bridge, tasks, intents });
  } finally {
    if (prev == null) delete process.env.SCHEDULE_TASKS_FILE;
    else process.env.SCHEDULE_TASKS_FILE = prev;
    await rm(dir, { recursive: true, force: true });
  }
}

test("物化桥：短信草案落成 source=sms 的行程日程，重复同步幂等", async () => {
  await withBridge(async ({ bridge, tasks, intents }) => {
    const drafts = extractSmsScheduleDrafts({
      text: `${cnDate(0)} G101次 北京南站 至 南京南站 09:15开 订单号E987654321`,
    });
    const first = await bridge.syncDrafts("user@example.com", drafts);
    assert.equal(first.created, 1);
    const task = tasks.findTaskBySourceRefId("rail-12306:E987654321");
    assert.ok(task, "日程已建");
    assert.equal(task!.source, "sms");
    assert.equal(task!.category, "itinerary");
    assert.ok(intents.some((i) => i.source === "sms" && i.title.includes("短信")), "汇总提醒标注短信来源");

    const again = await bridge.syncDrafts("user@example.com", drafts);
    assert.equal(again.created, 0, "同一订单同一时刻不重复建");
  });
});
