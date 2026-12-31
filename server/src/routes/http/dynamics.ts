// 「动态」tab 聚合路由（手机端统一入口页数据源）
//
// GET /api/dynamics?userId=&sessionId=&days=30&limit=8
//
// 一次请求聚合 Agent 主动性产出，客户端免多次往返：
//   bills   账单汇总 + 本月条目（bill-parcel-ledger；主动记账）
//   monthly 「{月份}小结」月报（PRD §9 钱的月报；客户端顶部账单汇总卡 + 明细页）
//   parcels 快递汇总 + 待取件列表（同台账；快递聚合，待取件排前）
//   mail    邮件流最近要事（跨源采集库 mail 流；7 天窗口，low 信号/验证码不进）
//   sms     短信要事（跨源采集库 sms 流；验证码/广告/寒暄在入口挡掉，
//           账单快递不重复展示——它们已有 bills / parcels 卡）
//   shopping 购物/物流通知（手机通知捕捉派生的 shopping 流；与快递卡按
//           取件码/运单号去重，避免同一件事出现两次）
//
// **提醒不属于这里**（2026-11-30 定调）：提醒/待办的展示面是日程页，动态页只放
// 系统从外部世界观察到的东西（账单、快递、邮件要事）。此前那段 alerts
// （attentionStore.listOpen + activityStore.list + unreadCount）两端都没有消费者，
// 已连同两个 deps 一起删除，别再复活。
//
// 各数据源均为可选注入：缺哪个该区块为空数组/零值，接口恒 ok:true——
// 客户端按区块渲染空态，不做整体失败。days 同时约束账单汇总窗口。
//
// POST /api/dynamics/bills/category 改一条账单的类目（§9「类目可改」）：回写台账
// 并打纠正标记，之后识别器把它当训练样本用（见 bill-parcel-classifier 学习层）。
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";

import { requireActor } from "../../http/request-actor.js";
import { listBillTypes } from "../../services/bill-parcel-classifier.js";
import { looksLikeOtpText } from "../../services/mail-watch-service.js";
import type { BillParcelLedger, BillParcelEntry } from "../../services/bill-parcel-ledger.js";
import { assessSmsUsefulness, isJunkSms, redactOtp } from "../../services/sms-usefulness.js";
import { buildMonthlyBillSummary } from "../../services/monthly-bill-summary.js";
import {
  monthlyCost,
  periodLabel,
} from "../../services/subscription-audit-service.js";
import { parsePaymentCsv } from "../../services/subscription-csv-parser.js";
import {
  recognizeSubscriptionsFromScreenshot,
  SCREENSHOT_MAX_BASE64,
} from "../../services/subscription-screenshot.js";
import type { SubscriptionVisionExtract } from "../../services/subscription-screenshot.js";
import {
  decodeBillFileBytes,
  parseBillStatement,
} from "../../services/finance-bill-file-parser.js";
import type {
  SubscriptionConfirmInput,
  SubscriptionRecord,
  SubscriptionSource,
  SubscriptionStatus,
  SubscriptionUpdateInput,
} from "../../services/subscription-audit-service.js";
import type { SourceStore } from "../../proactivity/source-store.js";
import type { ParcelTrackingService } from "../../services/parcel-tracking/parcel-tracking-service.js";
import type { ParcelTrackingRecord } from "../../services/parcel-tracking/parcel-record.js";
import { parcelCarrierStyle, type ParcelStatus } from "../../services/parcel-tracking/parcel-status.js";
import { extractItemLabelFromSources } from "../../services/parcel-tracking/parcel-item-label.js";
import type { PriceWatch } from "../../services/shopping-compare-service.js";

/**
 * 动态页「快递/物流」的排序权重（越小越靠前，2026-12-13）：
 * 待取件（要你去做事）> 派送中 > 异常 > 退回 > 运输中/揽收 > 待揽收 > 已签收 > 已取件。
 */
const PARCEL_STATUS_RANK: Record<ParcelStatus, number> = {
  awaiting_pickup: 0,
  out_for_delivery: 1,
  exception: 2,
  returned: 3,
  in_transit: 4,
  collected: 4,
  pending: 5,
  delivered: 6,
};

function parcelRank(r: ParcelTrackingRecord): number {
  if (r.pickedUpAt) return 7;
  return PARCEL_STATUS_RANK[r.status] ?? 5;
}

/** 账单明细条数上限：与列表 limit（快递/邮件轮播用的 8 条）解耦，明细页要「整月全部」 */
const BILL_DETAIL_LIMIT = 50;

/** 单次批量导入的条目上限：一次 CSV 解析出的订阅不会更多，防误传大数组 */
const IMPORT_ITEM_LIMIT = 60;

/**
 * 动态页订阅卡用到的订阅台账面（比 MonthlyBillSummaryDeps 里的宽：
 * 卡片和管理页要手动添加 / 批量导入 / 状态更新 / 整批撤销）。
 * 装配层传的是完整 SubscriptionAuditService，天然满足此接口。
 */
export interface DynamicsSubscriptionAudit {
  listSubscriptions(
    actorId: string,
    statuses?: SubscriptionStatus[],
  ): Promise<SubscriptionRecord[]>;
  confirmSubscription(
    actorId: string,
    input: SubscriptionConfirmInput,
  ): Promise<SubscriptionRecord | null>;
  updateSubscription(
    actorId: string,
    input: SubscriptionUpdateInput,
  ): Promise<SubscriptionRecord | null>;
  importSubscriptions(
    actorId: string,
    items: SubscriptionConfirmInput[],
    opts: { source: SubscriptionSource; batchId: string },
  ): Promise<{ batchId: string; records: SubscriptionRecord[]; skipped: number }>;
  removeBatch(actorId: string, batchId: string): Promise<number>;
}

/** `YYYY-MM-DD` → 当日 00:00 本地 ms（与 monthly-bill-summary 同口径；坏值 null） */
function parseDayLocalMs(iso: string | undefined | null): number | null {
  if (!iso) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso.trim());
  if (!m) {
    const t = Date.parse(iso);
    return Number.isFinite(t) ? t : null;
  }
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
}

/** GET 响应里一条订阅的轻量形状（卡面 / 管理页共用） */
function pickSubscription(r: SubscriptionRecord): Record<string, unknown> {
  const nextRenewalAt = parseDayLocalMs(r.nextRenewalDate);
  return {
    id: r.id,
    merchant: r.merchant,
    amount: r.amount,
    periodDays: r.periodDays,
    period: periodLabel(r.periodDays),
    monthlyCost: monthlyCost(r.amount, r.periodDays),
    status: r.status,
    source: r.source ?? "audit",
    batchId: r.batchId ?? null,
    nextRenewalDate: r.nextRenewalDate ?? null,
    nextRenewalAt: nextRenewalAt ?? null,
    lastChargedAt: r.lastChargedAt ?? null,
    lastChargedAtMs: parseDayLocalMs(r.lastChargedAt) ?? null,
    note: r.note ?? null,
    updatedAt: r.updatedAt,
  };
}

/**
 * 组装 GET 的 subscriptions 区块：confirmed 清单（下次扣款近→远）+ 合计 +
 * 最近导入批次（撤销入口）。台账未注入时给空结构，客户端渲染导入引导。
 */
async function buildSubscriptionSection(
  audit: DynamicsSubscriptionAudit,
  actorId: string,
): Promise<Record<string, unknown>> {
  const confirmed = await audit.listSubscriptions(actorId, ["confirmed"]);
  const items = confirmed.map(pickSubscription);  items.sort((a, b) => {
    const an = typeof a.nextRenewalAt === "number" ? a.nextRenewalAt : Number.MAX_SAFE_INTEGER;
    const bn = typeof b.nextRenewalAt === "number" ? b.nextRenewalAt : Number.MAX_SAFE_INTEGER;
    return an - bn;
  });
  const monthlyTotal =
    Math.round(
      confirmed.reduce((sum, r) => sum + monthlyCost(r.amount, r.periodDays), 0) * 100,
    ) / 100;
  const nextRaw = items.find((i) => typeof i.nextRenewalAt === "number");
  const next = nextRaw
    ? {
        merchant: nextRaw.merchant,
        amount: nextRaw.amount,
        at: nextRaw.nextRenewalAt,
        date: nextRaw.nextRenewalDate,
      }
    : null;
  // 最近批次：updatedAt 最新的 batchId（同批记录 updatedAt 几乎相同，max 即代表）。
  let latestBatch: { batchId: string; count: number } | null = null;
  let latestTs = 0;
  for (const r of confirmed) {
    if (!r.batchId) continue;
    const ts = Date.parse(r.updatedAt);
    if (Number.isFinite(ts) && ts >= latestTs) {
      latestTs = ts;
      const count = confirmed.filter((x) => x.batchId === r.batchId).length;
      latestBatch = { batchId: r.batchId, count };
    }
  }
  // 疑似订阅（账本规律检测 / 邮箱收据 / 手机短信后台自动发现出的 candidate）：
  // 确认弹窗的数据源，用户确认后才计入台账。识别证据带上：连续期数 + 来源，
  // 客户端据期数决定默认勾选、据来源换文案（「识别自 1 期规律扣款」说不通）。
  const candidates = (await audit.listSubscriptions(actorId, ["candidate"])).map(
    (r) => ({
      ...pickSubscription(r),
      occurrences: r.evidence?.occurrences ?? 0,
      origin: r.evidence?.origin ?? "ledger",
    }),
  );
  return {
    count: items.length,
    monthlyTotal,
    annualTotal: Math.round(monthlyTotal * 12 * 100) / 100,
    items,
    next,
    latestBatch,
    candidates,
  };
}

export interface DynamicsRouteDeps {
  billParcelLedger?: BillParcelLedger | null;
  /**
   * 快递追踪（2026-12-13）：`parcels.tracked[]` 与「已取件」路由的数据源。
   * 未注入 = tracked 为空、提示未启用（旧装配/单测不受影响）。
   */
  parcelTracking?: ParcelTrackingService | null;
  /**
   * 唤醒快递扫描器（打开动态页时顺手刷新「已超过间隔」的运单）。
   * 生产 = sensorKernel.wake("parcel_tracking")。不注入 = 不刷新，只读已落盘数据。
   */
  wakeParcelTracking?: (() => void) | null;
  /** 跨源采集库（mail 流要事；未注入时 mail 区块为空） */
  sourceStore?: SourceStore | null;
  /** 订阅台账（月报订阅段 + 动态页订阅卡/管理页的数据源；未注入时该区块为空） */
  subscriptionAudit?: DynamicsSubscriptionAudit | null;
  /** 邮箱订阅扫描（绑定邮箱后自动发现；未注入时 scan-mail 返回 503） */
  subscriptionMailScan?: {
    scanActor(
      actorId: string,
      opts?: { force?: boolean },
    ): Promise<{
      ok: boolean;
      scanned: number;
      matched: number;
      imported: number;
      skipped: number;
      skippedRecent?: boolean;
      scannedAt?: string;
      error?: string;
    }>;
  } | null;
  /** 手机本机会员短信直读（绑定手机后扫描订阅扣款短信；未注入时 scan-phone 503） */
  subscriptionDeviceScan?: {
    scanActor(
      actorId: string,
      opts?: { force?: boolean },
    ): Promise<{
      ok: boolean;
      scanned: number;
      matched: number;
      imported: number;
      skipped: number;
      skippedRecent?: boolean;
      scannedAt?: string;
      error?: string;
    }>;
  } | null;
  /**
   * 订阅截图识别用的视觉模型（装配层用 createIngestVisionExtract 造，与数据入口共用）。
   * 未注入 = 没有可用的视觉模型，recognize 返回 503，客户端如实提示。
   */
  subscriptionVisionExtract?: SubscriptionVisionExtract | null;
  /** 降价监控（动态页「价格监控」大卡片；未注入时区块为空） */
  shoppingCompare?: { listWatches(actorId: string): PriceWatch[] } | null;
  /** 想法建议（2026-12-21 起在动态页最顶部卡片槽展示；未注入时 ideas 区块为空） */
  ideas?: {
    list(
      actorId: string,
      limit?: number,
    ): Array<{ id: string; text: string; topic: string; basis?: string; createdAt: number }>;
  } | null;
}

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(raw ?? "", 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

/**
 * 验证码信号兜底过滤（2026-11-14 用户定稿：动态页不允许验证码进入）。
 * 源头（MailWatchService）已整封丢弃验证码，这里再拦两层：
 *   ① 历史落库的验证码信号（salience=medium 的旧 normal 件）在启动清理前仍可能
 *      停留在内存窗口；
 *   ② 任何上游改动都不该让验证码重新出现在动态页。
 * 判据：payload.importance==="otp" 或 标题/正文像验证码。
 */
function isOtpSignal(s: Record<string, unknown>): boolean {
  const payload = (s.payload ?? {}) as Record<string, unknown>;
  if (payload.importance === "otp") return true;
  const title = String(s.delta ?? "").replace(/^新邮件：/, "");
  return looksLikeOtpText(title) || looksLikeOtpText(String(payload.text ?? ""));
}

/** 邮件信号裁剪成动态页要事的轻量形状 */
function pickMailSignal(s: Record<string, unknown>): {
  at: number;
  salience: string;
  title: string;
  text: string;
} {
  const payload = (s.payload ?? {}) as Record<string, unknown>;
  return {
    at: Number(s.at ?? 0),
    salience: String(s.salience ?? "normal"),
    title: String(s.delta ?? "").replace(/^新邮件：/, ""),
    text: String(payload.text ?? "").slice(0, 160),
  };
}

/** 短信要事窗口：只展示最近 7 天，避免首次同步把几个月前的历史全翻出来 */
const SMS_DYNAMICS_WINDOW_MS = 7 * 24 * 60 * 60_000;

/** 邮件要事窗口：与 mail 流 7 天保留期对齐（source-store STREAM_RETENTION_DEFAULTS） */
const MAIL_DYNAMICS_WINDOW_MS = 7 * 24 * 60 * 60_000;

/** 购物/物流通知窗口：订单状态是时效信息，跟全局 3 天保留期同口径 */
const SHOPPING_DYNAMICS_WINDOW_MS = 3 * 24 * 60 * 60_000;

/**
 * 购物/物流通知（2026-12-08）→ 动态页轻量形状。
 * 数据源是手机通知捕捉派生的 shopping 流（proactivity/shopping-signal.ts，
 * 美团/饿了么/快递物流状态）。与快递卡去重：正文带已有取件码/运单号的条目
 * 不再重复展示——那件事已经由 parcels 卡承载。
 */
function pickShoppingSignals(
  signals: Array<Record<string, unknown>>,
  parcelTokens: Set<string>,
  limit: number,
): Array<{ at: number; platform: string; title: string; text: string }> {
  const seen = new Set<string>();
  const out: Array<{ at: number; platform: string; title: string; text: string }> = [];
  for (const s of signals) {
    if (out.length >= limit) break;
    const payload = (s.payload ?? {}) as Record<string, unknown>;
    const platform = String(payload.platform ?? "").trim();
    const title = String(payload.title ?? "").trim() || platform || "购物通知";
    const text = String(payload.text ?? s.delta ?? "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    let duplicate = false;
    for (const token of parcelTokens) {
      if (token && text.includes(token)) {
        duplicate = true;
        break;
      }
    }
    if (duplicate) continue;
    const key = `${title}|${text.slice(0, 60)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ at: Number(s.at ?? 0), platform, title, text: text.slice(0, 160) });
  }
  return out;
}

/**
 * 从跨源库的 sms 流挑出「动态要事」：
 *   - 只认真实短信记录（同步元数据、权限记录不算），排除已发送；
 *   - 垃圾短信（验证码/广告营销/无内容寒暄）直接挡掉，不进动态页；
 *   - 账单/快递已有专属卡片，这里不重复展示；
 *   - 复合内容里的验证码数字脱敏后再展示。
 */
function pickSmsSignals(
  signals: Array<Record<string, unknown>>,
  limit: number,
): Array<{ at: number; title: string; text: string }> {
  const seen = new Set<string>();
  const out: Array<{ at: number; title: string; text: string }> = [];
  for (const s of signals) {
    if (out.length >= limit) break;
    const payload = (s.payload ?? {}) as Record<string, unknown>;
    if (payload.recordType !== "record") continue;
    // 短信记录里的 TYPE=2（sent）是用户自己发的，不算要事
    if (/^(2|sent|outbox|out)$/i.test(String(payload.direction ?? ""))) continue;
    const body = String(payload.body ?? "").replace(/\s+/g, " ").trim();
    if (!body || isJunkSms(body)) continue;
    // 账单/快递已由 bills / parcels 卡承载，避免同一件事出现两次
    const verdict = assessSmsUsefulness(body);
    if (verdict.reason === "bill_parcel") continue;
    const text = redactOtp(body).slice(0, 160);
    const address = String(payload.address ?? "").trim();
    const key = `${address}|${text.slice(0, 60)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ at: Number(s.at ?? 0), title: address || "短信", text });
  }
  return out;
}

export function registerDynamicsRoutes(app: FastifyInstance, deps: DynamicsRouteDeps): void {
  app.get("/api/dynamics", async (request, reply) => {
    const query = request.query as {
      userId?: string;
      sessionId?: string;
      days?: string;
      limit?: string;
    };
    // 身份（2026-12-12）：从请求凭据裁决，不再读 query 自报值。
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const days = clampInt(query.days, 30, 1, 90);
    const limit = clampInt(query.limit, 8, 1, 50);
    const now = Date.now();

    // 账单 / 快递（同一台账，summary 内已按窗口聚合）——
    const ledger = deps.billParcelLedger;
    const summary = ledger ? ledger.summary({ actorId, days }) : null;
    let parcelEntries: BillParcelEntry[] = [];
    if (ledger) {
      // 待取件（有取件码且未确认取走）排前；列表整体新→旧。
      // 已取件的条目（resolvedAt，2026-11-23 通知闭环）仍留在列表里作历史，排在后面。
      const parcels = ledger.list({ category: "parcel", actorId, limit: 50 });
      const seen = new Set<string>();
      parcelEntries = [...parcels.filter((e) => e.pickupCode && !e.resolvedAt), ...parcels].filter((e) => {
        if (seen.has(e.id)) return false;
        seen.add(e.id);
        return true;
      }).slice(0, limit);
    }

    // —— 追踪中的运单（2026-12-13）：动态页「快递/物流」页的数据源 ——
    // 只读已落盘的记录（这一跳不现打快递接口：打开页面不该拖慢响应，也不该烧
    // 每日查询额度）。手机端打开本页时另行调 wakeParcelTracking()，由扫描器按
    // 「到期才查」的口径顺手刷新。
    // 排序：待取件 > 派送中 > 异常 > 运输中/揽收 > 待揽收 > 已签收/退回；
    // 已取件的排最后（仍是历史，但不再是「等你去做的事」）。
    const trackedRecords = deps.parcelTracking?.list(actorId) ?? [];
    // 打开动态页 = 一个「人现在在看快递」的事件：唤醒扫描器，让它按「到期才查」
    // 的口径顺手刷新（已经过了间隔的运单当场查一次；没到期的不会多打接口）。
    // 唤醒是异步采集，本次响应不等它——页面先出数据，状态变化到了再经 WS 推送刷新。
    if (trackedRecords.length > 0) {
      try {
        deps.wakeParcelTracking?.();
      } catch {
        /* 唤醒失败不影响读 */
      }
    }
    // 追踪运单的投影（badge + itemLabel）在下面 sms/shopping 信号取齐后再算——
    // itemLabel 的自动提取要用这两条流的原文做原料。

    // —— 提醒 / 足迹 ——（已删：提醒归日程页，动态页不再承载）

    // —— 邮件要事：走持久查询（不是共享内存热窗口），7 天窗口内 low/验证码不进 ——
    // 之前的 byStream 只读 2000 条共享 FIFO：邮件会被高频消息挤出窗口，重启后
    // 只剩启动加载的 3 天——这就是「邮件卡突然不见了」的根因。
    const mailSignals =
      deps.sourceStore?.queryStream("mail", {
        actorId,
        since: now - MAIL_DYNAMICS_WINDOW_MS,
        limit: Math.max(limit * 3, 60),
      }) ?? [];

    // —— 短信要事（2026-12-03）：不只快递/账单，其他有用短信也动态捕捉 ——
    // 走持久化查询（重启后仍可看），垃圾短信在这里挡掉。
    const smsSignals =
      deps.sourceStore?.queryStream("sms", {
        actorId,
        since: now - SMS_DYNAMICS_WINDOW_MS,
        // 多取一些再过滤：垃圾短信占比可能很高，取太少会让有用短信被挤出窗口
        limit: Math.max(limit * 8, 120),
      }) ?? [];
    const smsRecent = pickSmsSignals(smsSignals as Array<Record<string, unknown>>, limit);

    // —— 购物/物流通知（2026-12-08）：手机通知捕捉已派生的 shopping 流 ——
    const shoppingSignals =
      deps.sourceStore?.queryStream("shopping", {
        actorId,
        since: now - SHOPPING_DYNAMICS_WINDOW_MS,
        limit: Math.max(limit * 4, 40),
      }) ?? [];
    const parcelTokens = new Set<string>();
    for (const e of parcelEntries) {
      if (e.pickupCode) parcelTokens.add(e.pickupCode);
      if (e.trackingNo) parcelTokens.add(e.trackingNo);
    }
    const shoppingRecent = pickShoppingSignals(
      shoppingSignals as Array<Record<string, unknown>>,
      parcelTokens,
      limit,
    );

    // —— 追踪中的运单投影（2026-12-31 补 badge + itemLabel）——
    // badge：动态页此前没带承运商色块，客户端回落 textPrimary（暗色主题下是白色）
    // → 白块白字、图标看不见。这里与卡片出口（parcel-card decorate）同一张品牌色表补齐。
    // itemLabel：优先用户/来源留的备注；没有再从关联文本里保守提取商品字样
    // （只认《xxx》/「商品：xxx」/「您购买的xxx」这类明确指称，模板话术一律不冒充）。
    const labelSourceTexts: string[] = [];
    try {
      for (const e of ledger?.list({ actorId, limit: 100 }) ?? []) {
        if (e.trackingNo) labelSourceTexts.push(e.excerpt, e.title);
      }
    } catch {
      /* 台账读失败不影响投影 */
    }
    for (const s of [
      ...(smsSignals as Array<Record<string, unknown>>),
      ...(shoppingSignals as Array<Record<string, unknown>>),
    ]) {
      const payload = (s.payload ?? {}) as Record<string, unknown>;
      const body = String(payload.text ?? payload.body ?? s.delta ?? "").trim();
      if (body) labelSourceTexts.push(body);
    }
    const trackedParcels = trackedRecords
      .slice()
      .sort((a, b) => parcelRank(a) - parcelRank(b) || b.statusChangedAt - a.statusChangedAt)
      .map((r) => {
        const style = parcelCarrierStyle(r.carrierCode, r.carrierName);
        return {
          ...deps.parcelTracking!.toView(r),
          badge: { short: style.short, color: style.color },
          itemLabel: r.itemLabel ?? extractItemLabelFromSources(labelSourceTexts, r.trackingNo),
          pickedUpAt: r.pickedUpAt ? new Date(r.pickedUpAt).toISOString() : null,
        };
      });

    // §9 钱的月报：先算出来，下面 bills.recent 与它**同窗**（同一个月、同一口径）。
    // 台账缺失时给 null 而不是零值——客户端据此退回窗口合计口径，不显示一排 0。
    const monthly = ledger
      ? await buildMonthlyBillSummary(
          { ledger, subscriptionAudit: deps.subscriptionAudit ?? null },
          actorId,
        )
      : null;

    // —— 订阅卡 / 管理页：confirmed 清单 + 合计 + 最近导入批次 ——
    // 每次现算有点浪费，但确认/退订操作随时打在 subscriptions.json 上，
    // 缓存会让「刚退订的还挂着」——台账文件本身极小，这里不做缓存。
    const subscriptions = deps.subscriptionAudit
      ? await buildSubscriptionSection(deps.subscriptionAudit, actorId)
      : {
          count: 0,
          monthlyTotal: 0,
          annualTotal: 0,
          items: [],
          next: null,
          latestBatch: null,
          candidates: [],
        };

    // 账单明细 = 本月（与卡面同一个自然月窗口）全部账单，新→旧，最多 50 条。
    // 此前复用的是 30 天滚动窗里的 summary.recent（20 条混合、再滤 bill 取 8 条），
    // 后果有两个：① 明细页只有个位数，与小结的「N 笔」对不上；② 月中打开会混进
    // 上月末的账单、1 号（切上月完整版）会混进本月 1 号当天的。窗口必须同源。
    // list() 的 until 是开区间，monthly.to 是月末最后一毫秒（闭区间），故 +1。
    const monthBills =
      ledger && monthly
        ? ledger.list({
            category: "bill",
            actorId,
            since: monthly.from,
            until: monthly.to + 1,
            limit: BILL_DETAIL_LIMIT,
          })
        : [];

    const priceWatches = (deps.shoppingCompare?.listWatches(actorId) ?? [])
      .filter((w) => w.enabled)
      .map((w) => ({
        id: w.id,
        query: w.query,
        platform: w.platform,
        targetPrice: w.targetPrice,
        lastPriceCny: w.lastPriceCny,
        lastCheckedAt: w.lastCheckedAt,
        lastNotifiedPrice: w.lastNotifiedPrice,
        createdAt: w.createdAt,
      }));

    let ideas: Array<{ id: string; text: string; topic: string; basis?: string; createdAt: number }> = [];
    try {
      ideas = deps.ideas?.list(actorId, 30) ?? [];
    } catch {
      ideas = [];
    }

    return {
      ok: true,
      generatedAt: Date.now(),
      bills: summary
        ? {
            count: summary.bills.count,
            totalAmount: summary.bills.totalAmount,
            amountCount: summary.bills.amountCount,
            byType: summary.bills.byType,
            largest: summary.bills.largest,
            // 明细与 monthly 同窗（不是 30 天滚动窗）：标题写「X月小结」，
            // 下面列的就必须是 X 月的账单。
            recent: monthBills,
          }
        : { count: 0, totalAmount: 0, amountCount: 0, byType: [], largest: null, recent: [] },
      monthly,
      subscriptions,
      parcels: {
        count: summary?.parcels.count ?? 0,
        awaitingPickup: summary?.parcels.awaitingPickup ?? 0,
        byCarrier: summary?.parcels.byCarrier ?? [],
        latestPickup: summary?.parcels.latestPickup ?? null,
        recent: parcelEntries,
        // 追踪中的运单（2026-12-13）：动态页「快递/物流」页的数据源。
        // 已按 requireActor 裁决的 actorId 过滤（服务层读路径再核对一遍归属）。
        // 没有调过追踪服务的运单不在里面——那是台账 recent 的职责。
        tracked: trackedParcels,
        // 追踪是否可用（未配置数据源时前端如实提示，而不是显示一片空白）
        tracking: {
          enabled: deps.parcelTracking?.enabled === true,
          provider: deps.parcelTracking?.providerName ?? null,
        },
      },      mail: {
        recent: mailSignals
          .filter((s) => (s as Record<string, unknown>).salience !== "low")
          .filter((s) => !isOtpSignal(s as Record<string, unknown>))
          .slice(0, limit)
          .map((s) => pickMailSignal(s as Record<string, unknown>)),
      },
      shopping: {
        count: shoppingRecent.length,
        recent: shoppingRecent,
      },
      sms: {
        count: smsRecent.length,
        recent: smsRecent,
      },
      // 改类目的候选项（与识别规则同源，见 listBillTypes）
      billTypes: listBillTypes(),
      priceWatches: {
        count: priceWatches.length,
        items: priceWatches,
      },
      // 想法建议（新→旧）：动态页把它放在最顶部的卡片槽里（卡面不写「想法」文案）
      ideas: {
        count: ideas.length,
        items: ideas.map((i) => ({
          id: i.id,
          title: i.text,
          text: i.text,
          topic: i.topic,
          createdAt: i.createdAt,
        })),
      },
    };
  });

  /**
   * 改一条账单的类目（§9「类目可改，改动作为分类器的反馈」）。
   *
   * 落点是台账条目本身（bill-parcel-ledger.json 的 billType + correctedBillType
   * 标记）——不新建表、不新建文件；识别器下一次 ingest 就把这条当训练样本读走。
   */
  app.post<{ Body: { userId?: string; sessionId?: string; id?: string; billType?: string } }>(
    "/api/dynamics/bills/category",
    async (request, reply) => {
      const ledger = deps.billParcelLedger;
      if (!ledger) return reply.code(503).send({ ok: false, error: "账单台账未启用" });
      const b = request.body;
      const billType = String(b?.billType ?? "").trim();
      if (!b?.id || !billType) {
        return reply.code(400).send({ ok: false, error: "id / billType 必填" });
      }
      if (billType.length > 24) {
        return reply.code(400).send({ ok: false, error: "billType 过长（≤24 字）" });
      }
      const actorId = requireActor(request, reply, { mode: "device" });
      if (!actorId) return;
      const entry: BillParcelEntry | null = ledger.setBillType(b.id, actorId, billType);
      if (!entry) return reply.code(404).send({ ok: false, error: "账单不存在或不属于该用户" });
      return { ok: true, entry };
    },
  );

  // ─── 账单 CSV 自助导入（2026-12-02「用户自己接入」）────────────────
  // 支付宝/微信导出的账单文件是这条链唯一官方入口（两家都不开放 API）。
  // 注意主流现实（钱迹/随手记同款流程）：两家 App 邮件送达的是**带解压密码的
  // zip 压缩包**，用户要用「微信支付/支付宝」通知里的密码解压出 CSV 再上传——
  // 客户端要在选到 zip 时明确引导，不能只报「格式不认识」。
  // 解析用 parseBillStatement（确定性零 LLM：GBK/BOM/说明头/列名/退款与未完成
  // 交易过滤，见 finance-bill-file-parser），比订阅侧 parsePaymentCsv 多了状态
  // 过滤——已退款行不再被计成支出。
  // 两步走：先 parse-csv 预览，用户确认后 import 落账单台账——月报/合计/类目
  // 全部吃这份数据。台账去重指纹 = 来源|归属|商户|日|金额，同一文件重复导入
  // 不会翻倍。

  /** 单次导入上限：台账本身 500 条封顶，一次灌 600 笔会把旧历史挤掉 */
  const BILL_IMPORT_LIMIT = 300;

  /**
   * 账单请求体上限。默认 Fastify bodyLimit 是 1MB——真账单（一个季度流水）
   * base64 后轻松超线，会以 413「Request body is too large」失败且文案看不懂，
   * 这是「导入总是不行」的第一根因；路由级放宽到 16MB（≈12MB 原始文件）。
   */
  const BILL_CSV_BODY_LIMIT = 16 * 1024 * 1024;

  /** 校验 CSV 导入请求体；不合法返回错误文案（null = 通过） */
  function invalidCsvPayload(b: Record<string, unknown> | undefined): string | null {
    const base64 = String(b?.base64 ?? "").trim();
    if (!base64) return "base64 必填";
    if (base64.length > 8_000_000) return "账单文件过大（≤6MB），请按更短的时间段分段导出";
    return null;
  }

  /** base64 → 字节 → 文本（GBK/BOM 自动探测）→ 解析账单。 */
  function parseBillFromBase64(base64: string) {
    return parseBillStatement(decodeBillFileBytes(Buffer.from(base64, "base64")));
  }

  /** 解析结果 → 客户端预览行（date 转 ms；只列支出，收入/中性行不进账单台账） */
  function billPreviewRows(parsed: ReturnType<typeof parseBillStatement>) {
    return parsed.transactions
      .filter((t) => t.type === "expense")
      .map((t) => ({
        date: Date.parse(t.date),
        merchant: t.merchant ?? t.description ?? "未知商户",
        amount: t.amount,
      }));
  }

  /**
   * 快递「已取件」（2026-12-13）：动态页卡片上的按钮。
   *
   * 与通知栏「已取件」执行器同一套落点：追踪记录标 pickedUpAt（终止扫描、不再提醒），
   * 并顺手把台账里同单号的条目划掉（动态页「待取件」计数随之下降）。
   * 归属由 requireActor 裁决：不属于本人的单号一律 403，不回「找不到」以外的信息。
   */
  app.post<{ Body: Record<string, unknown> }>(
    "/api/dynamics/parcels/picked",
    async (request, reply) => {
      const tracking = deps.parcelTracking;
      if (!tracking) return reply.code(503).send({ ok: false, error: "快递追踪未启用" });
      const actorId = requireActor(request, reply, { mode: "device" });
      if (!actorId) return;
      const b = request.body as Record<string, unknown> | undefined;
      const trackingNo = String(b?.trackingNo ?? b?.tracking_no ?? "").trim();
      if (!trackingNo) return reply.code(400).send({ ok: false, error: "trackingNo 必填" });
      const record = tracking.markPickedUp(actorId, trackingNo);
      if (!record) {
        // 归属不符与不存在返回同一个 403：不泄露「别人有这个单号」
        return reply.code(403).send({ ok: false, error: "这个快递不在你的追踪列表里" });
      }
      // 台账同单号条目一并划掉（失败不影响追踪主结果）
      try {
        const ledger = deps.billParcelLedger;
        const no = record.trackingNo.toUpperCase();
        for (const e of ledger?.list({ category: "parcel", actorId, limit: 50 }) ?? []) {
          if (e.trackingNo && e.trackingNo.toUpperCase() === no && !e.resolvedAt) {
            ledger?.resolve(e.id, actorId);
          }
        }
      } catch {
        /* 台账回写失败忽略 */
      }
      return { ok: true, parcel: tracking.toView(record) };
    },
  );

  /**
   * 录入一个快递单号（2026-12-31）：手机端「快递/物流」页的「添加单号」入口。
   *
   * 与 Agent 的 `parcel.track` 同一落点：先立刻查一次数据源（`tracking.track`），
   * 写进 `data/parcel-tracking/<actorId>.json`——动态页/卡片/推送读的是同一份记录；
   * 再唤醒 `parcel_tracking` 传感器，让后台按状态间隔继续扫描并在变化时主动推送。
   * 查询结果级别的失败（need_phone / no_track / rate_limited）以 200 + ok:false 返回，
   * 单号已登记（need_phone 时待补手机号后四位）；只有缺单号/未启用走 4xx/5xx。
   */
  app.post<{ Body: Record<string, unknown> }>(
    "/api/dynamics/parcels/track",
    async (request, reply) => {
      const tracking = deps.parcelTracking;
      if (!tracking) return reply.code(503).send({ ok: false, error: "快递追踪未启用" });
      const actorId = requireActor(request, reply, { mode: "device" });
      if (!actorId) return;
      const b = request.body as Record<string, unknown> | undefined;
      const trackingNo = String(b?.trackingNo ?? b?.tracking_no ?? b?.num ?? "").trim();
      if (!trackingNo) {
        return reply.code(400).send({ ok: false, error: "invalid_tracking_no", message: "请输入快递单号" });
      }
      const com =
        typeof b?.com === "string" && b.com.trim()
          ? b.com.trim()
          : typeof b?.carrier === "string" && b.carrier.trim()
            ? b.carrier.trim()
            : null;
      const tailRaw = String(b?.phoneTail ?? b?.phone_tail ?? b?.phone ?? "").trim();
      const tailDigits = tailRaw.replace(/\D/g, "");
      const phoneTail = tailDigits ? tailDigits.slice(-4) : null;
      // 商品/备注名（2026-12-31）：卡片「买的是什么」小组件的数据源
      const itemLabel = String(b?.itemLabel ?? b?.label ?? "").trim().slice(0, 30) || null;

      const outcome = await tracking.track(actorId, {
        trackingNo,
        com,
        phoneTail,
        ...(itemLabel ? { itemLabel } : {}),
        source: "manual",
      });
      // 登记后唤醒后台扫描器：把这条运单纳入定时监测（与 Agent parcel.track 同一条链路）
      if (outcome.record) {
        try {
          deps.wakeParcelTracking?.();
        } catch {
          /* 唤醒失败不影响本次查询结果 */
        }
      }
      if (!outcome.ok || !outcome.record) {
        const error = outcome.error ?? "network";
        const status = error === "invalid_tracking_no" ? 400 : 200;
        return reply.code(status).send({
          ok: false,
          error,
          message: outcome.message ?? "快递查询失败",
          ...(error === "need_phone" ? { needsPhoneTail: true } : {}),
          ...(outcome.record ? { parcel: tracking.toView(outcome.record) } : {}),
        });
      }
      return {
        ok: true,
        created: outcome.created === true,
        provider: tracking.providerName,
        parcel: tracking.toView(outcome.record),
      };
    },
  );

  app.post<{ Body: Record<string, unknown> }>(
    "/api/dynamics/bills/parse-csv",
    { bodyLimit: BILL_CSV_BODY_LIMIT },
    async (request, reply) => {
      const ledger = deps.billParcelLedger;
      if (!ledger) return reply.code(503).send({ ok: false, error: "账单台账未启用" });
      const b = request.body as Record<string, unknown> | undefined;
      const invalid = invalidCsvPayload(b);
      if (invalid) return reply.code(400).send({ ok: false, error: invalid });
      const parsed = parseBillFromBase64(String(b?.base64 ?? ""));
      if (parsed.source === "unknown") {
        // 如实回传解析器告警（含「无法识别为支付宝/微信账单导出」），
        // 客户端直接展示——用户能知道自己是不是选错了文件（比如选了 zip）。
        return reply.code(400).send({
          ok: false,
          error: parsed.warnings[0] ?? "无法识别为支付宝/微信账单导出文件",
        });
      }
      const rows = billPreviewRows(parsed);
      return {
        ok: true,
        platform: parsed.source,
        transactionsCount: rows.length,
        // 预览截 200 条：确认弹窗只是让用户知道「读了什么」，不必整月全量下发
        transactions: rows.slice(0, 200),
        skippedCount: parsed.skipped.length,
        warnings: parsed.warnings,
      };
    },
  );

  app.post<{ Body: Record<string, unknown> }>(
    "/api/dynamics/bills/import",
    { bodyLimit: BILL_CSV_BODY_LIMIT },
    async (request, reply) => {
      const ledger = deps.billParcelLedger;
      if (!ledger) return reply.code(503).send({ ok: false, error: "账单台账未启用" });
      const b = request.body as Record<string, unknown> | undefined;
      const invalid = invalidCsvPayload(b);
      if (invalid) return reply.code(400).send({ ok: false, error: invalid });
      // 导入端点服务端重解析（不信任客户端回传的条目列表）：同一解析器、同一结果
      const parsed = parseBillFromBase64(String(b?.base64 ?? ""));
      if (parsed.source === "unknown") {
        return reply.code(400).send({
          ok: false,
          error: parsed.warnings[0] ?? "无法识别为支付宝/微信账单导出文件",
        });
      }
      const rows = billPreviewRows(parsed);
      if (rows.length === 0) {
        return reply.code(400).send({ ok: false, error: "账单里没有可导入的支出交易" });
      }
      if (rows.length > BILL_IMPORT_LIMIT) {
        return reply.code(400).send({
          ok: false,
          error: `一次最多导入 ${BILL_IMPORT_LIMIT} 笔（当前 ${rows.length}），请分段导出账单`,
        });
      }
      const actorId = requireActor(request, reply, { mode: "device" });
      if (!actorId) return;
      const platformLabel =
        parsed.source === "wechat" ? "微信" : parsed.source === "alipay" ? "支付宝" : "账单文件";
      let imported = 0;
      for (const t of rows) {
        // 不带 id/externalId：去重指纹 = 来源|归属|商户|日|金额，重复导入/重新
        // 导出（含同一批旧行）天然幂等
        const added = ledger.add({
          category: "bill",
          source: "csv",
          actorId,
          title: t.merchant,
          amount: t.amount,
          billType: null,
          trackingNo: null,
          pickupCode: null,
          carrier: null,
          occurredAt: t.date,
          excerpt: `${platformLabel}账单导入`,
        });
        imported += added.length;
      }
      return {
        ok: true,
        platform: parsed.source,
        total: rows.length,
        imported,
        skipped: rows.length - imported,
      };
    },
  );

  // ─── 订阅台账（动态页订阅卡 / 订阅管理页）────────────────────────
  // GET    /api/dynamics/subscriptions            管理页轻量取数（不拉整包动态）
  // POST   /api/dynamics/subscriptions            手动添加一条
  // POST   /api/dynamics/subscriptions/update     状态操作（退订/忽略/恢复/改续费日/备注）
  // POST   /api/dynamics/subscriptions/import     批量入库（CSV 解析 / 截图识别的确认结果）
  // POST   /api/dynamics/subscriptions/parse-csv  账单文件 → 规律扣款建议（只解析不落库）
  // POST   /api/dynamics/subscriptions/recognize  截图 → 订阅清单（只识别不落库）
  // POST   /api/dynamics/subscriptions/scan-mail  扫描绑定邮箱自动发现订阅（2026-12-08）
  // POST   /api/dynamics/subscriptions/scan-phone 扫描手机本机会员短信自动发现（2026-12-08）
  // POST   /api/dynamics/subscriptions/batch/undo 整批撤销最近导入

  /** 校验并裁剪一条导入/手动输入；不合法返回 null（批量时跳过该条）。 */
  function parseSubscriptionInput(raw: unknown): SubscriptionConfirmInput | null {
    if (!raw || typeof raw !== "object") return null;
    const r = raw as Record<string, unknown>;
    const merchant = String(r.merchant ?? "").trim();
    const amount = Number(r.amount);
    const periodDays = Math.round(Number(r.periodDays));
    if (!merchant || merchant.length > 48) return null;
    // 订阅费恒为正：负数/0 是脏数据（不 abs 硬救，直接跳过该条）
    if (!Number.isFinite(amount) || amount <= 0) return null;
    if (!Number.isFinite(periodDays) || periodDays < 1 || periodDays > 366) return null;
    const nextRenewalDate = String(r.nextRenewalDate ?? "").trim();
    const lastChargedAt = String(r.lastChargedAt ?? "").trim();
    const note = String(r.note ?? "").trim();
    return {
      merchant,
      amount: Number(amount.toFixed(2)),
      periodDays,
      ...(nextRenewalDate ? { nextRenewalDate } : {}),
      ...(lastChargedAt ? { lastChargedAt } : {}),
      ...(note ? { note: note.slice(0, 120) } : {}),
    };
  }

  const audit = () => deps.subscriptionAudit ?? null;

  app.get("/api/dynamics/subscriptions", async (request, reply) => {
    const query = request.query as { userId?: string; sessionId?: string };
    // 身份（2026-12-12）：从请求凭据裁决，不再读 query 自报值。
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const a = audit();
    if (!a) return { ok: true, subscriptions: { count: 0, monthlyTotal: 0, annualTotal: 0, items: [], next: null, latestBatch: null, candidates: [] } };
    return { ok: true, subscriptions: await buildSubscriptionSection(a, actorId) };
  });

  app.post<{ Body: Record<string, unknown> }>("/api/dynamics/subscriptions", async (request, reply) => {
    const a = audit();
    if (!a) return reply.code(503).send({ ok: false, error: "订阅台账未启用" });
    const b = request.body;
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const input = parseSubscriptionInput(b);
    if (!input) {
      return reply.code(400).send({ ok: false, error: "merchant / amount / periodDays 不合法" });
    }
    const batchId = `manual-${randomUUID()}`;
    const record = await a.confirmSubscription(actorId, { ...input, source: "manual", batchId });
    if (!record) return reply.code(400).send({ ok: false, error: "订阅登记失败" });
    return { ok: true, record: pickSubscription(record), batchId };
  });

  app.post<{ Body: Record<string, unknown> }>(
    "/api/dynamics/subscriptions/update",
    async (request, reply) => {
      const a = audit();
      if (!a) return reply.code(503).send({ ok: false, error: "订阅台账未启用" });
      const b = request.body;
      const subscriptionId = String(b?.subscriptionId ?? "").trim();
      const action = String(b?.action ?? "").trim();
      const legal = new Set([
        "confirm", // 疑似订阅 → 已确认（确认弹窗批量入库走这里）
        "used",
        "cancel",
        "ignore",
        "reactivate",
        "set_renewal",
        "note",
      ]);
      if (!subscriptionId || !legal.has(action)) {
        return reply.code(400).send({ ok: false, error: "subscriptionId / action 不合法" });
      }
      const actorId = requireActor(request, reply, { mode: "device" });
      if (!actorId) return;
      const note = typeof b?.note === "string" ? b.note.trim().slice(0, 120) : undefined;
      const nextRenewalDate =
        typeof b?.nextRenewalDate === "string" ? b.nextRenewalDate.trim() : undefined;
      // confirm：候选按识别现值直接转 confirmed（不带字段覆盖）
      const record =
        action === "confirm"
          ? await a.confirmSubscription(actorId, { subscriptionId })
          : await a.updateSubscription(actorId, {
              subscriptionId,
              action: action as SubscriptionUpdateInput["action"],
              ...(nextRenewalDate ? { nextRenewalDate } : {}),
              ...(note ? { note } : {}),
            });
      if (!record) return reply.code(404).send({ ok: false, error: "订阅不存在" });
      return { ok: true, record: pickSubscription(record) };
    },
  );

  app.post<{ Body: Record<string, unknown> }>(
    "/api/dynamics/subscriptions/parse-csv",
    async (request, reply) => {
      const b = request.body;
      const base64 = String(b?.base64 ?? "").trim();
      if (!base64) return reply.code(400).send({ ok: false, error: "base64 必填" });
      if (base64.length > 8_000_000) {
        return reply.code(400).send({ ok: false, error: "账单文件过大（≤5MB）" });
      }
      // 只做解析与规律检测，不落库——结果交确认弹窗，用户勾选后走 /import
      const parsed = parsePaymentCsv(base64, String(b?.filename ?? ""));
      return {
        ok: true,
        platform: parsed.platform,
        transactionsCount: parsed.transactions.length,
        suggestions: parsed.suggestions,
      };
    },
  );

  app.post<{ Body: Record<string, unknown> }>(
    "/api/dynamics/subscriptions/import",
    async (request, reply) => {
      const a = audit();
      if (!a) return reply.code(503).send({ ok: false, error: "订阅台账未启用" });
      const b = request.body;
      const source =
        b?.source === "email" || b?.source === "screenshot" ? b.source : "csv";
      const rawItems = Array.isArray(b?.items) ? (b.items as unknown[]) : [];
      if (rawItems.length === 0) {
        return reply.code(400).send({ ok: false, error: "items 为空" });
      }
      if (rawItems.length > IMPORT_ITEM_LIMIT) {
        return reply.code(400).send({ ok: false, error: `一次最多导入 ${IMPORT_ITEM_LIMIT} 条` });
      }
      const actorId = requireActor(request, reply, { mode: "device" });
      if (!actorId) return;
      const items = rawItems
        .map(parseSubscriptionInput)
        .filter((x): x is SubscriptionConfirmInput => x != null);
      if (items.length === 0) {
        return reply.code(400).send({ ok: false, error: "没有可导入的合法条目" });
      }
      const result = await a.importSubscriptions(actorId, items, {
        source,
        batchId: `${source}-${randomUUID()}`,
      });
      // skipped = 路由层解析就淘汰的脏条目 + 服务层逐条登记仍失败的（理论上极少）
      return {
        ok: true,
        batchId: result.batchId,
        imported: result.records.length,
        skipped: rawItems.length - items.length + result.skipped,
        records: result.records.map(pickSubscription),
      };
    },
  );

  /**
   * 截图识别（2026-12-13）：用户截一张「自动续费 / 免密支付」页面的图 → 视觉模型抽出
   * 订阅清单 → 客户端确认弹层勾选 → 走 /import 入库（source=screenshot）。
   * 这里只识别不落库：模型可能看错，最后一道确认留给人。
   * 没有可用视觉模型时 503 并带 code，客户端据此说清「读不了图」而不是笼统失败。
   */
  app.post<{ Body: Record<string, unknown> }>(
    "/api/dynamics/subscriptions/recognize",
    async (request, reply) => {
      const vision = deps.subscriptionVisionExtract;
      const b = request.body;
      const base64 = String(b?.base64 ?? "").trim();
      if (!base64) return reply.code(400).send({ ok: false, error: "base64 必填" });
      if (base64.length > SCREENSHOT_MAX_BASE64) {
        return reply.code(400).send({ ok: false, error: "截图过大（≤5MB）" });
      }
      const actorId = requireActor(request, reply, { mode: "device" });
      if (!actorId) return;
      if (!vision) {
        return reply
          .code(503)
          .send({ ok: false, code: "vision_model_unavailable", error: "当前没有可用的视觉模型，读不了截图" });
      }
      let mimeType = String(b?.mimeType ?? "").trim().toLowerCase();
      const filename = String(b?.filename ?? "").toLowerCase();
      if (!mimeType) {
        // 客户端没报类型时按扩展名补；视觉接口需要正确的 data URL 前缀
        mimeType = filename.endsWith(".png")
          ? "image/png"
          : filename.endsWith(".webp")
            ? "image/webp"
            : filename.endsWith(".gif")
              ? "image/gif"
              : "image/jpeg";
      }
      try {
        const { items } = await recognizeSubscriptionsFromScreenshot({
          imageBase64: base64,
          mimeType,
          visionExtract: vision,
          actorId,
        });
        return { ok: true, items, count: items.length };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return reply.code(422).send({ ok: false, error: `截图识别失败：${message}` });
      }
    },
  );

  /**
   * 扫描绑定邮箱自动发现订阅（2026-12-08）。
   *
   * 只读检索最近的订阅/收据类邮件，识别出的订阅写订阅台账、对应的实际扣款写
   * 账单台账（billType=订阅续费）。绑定邮箱时服务端也会自动跑一轮；这个端点
   * 是「空态主动重扫 / 用户想立刻刷新」的入口。
   */
  app.post<{ Body: Record<string, unknown> }>(
    "/api/dynamics/subscriptions/scan-mail",
    async (request, reply) => {
      const scanner = deps.subscriptionMailScan;
      if (!scanner) return reply.code(503).send({ ok: false, error: "邮件订阅扫描未启用" });
      const b = request.body;
      const actorId = requireActor(request, reply, { mode: "device" });
      if (!actorId) return;
      const result = await scanner.scanActor(actorId, { force: true });
      if (!result.ok) {
        return reply.code(400).send({ ok: false, error: result.error ?? "邮箱扫描失败" });
      }
      const a = audit();
      return {
        ok: true,
        scanned: result.scanned,
        matched: result.matched,
        imported: result.imported,
        skipped: result.skipped,
        scannedAt: result.scannedAt ?? null,
        subscriptions: a ? await buildSubscriptionSection(a, actorId) : null,
      };
    },
  );

  /**
   * 扫描手机本机会员短信（2026-12-08）。
   *
   * 绑定手机/授权短信后，直接读短信库近 12 个月的会员/续费/扣款短信，
   * 识别出的订阅写订阅台账、对应实际扣款写「订阅续费」账单。
   * 手机不在线或未授权时返回可读原因，客户端直接展示。
   */
  app.post<{ Body: Record<string, unknown> }>(
    "/api/dynamics/subscriptions/scan-phone",
    async (request, reply) => {
      const scanner = deps.subscriptionDeviceScan;
      if (!scanner) return reply.code(503).send({ ok: false, error: "手机订阅扫描未启用" });
      const b = request.body;
      const actorId = requireActor(request, reply, { mode: "device" });
      if (!actorId) return;
      const result = await scanner.scanActor(actorId, { force: true });
      if (!result.ok) {
        return reply.code(400).send({ ok: false, error: result.error ?? "手机短信扫描失败" });
      }
      const a = audit();
      return {
        ok: true,
        scanned: result.scanned,
        matched: result.matched,
        imported: result.imported,
        skipped: result.skipped,
        scannedAt: result.scannedAt ?? null,
        subscriptions: a ? await buildSubscriptionSection(a, actorId) : null,
      };
    },
  );

  app.post<{ Body: Record<string, unknown> }>(
    "/api/dynamics/subscriptions/batch/undo",
    async (request, reply) => {
      const a = audit();
      if (!a) return reply.code(503).send({ ok: false, error: "订阅台账未启用" });
      const b = request.body;
      const batchId = String(b?.batchId ?? "").trim();
      if (!batchId) return reply.code(400).send({ ok: false, error: "batchId 必填" });
      const actorId = requireActor(request, reply, { mode: "device" });
      if (!actorId) return;
      const removed = await a.removeBatch(actorId, batchId);
      if (removed === 0) return reply.code(404).send({ ok: false, error: "批次不存在或已撤销" });
      return { ok: true, removed };
    },
  );
}
