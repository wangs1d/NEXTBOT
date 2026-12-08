/**
 * 票务/预约短信 → 日程提取（2026-12-08，规则优先、零 LLM）。
 *
 * 主流做法（Meta Muse 等连接器产品）：短信/邮件里的「票务、酒店、预约」不是让
 * 模型去读全文，而是先用确定性规则把关键字段抽成结构化条目，再落成日程/卡片；
 * 抽不出来的才交给判断模型决定要不要说。这里承接短信侧的确定性提取：
 *
 *   - 火车票：车次 + 乘车日期 + 开车时刻（购票 / 改签 / 退票三意图，同订单号串联）；
 *   - 航班：航班号 + 日期 + 起飞时刻；
 *   - 酒店：酒店名 + 入住日期（缺时刻按 14:00 入住）；
 *   - 预约：预约/挂号/就诊/体检/面试/考试 + 日期 + 时刻 + 场所。
 *
 * 宁漏不误：缺日期或缺时刻一律返回空（由上层把这条短信交给情报判断池），
 * 绝不猜一个时间落成错误日程。规则解出的条目复用 MailScheduleBridge.syncDrafts
 * 物化（source=sms），与邮件票务共用同一套幂等键、时间闸与汇总提醒。
 */
import { createHash } from "node:crypto";

import type { MailScheduleDraft } from "./mail-schedule-extractor.js";

export type SmsScheduleInput = {
  /** 发件号码（只用于日志/诊断，不参与匹配） */
  address?: string;
  /** 短信正文 */
  text: string;
  /** 短信到达时刻 ms（无年份日期按它推断年份） */
  atMs?: number;
};

const RE = {
  orderId: /(?:订单号|订单编号|订单ID|票号|取票号|orderNo)[：:\s]*([A-Za-z0-9-]{6,24})/i,
  ymdFull: /(\d{4})\s*[年/-]\s*(\d{1,2})\s*[月/-]\s*(\d{1,2})\s*日?/,
  ymdMonthDay: /(\d{1,2})\s*月\s*(\d{1,2})\s*日/,
  hhmm: /(\d{1,2})[:：](\d{2})/,
  hhDian: /(\d{1,2})\s*点\s*(?:(\d{1,2})\s*分)?/,
  train: /([GDKCTZSPYL]\d{1,5})\s*次/i,
  flight: /\b([A-Z]{2}\d{3,4})\b/,
  route:
    /([\u4e00-\u9fa5A-Za-z]{2,12}?(?:站|机场|航站楼))\s*(?:至|到|—|——|->|→|－)\s*([\u4e00-\u9fa5A-Za-z]{2,12}?(?:站|机场|航站楼))/,
  hotelName: /([\u4e00-\u9fa5A-Za-z0-9]{2,24}(?:酒店|饭店|民宿|宾馆|客栈))/,
  venue:
    /([\u4e00-\u9fa5A-Za-z0-9]{2,24}(?:医院|诊所|门诊部|体检中心|卫生服务中心|学校|校区|考场|考点|政务服务中心|办事大厅|银行|营业厅))/,
  checkInTime: /入住(?:时间|日期)?[^0-9]{0,8}(\d{1,2})[:：](\d{2})/,
};

const pad2 = (n: number): string => String(n).padStart(2, "0");

function normalizeText(text: string): string {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function rawKey(prefix: string, text: string): string {
  const fp = createHash("sha1").update(text).digest("hex").slice(0, 12);
  return `${prefix}:raw:${fp}`;
}

function inferYear(month: number, day: number, nowMs: number): number {
  const now = new Date(nowMs);
  const year = now.getFullYear();
  const candidate = Date.parse(`${year}-${pad2(month)}-${pad2(day)}T00:00:00+08:00`);
  // 无年份的日期若明显早于当前时刻（跨年短信），按明年解释
  if (Number.isFinite(candidate) && candidate < nowMs - 60 * 86_400_000) return year + 1;
  return year;
}

/** 从正文解析日期（优先完整年月日；缺年份按月日 + 当前年推断）。 */
export function resolveSmsDate(
  text: string,
  nowMs: number,
): { year: number; month: number; day: number } | null {
  const full = RE.ymdFull.exec(text);
  if (full) {
    const year = Number(full[1]);
    const month = Number(full[2]);
    const day = Number(full[3]);
    return validYmd(year, month, day) ? { year, month, day } : null;
  }
  const md = RE.ymdMonthDay.exec(text);
  if (!md) return null;
  const month = Number(md[1]);
  const day = Number(md[2]);
  const year = inferYear(month, day, nowMs);
  return validYmd(year, month, day) ? { year, month, day } : null;
}

function validYmd(year: number, month: number, day: number): boolean {
  return (
    Number.isFinite(year) &&
    year >= 2000 &&
    year <= 2100 &&
    month >= 1 &&
    month <= 12 &&
    day >= 1 &&
    day <= 31
  );
}

/** 从正文解析时刻（HH:mm 优先，兼容「8点30分」）。 */
export function resolveSmsTime(text: string): { hour: number; minute: number } | null {
  const hm = RE.hhmm.exec(text);
  if (hm) return validHm(Number(hm[1]), Number(hm[2]));
  const dian = RE.hhDian.exec(text);
  if (dian) return validHm(Number(dian[1]), Number(dian[2] ?? 0));
  return null;
}

function validHm(hour: number, minute: number): { hour: number; minute: number } | null {
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute };
}

function toIso(
  date: { year: number; month: number; day: number },
  time: { hour: number; minute: number },
): string | null {
  // 短信里的时刻都是本地墙钟（中国无夏令时），按 +08:00 解释，与邮件票务同口径
  const iso = `${date.year}-${pad2(date.month)}-${pad2(date.day)}T${pad2(time.hour)}:${pad2(time.minute)}:00+08:00`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function hhmm(time: { hour: number; minute: number }): string {
  return `${pad2(time.hour)}:${pad2(time.minute)}`;
}

function short(text: string, limit = 12): string {
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

/**
 * 从一条短信抽取日程草案。返回空数组 = 不是票务/预约短信，或字段不足（宁漏不误）。
 */
export function extractSmsScheduleDrafts(
  input: SmsScheduleInput,
  opts?: { nowMs?: number },
): MailScheduleDraft[] {
  const text = normalizeText(input.text);
  if (text.length < 6) return [];
  const nowMs = opts?.nowMs ?? input.atMs ?? Date.now();
  const orderId = RE.orderId.exec(text)?.[1] ?? null;

  // ─── ① 退票（取消路径只认订单号：靠它反查原日程，没有就宁可不动）───
  if (/(退票成功|已退票|退票完成)/.test(text)) {
    if (!orderId) return [];
    // 机票与车票的 matchKey 前缀不同：先看是不是机票退票，避免拿错原日程
    const isFlight = /(航班|机票|航空)/.test(text) && !/(车票|火车|高铁|动车|铁路|次)/.test(text);
    return [
      {
        matchKey: `${isFlight ? "flight-ticket" : "rail-12306"}:${orderId}`,
        intent: "cancel",
        ruleId: "sms-refund",
        title: isFlight ? "【航班】已退票" : "【火车票】已退票",
        shortTitle: "已退票",
        runAtIso: new Date(0).toISOString(),
        reminderMessage: "票已退",
        source: "sms",
      },
    ];
  }

  // ─── ② 火车票（最高置信：车次 + 日期 + 开车时刻）───
  const train = RE.train.exec(text)?.[1];
  if (train) {
    const date = resolveSmsDate(text, nowMs);
    const time = resolveSmsTime(text);
    if (!date || !time) return [];
    const runAtIso = toIso(date, time);
    if (!runAtIso) return [];
    const route = RE.route.exec(text);
    const routeText = route ? `${route[1]}→${route[2]}` : "";
    const reschedule = /改签/.test(text);
    return [
      {
        matchKey: orderId ? `rail-12306:${orderId}` : rawKey("rail-12306", text),
        intent: reschedule ? "reschedule" : "create",
        ruleId: reschedule ? "sms-rail-reschedule" : "sms-rail",
        title: `【火车票】${train.toUpperCase()}次${routeText ? ` ${routeText}` : ""}`,
        shortTitle: short(`${train.toUpperCase()}次`),
        runAtIso,
        location: route?.[1],
        reminderMessage: `火车 ${train.toUpperCase()}次${routeText ? ` ${routeText}` : ""} 将于 ${hhmm(time)} 开`,
        source: "sms",
      },
    ];
  }

  // ─── ③ 航班（航班号 + 日期 + 起飞时刻）───
  const flight = RE.flight.exec(text)?.[1];
  const flightish = /(航班|机票|登机|值机|起飞|航空|航站楼|机场)/.test(text);
  if (flight && flightish) {
    const date = resolveSmsDate(text, nowMs);
    const time = resolveSmsTime(text);
    if (!date || !time) return [];
    const runAtIso = toIso(date, time);
    if (!runAtIso) return [];
    const route = RE.route.exec(text);
    const routeText = route ? `${route[1]}→${route[2]}` : "";
    return [
      {
        matchKey: orderId ? `flight-ticket:${orderId}` : rawKey("flight-ticket", text),
        intent: "create",
        ruleId: "sms-flight",
        title: `【航班】${flight}${routeText ? ` ${routeText}` : ""}`,
        shortTitle: short(flight),
        runAtIso,
        location: route?.[1],
        reminderMessage: `航班 ${flight} ${routeText} 计划 ${hhmm(time)} 起飞，建议提前 2 小时到机场`,
        source: "sms",
      },
    ];
  }

  // ─── ④ 酒店（酒店名 + 入住日期；缺时刻按 14:00 入住）───
  // 只认「入住/确认号/预订成功」这类确认语境：单纯带日期的酒店促销不建日程。
  if (/(酒店|民宿|宾馆|客栈)/.test(text) && /(入住|确认号|预订成功|订单确认)/.test(text)) {
    const date = resolveSmsDate(text, nowMs);
    if (!date) return [];
    const explicit = RE.checkInTime.exec(text);
    const time = explicit
      ? validHm(Number(explicit[1]), Number(explicit[2]))
      : { hour: 14, minute: 0 };
    if (!time) return [];
    const runAtIso = toIso(date, time);
    if (!runAtIso) return [];
    const hotel = RE.hotelName.exec(text)?.[1];
    return [
      {
        matchKey: orderId ? `hotel-confirm:${orderId}` : rawKey("hotel-confirm", text),
        intent: "create",
        ruleId: "sms-hotel",
        title: `【酒店】入住${hotel ? ` · ${hotel}` : ""}`,
        shortTitle: short(hotel ? `${hotel.slice(0, 10)}入住` : "酒店入住"),
        runAtIso,
        location: hotel,
        reminderMessage: `今天可办理酒店入住${hotel ? `：${hotel}` : ""}（一般 14:00 后）`,
        source: "sms",
      },
    ];
  }

  // ─── ⑤ 预约（日期 + 时刻双全才落日程，避免营销「预约成功」误建）───
  if (/(预约|挂号|就诊|复诊|体检|面试|笔试|考试|接种|取号)/.test(text)) {
    const date = resolveSmsDate(text, nowMs);
    const time = resolveSmsTime(text);
    if (!date || !time) return [];
    const runAtIso = toIso(date, time);
    if (!runAtIso) return [];
    const venue = RE.venue.exec(text)?.[1];
    const subject = venue ?? "预约事项";
    return [
      {
        matchKey: orderId ? `appointment:${orderId}` : rawKey("appointment", text),
        intent: "create",
        ruleId: "sms-appointment",
        title: `【预约】${subject}`,
        shortTitle: short(subject),
        runAtIso,
        location: venue,
        reminderMessage: `${subject} 预约 ${hhmm(time)}，记得提前出发`,
        source: "sms",
      },
    ];
  }

  return [];
}
