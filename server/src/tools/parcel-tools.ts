/**
 * parcel.track / parcel.list —— 快递追踪的对话入口（2026-12-13）。
 *
 * 与 bill_parcel.list 的分工：
 *   - bill_parcel.list 查的是「被动识别下来的台账」（短信/邮件里出现过什么）；
 *   - parcel.track 是「用户在聊天里贴了个单号，让我盯着」——登记 + 立刻查一次；
 *   - parcel.list 是「我在盯的快递现在到哪儿了」。
 *
 * 卡片：两者都返回 `cardType=parcel_tracking` 的卡（手机端 ParcelTrackingCard），
 * 形状与主动推送卡、动态页 `parcels.tracked[]` 同源（ParcelTrackedView），
 * 卡片构建只在这一个文件里写一次。
 */
import type { ChatCompletionTool } from "openai/resources/chat/completions";

import { resolveActorId } from "../agent/actor-id.js";
import type { ToolHandler, ToolRegistry } from "./tool-registry.js";
import type { ParcelTrackingService } from "../services/parcel-tracking/parcel-tracking-service.js";
import type { ParcelTrackingRecord } from "../services/parcel-tracking/parcel-record.js";
import type { ParcelTrackingStore } from "../services/parcel-tracking/parcel-tracking-store.js";
import { PARCEL_STATUS_LABEL, parcelCarrierStyle } from "../services/parcel-tracking/parcel-status.js";
import {
  buildParcelTrackingCard,
  buildParcelTrackingCards,
} from "../services/parcel-tracking/parcel-card.js";

export type ParcelToolsDeps = {
  tracking: ParcelTrackingService;
  /** 台账（「已取件」时一并划掉台账条目；可选） */
  ledger?: { resolve(id: string, actorId: string, at?: number): unknown } | null;
  /** 数据源名（fixture 时卡片上如实标注「演示数据」） */
  providerName?: () => string | null;
};

function str(v: unknown): string {
  return String(v ?? "").trim();
}

/**
 * 单条查询失败时的人话（工具回执与卡片提示共用）。
 * 原则：如实说「为什么没有轨迹」，并告诉用户下一步能做什么，绝不编造物流。
 */
export function parcelQueryErrorText(error: string | undefined, message?: string): string {
  switch (error) {
    case "need_phone":
      return "这家快递（顺丰/中通）必须提供收件人或寄件人手机号后四位才能查轨迹，请把后四位告诉我。";
    case "no_track":
      return "快递公司那边暂时还没有轨迹（可能还没揽收），过一会儿我再查。";
    case "rate_limited":
      return "快递接口这会儿查询次数有点多，过一阵再查。";
    case "balance_exhausted":
      return "快递查询服务余额不足，已经暂停自动查询（请联系管理员充值）。";
    case "not_configured":
      return "还没有配置快递查询服务（缺快递100 的 customer / key），现在只能靠短信/邮件里出现的单号手动记着。";
    case "not_found":
      return "这个单号在快递公司那边还没有记录，确认一下单号有没有输错。";
    case "network":
      return `查询快递时网络出错（${message || "未知错误"}），稍后再试。`;
    case "invalid_tracking_no":
      return message || "这不像一个快递单号。";
    case "disabled":
      return "快递追踪功能当前是关闭的。";
    default:
      return message || "没查到轨迹。";
  }
}

/** 「已取件」时一并把台账里同单号的条目划掉（通知按钮那条链路的补充） */
function resolveLedgerEntries(
  deps: ParcelToolsDeps,
  actorId: string,
  trackingNo: string,
): void {
  if (!deps.ledger) return;
  try {
    // 台账只用到「列快递 + 标记已处理」这两个读/写口，结构按最小面取
    const ledger = deps.ledger as {
      list?: (q: { category?: string; actorId?: string; limit?: number }) => Array<{ id: string; trackingNo?: string | null; resolvedAt?: number | null }>;
    };
    const list = ledger.list?.({ category: "parcel", actorId, limit: 50 }) ?? [];
    const no = trackingNo.toUpperCase();
    for (const e of list) {
      if (e.trackingNo && e.trackingNo.toUpperCase() === no && !e.resolvedAt) {
        deps.ledger.resolve(e.id, actorId);
      }
    }
  } catch {
    /* 台账回写失败不影响追踪 */
  }
}

export function createParcelTrackHandler(deps: ParcelToolsDeps): ToolHandler {
  return async (input, context) => {
    const actorId = resolveActorId(context);
    const raw = str(input.trackingNo ?? input.tracking_no ?? input.num);
    if (!raw) {
      return { ok: false, error: "缺少单号", hint: "请把快递单号告诉我（或截图/短信里的单号）" };
    }
    const phoneTail = str(input.phoneTail ?? input.phone_tail ?? "");
    const carrier = str(input.carrier ?? input.com ?? "");
    const outcome = await deps.tracking.track(actorId, {
      trackingNo: raw,
      ...(carrier ? { com: carrier } : {}),
      ...(phoneTail ? { phoneTail } : {}),
      source: "chat",
    });
    if (!outcome.ok || !outcome.record) {
      return {
        ok: false,
        tracked: false,
        error: parcelQueryErrorText(outcome.error, outcome.message),
        errorCode: outcome.error,
        hint:
          outcome.error === "need_phone"
            ? "拿到手机号后四位后再调用 parcel.track，带上 phoneTail"
            : "如实告诉用户现在没有轨迹，不要编造物流进度",
      };
    }
    const record = outcome.record;
    return {
      ok: true,
      tracked: true,
      created: outcome.created === true,
      summary:
        `${record.carrierName ?? "快递"} ${record.displayNo}：${PARCEL_STATUS_LABEL[record.status]}` +
        (record.pickupCode ? `，取件码 ${record.pickupCode}` : "") +
        (record.locker?.name ? `，在${record.locker.name}` : ""),
      parcel: deps.tracking.toView(record),
      // 轨迹暂无（刚登记还没揽收）时如实说明，别让模型把 pending 说成「在路上」
      ...(outcome.error === "no_track" ? { note: "暂时没有轨迹，已登记，有物流进展我会来通知你" } : {}),
      card: buildParcelTrackingCard(record, {
        ...(deps.providerName?.() ? { provider: deps.providerName()! } : {}),
      }),
      hint:
        "如实转述状态；有取件码时把取件码说清楚。不要说快递公司没告诉我们的进度。" +
        (record.status === "awaiting_pickup" ? "可以提醒用户尽快去取（柜机/驿站有免费保管期）。" : ""),
    };
  };
}

export function createParcelListHandler(deps: ParcelToolsDeps): ToolHandler {
  return async (input, context) => {
    const actorId = resolveActorId(context);
    const includeDone = input.includeDone === true || input.include_done === true;
    const all = deps.tracking.list(actorId);
    const active = all.filter((r) => !r.pickedUpAt && r.status !== "delivered" && r.status !== "returned");
    const records: ParcelTrackingRecord[] = includeDone ? all : active;
    if (records.length === 0) {
      return {
        ok: true,
        tracked: false,
        hasParcels: false,
        summary: all.length === 0 ? "还没有在盯的快递" : "在盯的快递都已经签收/取件了",
        hint: "如实告知没有在途快递；用户给了新单号时调用 parcel.track 登记",
      };
    }
    const view = records.map((r) => deps.tracking.toView(r, { timeline: 3 }));
    return {
      ok: true,
      tracked: true,
      hasParcels: true,
      count: view.length,
      parcels: view,
      summary:
        `在盯 ${view.length} 个快递：` +
        view
          .slice(0, 4)
          .map((v) => `${parcelCarrierStyle(v.carrierCode, v.carrierName).name} ${v.displayNo}（${v.statusLabel}）`)
          .join("；"),
      cards: buildParcelTrackingCards(records, {
        ...(deps.providerName?.() ? { provider: deps.providerName()! } : {}),
      }),
      hint: "按状态紧迫度说（待取件 > 派送中 > 运输中），不要罗列全部节点",
    };
  };
}

/** 「已取件」（对话里说「我取到了」时也可以走这个，与通知按钮同源） */
export function createParcelPickedHandler(deps: ParcelToolsDeps): ToolHandler {
  return async (input, context) => {
    const actorId = resolveActorId(context);
    const raw = str(input.trackingNo ?? input.tracking_no);
    if (!raw) return { ok: false, error: "缺少单号" };
    const record = deps.tracking.markPickedUp(actorId, raw);
    if (!record) return { ok: false, error: "没有在盯这个单号" };
    resolveLedgerEntries(deps, actorId, record.trackingNo);
    return { ok: true, summary: `好，${record.displayNo} 标成已取件，不再提醒`, parcel: deps.tracking.toView(record) };
  };
}

export function registerParcelTools(registry: ToolRegistry, deps: ParcelToolsDeps): void {
  registry.register("parcel.track", createParcelTrackHandler(deps));
  registry.register("parcel.list", createParcelListHandler(deps));
  registry.register("parcel.picked", createParcelPickedHandler(deps));
}

/** 台账解码辅助（测试注入假台账时用得上） */
export type ParcelToolsLedger = Pick<ParcelTrackingStore, "load">;// ─── LLM 可见的工具定义 ────────────────────────────────────────────────

export const PARCEL_TRACK_CHAT_TOOL: ChatCompletionTool = {
  type: "function",
  function: {
    name: "parcel.track",
    description:
      "登记一个快递单号并立刻查一次物流，之后后台会持续盯着，状态变了（派送中/已入柜/签收/异常）我会主动告诉你。" +
      "用户说「帮我盯着这个快递」「查一下这个单号到哪了」「SF1234567890」时调用。" +
      "如果查不到是因为快递公司要求手机号后四位（顺丰/中通），带上电话后四位再调一次。" +
      "不要编造物流进度：没有轨迹就如实说没有。",
    parameters: {
      type: "object",
      properties: {
        trackingNo: { type: "string", description: "快递单号（字母数字，可带空格）" },
        carrier: { type: "string", description: "可选：快递公司（顺丰/中通/圆通…或代号）；不知道就不传，走智能识别" },
        phoneTail: { type: "string", description: "可选：收/寄件人手机号后四位（顺丰/中通必须）" },
      },
      required: ["trackingNo"],
      additionalProperties: false,
    },
  },
};

export const PARCEL_LIST_CHAT_TOOL: ChatCompletionTool = {
  type: "function",
  function: {
    name: "parcel.list",
    description:
      "查看当前正在盯的快递（单号、承运商、当前状态、取件码、柜机、快递员、最新物流）。" +
      "用户问「我的快递到哪了」「有几个快递还没到」「取件码是多少」时调用。" +
      "默认只列在途/待取的；includeDone=true 时连已签收的一起列。",
    parameters: {
      type: "object",
      properties: {
        includeDone: { type: "boolean", description: "可选：连已签收/已取件的一起列（缺省 false）" },
      },
      additionalProperties: false,
    },
  },
};

export const PARCEL_PICKED_CHAT_TOOL: ChatCompletionTool = {
  type: "function",
  function: {
    name: "parcel.picked",
    description: "用户说「我取到了」「已经拿走了」时调用：把该快递标成已取件，不再提醒。",
    parameters: {
      type: "object",
      properties: {
        trackingNo: { type: "string", description: "快递单号" },
      },
      required: ["trackingNo"],
      additionalProperties: false,
    },
  },
};

/** 供 LLM 侧汇总的内置工具定义。 */
export const PARCEL_CHAT_TOOLS: ChatCompletionTool[] = [
  PARCEL_TRACK_CHAT_TOOL,
  PARCEL_LIST_CHAT_TOOL,
  PARCEL_PICKED_CHAT_TOOL,
];

/** 工具元数据（供 tool-search 索引用）。 */
export const PARCEL_TOOL_METADATA = [
  {
    name: "parcel.track",
    displayName: "盯快递",
    description: "登记单号并持续盯物流，状态变化主动通知（派送中/入柜/签收/异常）",
    tags: ["快递", "物流", "单号", "盯快递", "tracking", "parcel", "delivery"],
  },
  {
    name: "parcel.list",
    displayName: "我的快递",
    description: "查看正在盯的快递状态、取件码、柜机与快递员",
    tags: ["快递", "取件码", "物流", "到哪了", "parcel", "tracking"],
  },
  {
    name: "parcel.picked",
    displayName: "已取件",
    description: "把快递标成已取件，不再提醒",
    tags: ["取件", "取了", "已取件", "parcel", "picked"],
  },
];
