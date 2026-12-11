/**
 * 行程上下文状态（按「用户 + 对话车道」落盘）：出发地/目的地/日期只存一份。
 *
 * 2026-12-11 事故根因：同一条旁聊里，设备定位和长期记忆都是「兴义」，手机语音
 * 输入把「兴义」转写成了同音城市「新沂」。对话车道里没有任何「已确认出发地」
 * 的状态，模型每轮都要从「定位 / 记忆 / 用户原话」三份互相冲突的输入里重新
 * 选一个：前一轮按兴义写行程，后一轮又改口按新沂查航班。这不是提示词能兜住的
 * 问题——缺的是单一事实源。
 *
 * 本模块只做状态存取与冲突判定，不做语义理解：
 *   - 写入来自 agent 的结构化工具参数（model 从对话里抽取）或定位结果；
 *   - 与已确认出发地冲突时，不由模型擅自覆盖，工具层出确认卡（needInput），
 *     用户确认后写回；
 *   - 读取方（规划工具 / system prompt 状态块）拿到的永远是同一个值。
 *
 * 存储：data/travel-context/<actorKey>/<laneHash>.json（单文件单车道，原子写）。
 * 车道键 = side:<actor>:<id> 等结构化会话键；主聊天回落到 actorId，跨连接稳定。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getDataDir } from "../../config/data-dir.js";
import { sanitizeActorKey } from "../../agentic-memory/actor-key.js";

export type TravelContextOriginSource = "user" | "located";

export interface TravelContextState {
  /** 已确认（或按定位确定）的出发地城市名 */
  origin?: string;
  /** user=用户原话/点选确认；located=设备定位兜底 */
  originSource?: TravelContextOriginSource;
  destination?: string;
  startDate?: string;
  endDate?: string;
  days?: number;
  updatedAt: number;
  /**
   * 已出过确认卡但用户还没回答的出发地冲突。模型下一次带同一个值（用户点了
   * 确认卡或改口重说）时视为用户确认，不再重复出卡。
   */
  pendingOrigin?: { proposed: string; existing: string; at: number };
}

const ROOT = () => path.join(getDataDir(), "travel-context");

/** 城市名归一：去空白、「市/县」后缀。 */
export function normalizeCityName(name: string | undefined | null): string {
  return (name ?? "").replace(/\s+/g, "").replace(/[市县]$/g, "").trim();
}

/** 两个城市名是否指同一个地方（归一后相等或互相包含，如「大理」/「大理市」）。 */
export function sameCity(a: string | undefined | null, b: string | undefined | null): boolean {
  const x = normalizeCityName(a);
  const y = normalizeCityName(b);
  if (!x || !y) return false;
  return x === y || x.includes(y) || y.includes(x);
}

/** 车道键：主聊天（sessionId 即 actorId/连接身份）与旁聊各自一份，但主聊天不随连接变。 */
function laneId(actorId: string, sessionId?: string): string {
  const s = (sessionId ?? "").trim();
  if (!s || s === actorId) return "main";
  return s;
}

function filePathOf(actorId: string, sessionId?: string): string {
  const lane = crypto.createHash("sha1").update(laneId(actorId, sessionId)).digest("hex").slice(0, 16);
  return path.join(ROOT(), sanitizeActorKey(actorId), `${lane}.json`);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

function parseState(raw: unknown): TravelContextState | null {
  if (!isRecord(raw)) return null;
  const state: TravelContextState = {
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : 0,
  };
  if (typeof raw.origin === "string" && raw.origin.trim()) state.origin = raw.origin.trim();
  if (raw.originSource === "user" || raw.originSource === "located") state.originSource = raw.originSource;
  if (typeof raw.destination === "string" && raw.destination.trim()) state.destination = raw.destination.trim();
  if (typeof raw.startDate === "string") state.startDate = raw.startDate;
  if (typeof raw.endDate === "string") state.endDate = raw.endDate;
  if (typeof raw.days === "number" && Number.isFinite(raw.days)) state.days = raw.days;
  if (
    isRecord(raw.pendingOrigin) &&
    typeof raw.pendingOrigin.proposed === "string" &&
    typeof raw.pendingOrigin.existing === "string" &&
    typeof raw.pendingOrigin.at === "number"
  ) {
    state.pendingOrigin = {
      proposed: raw.pendingOrigin.proposed,
      existing: raw.pendingOrigin.existing,
      at: raw.pendingOrigin.at,
    };
  }
  return state;
}

export function loadTravelContext(actorId: string | undefined, sessionId?: string): TravelContextState | null {
  const actor = (actorId ?? "").trim();
  if (!actor) return null;
  try {
    const text = fs.readFileSync(filePathOf(actor, sessionId), "utf-8");
    return parseState(JSON.parse(text));
  } catch {
    return null;
  }
}

export function saveTravelContext(
  actorId: string | undefined,
  sessionId: string | undefined,
  state: TravelContextState,
): void {
  const actor = (actorId ?? "").trim();
  if (!actor) return;
  state.updatedAt = Date.now();
  try {
    const file = filePathOf(actor, sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(state), "utf-8");
    fs.renameSync(tmp, file);
  } catch (err) {
    console.error("[travel-context] save failed:", err);
  }
}

/** 用一次工具回执里的结构化值更新状态（未给的字段保持原值）。 */
export function mergeTravelContext(
  actorId: string | undefined,
  sessionId: string | undefined,
  patch: Partial<Omit<TravelContextState, "updatedAt" | "pendingOrigin">> & {
    clearPendingOrigin?: boolean;
  },
): TravelContextState {
  const state: TravelContextState = loadTravelContext(actorId, sessionId) ?? { updatedAt: 0 };
  if (patch.origin && patch.origin.trim()) {
    state.origin = patch.origin.trim();
    state.originSource = patch.originSource ?? "user";
  }
  if (patch.destination && patch.destination.trim()) state.destination = patch.destination.trim();
  if (patch.startDate) state.startDate = patch.startDate;
  if (patch.endDate) state.endDate = patch.endDate;
  if (typeof patch.days === "number" && Number.isFinite(patch.days)) state.days = patch.days;
  if (patch.clearPendingOrigin) delete state.pendingOrigin;
  saveTravelContext(actorId, sessionId, state);
  return state;
}

export type OriginDecision =
  | { kind: "resolved"; origin: string; source: TravelContextOriginSource; state: TravelContextState }
  /** 与已确认/定位出发地冲突，且用户本次没有确认过 → 工具层出确认卡，不覆盖 */
  | { kind: "confirm"; existing: string; proposed: string }
  | { kind: "none" };

/**
 * 出发地裁决：状态里的已确认值 > 本轮结构化输入 > 定位。
 *
 * - 本轮输入与状态一致 → 继续用状态值；
 * - 状态里 pendingOrigin 正是本轮输入（用户点了确认卡/重说同一城市）→ 接受并清 pending；
 * - 本轮输入与已确认值/定位冲突，且没有确认过 → 返回 confirm，绝不静默覆盖。
 */
export function decideOrigin(input: {
  state: TravelContextState | null;
  stated?: string;
  located?: string;
}): OriginDecision {
  const state = input.state ?? { updatedAt: 0 };
  const stated = normalizeCityName(input.stated);
  if (stated) {
    if (state.origin && sameCity(state.origin, stated)) {
      return {
        kind: "resolved",
        origin: state.origin,
        source: state.originSource ?? "user",
        state: { ...state, origin: state.origin, pendingOrigin: undefined },
      };
    }
    if (state.pendingOrigin && sameCity(state.pendingOrigin.proposed, stated)) {
      return {
        kind: "resolved",
        origin: stated,
        source: "user",
        state: { ...state, origin: stated, originSource: "user", pendingOrigin: undefined },
      };
    }
    const existing = state.origin ?? input.located;
    if (existing && !sameCity(existing, stated)) {
      return { kind: "confirm", existing, proposed: stated };
    }
    return {
      kind: "resolved",
      origin: stated,
      source: "user",
      state: { ...state, origin: stated, originSource: "user", pendingOrigin: undefined },
    };
  }
  if (state.origin) {
    return { kind: "resolved", origin: state.origin, source: state.originSource ?? "user", state };
  }
  const located = normalizeCityName(input.located);
  if (located) {
    return {
      kind: "resolved",
      origin: located,
      source: "located",
      state: { ...state, origin: located, originSource: "located" },
    };
  }
  return { kind: "none" };
}
