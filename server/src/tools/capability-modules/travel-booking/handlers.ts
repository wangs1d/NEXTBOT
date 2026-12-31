import type { ToolHandler, ToolContext, ToolRegistry } from "../../tool-registry.js";
import type { BookingService } from "../../../services/booking/booking-service.js";
import {
  discoverFlyai,
  parseFlyaiDiscoverScene,
  FLYAI_DISCOVER_SCENE_LABELS,
  type FlyaiDiscoverInput,
} from "../../../services/booking/quote/flyai-discover.js";
import {
  createDefaultFlyAiRunner,
  type FlyAiRunner,
} from "../../../services/booking/quote/flyai-quote-source.js";
import { travelPlanStore } from "../../../skills/travel-planning/travel-plan-store.js";
import { resolveActorId } from "../../../agent/actor-id.js";

/**
 * travel_booking.* 工具 handler 工厂集合 + 注册入口。
 *
 * 返回契约与 ride-hailing 一致：
 *   - 成功：`{ ok: true, summary, ... }`
 *   - 失败：`{ ok: false, error, retryable? }`
 *
 * search 的 params 口径与 TravelTicketProvider.buildQuoteRequest 对齐
 * （type/from/to/city/code/departTime/checkInDate/checkOutDate/hotelName/tier/seat/basePriceCny +
 *  酒店动态筛选 keywords/poiName/hotelStars/hotelTypes/maxPrice/sort——全部来自用户当次表达，没提不填）。
 */

export interface TravelBookingModuleDeps {
  bookingService: BookingService;
  /** 飞猪 FlyAI CLI runner（测试注入桩；缺省走真实 CLI） */
  flyAiRunner?: FlyAiRunner;
}

function str(input: Record<string, unknown>, key: string): string | undefined {
  const v = input[key];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function num(input: Record<string, unknown>, key: string): number | undefined {
  const v = input[key];
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim()) {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function travelParams(input: Record<string, unknown>): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  const type = str(input, "type");
  if (type) params.type = type;
  for (const key of ["from", "to", "city", "code", "departTime", "checkInDate", "checkOutDate", "hotelName", "tier", "seat", "cashierUrl", "keywords", "poiName", "hotelStars", "hotelTypes", "sort"]) {
    const v = str(input, key);
    if (v) params[key] = v;
  }
  const base = num(input, "basePriceCny");
  if (base != null) params.basePriceCny = base;
  const maxPrice = num(input, "maxPrice");
  if (maxPrice != null && maxPrice > 0) params.maxPrice = maxPrice;
  return params;
}

/**
 * 满意门（travel 主线 F5，预订后置）：用户说满意了才谈预订。
 *
 * 拦的是「刚排完一版就顺手下单」——规划轮用户大概率还要改（换酒店/挪景点），
 * 此时报价→确认→扣款走完，改一版就得退改。判据只认「这个城市 2 小时内刚规划
 * 过、且那版还没定稿」：单独订酒店（没规划过）与改订已定稿行程都不拦，
 * 避免把闸门变成对所有预订的无差别阻拦。
 *
 * 2026-12-11 收窄：只拦**下单**（book），不拦只读报价（search）——用户刚排完
 * 行程问「那机票实际多少钱」是决策所需的信息，拦成「先确认满意」既答非所问，
 * 也会逼模型绕回估算价。
 *
 * @returns 需要用户先表态时返回阶段一拒绝回执；放行时返回 null。
 */
export function satisfactionGate(
  input: Record<string, unknown>,
  context: { userId?: string | undefined; sessionId: string },
): Record<string, unknown> | null {
  const type = str(input, "type");
  if (type !== "flight" && type !== "train" && type !== "hotel") return null;
  const city = str(input, "city") ?? (type === "hotel" ? str(input, "to") : undefined);
  if (!city) return null;
  const plan = travelPlanStore.findRecentForDestinationForActor(resolveActorId(context), city);
  if (!plan || plan.status === "approved") return null;
  return {
    ok: false,
    needApproval: true,
    planId: plan.planId,
    destination: plan.destination,
    summary:
      `「${plan.destination}」这版行程（${plan.title}）用户还没确认满意，先不下单。` +
      "把方案讲回给用户、问要不要改；用户明确说满意/就按这个订之后，" +
      "先调 travel.approve-plan 定稿，再回来报价下单。",
    error: "行程未定稿（满意门）：需用户先确认方案",
  };
}

/** travel_booking.search —— 多源报价比价（只读，不受满意门限制）。 */
export function createTravelSearchHandler(service: BookingService): ToolHandler {
  return async (input: Record<string, unknown>, context: ToolContext) => {
    const type = str(input, "type");
    if (type !== "flight" && type !== "train" && type !== "hotel") {
      return { ok: false, error: "type 必须是 flight / train / hotel" };
    }
    const params = travelParams(input);
    const city = str(input, "city") ?? (type === "hotel" ? str(input, "to") : undefined);
    const scheduleAt = type === "hotel" ? str(input, "checkInDate") : str(input, "departTime");
    return service.search(
      context,
      "travel",
      { city, scheduleAt: scheduleAt ?? null, params },
      str(input, "provider"),
    );
  };
}

/**
 * travel_booking.discover —— 飞猪全品类只读探索（景点/商品/套餐/万豪/酒店/航班/语义搜索）。
 *
 * 模型面上由复合工具 `flyai(action=search_hotel|search_flight|…)` 收编：复合层把
 * action 经 forwardAction 改写成对应 scene 后转发到这里。直接调用时也接受 scene。
 *
 * 与 search 的分工：search 走多源聚合、返回可下单的 optionId；discover 只把飞猪
 * 垂直场景的真实条目（价格/官图/详情链接）如实给出来，不下单、不造价格。
 */
export function createTravelDiscoverHandler(runner?: FlyAiRunner): ToolHandler {
  const activeRunner = runner ?? createDefaultFlyAiRunner();
  return async (input: Record<string, unknown>) => {
    const scene = parseFlyaiDiscoverScene(input.scene ?? input.action);
    if (!scene) {
      return {
        ok: false,
        error:
          "scene 必须是 attraction / product / package / marriott_hotel / hotel / flight / train / auto 之一",
      };
    }
    const discoverInput: FlyaiDiscoverInput = { scene };
    for (const key of [
      "query",
      "city",
      "keyword",
      "poiName",
      "hotelName",
      "from",
      "to",
      "departTime",
      "backDate",
      "depDateStart",
      "depDateEnd",
      "backDateStart",
      "backDateEnd",
      "transferCity",
      "journeyType",
      "checkInDate",
      "checkOutDate",
      "code",
      "seat",
      "hotelStars",
      "hotelTypes",
      "hotelBedTypes",
      "sort",
      "category",
    ] as const) {
      const v = str(input, key);
      if (v) discoverInput[key] = v;
    }
    for (const key of [
      "depHourStart",
      "depHourEnd",
      "arrHourStart",
      "arrHourEnd",
      "maxDurationHour",
    ] as const) {
      const v = num(input, key);
      if (v != null) discoverInput[key] = v;
    }
    const maxPrice = num(input, "maxPrice");
    if (maxPrice != null) discoverInput.maxPrice = maxPrice;
    const poiLevel = num(input, "poiLevel");
    if (poiLevel != null) discoverInput.poiLevel = poiLevel;
    const limit = num(input, "limit");
    if (limit != null) discoverInput.limit = limit;

    const result = await discoverFlyai(discoverInput, activeRunner);
    if (!result.ok) return { ok: false, error: result.error ?? "飞猪检索失败" };
    const label = FLYAI_DISCOVER_SCENE_LABELS[scene];
    // 住宿结果卡要用到查询口径（目的地/入住退房日期/关键词）拼标题与晚数；
    // 这些是本次调用入参原件，原样回带，不补造。
    const stay =
      scene === "hotel" || scene === "marriott_hotel"
        ? {
            ...(str(input, "city") ? { city: str(input, "city") } : {}),
            ...(str(input, "keyword") ? { keyword: str(input, "keyword") } : {}),
            ...(str(input, "hotelName") ? { hotelName: str(input, "hotelName") } : {}),
            ...(str(input, "checkInDate") ? { checkInDate: str(input, "checkInDate") } : {}),
            ...(str(input, "checkOutDate") ? { checkOutDate: str(input, "checkOutDate") } : {}),
          }
        : {};
    return {
      ok: true,
      scene,
      sceneLabel: label,
      command: result.command,
      count: result.items.length,
      total: result.total ?? result.items.length,
      items: result.items,
      ...stay,
      ...(result.note ? { note: result.note } : {}),
      summary: `飞猪${label}实时检索：返回 ${result.items.length} 条${result.note ? `（${result.note}）` : ""}`,
    };
  };
}

/** travel_booking.book —— 两阶段确认下单（创建待支付订单）。 */
export function createTravelBookHandler(service: BookingService): ToolHandler {
  return async (input: Record<string, unknown>, context: ToolContext) => {
    const optionId = str(input, "optionId");
    if (!optionId) return { ok: false, error: "缺少 optionId（来自 travel_booking.search 的选项 id）" };
    const type = str(input, "type");
    if (type !== "flight" && type !== "train" && type !== "hotel") {
      return { ok: false, error: "type 必须是 flight / train / hotel" };
    }
    const gate = satisfactionGate(input, context);
    if (gate) return gate;
    const confirm = input.confirm === true;
    const confirmationToken = str(input, "confirmationToken");
    if (confirm && !confirmationToken) {
      return { ok: false, error: "confirm=true 时必须提供 confirmationToken（来自阶段一）" };
    }
    const params = travelParams(input);
    const city = str(input, "city") ?? (type === "hotel" ? str(input, "to") : undefined);
    const scheduleAt = type === "hotel" ? str(input, "checkInDate") : str(input, "departTime");
    return service.book(context, "travel", {
      optionId,
      params,
      city,
      scheduleAt: scheduleAt ?? null,
      confirm,
      confirmationToken,
    });
  };
}

/** travel_booking.status —— 订单状态。 */
export function createTravelStatusHandler(service: BookingService): ToolHandler {
  return async (input: Record<string, unknown>, context: ToolContext) => {
    return service.getStatus(context, "travel", str(input, "orderId"));
  };
}

/** travel_booking.cancel —— 两阶段确认取消（未出票订单）。 */
export function createTravelCancelHandler(service: BookingService): ToolHandler {
  return async (input: Record<string, unknown>, context: ToolContext) => {
    const orderId = str(input, "orderId");
    if (!orderId) return { ok: false, error: "缺少 orderId（要取消的订单号）" };
    const confirm = input.confirm === true;
    const confirmationToken = str(input, "confirmationToken");
    if (confirm && !confirmationToken) {
      return { ok: false, error: "confirm=true 时必须提供 confirmationToken（来自阶段一）" };
    }
    return service.cancel(context, "travel", orderId, confirm, confirmationToken, str(input, "reason"));
  };
}

/** travel_booking.refund —— 已支付/已出票订单退改工单（两阶段确认，真实退改在原平台办理）。 */
export function createTravelRefundHandler(service: BookingService): ToolHandler {
  return async (input: Record<string, unknown>, context: ToolContext) => {
    const orderId = str(input, "orderId");
    if (!orderId) return { ok: false, error: "缺少 orderId（要退改的订单号）" };
    const kind = str(input, "kind");
    if (kind !== "refund" && kind !== "change") {
      return { ok: false, error: "kind 必须是 refund（退票）/ change（改签）" };
    }
    const confirm = input.confirm === true;
    const confirmationToken = str(input, "confirmationToken");
    if (confirm && !confirmationToken) {
      return { ok: false, error: "confirm=true 时必须提供 confirmationToken（来自阶段一）" };
    }
    return service.requestRefund(context, "travel", orderId, {
      kind,
      reason: str(input, "reason"),
      confirm,
      confirmationToken,
    });
  };
}

/** 注册 travel-booking 全部工具到 ToolRegistry。 */
export function registerTravelBookingTools(registry: ToolRegistry, deps: TravelBookingModuleDeps): void {
  const { bookingService, flyAiRunner } = deps;
  registry.register("travel_booking.search", createTravelSearchHandler(bookingService));
  registry.register("travel_booking.discover", createTravelDiscoverHandler(flyAiRunner));
  registry.register("travel_booking.book", createTravelBookHandler(bookingService));
  registry.register("travel_booking.status", createTravelStatusHandler(bookingService));
  registry.register("travel_booking.cancel", createTravelCancelHandler(bookingService));
  registry.register("travel_booking.refund", createTravelRefundHandler(bookingService));
}
