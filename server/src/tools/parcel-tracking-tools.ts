/**
 * parcel.track —— 快递单号查询 / 登记（2026-12-31）。
 *
 * 用户给出快递单号（运单号）→ Agent 查一次并把这条运单登记进 `ParcelTrackingService`：
 *   1. 立刻查一次数据源（快递100；未配 key 时走 fixture 演示数据源）；
 *   2. 落进 `data/parcel-tracking/<actorId>.json` 后，动态页「快递/物流」页
 *      （`/api/dynamics` → `parcels.tracked[]`）能直接看到同一份记录；
 *   3. 调 `wake()` 唤醒 `parcel_tracking` 传感器——后台按状态间隔继续监测
 *      （派送中 10 分钟 / 待取 30 分钟 / 运输中 60 分钟），状态变化主动推送。
 *      不调 wake 的话内核可能睡在 6 小时兜底上，新登记的单号要等很久才会被扫到。
 *
 * 这张工具只负责「单号 → 轨迹」；平台订单号（淘宝/京东订单）走 shopping.order.track。
 * 工具回执里的 `parcel` 是 `ParcelTrackedView`，同时供 `tool-card-registry` 建
 * `parcel_tracking` 卡片（与主动推送、动态页同一套卡面数据）。
 */
import type { ChatCompletionTool } from "openai/resources/chat/completions";
import { resolveActorId } from "../agent/actor-id.js";
import type { ToolHandler, ToolRegistry } from "./tool-registry.js";
import type { ParcelTrackingService } from "../services/parcel-tracking/parcel-tracking-service.js";

export type ParcelTrackingToolsDeps = {
  tracking: ParcelTrackingService;
  /** 新单号落库 / 查过一次后唤醒后台扫描器（事件驱动扫描的入口） */
  wake?: () => void;
};

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** 单号里常见的空格/短横线先别急着清——service.track 会统一 normalize；这里只取原值 */
function pickTrackingNo(input: Record<string, unknown>): string {
  return (
    str(input.trackingNo) ||
    str(input.tracking_no) ||
    str(input.num) ||
    str(input.orderNo) ||
    str(input.orderId)
  );
}

/** 手机号后四位（顺丰 / 中通必须）；只取数字，多于四位取末四位 */
function pickPhoneTail(input: Record<string, unknown>): string | null {
  const raw = str(input.phoneTail) || str(input.phone_tail) || str(input.phone) || str(input.phoneLast4);
  if (!raw) return null;
  const digits = raw.replace(/\D/g, "");
  if (!digits) return null;
  return digits.slice(-4);
}

export function createParcelTrackHandler(deps: ParcelTrackingToolsDeps): ToolHandler {
  return async (input, context) => {
    // 追踪记录是**账号级**数据（动态页「快递/物流」按账号身份读同一份存储）。
    // 优先用连接权威 actorId：旁聊线程（side:<账号>:<id>）里 sessionId 是线程键、
    // userId 可能缺省，单用 resolveActorId 会把记录写进 side: 桶，
    // 卡片在聊天里看得到，但动态页永远读不到（2026-12-31 用户实测踩到）。
    const actorId = context.actorId?.trim() || resolveActorId(context);
    const trackingNo = pickTrackingNo(input);
    if (!trackingNo) {
      return {
        ok: false,
        error: "invalid_tracking_no",
        message: "缺少快递单号",
        hint: "向用户要快递单号（运单号，如 SF1234567890）；不要猜单号，也不要用取件码/平台订单号代替",
      };
    }
    const com =
      str(input.com) || str(input.carrier) || str(input.carrierCode) || str(input.express) || null;
    const phoneTail = pickPhoneTail(input);
    // 商品/备注名（2026-12-31）：卡片「买的是什么」小组件。用户说了就带上（≤30 字）
    const itemLabel = (str(input.itemLabel) || str(input.label) || "").trim().slice(0, 30) || null;

    const outcome = await deps.tracking.track(actorId, {
      trackingNo,
      com,
      phoneTail,
      ...(itemLabel ? { itemLabel } : {}),
      source: "chat",
    });

    // 登记后唤醒后台扫描器：把这条运单纳入定时扫描（打通常驻监测链路）。
    // 无论本次查询成功与否都要唤醒——失败（need_phone 等）也已落库，
    // 补全手机号后用同一个单号再查即可；未落库的无效单号 wake 也无害。
    if (outcome.record) {
      try {
        deps.wake?.();
      } catch {
        /* 唤醒失败不影响本次查询结果 */
      }
    }

    const record = outcome.record;
    const provider = deps.tracking.providerName;

    // 查到了轨迹但可能只是「暂无轨迹（还没揽收）」：单号已登记，算成功，
    // 只是如实告诉模型还没有节点，由后台继续盯。
    if (!outcome.ok && outcome.error === "no_track") {
      const view = record ? deps.tracking.toView(record, { timeline: 8 }) : null;
      return {
        ok: true,
        hasTrack: false,
        created: outcome.created === true,
        trackingNo: record?.trackingNo ?? trackingNo,
        displayNo: record?.displayNo ?? trackingNo,
        carrierName: record?.carrierName ?? null,
        carrierCode: record?.carrierCode ?? null,
        status: record?.status ?? "pending",
        statusLabel: view?.statusLabel ?? "待揽收",
        latestText: null,
        latestAt: null,
        pickupCode: null,
        timeline: [],
        ...(view ? { parcel: view } : {}),
        ...(provider ? { provider } : {}),
        summary: `${record?.carrierName ?? "快递"} ${record?.displayNo ?? trackingNo}：已登记，暂无物流轨迹（可能还没揽收）`,
        hint: "如实告诉用户暂时查不到轨迹（可能还没揽收），单号已开始后台监测，有物流进展会主动提醒；不要编造物流节点",
      };
    }

    if (!outcome.ok || !record) {
      const error = outcome.error ?? "network";
      const base = {
        ok: false as const,
        error,
        trackingNo: record?.trackingNo ?? trackingNo,
        message: outcome.message ?? "快递查询失败",
      };
      if (error === "need_phone") {
        return {
          ...base,
          needsPhoneTail: true,
          carrierName: record?.carrierName ?? null,
          hint: "顺丰/中通查询必须带收/寄件人手机号后四位：请向用户要手机号后四位，拿到后用同一个 trackingNo 加上 phoneTail 再调用 parcel.track（不要编造后四位）",
        };
      }
      if (error === "balance_exhausted" || error === "rate_limited") {
        return {
          ...base,
          retryable: true,
          hint: "快递查询服务暂时受限/余额不足：如实告知用户稍后再查，不要编造物流信息",
        };
      }
      if (error === "not_configured" || error === "disabled") {
        return {
          ...base,
          hint: "快递查询服务当前未配置：如实告知用户暂时查不到快递轨迹，不要编造",
        };
      }
      if (error === "invalid_tracking_no") {
        return {
          ...base,
          hint: "单号格式不对：请用户确认并重新提供快递单号（至少 6 位字母数字）；取件码、手机号不能当单号",
        };
      }
      return {
        ...base,
        ...(error === "network" || error === "not_found" ? { retryable: true } : {}),
        hint: "如实把失败原因告诉用户，不要编造物流节点；可让用户确认单号/快递公司后重试",
      };
    }

    const view = deps.tracking.toView(record, { timeline: 8 });
    const terminal =
      record.status === "delivered" || record.status === "returned" || !!record.pickedUpAt;
    return {
      ok: true,
      hasTrack: view.timeline.length > 0,
      created: outcome.created === true,
      trackingNo: record.trackingNo,
      displayNo: view.displayNo,
      carrierName: view.carrierName ?? null,
      carrierCode: view.carrierCode ?? null,
      status: view.status,
      statusLabel: view.statusLabel,
      latestText: view.latestText,
      latestAt: view.latestAt,
      pickupCode: view.pickupCode,
      locker: view.locker ?? null,
      courier: view.courier ?? null,
      timeline: view.timeline,
      ...(view.latestLat != null && view.latestLng != null
        ? { latestLat: view.latestLat, latestLng: view.latestLng }
        : {}),
      parcel: view,
      ...(provider ? { provider } : {}),
      summary:
        `${view.carrierName ?? "快递"} ${view.displayNo}：${view.statusLabel}` +
        (view.pickupCode ? `，取件码 ${view.pickupCode}` : "") +
        (view.latestText ? `；${view.latestText}` : ""),
      hint: terminal
        ? "这条运单已到终态（已签收/退回/已取件），后台不再扫描；如实向用户播报最新状态即可"
        : "已登记并接入后台监测：状态有变化会主动提醒用户。回答时按上面的真实字段说，不要编造未返回的节点",
    };
  };
}

export function registerParcelTrackingTools(
  registry: ToolRegistry,
  deps: ParcelTrackingToolsDeps,
): void {
  registry.register("parcel.track", createParcelTrackHandler(deps));
}

// ─── LLM 可见的工具定义（收编进 finance 复合工具的 parcel_track 分支） ───

export const PARCEL_TRACK_CHAT_TOOL: ChatCompletionTool = {
  type: "function",
  function: {
    name: "parcel.track",
    description:
      "按快递单号（运单号）查询物流轨迹并登记追踪：" +
      "用户给出快递单号（如 SF1234567890、YT1234567890）问「到哪了/查一下这个快递/帮我盯着这个包裹」时调用。\n" +
      "服务端会立刻查一次物流、写进追踪列表（动态页「快递/物流」可见），并接入后台定时监测，状态变化主动提醒用户。\n" +
      "顺丰/中通需要收件人或寄件人手机号后四位：首次查询回执 needsPhoneTail=true 时向用户要后四位，再用 phoneTail 重调一次。\n" +
      "只认快递单号；淘宝/京东等平台订单号请用 shopping(action=order_track)。",
    parameters: {
      type: "object",
      properties: {
        trackingNo: {
          type: "string",
          description: "快递单号/运单号（必填），如 SF1234567890、YT9876543210、78 开头的圆通单号等",
        },
        com: {
          type: "string",
          description:
            "可选：快递公司中文名或代号（顺丰/shunfeng、中通/zhongtong、圆通/yuantong、韵达/yunda、申通/shentong、京东/jd、邮政/youzhengguonei、极兔/jtexpress、德邦/debangkuaidi）；不知道就不传，服务端自动识别",
        },
        phoneTail: {
          type: "string",
          description:
            "可选：收/寄件人手机号后四位（顺丰、中通必填）；仅当用户提供时传，不要编造",
        },
        itemLabel: {
          type: "string",
          description:
            "可选：这张快递卡上给用户看的「买的是什么」（≤30 字，如「给爸买的按摩仪」）。用户提到买了什么/寄的是什么时带上，没说就不传",
        },
      },
      required: ["trackingNo"],
      additionalProperties: false,
    },
  },
};
