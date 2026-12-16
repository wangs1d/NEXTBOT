import { readFileSync } from "node:fs";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { resolveDataPath } from "../config/data-dir.js";
import { getCalendarDay, getShortTermMemoryConfig } from "./short-term-memory-config.js";
import { redactSensitiveText } from "../utils/redact.js";
import { isProfileExtractHint } from "../agentic-memory/unified-extractor.js";

/** per-actor 序号计数器文件（WAL 目录根；日期文件过滤不会把它误读成 WAL 数据） */
const SEQ_COUNTER_FILE = "seq-counter.json";
/**
 * per-actor 统一时间线排序键计数器（2026-12-16 消息顺序统一）：
 * 严格单调递增的毫秒时间戳（epoch ms）。所有可见消息（用户、语音条、正文/分泡、
 * 主动消息、提醒卡、接听卡…）在服务端生成或落账时都从这里取 order；实时 WS、
 * 历史接口、WAL 行共用同一个值。与旧消息的 timestamp（同样是 epoch ms）在同一
 * 数值域，客户端统一按 `order ?? timestamp` 排序，新旧混合也不会错位。
 */
const ORDER_COUNTER_FILE = "order-counter.json";

/**
 * WAL 账号目录名净化（2026-12-13 账号隔离）：只留文件名安全字符，
 * 邮箱里的 @ 保留便于肉眼辨认。空 actorId 落 `_no_actor` 桶，
 * 绝不回到「所有人共用一份」的根目录。
 */
export function walActorSlug(actorId: string): string {
  const raw = String(actorId ?? "").trim();
  if (!raw) return "_no_actor";
  return raw.replace(/[^a-zA-Z0-9@._-]/g, "_").slice(0, 120);
}

/** 某账号的 WAL 目录：<walDir>/actors/<actor>/（每个账号一个独立目录）。 */
export function walActorDirOf(baseDir: string, actorId: string): string {
  return join(baseDir, "actors", walActorSlug(actorId));
}

async function persistJsonAtomic(dir: string, file: string, value: unknown): Promise<void> {
  await mkdir(dir, { recursive: true });
  const target = join(dir, file);
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  await writeFile(tmp, JSON.stringify(value), "utf8");
  await rename(tmp, target);
}

/** Agent 语音条（微信式可重播语音消息）的持久化载荷。 */
export type VoiceMessagePayload = {
  messageId: string;
  mediaUrl: string;
  durationMs: number;
  transcript?: string;
  provider?: string;
};

export type TurnWalEntry = {
  ts: string;
  actorId: string;
  /**
   * 所属对话线程（2026-12-14 统一消息日志）：
   * 主会话 = actorId，旁聊 = `side:<actor>:<id>`，笔记 = `notes:<actor>`。
   * 缺省按主会话处理（升级前的旧行没有这个字段）。
   * 历史接口按它做线程隔离回放，所有线程共用同一份 per-actor 日志。
   */
  threadId?: string;
  userText: string;
  assistantText: string;
  /**
   * 服务端分配的消息序号（2026-12-13，对齐主流 IM）：每个账号一个单调递增
   * 计数器，消息落库那一刻分配，代表「到达顺序」。客户端增量同步只认它
   * （给我序号大于 N 的消息），不再依赖内容时间戳——提醒按触发时刻回填、
   * 乱序追加、时钟偏差都不会让增量漏掉或重复。升级前的旧行没有序号。
   */
  seq?: number;
  /**
   * 最近一次回填/定稿的版本序号（2026-12-14，对齐主流 IM 的按版本增量同步）：
   * 入口行先落（seq = 到达序号），收尾回填正文时 seq 不变、updatedSeq 推进。
   * 增量同步必须按 max(seq, updatedSeq) 过滤——否则「先拉到入口行、游标已
   * 推过去、之后才回填的回复」永远拉不到（回复被吞）。
   */
  updatedSeq?: number;
  /**
   * 助手正文首次上屏/定稿的时刻（epoch ms，2026-12-16 语音条顺序根修）：
   * 同轮里 Agent 可能先推语音条（独立 WAL 行，seq 落在入口行之后），再把
   * 正文回填进入口行。入口行 ts 是用户提问时刻，历史接口若继续用 ts+1 当
   * 正文时刻，客户端按时间戳排序会把「先语音、后文字」重排成「文字在前、
   * 语音条在最后」。记录正文实际出现时刻，历史回填即可按真实先后排序。
   */
  replyTs?: number;
  /**
   * 统一时间线排序键（epoch ms，2026-12-16 顺序统一）：本行所有可见内容的
   * 基准顺序。入口行 = 用户消息；语音条/主动消息行 = 该条消息；历史接口与
   * 实时 WS 下发同一个值，客户端不再靠各自的时间戳猜顺序。
   */
  order?: number;
  /**
   * 本轮助手回复/分泡的统一时间线排序键（epoch ms）：首块正文发出时由统一
   * 计数器分配，写入时取更早值。它晚于同轮先发出的语音条，历史回填即可与
   * 实时渲染保持完全一致。
   */
  replyOrder?: number;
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
  bubbles?: Array<{ id: string; text: string; order?: number }>;
  /**
   * 摘要卡（2026-12-11 卡片历史统一）：正文里的 ContentSummary 块在出口被
   * 抽成 side-channel，WAL 不落的话重装/换设备后整张摘要卡消失。
   */
  summaryCard?: Record<string, unknown>;
  /** 中途推送的结构化卡（购物登录/支付扫码等），供历史回填按原样重建。 */
  pushedCards?: unknown[];
  /**
   * Agent 语音条（2026-12-16 语音条持久化）：voice.send_message 落地的可重播语音消息。
   * 一条语音一行（messageId = 语音消息 id），历史接口原样透传，客户端据此重建语音气泡。
   * 此前语音条只活在 WS 事件与本地库里，重启/换设备/旁聊历史回填都会丢。
   */
  voiceMessage?: VoiceMessagePayload;
};

/**
 * 回合预写日志（WAL）：每轮先 append JSONL，再更新内存 digest，防崩溃丢当天对话。
 */
export class TurnWalService {
  private readonly config = getShortTermMemoryConfig();
  /** 同进程写串行化：append 与 replace 都落在同一天文件，交错会互相覆盖。 */
  private writeChain: Promise<unknown> = Promise.resolve();
  /**
   * per-actor 序号计数器（2026-12-13）。与消息行一样落在 WAL 目录
   * （seq-counter.json），每次分配后原子写回；首次使用时从磁盘恢复，并用
   * 最近两天 WAL 行里的最大序号兜底——进程在「追加消息行」与「写回计数器」
   * 之间被杀时，计数器可能落后于已落盘的消息行。
   */
  private seqCounters: Record<string, number> | null = null;
  /** per-actor 统一时间线排序键计数器（epoch ms，严格单调）。 */
  private orderCounters: Record<string, number> | null = null;
  private orderRecoveredActors = new Set<string>();

  /** 读取排序键计数器并用最近两天 WAL 行里的最大 order 兜底恢复。 */
  private ensureOrderCounters(actorId: string, baseDir: string): void {
    if (!this.orderCounters) {
      let counters: Record<string, number> = {};
      try {
        const parsed = JSON.parse(readFileSync(join(baseDir, ORDER_COUNTER_FILE), "utf8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          counters = parsed as Record<string, number>;
        }
      } catch {
        /* 计数器文件不存在 = 首次运行 */
      }
      this.orderCounters = counters;
      this.orderRecoveredActors = new Set<string>();
    }
    if (this.orderRecoveredActors.has(actorId)) return;
    this.orderRecoveredActors.add(actorId);
    const counters = this.orderCounters;
    const bump = (value: unknown): void => {
      if (typeof value === "number" && Number.isFinite(value) && value > (counters[actorId] ?? 0)) {
        counters[actorId] = value;
      }
    };
    bump(counters[actorId]);
    const actorDir = walActorDirOf(baseDir, actorId);
    const now = Date.now();
    for (const offsetDay of [now, now - 86_400_000]) {
      const day = `${getCalendarDay(new Date(offsetDay))}.jsonl`;
      for (const path of [join(actorDir, day), join(baseDir, day)]) {
        try {
          const raw = readFileSync(path, "utf8");
          for (const line of raw.split("\n")) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const row = JSON.parse(trimmed) as TurnWalEntry;
              if (row.actorId !== actorId) continue;
              bump(row.order);
              bump(row.replyOrder);
              if (Array.isArray(row.bubbles)) {
                for (const b of row.bubbles) bump(b?.order);
              }
            } catch {
              /* 半截行跳过 */
            }
          }
        } catch {
          /* 文件不存在 */
        }
      }
    }
  }

  /** 在写串行链内调用：为某账号分配严格单调的排序键（epoch ms）。 */
  private allocateOrderLocked(actorId: string, baseDir: string): number {
    this.ensureOrderCounters(actorId, baseDir);
    const counters = this.orderCounters!;
    const now = Date.now();
    const prev = counters[actorId] ?? 0;
    const next = now > prev ? now : prev + 1;
    counters[actorId] = next;
    return next;
  }

  /**
   * 为实时 WS 事件预分配统一排序键（同步返回，落库/历史复用同一个值）。
   * 分配后立即安排计数器落盘；即使进程在落盘前被杀，重启也会从 WAL 行恢复。
   */
  reserveOrder(actorId: string): number {
    const cleanActor = String(actorId ?? "").trim();
    const dir = resolveDataPath(this.config.walDir);
    const order = this.allocateOrderLocked(cleanActor, dir);
    void this.enqueue(async () => {
      await persistJsonAtomic(dir, ORDER_COUNTER_FILE, this.orderCounters ?? {});
    }).catch((err) => {
      console.log(`[TurnWal] 排序键计数器写回失败（忽略）: ${err}`);
    });
    return order;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(task, task);
    this.writeChain = run.catch(() => undefined);
    return run;
  }

  /** 该账号已分配到的最大序号；未启用 WAL 或从未写入时为 0。 */
  lastSeqOf(actorId: string): number {
    return this.seqCounters?.[actorId] ?? 0;
  }

  /** 在写串行链内调用：恢复计数器并分配下一个序号。 */
  private nextSeq(actorId: string, baseDir: string): number {
    if (!this.seqCounters) {
      let counters: Record<string, number> = {};
      try {
        const parsed = JSON.parse(readFileSync(join(baseDir, SEQ_COUNTER_FILE), "utf8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) counters = parsed as Record<string, number>;
      } catch {
        /* 计数器文件不存在 = 首次运行 */
      }
      // 崩溃恢复：最近两天落盘的消息行里已有的序号必须被认账（账号目录 + 旧根目录都看）
      const now = Date.now();
      const actorDir = walActorDirOf(baseDir, actorId);
      for (const offsetDay of [now, now - 86_400_000]) {
        const day = `${getCalendarDay(new Date(offsetDay))}.jsonl`;
        for (const path of [join(actorDir, day), join(baseDir, day)]) {
          try {
            const raw = readFileSync(path, "utf8");
            for (const line of raw.split("\n")) {
              const trimmed = line.trim();
              if (!trimmed) continue;
              try {
                const row = JSON.parse(trimmed) as { actorId?: string; seq?: number };
                if (row.actorId && typeof row.seq === "number" && row.seq > (counters[row.actorId] ?? 0)) {
                  counters[row.actorId] = row.seq;
                }
              } catch {
                /* 半截行跳过 */
              }
            }
          } catch {
            /* 当天/前一天文件不存在 */
          }
        }
      }
      this.seqCounters = counters;
    }
    this.seqCounters[actorId] = (this.seqCounters[actorId] ?? 0) + 1;
    return this.seqCounters[actorId]!;
  }

  /** 在 writeChain 内落一行并回写序号计数器（调用方已持有串行链）。 */
  private async appendRowLocked(
    dir: string,
    actorDir: string,
    actorId: string,
    filePath: string,
    entry: TurnWalEntry,
  ): Promise<void> {
    await mkdir(actorDir, { recursive: true });
    // 序号在写串行链内分配：并发追加也严格递增，序号顺序 = 落盘顺序
    const seqRow: TurnWalEntry =
      typeof entry.seq === "number" && entry.seq > 0 ? entry : { ...entry, seq: this.nextSeq(actorId, dir) };
    // 统一时间线排序键：未显式预分配（来自 WS 出口/语音条）的行在落盘时分配。
    const row: TurnWalEntry =
      typeof seqRow.order === "number" && seqRow.order > 0
        ? seqRow
        : { ...seqRow, order: this.allocateOrderLocked(actorId, dir) };
    await appendFile(filePath, `${JSON.stringify(row)}\n`, "utf8");
    if (typeof row.seq === "number") await this.persistSeqCounters(dir);
    await persistJsonAtomic(dir, ORDER_COUNTER_FILE, this.orderCounters ?? {});
  }

  /** 在 writeChain 内调用：把 per-actor 序号计数器原子写回（失败不影响落盘）。 */
  private async persistSeqCounters(dir: string): Promise<void> {
    if (!this.seqCounters) return;
    const tmp = `${join(dir, SEQ_COUNTER_FILE)}.tmp-${process.pid}-${Date.now()}`;
    try {
      await writeFile(tmp, JSON.stringify(this.seqCounters), "utf8");
      await rename(tmp, join(dir, SEQ_COUNTER_FILE));
    } catch (err) {
      // 计数器写回失败不影响消息落盘；重启时由 WAL 行兜底恢复
      console.log(`[TurnWal] 序号计数器写回失败（忽略）: ${err}`);
    }
  }

  async append(entry: TurnWalEntry): Promise<void> {
    if (!this.config.walEnabled) return;

    const day = getCalendarDay(new Date(entry.ts));
    // resolveDataPath 兼容 walDir 配置为绝对路径的场景
    const dir = resolveDataPath(this.config.walDir);
    const actorId = String(entry.actorId ?? "").trim();
    // 账号隔离（2026-12-13）：每个账号一个目录，落盘层面就不与其他账号混排
    const actorDir = walActorDirOf(dir, actorId);
    const filePath = join(actorDir, `${day}.jsonl`);

    const safe: TurnWalEntry = {
      ...entry,
      userText: redactSensitiveText(entry.userText),
      assistantText: redactSensitiveText(entry.assistantText),
      // T0 候选标记：正则跑在【落盘前的完整原文】上——这是画像批抽取的召回
      // 根基（此前下游统一抽取只拿到 120 字压缩残片，正则预筛形同虚设）。
      profileCandidate:
        entry.profileCandidate ?? (isProfileExtractHint(entry.userText) || entry.highSignal === true),
    };

    await this.enqueue(() => this.appendRowLocked(dir, actorDir, actorId, filePath, safe));
  }

  /**
   * 收尾回填（2026-12-14 统一消息日志，对齐主流「入库即分配序号的追加日志」）：
   *
   * 用户消息在 WS 入口就已 append 一行（含图片 URL 与 seq），收尾不再追加第二行，
   * 否则同 messageId 的重复行会被转史层按「先到者」去重、assistant 正文丢失。
   * 因此：
   *   - 本日账号文件里已有 (actorId, messageId) → 原地替换 assistantText 等字段；
   *   - 没有（HTTP / 微信桥 / 主动推送等不经过 WS 入口的轮次）→ 补 append 一行。
   */
  async appendOrUpdateAssistant(entry: TurnWalEntry): Promise<void> {
    if (!this.config.walEnabled) return;
    const target = (entry.messageId ?? "").trim();
    const now = entry.ts ? new Date(entry.ts) : new Date();
    const dir = resolveDataPath(this.config.walDir);
    const actorId = String(entry.actorId ?? "").trim();
    const actorDir = walActorDirOf(dir, actorId);
    // 跨午夜轮次：入口行可能落在前一天文件里，两天都要找
    const days = [getCalendarDay(now), getCalendarDay(new Date(now.getTime() - 86_400_000))];
    const candidatePaths = days.flatMap((day) => [
      join(actorDir, `${day}.jsonl`),
      // 兼容部署前落在根目录的旧行
      join(dir, `${day}.jsonl`),
    ]);
    const actorPath = join(actorDir, `${days[0]}.jsonl`);

    const safe: TurnWalEntry = {
      ...entry,
      userText: redactSensitiveText(entry.userText),
      assistantText: redactSensitiveText(entry.assistantText),
      profileCandidate:
        entry.profileCandidate ?? (isProfileExtractHint(entry.userText) || entry.highSignal === true),
    };

    await this.enqueue(async () => {
      // 回填本身就是一次「更新版本」：命中原地替换时 seq 不动、updatedSeq 推进，
      // 增量同步（max(seq, updatedSeq) > 游标）才能把这条补全的回复重新拉到。
      const updatedSeq = this.nextSeq(actorId, dir);
      if (target) {
        for (const filePath of candidatePaths) {
          let raw: string;
          try {
            raw = await readFile(filePath, "utf8");
          } catch {
            continue;
          }
          const replaced = replaceAssistantTextInJsonl(raw, {
            actorId,
            messageId: target,
            assistantText: safe.assistantText,
            updatedSeq,
            ...(typeof safe.replyTs === "number" ? { replyTs: safe.replyTs } : {}),
            ...(typeof safe.replyOrder === "number" ? { replyOrder: safe.replyOrder } : {}),
            ...(safe.mediaCards && safe.mediaCards.length > 0 ? { mediaCards: safe.mediaCards } : {}),
            ...(safe.userImageUrls && safe.userImageUrls.length > 0
              ? { userImageUrls: safe.userImageUrls }
              : {}),
            ...(safe.bubbles && safe.bubbles.length > 0 ? { bubbles: safe.bubbles } : {}),
            ...(safe.summaryCard ? { summaryCard: safe.summaryCard } : {}),
            ...(safe.pushedCards && safe.pushedCards.length > 0 ? { pushedCards: safe.pushedCards } : {}),
            ...(typeof safe.highSignal === "boolean" ? { highSignal: safe.highSignal } : {}),
            ...(typeof safe.profileCandidate === "boolean"
              ? { profileCandidate: safe.profileCandidate }
              : {}),
            ...(typeof safe.planExecuteUsed === "boolean"
              ? { planExecuteUsed: safe.planExecuteUsed }
              : {}),
          });
          if (replaced == null) continue;
          const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
          await writeFile(tmp, replaced, "utf8");
          await rename(tmp, filePath);
          await this.persistSeqCounters(dir);
          return;
        }
      }
      // 本账号当天的入口行不存在：补一行（非 WS 入口轮次的完整落盘路径）
      await this.appendRowLocked(dir, actorDir, actorId, actorPath, { ...safe, seq: updatedSeq });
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
    /** 助手正文首次上屏/定稿时刻（epoch ms，2026-12-16）；有值时随行补写。 */
    replyTs?: number;
    /** 助手回复/分泡的统一时间线排序键（epoch ms，2026-12-16 顺序统一）。 */
    replyOrder?: number;
    /** 本轮最终媒体卡（done 阶段构建）；有值时一并补写进 WAL 行。 */
    mediaCards?: unknown[];
    /** 用户随消息发出的照片 URL（done 阶段补写，供历史回填真实缩略图）。 */
    userImageUrls?: string[];
    /**
     * 真·分绿泡对账数组（2026-11-13）：bubbleSplitLive 轮携带
     * BubbleTracker.snapshot 一并补写进 WAL 行，供跨端历史回填逐泡重建。
     */
    bubbles?: Array<{ id: string; text: string; order?: number }>;
    /** 出口定稿的摘要卡；有值时随行补写。 */
    summaryCard?: Record<string, unknown>;
    /** 中途推送的结构化卡；有值时随行补写。 */
    pushedCards?: unknown[];
    /** 收尾回填的记忆信号（统一消息日志：入口行先落，收尾补齐判定结果）。 */
    highSignal?: boolean;
    profileCandidate?: boolean;
    planExecuteUsed?: boolean;
    now?: Date;
  }): Promise<boolean> {
    const target = entry.messageId.trim();
    if (!this.config.walEnabled || !target) return Promise.resolve(false);
    const now = entry.now ?? new Date();
    const dir = resolveDataPath(this.config.walDir);
    const actorDir = walActorDirOf(dir, entry.actorId);
    // 跨午夜轮次：WAL 入口行可能在前一天文件里，两天都找（旧根目录同样兼容）
    const days = [getCalendarDay(now), getCalendarDay(new Date(now.getTime() - 86_400_000))];
    const candidatePaths = days.flatMap((day) => [
      join(actorDir, `${day}.jsonl`),
      join(dir, `${day}.jsonl`),
    ]);

    return this.enqueue(async () => {
      // 定稿回写 = 一次更新版本（见 appendOrUpdateAssistant）：增量同步据此重拉。
      const updatedSeq = this.nextSeq(entry.actorId, dir);
      for (const filePath of candidatePaths) {
        let raw: string;
        try {
          raw = await readFile(filePath, "utf8");
        } catch {
          continue; /* 该候选文件不存在 */
        }
        const replaced = replaceAssistantTextInJsonl(raw, {
          actorId: entry.actorId,
          messageId: target,
          assistantText: redactSensitiveText(entry.assistantText),
          updatedSeq,
          ...(typeof entry.replyTs === "number" ? { replyTs: entry.replyTs } : {}),
          ...(typeof entry.replyOrder === "number" ? { replyOrder: entry.replyOrder } : {}),
          ...(entry.mediaCards ? { mediaCards: entry.mediaCards } : {}),
          ...(entry.userImageUrls && entry.userImageUrls.length > 0
            ? { userImageUrls: entry.userImageUrls }
            : {}),
          ...(entry.bubbles && entry.bubbles.length > 0 ? { bubbles: entry.bubbles } : {}),
          ...(entry.summaryCard ? { summaryCard: entry.summaryCard } : {}),
          ...(entry.pushedCards && entry.pushedCards.length > 0
            ? { pushedCards: entry.pushedCards }
            : {}),
          ...(typeof entry.highSignal === "boolean" ? { highSignal: entry.highSignal } : {}),
          ...(typeof entry.profileCandidate === "boolean"
            ? { profileCandidate: entry.profileCandidate }
            : {}),
          ...(typeof entry.planExecuteUsed === "boolean"
            ? { planExecuteUsed: entry.planExecuteUsed }
            : {}),
        });
        if (replaced == null) continue;
        // 整文件重写走临时文件 + rename，避免进程中断留下半截 JSONL
        const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
        await writeFile(tmp, replaced, "utf8");
        await rename(tmp, filePath);
        await this.persistSeqCounters(dir);
        return true;
      }
      return false;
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
    bubbles?: Array<{ id: string; text: string; order?: number }>;
    userImageUrls?: string[];
    summaryCard?: Record<string, unknown>;
    pushedCards?: unknown[];
    highSignal?: boolean;
    profileCandidate?: boolean;
    planExecuteUsed?: boolean;
    /** 回填版本序号：增量同步按 max(seq, updatedSeq) 判断是否需要重拉。 */
    updatedSeq?: number;
    /** 助手正文首次上屏/定稿时刻（epoch ms，2026-12-16）。 */
    replyTs?: number;
    /** 助手回复/分泡统一排序键（epoch ms，2026-12-16 顺序统一）。 */
    replyOrder?: number;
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
    // replyTs 语义是「正文首次上屏时刻」：定稿回填与 WS 出口补写可能并发
    // 落同一行，取更早的那个，避免后到的定稿时间把首个 chunk 时刻盖晚。
    const replyTs =
      typeof entry.replyTs === "number"
        ? typeof parsed.replyTs === "number" && parsed.replyTs > 0
          ? Math.min(parsed.replyTs, entry.replyTs)
          : entry.replyTs
        : parsed.replyTs;
    // 排序键同样是「正文/首泡首次出现」：并发回写时取更早值，避免后到的
    // 定稿回写把已发出的首泡顺序推到语音条之后。
    const replyOrder =
      typeof entry.replyOrder === "number" && entry.replyOrder > 0
        ? typeof parsed.replyOrder === "number" && parsed.replyOrder > 0
          ? Math.min(parsed.replyOrder, entry.replyOrder)
          : entry.replyOrder
        : parsed.replyOrder;
    return JSON.stringify({
      ...parsed,
      assistantText: entry.assistantText,
      ...(typeof entry.updatedSeq === "number" ? { updatedSeq: entry.updatedSeq } : {}),
      ...(typeof replyTs === "number" ? { replyTs } : {}),
      ...(typeof replyOrder === "number" ? { replyOrder } : {}),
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
      ...(typeof entry.highSignal === "boolean" ? { highSignal: entry.highSignal } : {}),
      ...(typeof entry.profileCandidate === "boolean"
        ? { profileCandidate: entry.profileCandidate }
        : {}),
      ...(typeof entry.planExecuteUsed === "boolean"
        ? { planExecuteUsed: entry.planExecuteUsed }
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
