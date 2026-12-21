import { readFileSync, readdirSync } from "node:fs";
import { mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { resolveDataPath } from "../config/data-dir.js";
import { getCalendarDay, getShortTermMemoryConfig } from "./short-term-memory-config.js";
import { redactSensitiveText } from "../utils/redact.js";
import { isProfileExtractHint } from "../agentic-memory/unified-extractor.js";
import {
  canonicalAssistantBubbleId,
  canonicalizeAssistantBubbles,
} from "./assistant-message-id.js";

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
  /**
   * 所属轮次锚点（2026-12-19 撤回/删除根治）：独立成行的消息（语音条等）记录
   * 产生它的那轮用户消息 id。删除该轮时按 turnId 一并记墓碑，避免「删了用户
   * 提问，语音条还留在历史里复活」。
   */
  turnId?: string;
  /**
   * 事件类型（2026-12-19 追加式事件日志）：`patch` = 对同 messageId 已有行的
   * 增量补写事件。收尾/定稿只追加 patch 行，不再读-改-写整份日期文件——没有
   * 「重写把别的行覆盖掉/写到一半被杀」的窗口，读取侧统一折叠即可。
   */
  walOp?: "patch";
  /**
   * 扩展载荷（2026-12-19 结构性保证）：以后新增的消息类型（文件、贴纸、
   * 位置……）字段放在这里，落盘时自动平铺进 WAL 行，读取侧自动收进 extra
   * 透传——不需要再改 WAL 读写代码，信封字段不可被覆盖。
   */
  payload?: Record<string, unknown>;
};

/** 把 payload 扩展字段平铺进行对象（信封字段优先，不被 payload 覆盖）。 */
function flattenEntryPayload(entry: TurnWalEntry): TurnWalEntry {
  if (!entry.payload || typeof entry.payload !== "object") return entry;
  const { payload, ...rest } = entry;
  return { ...payload, ...rest } as TurnWalEntry;
}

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
   * **该账号全部 WAL 日期文件**里的最大序号/版本序号兜底——进程在「追加消息行」
   * 与「写回计数器」之间被杀、或计数器文件落后/丢失时，序号都不会回退重复。
   *
   * 2026-12-19 根修：此前只扫「今天 + 昨天」两天，跨天或计数器丢失时序号回退，
   * 新消息拿着旧序号被 afterSeq 增量同步永久跳过（历史拉不回）。恢复扫描改为
   * 覆盖账号目录与旧根目录下的所有日期文件（新→旧）。
   */
  private seqCounters: Record<string, number> | null = null;
  private seqRecoveredActors = new Set<string>();
  /** per-actor 统一时间线排序键计数器（epoch ms，严格单调）。 */
  private orderCounters: Record<string, number> | null = null;
  private orderRecoveredActors = new Set<string>();
  /** reserveOrder 的计数器落盘合并调度（避免每次预分配都往写链塞一次全量 JSON 写）。 */
  private orderPersistScheduled = false;

  /** 列出某账号的全部 WAL 日期文件路径（账号目录 + 旧根目录），新→旧。 */
  private listActorDayFiles(baseDir: string, actorId: string): string[] {
    const actorDir = walActorDirOf(baseDir, actorId);
    const byDay = new Map<string, string[]>();
    for (const dir of [actorDir, baseDir]) {
      let names: string[] = [];
      try {
        names = readdirSync(dir).filter((n) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(n));
      } catch {
        /* 目录不存在 = 该来源没有历史 */
      }
      for (const name of names) {
        const list = byDay.get(name) ?? [];
        list.push(join(dir, name));
        byDay.set(name, list);
      }
    }
    return [...byDay.keys()]
      .sort()
      .reverse()
      .flatMap((name) => byDay.get(name)!);
  }

  /** 读取排序键计数器并用该账号全部 WAL 行里的最大 order 兜底恢复。 */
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
    for (const path of this.listActorDayFiles(baseDir, actorId)) {
      let raw: string;
      try {
        raw = readFileSync(path, "utf8");
      } catch {
        continue;
      }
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
   * 计数器落盘做 200ms 合并：预分配本身不改消息行，即使进程在落盘前被杀，
   * 重启也会从 WAL 行恢复最大值；真正落盘的消息行由 appendRowLocked 同步写回。
   */
  reserveOrder(actorId: string): number {
    const cleanActor = String(actorId ?? "").trim();
    const dir = resolveDataPath(this.config.walDir);
    const order = this.allocateOrderLocked(cleanActor, dir);
    if (!this.orderPersistScheduled) {
      this.orderPersistScheduled = true;
      const timer = setTimeout(() => {
        this.orderPersistScheduled = false;
        void this.enqueue(async () => {
          await persistJsonAtomic(dir, ORDER_COUNTER_FILE, this.orderCounters ?? {});
        }).catch((err) => {
          console.log(`[TurnWal] 排序键计数器写回失败（忽略）: ${err}`);
        });
      }, 200);
      const maybeUnref = timer as unknown as { unref?: () => void };
      if (typeof maybeUnref.unref === "function") maybeUnref.unref();
    }
    return order;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(task, task);
    this.writeChain = run.catch(() => undefined);
    return run;
  }

  /** 该账号已分配到的最大序号；未启用 WAL 或从未写入时为 0。 */
  lastSeqOf(actorId: string): number {
    const clean = String(actorId ?? "").trim();
    if (this.seqCounters && this.seqRecoveredActors.has(clean)) {
      return this.seqCounters[clean] ?? 0;
    }
    try {
      const dir = resolveDataPath(this.config.walDir);
      return this.ensureSeqCounters(clean, dir)[clean] ?? 0;
    } catch {
      return 0;
    }
  }

  /**
   * 读取并恢复某账号的序号计数器（同步）：磁盘计数器与该账号全部 WAL 行里的
   * 最大 seq / updatedSeq 取最大。只在该账号本进程首次使用时扫一次盘。
   */
  private ensureSeqCounters(actorId: string, baseDir: string): Record<string, number> {
    if (!this.seqCounters) {
      let counters: Record<string, number> = {};
      try {
        const parsed = JSON.parse(readFileSync(join(baseDir, SEQ_COUNTER_FILE), "utf8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) counters = parsed as Record<string, number>;
      } catch {
        /* 计数器文件不存在 = 首次运行 */
      }
      this.seqCounters = counters;
      this.seqRecoveredActors = new Set<string>();
    }
    if (!this.seqRecoveredActors.has(actorId)) {
      this.seqRecoveredActors.add(actorId);
      const counters = this.seqCounters;
      const bump = (value: unknown): void => {
        if (typeof value === "number" && Number.isFinite(value) && value > (counters[actorId] ?? 0)) {
          counters[actorId] = value;
        }
      };
      bump(counters[actorId]);
      for (const path of this.listActorDayFiles(baseDir, actorId)) {
        let raw: string;
        try {
          raw = readFileSync(path, "utf8");
        } catch {
          continue;
        }
        for (const line of raw.split("\n")) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const row = JSON.parse(trimmed) as { actorId?: string; seq?: number; updatedSeq?: number };
            if (row.actorId !== actorId) continue;
            bump(row.seq);
            bump(row.updatedSeq);
          } catch {
            /* 半截行跳过 */
          }
        }
      }
    }
    return this.seqCounters;
  }

  /** 在写串行链内调用：恢复计数器并分配下一个序号。 */
  private nextSeq(actorId: string, baseDir: string): number {
    const counters = this.ensureSeqCounters(actorId, baseDir);
    counters[actorId] = (counters[actorId] ?? 0) + 1;
    return counters[actorId]!;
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
    // 唯一物理写入点（结构性契约）：整条消息链路只有这一处把字节写进 WAL——
    // 入口行、patch 事件、主动消息落账、语音条全部经此。写入后立即 datasync，
    // 返回即代表内容已落到磁盘（此后进程崩溃/断电不会回退），调用方再 ack/下发；
    // 失败的写入不会返回成功，由上层撤销幂等键并允许重试。
    const fh = await open(filePath, "a");
    try {
      await fh.write(`${JSON.stringify(row)}\n`, undefined, "utf8");
      await fh.datasync();
    } finally {
      await fh.close();
    }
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

    const safe: TurnWalEntry = flattenEntryPayload({
      ...entry,
      userText: redactSensitiveText(entry.userText),
      assistantText: redactSensitiveText(entry.assistantText),
      // T0 候选标记：正则跑在【落盘前的完整原文】上——这是画像批抽取的召回
      // 根基（此前下游统一抽取只拿到 120 字压缩残片，正则预筛形同虚设）。
      profileCandidate:
        entry.profileCandidate ?? (isProfileExtractHint(entry.userText) || entry.highSignal === true),
    });

    await this.enqueue(() => this.appendRowLocked(dir, actorDir, actorId, filePath, safe));
  }


/**
   * 收尾回填（2026-12-19 追加式事件日志，结构性对齐主流 IM「只追加、不重写」）：
   *
   * 此前收尾要读-改-写整份日期文件（找到入口行替换字段 / 找不到补一行），存在
   * 三个结构性漏洞：跨天要扫全部日期文件、整文件重写期间被杀会截断丢行、新消息
   * 类型没进白名单就丢字段。现在只做一件事：**向当天日志追加一条 patch 事件**
   * （携带 messageId + updatedSeq + 本次补写字段）。首次落账的 seq 不变，读取侧
   * 折叠时 `seq = min(各行)`、`updatedSeq = max(各行)`、载荷后写覆盖、未知字段原样
   * 保留。入口行缺失（HTTP / 微信桥 / 主动推送等）时，patch 行本身就是一条完整
   * 记录，折叠会直接把它折成该轮，不再需要「找不到就补一行」的分支。
   */
  async appendOrUpdateAssistant(entry: TurnWalEntry): Promise<void> {
    if (!this.config.walEnabled) return;
    const target = (entry.messageId ?? "").trim();
    const now = entry.ts ? new Date(entry.ts) : new Date();
    const dir = resolveDataPath(this.config.walDir);
    const actorId = String(entry.actorId ?? "").trim();
    const actorDir = walActorDirOf(dir, actorId);
    const dayPath = join(actorDir, `${getCalendarDay(now)}.jsonl`);

    const safe: TurnWalEntry = flattenEntryPayload({
      ...entry,
      userText: redactSensitiveText(entry.userText),
      assistantText: redactSensitiveText(entry.assistantText),
      profileCandidate:
        entry.profileCandidate ?? (isProfileExtractHint(entry.userText) || entry.highSignal === true),
    });

    await this.enqueue(async () => {
      // 回填本身就是一次「更新版本」：seq 首次落账后不变、updatedSeq 推进，
      // 增量同步（max(seq, updatedSeq) > 游标）才能把这条补全的回复重新拉到。
      const updatedSeq = this.nextSeq(actorId, dir);
      const patch: TurnWalEntry = {
        ...safe,
        ts: now.toISOString(),
        actorId,
        userText: safe.userText ?? "",
        assistantText: safe.assistantText ?? "",
        ...(target ? { messageId: target, walOp: "patch" as const } : {}),
        seq: updatedSeq,
        updatedSeq,
      };
      await this.appendRowLocked(dir, actorDir, actorId, dayPath, patch);
    });
  }

  /**
   * 用「出口定稿文本」覆盖本轮的 assistantText（2026-10-24，2026-12-19 改为追加 patch）。
   *
   * 动机：WAL 在 turn-finalizer 里落的是模型原始文本，而确定性卡片（行程卡/
   * 简报卡）与协议标记剥离都发生在 WS 出口更晚的一步。收尾只追加一条 patch
   * 事件（messageId + updatedSeq + 定稿载荷），读取侧折叠时取最新版本；即使
   * 入口行尚未落盘或落在别的日期文件，patch 行也会被折成完整一轮——不再有
   * 「找不到匹配轮次返回 false / 整文件重写被杀」的丢消息窗口。
   */
  replaceAssistantText(entry: {
    actorId: string;
    messageId: string;
    assistantText: string;
    /** 所属对话线程（旁聊/笔记必须带上，否则 patch 行会被归到主会话）。 */
    threadId?: string;
    context?: "main" | "notes";
    /** 助手正文首次上屏/定稿时刻（epoch ms，2026-12-16）；有值时随行补写。 */
    replyTs?: number;
    /** 助手回复/分泡的统一时间线排序键（epoch ms，2026-12-16 顺序统一）。 */
    replyOrder?: number;
    /** 本轮最终媒体卡（done 阶段构建）；有值时一并补写进 WAL 行。 */
    mediaCards?: unknown[];
    /** 用户随消息发出的照片 URL（done 阶段补写，供历史回填真实缩略图）。 */
    userImageUrls?: string[];
    /** 真·分绿泡对账数组（2026-11-13）：bubbleSplitLive 轮携带快照补写。 */
    bubbles?: Array<{ id: string; text: string; order?: number }>;
    /** 出口定稿的摘要卡；有值时随行补写。 */
    summaryCard?: Record<string, unknown>;
    /** 中途推送的结构化卡；有值时随行补写。 */
    pushedCards?: unknown[];
    /** 收尾回填的记忆信号（统一消息日志：入口行先落，收尾补齐判定结果）。 */
    highSignal?: boolean;
    profileCandidate?: boolean;
    planExecuteUsed?: boolean;
    /** 扩展载荷：以后新增的消息类型字段放这里，自动平铺进 WAL 行并透传。 */
    payload?: Record<string, unknown>;
    now?: Date;
  }): Promise<boolean> {
    const target = entry.messageId.trim();
    if (!this.config.walEnabled || !target) return Promise.resolve(false);
    const now = entry.now ?? new Date();
    const dir = resolveDataPath(this.config.walDir);
    const actorId = String(entry.actorId ?? "").trim();
    const actorDir = walActorDirOf(dir, actorId);
    const dayPath = join(actorDir, `${getCalendarDay(now)}.jsonl`);
    const assistantText = redactSensitiveText(entry.assistantText);

    return this.enqueue(async () => {
      // 定稿回写 = 一次更新版本：追加 patch 事件，seq 只做行内到达号（折叠时
      // 取 min 不会改变原轮次到达号），updatedSeq 推进供增量同步重拉。
      const updatedSeq = this.nextSeq(actorId, dir);
      // 写入侧统一 ID 口径：WAL 里落盘的泡 id 只可能是规范形态
      const bubbles = entry.bubbles?.length
        ? canonicalizeAssistantBubbles(
            canonicalAssistantBubbleId(target, 0),
            entry.bubbles,
          )
        : undefined;
      const patch: TurnWalEntry = {
        ts: now.toISOString(),
        actorId,
        ...(entry.threadId ? { threadId: entry.threadId } : {}),
        ...(entry.context ? { context: entry.context } : {}),
        userText: "",
        assistantText,
        messageId: target,
        walOp: "patch",
        seq: updatedSeq,
        updatedSeq,
        ...(typeof entry.replyTs === "number" ? { replyTs: entry.replyTs } : {}),
        ...(typeof entry.replyOrder === "number" ? { replyOrder: entry.replyOrder } : {}),
        ...(entry.mediaCards && entry.mediaCards.length > 0 ? { mediaCards: entry.mediaCards } : {}),
        ...(entry.userImageUrls && entry.userImageUrls.length > 0
          ? { userImageUrls: entry.userImageUrls }
          : {}),
        ...(bubbles && bubbles.length > 0 ? { bubbles } : {}),
        ...(entry.summaryCard ? { summaryCard: entry.summaryCard } : {}),
        ...(entry.pushedCards && entry.pushedCards.length > 0 ? { pushedCards: entry.pushedCards } : {}),
        ...(typeof entry.highSignal === "boolean" ? { highSignal: entry.highSignal } : {}),
        ...(typeof entry.profileCandidate === "boolean"
          ? { profileCandidate: entry.profileCandidate }
          : {}),
        ...(typeof entry.planExecuteUsed === "boolean"
          ? { planExecuteUsed: entry.planExecuteUsed }
          : {}),
        ...(entry.payload && typeof entry.payload === "object" ? entry.payload : {}),
      };
      await this.appendRowLocked(dir, actorDir, actorId, dayPath, patch);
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
  const normalizedBubbles = entry.bubbles?.length
    ? canonicalizeAssistantBubbles(
        canonicalAssistantBubbleId(entry.messageId, 0),
        entry.bubbles,
      )
    : undefined;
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
      ...(normalizedBubbles && normalizedBubbles.length > 0
        ? { bubbles: normalizedBubbles }
        : {}),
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
