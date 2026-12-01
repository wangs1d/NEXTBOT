/**
 * visible 工具集数量预算（2026-11-05 首字延迟治理）。
 *
 * 分工说明（重要）：
 *   顺序稳定化**已经由** `stabilizeToolOrderForSession` 在 tool-loop 内部做了
 *   （2026-10-12 P0 + 2026-10-22 lock 模式修正，见 test/session-tool-order-stability.test.ts
 *   的历史契约）。本模块不再重复实现那一层，只补它没有的一件：**数量上限**。
 *
 * 为什么需要数量上限：
 *   lock 模式为保证前缀逐字节复用，契约是「只增不减」——首轮若解析出 25 个可见
 *   工具，整场会话都保持 25 个。而 prefill 成本与工具数近似线性（实测 GLM-5.3-flash：
 *   0 工具 1.6s、25 工具 4.7-7.1s）。顺序稳定解决了「缓存打不中」，但没解决
 *   「缓存命中的内容本身就太大」。
 *
 * 裁谁（安全边界，比省 token 更重要）：
 *   - `CHAT_LANE_CORE_NAMES` 常驻集合**永不裁剪**：这些是「模型看不到就会嘴硬
 *     没权限」的工具（clock/weather/messages/profile.update 等），历史上裁掉它们
 *     引发过事故，不能为了延迟再犯。
 *   - 其余按传入顺序填充剩余额度。传入顺序即相关性排序，尾部是 BM25 弱命中。
 *   - 被裁掉≠不可达：它们仍在 searchableTools 里，模型可经 tool_discover 召回。
 *
 * 回滚：AGENT_TOOL_VISIBLE_BUDGET=off；上限用 AGENT_TOOL_VISIBLE_CAP 调（默认 18）。
 */

import type { ChatCompletionTool } from "openai/resources/chat/completions";
import { CHAT_LANE_CORE_NAMES } from "./lane-tool-sets.js";
import { TOOL_FACE_META_NAMES } from "../tools/tool-search/core-tools.js";

/**
 * 默认额度余量：常驻与元工具之外，再允许多带几个「本轮命中」的业务工具。
 *
 * 2026-12-01 定档（cap = 常驻 14 + 元工具 2 + 余量 8 = **24**）。
 * 依据：
 *   - 域召回准确率是当前的真实短板（离线自召回 aliases@1 只有 ~45%），
 *     多带几个命中的代价（~450 token / 0.15s 每个）小于多一次 discover 往返
 *     （1.5~4s），24 是"召回优先"取向下的合理位置；
 *   - 常驻 14 实测 ≈5,637 token，余量 8 × 平均 491 ≈ 3,900，合计 ≈9.5k；
 *     配上 schema 瘦身（描述压首句）后可回落到 ≈6k；
 *   - 上限 48 是硬顶（会话锁），24 给它留一倍空间。
 * 想更省 token：`AGENT_TOOL_VISIBLE_CAP` 调小；想更全召回：调大。
 */
const DEFAULT_EXTRA_BUDGET = 8;

/**
 * 非核心工具的 token 预算（默认 1,800）。
 *
 * 为什么还要 token 预算：工具 schema 体量差 10 倍（calendar 1,798 vs obs_recall 280），
 * 只数个数会出现"4 个胖工具塞进来 = 6 个瘦工具"的等价溢出。常驻集合不参与此预算
 * （它们不可裁），预算只约束「额外命中」这一层。
 * `AGENT_TOOL_VISIBLE_TOKEN_BUDGET=0` 关闭。
 */
function resolveExtraTokenBudget(): number {
  const raw = process.env.AGENT_TOOL_VISIBLE_TOKEN_BUDGET?.trim();
  if (!raw) return 4000;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 4000;
}

/** 单工具 schema 的 token 估算（与项目其他估算口径一致：字符数 / 3.2）。 */
export function estimateToolTokens(tool: ChatCompletionTool): number {
  if (tool.type !== "function") return 0;
  try {
    return Math.ceil(JSON.stringify(tool.function).length / 3.2);
  } catch {
    return 0;
  }
}

const CORE_NAMES: ReadonlySet<string> = new Set(CHAT_LANE_CORE_NAMES);

function isEnabled(): boolean {
  return process.env.AGENT_TOOL_VISIBLE_BUDGET?.trim().toLowerCase() !== "off";
}

/** visible 数量上限；AGENT_TOOL_VISIBLE_CAP 正整数覆盖，0/非法回落 常驻+元工具+余量。 */
export function resolveVisibleToolCap(): number {
  const raw = process.env.AGENT_TOOL_VISIBLE_CAP?.trim();
  const n = raw ? Number.parseInt(raw, 10) : NaN;
  if (Number.isFinite(n) && n >= 4) return n;
  return CORE_NAMES.size + TOOL_FACE_META_NAMES.size + DEFAULT_EXTRA_BUDGET;
}

function toolNameOf(tool: ChatCompletionTool): string {
  return tool.type === "function" ? (tool.function?.name ?? "") : "";
}

/**
 * 轮内可见面增长统计（2026-12-01）。
 *
 * 此前 cap 只在解析期生效，工具循环里 discover 转正不受约束（硬顶 48），
 * 会话中后期可见面单调上涨。这里记录增长/淘汰/拒绝三类事件，用于回答
 * "cap 20 与 48 到底差多少 token、换回多少前缀命中"。
 */
const faceGrowthStats = { grown: 0, evicted: 0, rejected: 0, lastTurnGrown: 0 };

export function recordFaceGrowth(kind: "grown" | "evicted" | "rejected"): void {
  faceGrowthStats[kind] += 1;
  if (kind === "grown") faceGrowthStats.lastTurnGrown += 1;
}

/** 每轮开头重置「本轮增长数」，便于按轮观测。 */
export function noteTurnStart(): void {
  faceGrowthStats.lastTurnGrown = 0;
}

export function visibleFaceGrowthStats(): {
  grown: number;
  evicted: number;
  rejected: number;
  lastTurnGrown: number;
} {
  return { ...faceGrowthStats };
}

/**
 * 轮内转正的容量裁决（纯函数，便于单测）。
 *
 * - `needed=false`：还装得下，直接追加。
 * - `needed=true, victim=null`：装不下且没有可淘汰对象 → 放弃本次转正
 *   （宁可这次不加载，也不动常驻/桥工具——它们是"看不到就嘴硬"的兜底面）。
 * - `needed=true, victim`：淘汰该工具腾出槽位（最久未转正且本轮未调用）。
 */
export function chooseFaceEviction(input: {
  faceSize: number;
  cap: number;
  promotedOrder: readonly string[];
  isProtected: (name: string) => boolean;
  isCalled: (name: string) => boolean;
}): { needed: boolean; victim: string | null } {
  if (input.faceSize + 1 <= input.cap) return { needed: false, victim: null };
  const victim = input.promotedOrder.find(
    (name) => !input.isProtected(name) && !input.isCalled(name),
  );
  return { needed: true, victim: victim ?? null };
}

/**
 * 按数量 + token 预算裁剪 visible 工具集。不改变相对顺序（顺序由 tool-loop 冻结），
 * 只决定「留下哪些」。
 *
 * 三段式：
 *   1. 常驻集合全量保留（永不裁；它们是"看不到就嘴硬"的兜底）；
 *   2. 剩余槽位按传入顺序（= 相关性排序）填充，且累计 token 不超过额外预算；
 *   3. 按原始顺序输出，避免把 core 提到队首打乱前缀。
 *
 * @param visible 本轮解析出的可见工具，顺序即相关性排序。
 */
export function applyVisibleToolBudget(visible: ChatCompletionTool[]): ChatCompletionTool[] {
  if (!isEnabled()) return visible;
  const cap = resolveVisibleToolCap();
  const extraTokenBudget = resolveExtraTokenBudget();

  const kept: ChatCompletionTool[] = [];
  const deferred: ChatCompletionTool[] = [];
  const seen = new Set<string>();
  for (const tool of visible) {
    const name = toolNameOf(tool);
    if (name && seen.has(name)) continue;
    if (name) seen.add(name);
    if (name && CORE_NAMES.has(name)) kept.push(tool);
    else deferred.push(tool);
  }
  if (kept.length >= cap && extraTokenBudget > 0) {
    // 常驻自身就超 cap：只截常驻（极端配置），不再追加。
    const names = new Set(kept.slice(0, cap).map(toolNameOf));
    return visible.filter((tool) => names.has(toolNameOf(tool)));
  }

  const out = kept.slice(0, cap);
  let extraTokens = 0;
  for (const tool of deferred) {
    if (out.length >= cap) break;
    const cost = estimateToolTokens(tool);
    if (extraTokenBudget > 0 && extraTokens + cost > extraTokenBudget) break;
    extraTokens += cost;
    out.push(tool);
  }
  if (out.length === visible.length) return visible;
  // 保序输出：按原始 visible 顺序过滤。
  const keepNames = new Set(out.map(toolNameOf).filter(Boolean));
  return visible.filter((tool) => keepNames.has(toolNameOf(tool)));
}

/** 观测：一次裁剪后的构成（常驻数 / 额外数 / 额外 token），供日志与基准使用。 */
export function summarizeVisibleBudget(visible: ChatCompletionTool[], kept: ChatCompletionTool[]): {
  total: number;
  residents: number;
  extras: number;
  extra_tokens: number;
  cap: number;
  extra_budget: number;
} {
  const residentNames = new Set(CORE_NAMES);
  let extras = 0;
  let extraTokens = 0;
  for (const tool of kept) {
    const name = toolNameOf(tool);
    if (residentNames.has(name)) continue;
    extras += 1;
    extraTokens += estimateToolTokens(tool);
  }
  return {
    total: kept.length,
    residents: kept.length - extras,
    extras,
    extra_tokens: extraTokens,
    cap: resolveVisibleToolCap(),
    extra_budget: resolveExtraTokenBudget(),
  };
}
