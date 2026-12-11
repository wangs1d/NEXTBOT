import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { resolveDataPath } from "../config/data-dir.js";
import { getCalendarDay, getShortTermMemoryConfig } from "./short-term-memory-config.js";
import { redactSensitiveText } from "../utils/redact.js";
import { isProfileExtractHint } from "../agentic-memory/unified-extractor.js";

export type TurnWalEntry = {
  ts: string;
  actorId: string;
  userText: string;
  assistantText: string;
  highSignal?: boolean;
  messageId?: string;
  planExecuteUsed?: boolean;
  /** 记忆上下文：主会话 vs 笔记会话 */
  context?: "main" | "notes";
  /**
   * 画像抽取候选标记（2026-10-22 三层写入调度 T0）：
   * 对【完整 userText】跑 hint 正则（不是下游压缩残片），命中则夜间批抽取
   * 会读这条全文。缺省由 append 自动判定；测试/调用方可显式覆盖。
   */
  profileCandidate?: boolean;
  /**
   * 媒体卡（2026-11-09）：本轮 done 阶段构建，由出口 replaceAssistantText 一并补写。
   * 没有这个字段，重装/换设备后 /api/chat-data/history?full=1 回填的文字历史永远没有图片。
   * URL 指向服务端转存资产（/agent/images/*.png），卡片原样透传不脱敏。
   */
  mediaCards?: unknown[];
  /** 明日预览结构化卡片；厂商透传超长时由历史接口还原。 */
  eveningDigest?: unknown;
  /**
   * 用户随消息发出的照片 URL 列表（2026-11-18）：本会话由客户端内存字节即时
   * 渲染，但重启/换设备后字节不在了——WAL 落这份 URL 后，history 接口透传，
   * 两端据此按真实缩略图重建用户泡，替换旧的「配图 ×N」文案。
   * URL 指向服务端转存资产（/agent/images/*.png），由 WS 出口在 done 阶段
   * 连同 assistantText 一并补写（同 mediaCards/bubbles 模式）。
   * 旧行/无图轮缺省——客户端按无 URL 降级文案，完全兼容。
   */
  userImageUrls?: string[];
  /**
   * 真·分绿泡对账数组（2026-11-13）：本轮分泡的 {id, text} 快照，来源
   * BubbleTracker.snapshot，仅在 bubbleSplitLive（真实分泡且未塌缩/撤回/
   * 单泡接管）的轮次由出口 replaceAssistantText 补写。
   *
   * 动机：分泡结构此前只活在当轮内存 + 客户端本地 Isar；WAL 只落合并
   * assistantText → 重装/换设备后历史回填必然「整轮塌成单泡内分段」。
   * bubbles 落盘后，history 接口透传，客户端回填按泡重建多条消息。
   * 旧行/非分泡轮缺省——客户端按无 bubbles 降级单泡，完全兼容。
   */
  bubbles?: Array<{ id: string; text: string }>;
  /**
   * 摘要卡（2026-12-11 卡片历史统一）：正文里的 ContentSummary 块在出口被
   * 抽成 side-channel，WAL 不落的话重装/换设备后整张摘要卡消失。
   */
  summaryCard?: Record<string, unknown>;
  /** 中途推送的结构化卡（购物登录/支付扫码等），供历史回填按原样重建。 */
  pushedCards?: unknown[];
};

/**
 * 回合预写日志（WAL）：每轮先 append JSONL，再更新内存 digest，防崩溃丢当天对话。
 */
export class TurnWalService {
  private readonly config = getShortTermMemoryConfig();
  /** 同进程写串行化：append 与 replace 都落在同一天文件，交错会互相覆盖。 */
  private writeChain: Promise<unknown> = Promise.resolve();

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(task, task);
    this.writeChain = run.catch(() => undefined);
    return run;
  }

  async append(entry: TurnWalEntry): Promise<void> {
    if (!this.config.walEnabled) return;

    const day = getCalendarDay(new Date(entry.ts));
    // resolveDataPath 兼容 walDir 配置为绝对路径的场景
    const dir = resolveDataPath(this.config.walDir);
    const filePath = join(dir, `${day}.jsonl`);

    const safe: TurnWalEntry = {
      ...entry,
      userText: redactSensitiveText(entry.userText),
      assistantText: redactSensitiveText(entry.assistantText),
      // T0 候选标记：正则跑在【落盘前的完整原文】上——这是画像批抽取的召回
      // 根基（此前下游统一抽取只拿到 120 字压缩残片，正则预筛形同虚设）。
      profileCandidate:
        entry.profileCandidate ?? (isProfileExtractHint(entry.userText) || entry.highSignal === true),
    };

    await this.enqueue(async () => {
      await mkdir(dir, { recursive: true });
      await appendFile(filePath, `${JSON.stringify(safe)}\n`, "utf8");
    });
  }

  /**
   * 用「出口定稿文本」覆盖本轮的 assistantText（2026-10-24）。
   *
   * 动机：WAL 在 turn-finalizer 里落的是模型原始文本，而确定性卡片
   * （行程卡/简报卡）与协议标记剥离都发生在 WS 出口更晚的一步。结果
   * 聊天记录回放（/api/chat-data/history?full=1）里既没有行程卡，又会把
   * [RENDER_HINT]/[NEXT_UP_START] 原样漏到用户屏幕。
   *
   * 只替换 assistantText，其余字段（userText/highSignal/messageId/ts）不动；
   * 找不到匹配轮次时返回 false（跨午夜等边缘场景静默降级）。
   */
  replaceAssistantText(entry: {
    actorId: string;
    messageId: string;
    assistantText: string;
    /** 本轮最终媒体卡（done 阶段构建）；有值时一并补写进 WAL 行。 */
    mediaCards?: unknown[];
    /** 用户随消息发出的照片 URL（done 阶段补写，供历史回填真实缩略图）。 */
    userImageUrls?: string[];
    /**
     * 真·分绿泡对账数组（2026-11-13）：bubbleSplitLive 轮携带
     * BubbleTracker.snapshot 一并补写进 WAL 行，供跨端历史回填逐泡重建。
     */
    bubbles?: Array<{ id: string; text: string }>;
    /** 出口定稿的摘要卡；有值时随行补写。 */
    summaryCard?: Record<string, unknown>;
    /** 中途推送的结构化卡；有值时随行补写。 */
    pushedCards?: unknown[];
    now?: Date;
  }): Promise<boolean> {
    const target = entry.messageId.trim();
    if (!this.config.walEnabled || !target) return Promise.resolve(false);
    const day = getCalendarDay(entry.now ?? new Date());
    const filePath = join(resolveDataPath(this.config.walDir), `${day}.jsonl`);

    return this.enqueue(async () => {
      let raw: string;
      try {
        raw = await readFile(filePath, "utf8");
      } catch {
        return false;
      }
      const replaced = replaceAssistantTextInJsonl(raw, {
        actorId: entry.actorId,
        messageId: target,
        assistantText: redactSensitiveText(entry.assistantText),
        ...(entry.mediaCards ? { mediaCards: entry.mediaCards } : {}),
        ...(entry.userImageUrls && entry.userImageUrls.length > 0
          ? { userImageUrls: entry.userImageUrls }
          : {}),
        ...(entry.bubbles && entry.bubbles.length > 0 ? { bubbles: entry.bubbles } : {}),
        ...(entry.summaryCard ? { summaryCard: entry.summaryCard } : {}),
        ...(entry.pushedCards && entry.pushedCards.length > 0
          ? { pushedCards: entry.pushedCards }
          : {}),
      });
      if (replaced == null) return false;
      // 整文件重写走临时文件 + rename，避免进程中断留下半截 JSONL
      const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
      await writeFile(tmp, replaced, "utf8");
      await rename(tmp, filePath);
      return true;
    });
  }
}

/**
 * 在 JSONL 原文里把匹配 (actorId, messageId) 的那一行的 assistantText 换掉
 * （可选：一并补写本轮 mediaCards / bubbles 分泡对账数组）。未命中返回 null
 * （调用方据此跳过重写）；其余行逐字保留。
 */
export function replaceAssistantTextInJsonl(
  raw: string,
  entry: {
    actorId: string;
    messageId: string;
    assistantText: string;
    mediaCards?: unknown[];
    bubbles?: Array<{ id: string; text: string }>;
    userImageUrls?: string[];
    summaryCard?: Record<string, unknown>;
    pushedCards?: unknown[];
  },
): string | null {
  let hit = false;
  const lines = raw.split("\n").map((line) => {
    if (hit || !line.trim()) return line;
    let parsed: TurnWalEntry;
    try {
      parsed = JSON.parse(line) as TurnWalEntry;
    } catch {
      return line;
    }
    if (parsed.actorId !== entry.actorId || (parsed.messageId ?? "").trim() !== entry.messageId) {
      return line;
    }
    hit = true;
    return JSON.stringify({
      ...parsed,
      assistantText: entry.assistantText,
      ...(entry.mediaCards && entry.mediaCards.length > 0
        ? { mediaCards: entry.mediaCards }
        : {}),
      ...(entry.userImageUrls && entry.userImageUrls.length > 0
        ? { userImageUrls: entry.userImageUrls }
        : {}),
      ...(entry.bubbles && entry.bubbles.length > 0 ? { bubbles: entry.bubbles } : {}),
      ...(entry.summaryCard ? { summaryCard: entry.summaryCard } : {}),
      ...(entry.pushedCards && entry.pushedCards.length > 0
        ? { pushedCards: entry.pushedCards }
        : {}),
    });
  });
  return hit ? lines.join("\n") : null;
}

let singleton: TurnWalService | null = null;

export function getTurnWalService(): TurnWalService {
  if (!singleton) singleton = new TurnWalService();
  return singleton;
}
