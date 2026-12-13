// 订阅续费主动提醒（2026-12-13）——传感层信号 → 统一管道提案，从装配文件里抽出的可测模块。
//
// 链路：SubscriptionSensor（事件驱动采集）→ 内核信号 → 本汇报器 → pipeline.submitProposal。
// 与账单/快递汇报（bill-parcel-reporter.ts）同一形态：
//   - tier=must：扣款前要说到位，不排触点、不等合并窗口；
//   - summary 是给评审车道的事实材料（评审模型据此写成一句自然的话，按钮由系统
//     原样保留），directText 是未装配评审车道时的现成文案——正文永远不走 summary；
//   - 两个按钮都背靠真接口：继续订阅（记一次正反馈，这一期不再问）/
//     取消自动续费（订阅台账回写，执行器见 notification-action-executors.ts）。
//   - expiresAt 卡在续费日当天结束：过了那天这条就是过期信息，不能再冒充提醒投出去。
import type { ProactiveProposal } from "../proactivity/pipeline-types.js";
import type { Signal } from "../proactivity/sensors/types.js";
import {
  SUBSCRIPTION_RENEWAL_SIGNAL_KIND,
  leadLabel,
} from "../proactivity/sensors/subscription-sensor.js";
import { periodLabel } from "./subscription-audit-service.js";

export type SubscriptionRenewalReporterDeps = {
  /** 时钟（默认 Date.now）——测试注入 */
  now?: () => number;
  /** 提案出口（生产 = pipeline.submitProposal） */
  submit: (proposal: ProactiveProposal) => void;
  /**
   * 提案没交出去（submit 抛错，如管道未就绪）时的回调——装配层接到传感器的
   * release()，撤回这条的「已提醒」标记，下一次采集重新产出。
   */
  onDropped?: (renewal: SubscriptionRenewalInput) => void;
};

/** 一笔进入提醒窗口的续费（传感器信号 payload 的结构化形状） */
export type SubscriptionRenewalInput = {
  actorId: string;
  subscriptionId: string;
  merchant: string;
  amount: number;
  periodDays: number;
  /** YYYY-MM-DD */
  nextRenewalDate: string;
  daysUntil: number;
};

/** `25` → `¥25`，`25.5` → `¥25.50`：整数不带小数，读起来像标价而不是账本 */
function money(amount: number): string {
  return Number.isInteger(amount) ? `¥${amount}` : `¥${amount.toFixed(2)}`;
}

/** `2027-01-03` → `1月3日` */
function monthDay(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso.trim());
  if (!m) return iso;
  return `${Number(m[2])}月${Number(m[3])}日`;
}

/** 续费日当天 24:00 前一刻（本地）：保质期的右端点；坏值返回 undefined（不设保质期） */
export function renewalDayEnd(nextRenewalDate: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(nextRenewalDate.trim());
  if (!m) return undefined;
  const at = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 23, 59, 59, 999).getTime();
  return Number.isFinite(at) ? at : undefined;
}

/** 把传感器信号翻成续费输入；形状不对（不是续费信号 / 字段缺失）返回 null */
export function renewalOfSignal(signal: Signal): SubscriptionRenewalInput | null {
  const p = signal.payload ?? {};
  if (p.kind !== SUBSCRIPTION_RENEWAL_SIGNAL_KIND) return null;
  const actorId = String(signal.actorId ?? "").trim();
  const subscriptionId = String(p.subscriptionId ?? "").trim();
  const merchant = String(p.merchant ?? "").trim();
  const amount = Number(p.amount);
  const periodDays = Number(p.periodDays);
  const nextRenewalDate = String(p.nextRenewalDate ?? "").trim();
  const daysUntil = Number(p.daysUntil);
  if (
    !actorId || !subscriptionId || !merchant || !nextRenewalDate ||
    !Number.isFinite(amount) || amount <= 0 ||
    !Number.isFinite(periodDays) || periodDays <= 0 ||
    !Number.isInteger(daysUntil) || daysUntil < 0
  ) {
    return null;
  }
  return { actorId, subscriptionId, merchant, amount, periodDays, nextRenewalDate, daysUntil };
}

export function buildSubscriptionRenewalProposal(
  r: SubscriptionRenewalInput,
  now: number,
): ProactiveProposal {
  const lead = leadLabel(r.daysUntil);
  const period = periodLabel(r.periodDays);
  const day = monthDay(r.nextRenewalDate);
  const expiresAt = renewalDayEnd(r.nextRenewalDate);
  const key = `${r.actorId}:${r.subscriptionId}:${r.nextRenewalDate}`;
  const proposal: ProactiveProposal = {
    // 提案 id / 去重键都锚在「哪一期」上：同一期续费只出一条，换说法也绕不过去
    proposalId: `sub_renewal_${key}`,
    actorId: r.actorId,
    kind: "action.subscription_renewal",
    tier: "must",
    // 明天/今天扣款、或单期 ≥¥100：弹窗级；其余常规提醒
    importance: r.daysUntil <= 1 || r.amount >= 100 ? "high" : "medium",
    dedupKey: `subscription_renewal:${key}`,
    title: `${r.merchant} ${lead}自动续费 ${money(r.amount)}`,
    summary:
      `订阅台账：「${r.merchant}」按${period}自动续费，每期 ${money(r.amount)}，` +
      `下次扣款 ${r.nextRenewalDate}（${lead}）。到期会自动扣款，扣款前可以取消。`,
    directText: `${r.merchant} ${lead}（${day}）会自动续费 ${money(r.amount)}/${period}，还要续吗？`,
    evidence: [
      "subscription_renewal",
      `subscription:${r.subscriptionId}`,
      `renewal:${r.nextRenewalDate}`,
      `days:${r.daysUntil}`,
      `amount:${r.amount}`,
      `period_days:${r.periodDays}`,
    ],
    createdAt: now,
    // 证据时间锚在传感器采到的那一刻：重扫不刷新旧事实的年龄
    originAt: now,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    source: "subscription_renewal",
    subject: r.merchant,
    needsUser: true,
    detail: {
      订阅: r.merchant,
      每期: `${money(r.amount)}/${period}`,
      下次扣款: `${r.nextRenewalDate}（${lead}）`,
    },
    notifyOptions: [
      { action: "subscription_keep", label: "继续订阅", ref: r.subscriptionId },
      { action: "subscription_cancel", label: "取消自动续费", ref: r.subscriptionId },
    ],
  };
  return proposal;
}

/**
 * 造一个「内核信号 → 提案」的处理器（装配层 sensorKernel.onSignal 用）。
 * 只认订阅续费信号，其余信号原样放过；返回是否真的提交了提案。
 */
export function createSubscriptionRenewalReporter(
  deps: SubscriptionRenewalReporterDeps,
): (signal: Signal) => boolean {
  const now = deps.now ?? Date.now;
  return (signal) => {
    const renewal = renewalOfSignal(signal);
    if (!renewal) return false;
    try {
      deps.submit(buildSubscriptionRenewalProposal(renewal, now()));
      return true;
    } catch (err) {
      // 提交失败不能抛回内核（会打断同一条信号上的其它订阅者）；撤回「已提醒」，
      // 下一次采集（台账变更 / 下一个提醒时刻）重新提
      console.log(`[SubscriptionRenewal] 提案提交失败（稍后重提）actor=${renewal.actorId}: ${err}`);
      try {
        deps.onDropped?.(renewal);
      } catch {
        /* 回调失败不影响其余信号 */
      }
      return false;
    }
  };
}
