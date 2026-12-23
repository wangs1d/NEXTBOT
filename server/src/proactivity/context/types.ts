// 统一上下文入口（Context Packet）—— 类型定义。
//
// 定位（2026-12-22 复核后的取舍）：不另起一套上下文模型。
//   - 既有 `context-snapshot.ts` 的 SharedContextSnapshot 就是「共享上下文」的
//     事实标准（presence / place / activity / mood / idleMinutes / openLoops /
//     recentTurns / findings ... + version + 人话格式器），本模块**直接以它为主干**；
//   - 本模块只做既有路线做不到的三件事：
//       1) 注册制 Provider：把散在各处的读取（共享快照、时钟、以后接入的节律/画像/预算）
//          收成「一个唯一读取口」；
//       2) 扩展分区 extra：共享快照覆盖不到的层（now / rhythm / memory / obligations /
//          agentSelf / budget）挂在旁边，不改 SharedContextSnapshot 的既有形状；
//       3) 统一证据平铺 + 降级/过期诊断，供回执闸与审计直接消费。

import type { SharedContextSnapshot } from "../context-snapshot.js";
import type { EvidenceItem } from "../grounding.js";

/**
 * 扩展分区（共享快照之外的层）。
 * 共享快照本身是「主干」，Provider 以 layer: "shared" 往它里面填字段。
 */
export type ContextLayer =
  | "now" // 时间 / 时段 / 静默窗口
  | "rhythm" // 作息节律画像（睡眠 / 起床 / 专注 / 通勤 / 加班 / 空闲可打扰度）
  | "where" // 行踪补充：是否在旅游/出行、所在地点、行程阶段（共享快照 place 之外的语义层）
  | "memory" // 人格 / 画像 / 长期记忆
  | "obligations" // 日程 / 待办 / 目标
  | "agentSelf" // Agent 自身状态（负载 / 今日经历）
  | "budget"; // 频控余量 / 抑制 / 今天已说过的话

export const CONTEXT_LAYERS: readonly ContextLayer[] = [
  "now",
  "rhythm",
  "where",
  "memory",
  "obligations",
  "agentSelf",
  "budget",
];

/** Provider 的目标层：主干的共享快照（shared）或扩展分区。 */
export type ContextProviderLayer = "shared" | ContextLayer;

export const CONTEXT_PROVIDER_LAYERS: readonly ContextProviderLayer[] = ["shared", ...CONTEXT_LAYERS];

export type ContextProviderContext = {
  actorId: string;
  /** 打包时刻（ms） */
  at: number;
  /** 同一时刻的 Date（本地时区口径由 provider 自己决定） */
  now: Date;
};

/**
 * provider 产出一块数据（可浅合并的纯对象）。
 * - layer: "shared" 时，value 的键就是 SharedContextInput 的字段；
 * - 其余 layer 时，value 直接并进该扩展分区的 value。
 */
export type ContextProviderOutcome = {
  value: Record<string, unknown>;
  /** 观测时刻（ms）；缺省 = 本次打包时刻 */
  observedAt?: number;
  /** 过期时刻（ms）：早于打包时刻视为过期丢弃（框架统一判定，provider 不必各自判新鲜度） */
  validUntil?: number;
  /** 扁平证据（喂回执闸）；缺省由 Service 从数据包平铺导出 */
  evidence?: EvidenceItem[];
};

export type ContextProvider = {
  /** 稳定 id；同 id 重复注册 = 覆盖（运行期可替换） */
  id: string;
  layer: ContextProviderLayer;
  /** 一句话说明（诊断/全景用） */
  description: string;
  /** 同层内合并顺序：数字小的先算，后来者同名键覆盖前者；缺省 100 */
  order?: number;
  /** 当前无数据时给诊断用的原因（如「物理设备未接入」） */
  emptyReason?: string;
  /** 只读、零 LLM；返回 null = 当前没有数据（不算故障） */
  collect(ctx: ContextProviderContext): ContextProviderOutcome | null | Promise<ContextProviderOutcome | null>;
};

export type ContextSection = {
  value: Record<string, unknown>;
  /** 该层最新一条数据的观测时刻（ms） */
  observedAt: number;
  /** 贡献过数据的 provider id */
  sources: string[];
};

export type ContextProviderReport = {
  id: string;
  layer: ContextProviderLayer;
  status: "ok" | "empty" | "error";
  /** 本次 collect 耗时（ms） */
  ms: number;
  reason?: string;
};

export type ContextPacket = {
  actorId: string;
  /** 打包时刻（ms） */
  at: number;
  /** 内容版号（共享快照版号 + 扩展分区事实；不含时钟）——提案 evidence 记它，可归因 */
  version: string;
  /** 主干：既有共享上下文快照（原样复用 SharedContextSnapshot，含它自己的 version） */
  shared: SharedContextSnapshot;
  /** 扩展分区：有数据才有 key（空层不出现在这里） */
  extra: Partial<Record<ContextLayer, ContextSection>>;
  /** 扁平证据（回执闸口径：高危 token / 天气词必须在这里找得到） */
  evidence: EvidenceItem[];
  /** 每个 provider 本次打包的结果（诊断 / 降级可归因） */
  providers: ContextProviderReport[];
};

/** 读某扩展分区的类型化助手（缺省返回 undefined）。 */
export function contextSectionValue<T = Record<string, unknown>>(
  packet: ContextPacket,
  layer: ContextLayer,
): T | undefined {
  return packet.extra[layer]?.value as T | undefined;
}