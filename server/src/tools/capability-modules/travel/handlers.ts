import type { ToolContext, ToolHandler, ToolRegistry } from "../../tool-registry.js";
import { resolveOriginPointFromContext, type LocatedPoint } from "../../../skills/travel-planning/travel-origin.js";
import {
  amapDrivingRoute,
  amapRouteGeometry,
  amapWalkingRoute,
  normalizeAmapLocation,
  resolveAmapPlace,
} from "../../../services/route-duration-service.js";
import { gcj02ToWgs84 } from "../../../skills/travel-planning/coord-transform.js";
import { wgs84ToGcj02 } from "../../../services/reverse-geocode-service.js";
import { getNavigationProvider } from "../../../services/navigation/nav-provider.js";
import { navigationSessions } from "../../../services/navigation/navigation-session-service.js";
import { createHash } from "node:crypto";
import {
  TRAVEL_ACTIONS,
  TRAVEL_ACTION_SKILLS,
  TRAVEL_NAVIGATE_TOOL_NAME,
  TRAVEL_TOOL_NAME,
  type TravelAction,
} from "./chat-tools.js";

/**
 * 出行复合工具的实现层。
 *
 * 分派原则：复合工具只做「参数归一 + 动作路由」，真正的业务仍由既有
 * travel.* Skill 承担（SkillManager.execute）——校验、权限、沙箱、审计、
 * 回执字段全部沿用，卡片与回执解析不需要第二套语义。
 *
 * 为什么 action 要显式白名单 + 每动作参数映射（而不是把入参原样透传）：
 * 「确保每个 action 能被正确调用」是用户明确要求，也是复合工具最大的坑——
 * 13 个动作的入参并集有 30+ 字段，模型很容易把 days 填进 planId、把 to 填进
 * destination。这里按 action 逐个挑字段、按缺必填给「缺什么/怎么填」的错误，
 * 不做任何静默猜测。
 */

type Bag = Record<string, unknown>;

const ACTIONS: ReadonlySet<string> = new Set(TRAVEL_ACTIONS);

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function num(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() && Number.isFinite(Number(v))) return Number(v);
  return undefined;
}

function bool(v: unknown): boolean | undefined {
  if (typeof v === "boolean") return v;
  if (v === "true") return true;
  if (v === "false") return false;
  return undefined;
}

function arr(v: unknown): string[] | undefined {
  if (Array.isArray(v)) {
    const out = v.map((x) => (typeof x === "string" ? x.trim() : "")).filter(Boolean);
    return out.length ? out : undefined;
  }
  if (typeof v === "string" && v.trim()) {
    return v
      .split(/[,，、;；|]/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return undefined;
}

function obj(v: unknown): Bag | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Bag) : undefined;
}

/** 去掉 undefined，保持回执干净（模型看到 null 字段容易误判「参数给了但无效」） */
function compact(input: Bag): Bag {
  const out: Bag = {};
  for (const [k, v] of Object.entries(input)) {
    if (v !== undefined && v !== "") out[k] = v;
  }
  return out;
}

/**
 * 合并扁平参数 + options（扁平优先；options 只放该动作的冷门字段）。
 *
 * options.action 单独搬成 optionsAction：edit 动作自身的子指令就是
 * add/remove/replace/update，若原样展开会被顶层 action（=edit）覆盖掉。
 */
function mergeBag(raw: Bag): Bag {
  const options = obj(raw.options) ?? {};
  return {
    ...options,
    ...raw,
    optionsAction: str(options.action) || undefined,
    options: undefined,
  };
}

type Mapped = { ok: true; skill: string; input: Bag } | { ok: false; error: string };

const COORD_RE = /^\s*-?\d+(?:\.\d+)?\s*[,，]\s*-?\d+(?:\.\d+)?\s*$/;

function looksLikeCoord(text: string): boolean {
  return COORD_RE.test(text) && normalizeAmapLocation(text) !== null;
}

/**
 * action → (skill, 入参)。唯一的契约处：新增 action 只改这里 + chat-tools 的文档。
 * 每个分支的必填校验错误都写清「填哪个字段、示例是什么」。
 */
function mapActionInput(action: TravelAction, raw: Bag): Mapped {
  const bag = mergeBag(raw);
  const to = str(bag.to) || str(bag.destination);
  const from = str(bag.from) || str(bag.origin);
  const date = str(bag.date) || str(bag.startDate);

  switch (action) {
    case "plan": {
      const input = str(bag.input) || str(bag.text) || str(bag.query);
      if (!input) {
        return {
          ok: false,
          error:
            "action=plan 需要 text（用户原话，如「去成都玩5天，喜欢美食和古迹」）。" +
            "不要把需求拆成结构化参数后省略 text——飞猪按原话语义检索，原话越完整结果越好。",
        };
      }
      return {
        ok: true,
        skill: TRAVEL_ACTION_SKILLS.plan,
        input: compact({
          input,
          destination: to || undefined,
          days: num(bag.days),
          origin: from || undefined,
          startDate: date || undefined,
          preferences: arr(bag.preferences),
          party: str(bag.party) || undefined,
          wishlist: arr(bag.wishlist),
          foodWishlist: arr(bag.foodWishlist),
          stayWishlist: arr(bag.stayWishlist),
          hotelFocus: str(bag.hotelFocus) || undefined,
          hotelFocusRef: str(bag.hotelFocusRef) || undefined,
          region: str(bag.region) || undefined,
        }),
      };
    }

    case "route": {
      if (!to) return { ok: false, error: "action=route 需要 to（目的地，如「重庆」「上海虹桥火车站」）" };
      const mode = str(bag.mode);
      return {
        ok: true,
        skill: TRAVEL_ACTION_SKILLS.route,
        input: compact({
          to,
          from: from || undefined,
          mode: mode === "walking" || mode === "driving" ? mode : "auto",
        }),
      };
    }

    case "depart": {
      if (!to) return { ok: false, error: "action=depart 需要 to（目的地）" };
      const mode = str(bag.mode);
      return {
        ok: true,
        skill: TRAVEL_ACTION_SKILLS.depart,
        input: compact({
          to,
          from: from || undefined,
          arriveBy: date || str(bag.arriveBy) || undefined,
          mode: mode === "walking" || mode === "driving" ? mode : "auto",
        }),
      };
    }

    case "poi": {
      if (!to) return { ok: false, error: "action=poi 需要 to（目的地城市，如「大理」）" };
      const type = str(bag.type);
      return {
        ok: true,
        skill: TRAVEL_ACTION_SKILLS.poi,
        input: compact({
          destination: to,
          type: type === "hotel" || type === "restaurant" ? type : type === "attraction" ? "attraction" : undefined,
        }),
      };
    }

    case "destination": {
      if (!to) return { ok: false, error: "action=destination 需要 to（目的地城市/国家）" };
      return { ok: true, skill: TRAVEL_ACTION_SKILLS.destination, input: { destination: to } };
    }

    case "itinerary": {
      return {
        ok: true,
        skill: TRAVEL_ACTION_SKILLS.itinerary,
        input: compact({
          planId: str(bag.planId) || undefined,
          destination: to || undefined,
          day: num(bag.day),
        }),
      };
    }

    case "edit": {
      const planId = str(bag.planId);
      const editAction = str(bag.optionsAction) || str(bag.editAction) || str(bag.op);
      const day = num(bag.day);
      if (!planId) return { ok: false, error: "action=edit 需要 options.planId（行程 id）" };
      if (!editAction || !["add", "remove", "replace", "update"].includes(editAction)) {
        return {
          ok: false,
          error: "action=edit 需要 options.editAction=add|remove|replace|update（注意不是本地 action 字段）",
        };
      }
      if (day === undefined) return { ok: false, error: "action=edit 需要 options.day（第几天，从 1 开始）" };
      return {
        ok: true,
        skill: TRAVEL_ACTION_SKILLS.edit,
        input: compact({
          planId,
          action: editAction,
          day,
          item: num(bag.item),
          type: str(bag.type) || undefined,
          name: str(bag.name) || undefined,
          version: num(bag.version),
          comment: str(bag.comment) || undefined,
          patch: obj(bag.patch),
        }),
      };
    }

    case "approve": {
      return {
        ok: true,
        skill: TRAVEL_ACTION_SKILLS.approve,
        input: compact({ planId: str(bag.planId) || undefined, destination: to || undefined }),
      };
    }

    case "pickup": {
      const planId = str(bag.planId);
      const segmentNo = str(bag.segmentNo);
      const accepted = bool(bag.accepted);
      if (!planId) return { ok: false, error: "action=pickup 需要 options.planId" };
      if (!segmentNo) return { ok: false, error: "action=pickup 需要 options.segmentNo（行程段号）" };
      if (accepted === undefined) return { ok: false, error: "action=pickup 需要 options.accepted=true|false" };
      return { ok: true, skill: TRAVEL_ACTION_SKILLS.pickup, input: { planId, segmentNo, accepted } };
    }

    case "ticket": {
      const text = str(bag.text) || str(bag.rawText) || str(bag.input);
      const type = str(bag.type);
      const carrier = str(bag.carrier);
      if (!type || !["flight", "train", "hotel"].includes(type)) {
        return {
          ok: false,
          error: "action=ticket 需要 options.type=flight|train|hotel（无法从原文判断时按票种填）",
        };
      }
      if (!carrier) {
        return {
          ok: false,
          error: "action=ticket 需要 options.carrier（航司/车次/酒店名，如「东方航空」「G1027」）",
        };
      }
      return {
        ok: true,
        skill: TRAVEL_ACTION_SKILLS.ticket,
        input: compact({
          type,
          carrier,
          source: str(bag.source) || undefined,
          code: str(bag.code) || undefined,
          passenger: str(bag.passenger) || undefined,
          fromCity: str(bag.fromCity) || undefined,
          fromStation: str(bag.fromStation) || undefined,
          toCity: str(bag.toCity) || undefined,
          toStation: str(bag.toStation) || undefined,
          departTime: str(bag.departTime) || undefined,
          arriveTime: str(bag.arriveTime) || undefined,
          seat: str(bag.seat) || undefined,
          gate: str(bag.gate) || undefined,
          checkInDate: str(bag.checkInDate) || undefined,
          checkOutDate: str(bag.checkOutDate) || undefined,
          roomType: str(bag.roomType) || undefined,
          arrivalRideOptIn: bool(bag.arrivalRideOptIn),
          ticketId: str(bag.ticketId) || undefined,
          markRideReminderCreated: bool(bag.markRideReminderCreated),
          rawText: (text || undefined)?.slice(0, 500),
        }),
      };
    }

    case "tickets": {
      const limit = num(bag.limit);
      return { ok: true, skill: TRAVEL_ACTION_SKILLS.tickets, input: compact({ limit }) };
    }

    case "packing": {
      if (!to) return { ok: false, error: "action=packing 需要 to（目的地城市）" };
      return {
        ok: true,
        skill: TRAVEL_ACTION_SKILLS.packing,
        input: compact({
          destination: to,
          startDate: date || undefined,
          days: num(bag.days),
          preferences: arr(bag.preferences),
        }),
      };
    }

    case "navigate":
      // 导航由本模块实现（不走 skill），在 handler 里单独分支
      return { ok: true, skill: TRAVEL_NAVIGATE_TOOL_NAME, input: compact({ to, from, mode: str(bag.mode) }) };
  }
}

// ═══════════════════════════════════════════════════════════════════
// 导航（真实路网 + 3D 卡）
// ═══════════════════════════════════════════════════════════════════

type Geo = { latitude: number; longitude: number };

function parseGcjPoint(raw: string): Geo | null {
  const normalized = normalizeAmapLocation(raw);
  if (!normalized) return null;
  const [lng, lat] = normalized.split(",").map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  const wgs = gcj02ToWgs84(lat, lng);
  return { latitude: wgs.latitude, longitude: wgs.longitude };
}

/** 地名/坐标 → WGS 坐标（国内走高德统一解析：行政区 geocode / POI 同名优先；坐标串直接换坐标系） */
async function resolvePoint(raw: string): Promise<Geo | null> {
  const text = raw.trim();
  if (!text) return null;
  if (looksLikeCoord(text)) return parseGcjPoint(text);
  const place = await resolveAmapPlace(text, {});
  return place ? { latitude: place.latitude, longitude: place.longitude } : null;
}

/** 客户端定位（WGS-84）→ 导航起点；没有则 null（绝不编造） */
async function resolveCurrentPoint(context: ToolContext): Promise<LocatedPoint | null> {
  return resolveOriginPointFromContext(context);
}

/** 分钟 → 人话（450 → 「7 小时 30 分钟」；跨城长途直接报 450 分钟用户读不出体感） */
function formatMinutes(min: number): string {
  const m = Math.max(1, Math.round(min));
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return rest === 0 ? `${h} 小时` : `${h} 小时 ${rest} 分钟`;
}

export type NavigationResult = Record<string, unknown>;

/**
 * 导航主实现：起点 × 目的地 → 真实路网折线 + 耗时距离 + 高德导航链接。
 *
 * 坐标一律 WGS-84 出参（客户端 3D 页与行程页同基准，页面内部再转 GCJ）；
 * 高德只懂 GCJ-02，进出各转一次。
 * 拿不到路网折线时**不编造**：routePoints 为空、legUrl 照给（真实导航仍可用），
 * 由客户端在 3D 卡上只标两端点。
 */
export async function buildNavigationResult(
  rawInput: Bag,
  context: ToolContext,
): Promise<NavigationResult> {
  const to = str(rawInput.to) || str(rawInput.destination);
  if (!to) {
    return {
      ok: false,
      action: "navigate",
      error: "导航需要 to（目的地，如「重庆」「首都机场T3」）",
    };
  }
  const fromText = str(rawInput.from);
  const modeRaw = str(rawInput.mode);
  const mode =
    modeRaw === "walking" ? "walking" : modeRaw === "transit" ? "transit" : modeRaw === "cycling" ? "cycling" : "driving";

  // 1) 起点：显式给的地点/坐标 → 用户实时定位
  let fromPoint: Geo | null = null;
  let fromLabel = "";
  let fromCity = "";
  let fromSource: "given" | "current-location" = "given";
  if (fromText) {
    fromPoint = await resolvePoint(fromText);
    // 起点传的是坐标串时，不能把坐标当地名下发给客户端：卡面（地图上的起/终
    // 标签、标题、正文）一律不许出现经纬度（2026-10-08 定规，2026-12-16 又见
    // 「导航卡地图左上角显示经纬度」）。留空由卡面回落成「起点」。
    fromLabel = looksLikeCoord(fromText) ? "" : fromText;
  } else {
    const loc = await resolveCurrentPoint(context);
    if (loc) {
      fromPoint = { latitude: loc.latitude, longitude: loc.longitude };
      fromLabel = loc.label || loc.city || "当前位置";
      fromCity = (loc.city ?? "").trim();
      fromSource = "current-location";
    }
  }

  // 2) 目的地：按主流地图规则解析（2026-12-15 修正）
  //    - 行政区/城市名 → 地理编码；纯 POI 名 → 带起点/定位偏置搜 POI，同名取最近
  //    - 旧实现只用 amapGeocode：人在兴义说「街心花园」会被编码成四川宜宾乡镇，导错省
  const destResolved = await resolveAmapPlace(to, {
    ...(fromPoint ? { near: { latitude: fromPoint.latitude, longitude: fromPoint.longitude } } : {}),
    ...(fromCity ? { city: fromCity } : {}),
  });
  const destPoint: Geo | null = destResolved
    ? { latitude: destResolved.latitude, longitude: destResolved.longitude }
    : null;
  if (!destPoint) {
    return {
      ok: false,
      action: "navigate",
      error: `没解析出「${to}」的位置，换成更具体的地名再试（如「重庆市渝中区解放碑」）`,
    };
  }
  // 真实命中的名称（POI 原名，如「碧桂园·兴义1号」）；与用户原话不同时保留原话备查
  const destName = destResolved?.name || to;
  const destNameGcj = wgs84ToGcj02(destPoint.latitude, destPoint.longitude);
  const destGeoGcj = `${destNameGcj.longitude.toFixed(6)},${destNameGcj.latitude.toFixed(6)}`;
  if (!fromPoint) {
    return {
      ok: false,
      action: "navigate",
      needOrigin: true,
      error:
        "没拿到你的实时定位，导航需要起点。请在 App 里允许定位，或告诉我从哪出发（如「从家出发」「从兴义出发」）。",
    };
  }

  // 3) 真实路网折线（高德）+ 耗时距离；无 key/失败 → 折线空、仍给导航链接
  const geometry = await amapRouteGeometry(
    fromPoint,
    destPoint,
    mode === "walking" ? "walk" : mode === "cycling" ? "bike" : "drive",
  );

  let distanceKm = geometry?.distanceKm ?? null;
  let durationMin = geometry?.durationMin ?? null;
  if ((distanceKm == null || durationMin == null) && destGeoGcj) {
    // 折线接口失败时再单独要一次时长：起点必须按 GCJ-02 送高德（入参是 WGS）
    const gcjFrom = wgs84ToGcj02(fromPoint.latitude, fromPoint.longitude);
    const originStr = `${gcjFrom.longitude.toFixed(6)},${gcjFrom.latitude.toFixed(6)}`;
    const fallback =
      mode === "walking"
        ? await amapWalkingRoute(originStr, destGeoGcj)
        : await amapDrivingRoute(originStr, destGeoGcj);
    if (fallback) {
      distanceKm = distanceKm ?? fallback.distanceKm;
      durationMin = durationMin ?? fallback.durationMin;
    }
  }

  const routePoints: Array<[number, number]> = geometry?.coordinates ?? [];
  // 高德 URI 只认 GCJ-02：这里必须把 WGS 两端转回去，否则导航源会按错位的点起算
  const gcjFrom = wgs84ToGcj02(fromPoint.latitude, fromPoint.longitude);
  const gcjTo = destNameGcj;
  const legUrl = getNavigationProvider().buildLegUrl({
    from: { name: fromLabel || "起点", lat: gcjFrom.latitude, lng: gcjFrom.longitude },
    to: { name: destName, lat: gcjTo.latitude, lng: gcjTo.longitude },
    mode: mode === "walking" ? "walking" : mode === "transit" ? "transit" : mode === "cycling" ? "cycling" : "driving",
  });

  const modeWord = mode === "walking" ? "步行" : mode === "transit" ? "公交" : mode === "cycling" ? "骑行" : "驾车";
  const durationText = durationMin != null ? formatMinutes(durationMin) : "";
  const summaryParts: string[] = [];
  if (distanceKm != null) summaryParts.push(`全程约 ${distanceKm} 公里`);
  if (durationText) summaryParts.push(`${modeWord}约 ${durationText}`);
  const summary = summaryParts.length ? summaryParts.join("，") : `已生成到 ${destName} 的导航`;

  // 4) 页内逐段导航会话（2026-12-15）：客户端 3D 卡点开后加载
  //    /travel-map/mobile?navPlan=<id>，页面按 planId 从服务端取回会话——
  //    与行程页的连续导航同一套状态机（arrive/depart/skip/end 都能用），
  //    不需要为「单点导航」再写一套页面逻辑。
  //    planId 按连接固定（同一连接重复导航覆盖旧会话，active map 不累积）。
  const navPlanId = `nav-${createHash("sha1")
    .update(`${context.sessionId}|${context.actorId ?? context.userId ?? ""}`)
    .digest("hex")
    .slice(0, 12)}`;
  try {
    navigationSessions.create(navPlanId, {
      // startIndex=1：起点站只作本段出发地，当前目标是终点
      // （startIndex=0 时首段起点改用 GPS，会丢掉用户显式给的起点）
      stops: [
        { name: fromLabel || "起点", lat: fromPoint.latitude, lng: fromPoint.longitude },
        { name: destName, lat: destPoint.latitude, lng: destPoint.longitude },
      ],
      startIndex: 1,
      mode:
        mode === "walking" ? "walking" : mode === "cycling" ? "cycling" : mode === "transit" ? "transit" : "driving",
    });
  } catch {
    // 会话建不起来不影响卡面：卡上仍有点击入口，页面自建/回退导航源
  }

  return {
    ok: true,
    action: "navigate",
    skill: TRAVEL_NAVIGATE_TOOL_NAME,
    to: destName,
    ...(destName !== to ? { toQuery: to } : {}),
    ...(destResolved?.address ? { toAddress: destResolved.address } : {}),
    from: fromLabel || "当前位置",
    fromSource,
    mode,
    navPlanId,
    ...(distanceKm != null ? { distanceKm } : {}),
    ...(durationMin != null ? { durationMin } : {}),
    ...(durationText ? { durationText } : {}),
    routeSource: geometry ? "amap" : distanceKm != null ? "amap-leg" : "link-only",
    routePoints,
    navFrom: { latitude: fromPoint.latitude, longitude: fromPoint.longitude, name: fromLabel || "起点" },
    navTo: { latitude: destPoint.latitude, longitude: destPoint.longitude, name: destName },
    legUrl,
    summary,
    displayNote:
      "2D 路线导航卡已下发（卡面含真实路网与全程耗时）。正文用一句话说明路线概况即可，" +
      "不要复述坐标、不要贴导航链接；用户点卡片即进入逐段导航。",
  };
}

// ═══════════════════════════════════════════════════════════════════
// 注册
// ═══════════════════════════════════════════════════════════════════

function skillErrorText(error: unknown): string {
  if (typeof error === "string") return error;
  if (error && typeof error === "object") {
    const e = error as { message?: unknown; details?: unknown };
    const msg = typeof e.message === "string" ? e.message : "";
    const details = Array.isArray(e.details) ? e.details.filter((d) => typeof d === "string") : [];
    return [msg, ...details].filter(Boolean).join("；") || JSON.stringify(error);
  }
  return "执行失败";
}

/** 复合工具 handler：action 归一 → skill 执行 → 回执带 action/skill 标记 */
export function createTravelHandler(registry: ToolRegistry): ToolHandler {
  return async (input: Bag, context: ToolContext): Promise<Record<string, unknown>> => {
    const actionRaw = str(input.action).toLowerCase();
    if (!actionRaw) {
      return {
        ok: false,
        error: `缺少 action。可选：${TRAVEL_ACTIONS.join(" / ")}（见工具说明）`,
      };
    }
    if (!ACTIONS.has(actionRaw)) {
      return {
        ok: false,
        error: `未知 action「${actionRaw}」。可选：${TRAVEL_ACTIONS.join(" / ")}`,
      };
    }
    const action = actionRaw as TravelAction;

    if (action === "navigate") {
      return buildNavigationResult(mergeBag(input), context);
    }

    const mapped = mapActionInput(action, input);
    if (!mapped.ok) return { ok: false, action, error: mapped.error };

    const skillManager = registry.getSkillManager();
    if (!skillManager) {
      return { ok: false, action, error: "技能运行时未就绪（skillManager 未注入），请稍后重试" };
    }

    const executed = await skillManager.execute(mapped.skill, mapped.input, context);
    if (!executed.ok) {
      return {
        ok: false,
        action,
        skill: mapped.skill,
        error: skillErrorText(executed.error),
      };
    }
    const result = (executed.result ?? {}) as Record<string, unknown>;
    // 时长口径统一（2026-12-15）：原技能只回 durationMin（如 450），模型容易照念
    // 「450 分钟」或者自己换算错。复合回执补人类可读 durationText，模型直接复述。
    const durationText = (() => {
      if (typeof result.durationText === "string" && result.durationText) return result.durationText;
      const min = result.durationMin;
      return typeof min === "number" && Number.isFinite(min) ? formatMinutes(min) : "";
    })();
    return {
      ...result,
      ...(durationText && !result.durationText ? { durationText } : {}),
      // 卡片分派与回执识别依赖这两个字段（卡片注册表按 action 找原 builder）
      action,
      skill: mapped.skill,
    };
  };
}

/** 专门导航工具 handler（travel.navigate） */
export function createTravelNavigateHandler(): ToolHandler {
  return async (input: Bag, context: ToolContext): Promise<Record<string, unknown>> => {
    return buildNavigationResult(input, context);
  };
}

/** 注册出行复合工具与导航工具到 ToolRegistry。 */
export function registerTravelTools(registry: ToolRegistry): void {
  registry.register(TRAVEL_TOOL_NAME, createTravelHandler(registry));
  registry.register(TRAVEL_NAVIGATE_TOOL_NAME, createTravelNavigateHandler());
}
