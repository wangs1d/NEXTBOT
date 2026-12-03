// 简报评估器（BriefingEvaluator，2026-12-03，对齐 Muse「一批只评估一次」）。
//
// 之前的问题：后台每扫到一条（短信/邮件/日程变动）就各自组一条提案、各自判一次要不要说。
// 8 条消息 = 8 次判断 = 8 条候选，用户看到的是「一扫描到就推送」。
//
// 现在扫描类触发源只做一件事：把发现丢进这里（intake），不判断、不投递。
// 到一个窗口（默认 min(合并窗口, 10 分钟)）或攒够 4 条时 flush 一次：
//   1. 按事由去重、按过期时间丢弃；
//   2. 一次评估：有值得说的 → 合成**一条**「顺手说几件」；全是低价值 → 一条都不发；
//   3. 逐项把事由标记成「已说」（broker 用 topicIds 记账），同一件事不会明天又来。
//
// 设计上不新增定时器：flush 挂在管道的既有 30s tick 上（onFlush）。
import { createHash } from "node:crypto";
import type { ProactiveImportance, ProactiveProposal } from "./pipeline-types.js";
import { readJson, writeJson } from "./persist-file.js";
import { mergeDistinctLines } from "./text-duplicate.js";

export type BriefingItem = {
  actorId: string;
  kind: string;
  title: string;
  summary: string;
  importance: ProactiveImportance;
  evidence: string[];
  source: string;
  /** 事由 id（扫描器能识别出来就带；没有则由管道在提交时归并） */
  topicId?: string;
  subject?: string;
  expiresAt?: number;
  /** 需要用户拍板（有它就一定值得开口） */
  needsUser?: boolean;
  at: number;
};

type Persisted = { items: BriefingItem[] };

export type BriefingEvaluatorDeps = {
  now: () => number;
  /** 每档的合并窗口（通常直接取 FrequencyGovernor.mergeWindowMsOf） */
  windowMsOf: (actorId: string) => number;
  /** 一次评估最多合几条（超出的留到下一批，不丢） */
  maxPerBriefing?: number;
  /** 提交一条简报提案（通常 pipeline.submitProposal） */
  submit: (p: ProactiveProposal) => void;
  /** 全部都是低价值发现时的落点：「想法 / 动态」 */
  onIdeaItem?: (item: BriefingItem) => void;
  /** 把发现归到「这件事」上（管道提供的 ensureTopic）；不注入则不做事由判定 */
  resolveTopic?: (item: BriefingItem) => string | undefined;
  /** 这件事是否还在冷静期（已说过）；在冷静期的发现直接丢弃，不进简报 */
  isCooling?: (topicId: string) => boolean;
  path?: string;
};

const DEFAULT_MAX_PER_BRIEFING = 4;
/** 扫描类批量的最长等待：合并窗口再长也不让「刚扫到的日程变动」等半小时 */
const MAX_WAIT_MS = 10 * 60_000;
/** 单 actor 最多攒多少条（防止一次性刷屏，超出的下一轮再说） */
const MAX_QUEUE_PER_ACTOR = 12;

const RANK: Record<ProactiveImportance, number> = { critical: 0, high: 1, medium: 2, low: 3 };

function normalize(text: string): string {
  return String(text ?? "").replace(/\s+/g, "").slice(0, 120);
}

function hash(input: string): string {
  return createHash("sha1").update(input).digest("hex").slice(0, 10);
}

/** 把一批发现写成一条人话：短、可扫读，编号让用户能回「第 2 条」 */
export function composeBriefingText(items: BriefingItem[]): string {
  const lines = mergeDistinctLines(items.map((i) => String(i.summary ?? "").trim())).split("\n");
  if (lines.length === 1) return lines[0] ?? "";
  const numbered = lines.slice(0, 6).map((line, i) => `${i + 1}. ${line}`);
  return `顺手说几件：\n${numbered.join("\n")}`.slice(0, 400);
}

export class BriefingEvaluator {
  private items: BriefingItem[] = [];
  private dirty = false;

  constructor(private readonly deps: BriefingEvaluatorDeps) {
    if (!deps.path) return;
    const raw = readJson<Persisted>(deps.path, { items: [] });
    this.items = Array.isArray(raw.items) ? raw.items : [];
  }

  /** 收下一条发现（不判断、不投递）。同事由同事由合并，只保留最新正文。 */
  intake(raw: BriefingItem): void {
    // 事由 + 冷静期：说过的事不再进简报（否则同一批内容明天又报一遍）
    const item = { ...raw };
    if (!item.topicId) {
      try {
        const id = this.deps.resolveTopic?.(item);
        if (id) item.topicId = id;
      } catch {
        /* 归并失败按无事由处理 */
      }
    }
    if (item.topicId && this.deps.isCooling?.(item.topicId)) {
      // 这件事最近已经说过了（不管是通过简报还是单条）：直接丢，不再进简报
      console.log(`[Briefing] 跳过已说过的事由 topic=${item.topicId} kind=${item.kind}`);
      return;
    }
    const existing = this.items.findIndex(
      (x) =>
        x.actorId === item.actorId &&
        normalize(x.summary) === normalize(item.summary) &&
        (x.topicId ?? x.subject ?? "") === (item.topicId ?? item.subject ?? ""),
    );
    if (existing >= 0) {
      this.items[existing] = { ...item, at: Math.min(item.at, this.items[existing]!.at) };
    } else {
      this.items.push(item);
    }
    const mine = this.items.filter((x) => x.actorId === item.actorId);
    if (mine.length > MAX_QUEUE_PER_ACTOR) {
      const drop = mine.slice(0, mine.length - MAX_QUEUE_PER_ACTOR);
      this.items = this.items.filter((x) => !drop.includes(x));
    }
    this.dirty = true;
    this.flush(this.deps.now());
  }

  /** 每个 tick 调用：到窗口/攒够就评估一次。 */
  flush(now = this.deps.now()): void {
    const actors = [...new Set(this.items.map((i) => i.actorId))];
    for (const actorId of actors) {
      const mine = this.items.filter((i) => i.actorId === actorId);
      if (mine.length === 0) continue;
      // 过期（如「20 分钟后的会」已经开了）：直接丢，不要拿旧信息占开口额度
      const alive = mine.filter((i) => i.expiresAt === undefined || i.expiresAt > now);
      const expired = mine.filter((i) => !alive.includes(i));
      if (expired.length) {
        this.items = this.items.filter((i) => !expired.includes(i));
        this.dirty = true;
      }
      if (alive.length === 0) continue;
      const window = Math.min(this.deps.windowMsOf(actorId), MAX_WAIT_MS);
      const oldest = Math.min(...alive.map((i) => i.at));
      const due = alive.length >= (this.deps.maxPerBriefing ?? DEFAULT_MAX_PER_BRIEFING) || now - oldest >= window;
      if (!due) continue;
      this.evaluate(actorId, alive, now);
    }
    if (this.dirty) this.persist();
  }

  private evaluate(actorId: string, items: BriefingItem[], now: number): void {
    const cap = this.deps.maxPerBriefing ?? DEFAULT_MAX_PER_BRIEFING;
    const sorted = [...items].sort(
      (a, b) => RANK[a.importance] - RANK[b.importance] || a.at - b.at,
    );
    const batch = sorted.slice(0, cap);
    // 只移走本次评估的这批；超出 cap 的留在队里等下一批（不丢）
    this.items = this.items.filter((i) => !batch.includes(i));
    this.dirty = true;

    const speakable = batch.some((i) => i.importance !== "low" || i.needsUser === true);
    if (!speakable) {
      // 全是「知道也行、不知道也没事」的发现：一条消息都不发，落想法面
      for (const item of batch) {
        try {
          this.deps.onIdeaItem?.(item);
        } catch {
          /* 想法落库失败不影响后续 */
        }
      }
      return;
    }

    const text = composeBriefingText(batch);
    const importance = batch.reduce<ProactiveImportance>(
      (acc, i) => (RANK[i.importance] < RANK[acc] ? i.importance : acc),
      "low",
    );
    const bucket = Math.floor(now / Math.max(1, Math.min(this.deps.windowMsOf(actorId), MAX_WAIT_MS)));
    const topicId = `briefing:${actorId}:${Math.floor(now / 86_400_000)}`;
    this.deps.submit({
      proposalId: `p_briefing_${hash(`${actorId}|${bucket}`)}`,
      actorId,
      kind: "briefing",
      // 这批是「后台盯到的事」：走必达层不被社交预算挤掉，但仍受全局间隔与每日上限约束
      tier: "must",
      importance,
      dedupKey: `briefing:${actorId}:${bucket}`,
      topicId,
      // 这条消息覆盖的事由逐项记账：下次同一件事再被扫到，直接进「已说过」
      topicIds: [...new Set(batch.map((i) => i.topicId).filter((x): x is string => !!x))],
      // 简报本身就是批处理结果，不再二次压合并窗口（否则等于排两次队）
      mergeHoldExempt: true,
      title: "",
      summary: text,
      directText: text,
      evidence: [
        "briefing_evaluator",
        `items=${batch.length}`,
        ...batch.map((i) => `src=${i.source}`),
      ],
      createdAt: now,
      source: "briefing",
    });
  }

  /** 诊断：还攒着多少条、分别是哪来的 */
  snapshot(): Array<{ actorId: string; pending: number; oldestAt: number | null }> {
    const map = new Map<string, BriefingItem[]>();
    for (const i of this.items) {
      const list = map.get(i.actorId) ?? [];
      list.push(i);
      map.set(i.actorId, list);
    }
    return [...map].map(([actorId, list]) => ({
      actorId,
      pending: list.length,
      oldestAt: list.length ? Math.min(...list.map((i) => i.at)) : null,
    }));
  }

  private persist(): void {
    if (!this.deps.path) return;
    writeJson(this.deps.path, { items: this.items });
    this.dirty = false;
  }
}
