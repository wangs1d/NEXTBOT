/**
 * 快递状态主动推送（2026-12-13）——传感器信号 → 统一管道提案。
 *
 * 链路：ParcelTrackingSensor（事件驱动扫描）→ 内核信号 → 本汇报器 → pipeline.submitProposal。
 * 与订阅续费汇报（subscription-renewal-reporter.ts）同一形态，另外还挂一张卡：
 *   - kind = `action.parcel_status`、tier = must（进 frequency-policy 的 ESSENTIAL_KINDS：
 *     不进批量评审、不排逐点槽位、不与其它消息合并，即时直发）；
 *   - **一个事件只推一次**：dedupKey = `parcel_status:<actorId>:<单号>:<状态>`
 *     （带 actorId——两个账号有同一单号时各推各的，不会被 proposal-store 按裸键去重顶掉）；
 *   - 文案是模板（零 LLM），照设计稿口吻：「顺丰快递到了，已经放进楼下的丰巢快递柜。」
 *     带取件码与免费保管到期提醒；
 *   - 卡片：`ProactiveProposal.card`（手机端 ParcelTrackingCard）；按钮「已取件」「晚点提醒我」
 *     复用现有 parcel_picked 执行器（已扩展为同时标记追踪记录）。
 */
import type { ProactiveProposal, ProposalNotifyOption } from "../proactivity/pipeline-types.js";
import type { Signal } from "../proactivity/sensors/types.js";
import { PARCEL_STATUS_SIGNAL_KIND } from "../proactivity/sensors/parcel-tracking-sensor.js";
import { actorScopedKey } from "../agent/actor-scope.js";
import type { ParcelTrackingRecord } from "./parcel-tracking/parcel-record.js";
import type { ParcelTrackingService } from "./parcel-tracking/parcel-tracking-service.js";
import { buildParcelTrackingCard } from "./parcel-tracking/parcel-card.js";
import { parcelCarrierStyle, PARCEL_STATUS_LABEL, type ParcelStatus } from "./parcel-tracking/parcel-status.js";
import { PARCEL_REMIND_LATER_MS } from "./bill-parcel-reporter.js";

export type ParcelStatusReporterDeps = {
  /** 时钟（默认 Date.now）——测试注入 */
  now?: () => number;
  /** 提案出口（生产 = pipeline.submitProposal） */
  submit: (proposal: ProactiveProposal) => void;
  /** 追踪服务（推送成功后记「这个状态已推过」） */
  tracking: ParcelTrackingService;
  /** 数据源名（fixture 时卡片上标「演示数据」） */
  providerName?: () => string | null;
  /**
   * 提案没能交出去（submit 抛错）时的回调：本状态**不**记已推送，
   * 下一次扫描会重新产出信号（信号指纹去重只在内核窗口内）。
   */
  onDropped?: (input: { actorId: string; trackingNo: string; status: ParcelStatus }) => void;
};

/** 一条状态变化（信号 payload 的结构化形状） */
export type ParcelStatusChangeInput = {
  actorId: string;
  record: ParcelTrackingRecord;
  previousStatus: ParcelStatus;
  /**
   * 调用方**当场**判定的「该状态是否已推送」（扫描器在写盘之后判定）。
   * 缺省 = 汇报器自己看 record.pushedStatuses。
   *
   * 为什么要这个字段：同一轮扫描里，前一个账号推送成功会写回盘，后一个账号
   * 手里的 record 快照仍是旧的（pushedStatuses 里没有它的状态）——只看快照
   * 会把同一状态推两遍。调用方的判定是在最新落盘状态上做出的。
   */
  pushed?: boolean;
};

/** 信号 → 输入；形状不对（不是快递信号 / 字段缺失）返回 null */
export function parcelChangeOfSignal(signal: Signal): ParcelStatusChangeInput | null {
  const p = signal.payload ?? {};
  if (p.kind !== PARCEL_STATUS_SIGNAL_KIND) return null;
  const actorId = String(signal.actorId ?? "").trim();
  const record = p.record as ParcelTrackingRecord | undefined;
  if (!actorId || !record || record.actorId !== actorId) return null;
  if (!record.trackingNo || !record.status) return null;
  return {
    actorId,
    record,
    previousStatus: (String(p.previousStatus ?? "pending") as ParcelStatus),
    ...(typeof p.pushed === "boolean" ? { pushed: p.pushed } : {}),
  };
}

/** 免费保管到期：`12月15日`（本地） */
function monthDay(iso: string | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return null;
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

/** 「还有几小时」：按分钟向上取整到小时；不足一小时说「不到一小时」 */
function hoursLeft(iso: string | undefined, now: number): string | null {
  if (!iso) return null;
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return null;
  const ms = at - now;
  if (ms <= 0) return null;
  const hours = Math.ceil(ms / 3_600_000);
  return hours <= 1 ? "不到一小时了" : `还有 ${hours} 小时`;
}

/**
 * 推送文案（模板，零 LLM）。三个要素：
 *   ① 谁、到了哪一步（照设计稿口吻，不堆物流黑话）；
 *   ② 用户要做什么（取件码 / 柜机名 / 免费保管到期 / 快递员）；
 *   ③ 异常与退回如实说，不粉饰。
 */
export function buildParcelStatusText(input: ParcelStatusChangeInput, now: number): string {
  const { record } = input;
  const carrier = parcelCarrierStyle(record.carrierCode, record.carrierName).short;
  const lockerName = record.locker?.name ?? "";
  const where = record.locker?.address ? `${lockerName}（${record.locker.address}）` : lockerName;
  const free = monthDay(record.locker?.freeUntil);
  const left = hoursLeft(record.locker?.freeUntil, now);
  switch (record.status) {
    case "awaiting_pickup": {
      const head = `${carrier}快递到了，${where ? `已经放进${where}` : "已经到驿站/快递柜"}。`;
      const code = record.pickupCode ? `取件码 ${record.pickupCode}，` : "";
      const due = free ? `免费保管到 ${free}${left ? `（${left}）` : ""}，记得早点去取。` : "记得早点去取。";
      return `${head}${code}${due}`;
    }
    case "out_for_delivery": {
      const courier = record.courier?.name;
      const phone = record.courier?.phone;
      return (
        `${carrier}快递正在派送${courier ? `，快递员${courier}` : ""}${phone ? `（${phone}）` : ""}。` +
        `快到了，留意一下电话。`
      );
    }
    case "delivered":
      return `${carrier}快递已签收。${record.pickupCode ? `取件码 ${record.pickupCode}。` : ""}`;
    case "exception":
      return (
        `${carrier}快递出了点状况：${record.nodes[0]?.text ?? "物流异常"}。` +
        `${record.courier?.phone ? `可以联系快递员 ${record.courier.phone} 问问。` : "可以去物流详情里看看。"}`
      );
    case "returned":
      return `${carrier}快递${record.nodes[0]?.text ?? "已退回"}。如果没收到的，可以找客服核实一下。`;
    case "collected":
      return `${carrier}已经揽收，${record.displayNo} 开始运输了。`;
    case "in_transit": {
      const latest = record.nodes[0]?.text ?? "";
      return `${carrier}快递在路上${latest ? `：${latest}` : ""}。`;
    }
    default:
      return `${carrier}快递 ${record.displayNo} 已登记，${PARCEL_STATUS_LABEL[record.status]}，有进展我会告诉你。`;
  }
}

/** 通知栏两个按钮：待取件「已取件 / 晚点提醒我」；其余「知道了」 */
export function parcelNotifyOptions(
  record: ParcelTrackingRecord,
  ledgerEntryId: string | null,
): ProposalNotifyOption[] {
  const canPick = (record.status === "awaiting_pickup" || record.status === "delivered") && !record.pickedUpAt;
  if (canPick) {
    return [
      // ref 用台账条目 id（旧执行器按它划台账）；追踪记录由执行器扩展后同时按单号标记
      { action: "parcel_picked", label: "已取件", ...(ledgerEntryId ? { ref: ledgerEntryId } : {}) },
      { action: "snooze", label: "晚点提醒我", delayMs: PARCEL_REMIND_LATER_MS },
    ];
  }
  return [{ action: "acknowledge", label: "知道了" }];
}

export function buildParcelStatusProposal(
  input: ParcelStatusChangeInput,
  now: number,
  opts: { provider?: string | null; ledgerEntryId?: string | null } = {},
): ProactiveProposal {
  const { record, actorId } = input;
  const key = actorScopedKey(actorId, record.trackingNo, record.status);
  const text = buildParcelStatusText(input, now);
  const card = buildParcelTrackingCard(
    record,
    {
      ...(opts.provider ? { provider: opts.provider } : {}),
      timeline: false,
    },
  );
  const high =
    record.status === "awaiting_pickup" || record.status === "out_for_delivery" || record.status === "exception";
  return {
    proposalId: `parcel_status_${key}`,
    actorId,
    kind: "action.parcel_status",
    tier: "must",
    importance: high ? "high" : "medium",
    // 一个事件只推一次：键带 actorId（两个账号同一单号也各推各的）
    dedupKey: `parcel_status:${key}`,
    title:
      record.status === "awaiting_pickup"
        ? `${parcelCarrierStyle(record.carrierCode, record.carrierName).name}快递到了`
        : `${parcelCarrierStyle(record.carrierCode, record.carrierName).name} ${PARCEL_STATUS_LABEL[record.status]}`,
    // summary 只给评审/诊断看，永远不会作为用户可见正文（正文只认 directText）
    summary:
      `快递追踪：${record.displayNo}（${parcelCarrierStyle(record.carrierCode, record.carrierName).name}）` +
      ` ${PARCEL_STATUS_LABEL[input.previousStatus]} → ${PARCEL_STATUS_LABEL[record.status]}` +
      (record.pickupCode ? `，取件码 ${record.pickupCode}` : ""),
    directText: text,
    evidence: [
      "parcel_tracking",
      `actor:${actorId}`,
      `tracking:${record.trackingNo}`,
      `status:${record.status}`,
      `from:${input.previousStatus}`,
      ...(record.pickupCode ? [`pickup:${record.pickupCode}`] : []),
    ],
    createdAt: now,
    // 证据时间锚在状态变化那一刻：重扫不刷新旧事实的年龄
    originAt: record.statusChangedAt,
    source: "parcel_tracking",
    subject: `快递 ${record.trackingNo}`,
    needsUser: record.status === "awaiting_pickup",
    detail: {
      承运商: parcelCarrierStyle(record.carrierCode, record.carrierName).name,
      运单号: record.displayNo,
      状态: PARCEL_STATUS_LABEL[record.status],
      ...(record.pickupCode ? { 取件码: record.pickupCode } : {}),
      ...(record.locker?.name ? { 取件点: record.locker.name } : {}),
      ...(record.courier?.phone ? { 快递员: `${record.courier.name ?? ""} ${record.courier.phone}`.trim() } : {}),
    },
    notifyOptions: parcelNotifyOptions(record, opts.ledgerEntryId ?? null),
    // 卡片通道：投递层把它编进 done 帧的 pushedCards（手机端直接渲染成卡）
    card,
  } as ProactiveProposal;
}

/**
 * 造一个「内核信号 → 提案」的处理器（装配层 sensorKernel.onSignal 用）。
 * 只认快递状态信号，其余原样放过；返回是否真的提交了提案。
 */
export function createParcelStatusReporter(
  deps: ParcelStatusReporterDeps,
): (signal: Signal) => boolean {
  const reporter = new ParcelStatusReporter(deps);
  return (signal) => reporter.handleSignal(signal);
}

/**
 * 汇报器：信号桥与「直接汇报一批变化」共用同一个实例。
 *
 * 除了内核信号，装配层还有两处会直接调 `report()`：
 *   - 被动短信/通知里推出来的状态变化（onParcelSignal 之后）；
 *   - 动态页刷新时顺手查出来的变化。
 * 与信号桥走同一套「已推送状态不再开口」判定，不会双推。
 */
export class ParcelStatusReporter {
  private readonly now: () => number;

  constructor(private readonly deps: ParcelStatusReporterDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** 内核信号入口（只认快递状态信号） */
  handleSignal(signal: Signal): boolean {
    const change = parcelChangeOfSignal(signal);
    if (!change) return false;
    return this.report([change]);
  }

  /** 直接汇报一批变化；返回是否至少提交了一条提案 */
  report(changes: ParcelStatusChangeInput[]): boolean {
    const now = this.now();
    const { submit, tracking, providerName, onDropped } = this.deps;
    let submitted = false;
    for (const change of changes) {
      const { actorId, record } = change;
      // 「每个状态只推一次」：这个状态已经推过就不再开口。
      // 两条判据都要看——调用方当场判定的 pushed（最新落盘状态），以及持久化的
      // pushedStatuses：测试或重试若拿一批旧对象再报一次，后一条会兜住。
      const alreadyPushed =
        change.pushed === true || tracking.hasPushed(record, record.status);
      if (alreadyPushed) continue;
      let proposal: ProactiveProposal;
      try {
        proposal = buildParcelStatusProposal(change, now, {
          provider: providerName?.() ?? null,
          ledgerEntryId: record.ledgerEntryId ?? null,
        });
      } catch (err) {
        console.log(`[ParcelStatus] 提案构造失败（跳过）actor=${actorId} no=${record.trackingNo}: ${err}`);
        continue;
      }
      try {
        submit(proposal);
        // 提交成功即记「已推送」：管道随后若因频控/静默没发出去，那是有意的取舍
        // （must 层基本不会被挡）。真正的传输失败由 outbox/推送重试负责。
        tracking.markPushed(actorId, record.trackingNo, record.status, record);
        submitted = true;
      } catch (err) {
        console.log(`[ParcelStatus] 提案提交失败（稍后重提）actor=${actorId} no=${record.trackingNo}: ${err}`);
        try {
          onDropped?.({ actorId, trackingNo: record.trackingNo, status: record.status });
        } catch {
          /* 回调失败不影响其余信号 */
        }
      }
    }
    return submitted;
  }
}
