// 对话历史落账管线（ConversationHistoryLanding）——「一条消息进入对话历史」的唯一出口。
//
// 背景（2026-12-13）：此前「消息进对话历史」散在 6 处各写各的——主动管道的
// recordSpoken、离线事件镜像、到点提醒的 write-ahead、预告档补写、直接推送出口
// pushWithChatMirror、任务完成的离线留底；「没有推送通道时怎么办」也散在 4 处。
// 后果是同一句话可能落两条历史、有的路径进模型线程有的不进，新增一条出口就要
// 再抄一遍判断。
//
// 口径（对齐主流 IM「消息与通知分离」）：通知只是外壳，消息先落历史。
//   1. 守门：没有可展示正文（空文本 / 纯状态同步）不落，避免脏行；
//   2. 幂等：同一 (actorId, messageId) 只落一条——重试、重连、多端 fan-out、
//      通知与透传各到一次，都不会让聊天记录里出现两遍。幂等账本持久化在
//      WAL 目录（landed-ids.json），服务重启后仍然认得已经落过的消息；
//   3. 落账顺序：先模型对话线程（Agent「说过」的话才进，线程是模型的上下文），
//      再 turn WAL（聊天记录的权威源，/api/chat-data/history?full=1 从这里回填）。
//      任一步失败只记日志，不阻断另一步，也不阻断调用方的投递主链路；
//   4. 先落库，再通知：所有出口都在投递 / 推送之前调用 land，通知只是消息的外壳。
//
// 消息序号由 turn WAL 在落库时分配（TurnWalService），客户端按序号增量同步。
// 调用方只需描述「这条消息是什么」，要不要进历史、进几份、进哪几本账，全在这里管。
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { resolveDataPath } from "../config/data-dir.js";
import { getTurnWalService, type TurnWalEntry } from "../services/turn-wal-service.js";
import { getShortTermMemoryConfig } from "../services/short-term-memory-config.js";

/** 消息是从哪条路进入对话历史的（诊断与去重核对用） */
export type HistorySource =
  /** 主动管道 / 直投出口：Agent 主动说出去的话（先落库，再投递） */
  | "spoken"
  /** 到点提醒触发点的写前留痕 */
  | "write_ahead"
  /** 直接推送出口：先落库，再推送（有没有推送通道都一样） */
  | "push_delivered"
  /** WS 事件的离线镜像 */
  | "offline_mirror"
  /** 任务完成时全端离线的留底 */
  | "task_offline"
  /** Agent 语音条（voice.send_message 合成落盘并推送的语音消息） */
  | "voice_message";

export type HistoryLandingInput = {
  actorId: string;
  /** 跨通道稳定的消息身份：同一句话重试 / 补推都带同一个 id */
  messageId: string;
  text: string;
  /** 内容发生时刻（ms）；缺省当前时刻 */
  ts?: number;
  source: HistorySource;
  kind?: string;
  /**
   * 所属对话线程（主会话 = actorId，旁聊 = `side:<actor>:<id>`，笔记 = `notes:<actor>`）。
   * 缺省按主会话落行；语音条等由工具在旁聊里产生的内容必须带线程键，否则只能回放到主会话。
   */
  threadId?: string;
  /**
   * 是否同时进入模型对话线程。Agent 主动「说」的话才进（用户追问时模型答得出）；
   * 只靠一条 WS 帧到达的内容（天气简报 / 语音条 / 比价结果）不进线程，只留 WAL。
   */
  thread?: boolean;
  /** 随 WAL 行落盘的结构化载荷（如明日预览卡片 / 推送卡 / 语音条用于历史回填） */
  walExtra?: Partial<TurnWalEntry>;
};

export type HistoryLandingResult = "landed" | "skipped_empty" | "skipped_duplicate";

/** 管道消费的结构化端口（测试可注入；生产用 getHistoryLanding() 的同一实例） */
export type HistoryLandingPort = {
  land(input: HistoryLandingInput): HistoryLandingResult;
  /** 可选：预分配统一时间线排序键（测试 stub 可不实现）。 */
  reserveOrder?(actorId: string): number | undefined;
};

export type HistoryLandingDeps = {
  /** 模型对话线程写入器；未接入 = 只写 WAL（单测 / 旧装配） */
  appendThread?: (input: HistoryLandingInput) => void;
  /** turn WAL 写入器；未注入 = 真实 TurnWalService */
  appendWal?: (entry: TurnWalEntry) => Promise<void> | void;
  /** 启动时恢复已落账的幂等键（生产实例从 WAL 目录读取；单测缺省为空） */
  loadLandedKeys?: () => string[];
  /** 幂等账本变化时持久化（生产实例原子写回 WAL 目录） */
  persistLandedKeys?: (keys: string[]) => void;
  now?: () => number;
  /** 预分配统一时间线排序键（生产接 TurnWalService.reserveOrder；单测可缺省）。 */
  reserveOrder?: (actorId: string) => number;
  log?: (message: string) => void;
};

/** 幂等账本上限：只挡「短时间内同一句话被多条出口各落一次」，不做长期存储 */
const MAX_LANDED_KEYS = 2_000;

export class HistoryLanding implements HistoryLandingPort {
  private readonly landedKeys: Set<string>;
  private threadWriter: ((input: HistoryLandingInput) => void) | null;

  constructor(private readonly deps: HistoryLandingDeps = {}) {
    this.threadWriter = deps.appendThread ?? null;
    this.landedKeys = new Set((deps.loadLandedKeys?.() ?? []).slice(-MAX_LANDED_KEYS));
  }

  /** 为实时事件预分配统一时间线排序键（epoch ms）；未注入时为 undefined。 */
  reserveOrder(actorId: string): number | undefined {
    const clean = String(actorId ?? "").trim();
    if (!clean) return undefined;
    try {
      return this.deps.reserveOrder?.(clean);
    } catch {
      return undefined;
    }
  }

  /** 接入模型对话线程（生产装配期调用一次） */
  attachThread(writer: (input: HistoryLandingInput) => void): void {
    this.threadWriter = writer;
  }

  /** 记住一条已落账的消息；超出上限时淘汰最早的一条，并持久化账本。 */
  private remember(key: string): void {
    this.landedKeys.add(key);
    if (this.landedKeys.size > MAX_LANDED_KEYS) {
      const oldest = this.landedKeys.values().next().value;
      if (oldest !== undefined) this.landedKeys.delete(oldest);
    }
    const persist = this.deps.persistLandedKeys;
    if (!persist) return;
    try {
      persist([...this.landedKeys]);
    } catch (err) {
      // 账本写回失败不影响本次落账；最坏情况是重启后同一条消息再落一次 WAL 行，
      // 历史接口按 messageId 去重，聊天记录里不会出现两条。
      (this.deps.log ?? ((message: string) => console.log(message)))(
        `[HistoryLanding] 幂等账本写回失败（忽略）: ${err}`,
      );
    }
  }

  land(input: HistoryLandingInput): HistoryLandingResult {
    const actorId = input.actorId?.trim();
    const messageId = input.messageId?.trim();
    const text = input.text?.trim() ?? "";
    // 语音条没有正文（转写在结构化载荷里），不能按空文本拦掉——否则语音条永远进不了 WAL。
    const hasStructuredPayload = input.walExtra?.voiceMessage != null;
    if (!actorId || !messageId || (!text && !hasStructuredPayload)) return "skipped_empty";

    const key = `${actorId}|${messageId}`;
    if (this.landedKeys.has(key)) return "skipped_duplicate";
    this.remember(key);

    const now = this.deps.now ?? (() => Date.now());
    const log = this.deps.log ?? ((message: string) => console.log(message));

    if (input.thread && this.threadWriter && text) {
      try {
        this.threadWriter({ ...input, actorId, messageId, text });
      } catch (err) {
        log(`[HistoryLanding] 对话线程留痕失败（忽略）kind=${input.kind ?? ""}: ${err}`);
      }
    }

    // 统一时间线排序键（2026-12-16）：调用方未显式带入时在此分配，
    // 落进 WAL 行，历史接口与实时 WS 共用同一套顺序值。
    const order =
      typeof input.walExtra?.order === "number" && input.walExtra.order > 0
        ? input.walExtra.order
        : this.reserveOrder(actorId);
    try {
      const appendWal = this.deps.appendWal ?? ((entry: TurnWalEntry) => getTurnWalService().append(entry));
      void Promise.resolve(
        appendWal({
          ts: new Date(input.ts ?? now()).toISOString(),
          actorId,
          userText: "",
          assistantText: text,
          messageId,
          context: "main",
          ...(typeof order === "number" ? { order } : {}),
          ...(input.threadId?.trim() ? { threadId: input.threadId.trim() } : {}),
          ...input.walExtra,
        }),
      ).catch((err) => {
        log(`[HistoryLanding] WAL 留痕失败（忽略）kind=${input.kind ?? ""}: ${err}`);
      });
    } catch (err) {
      log(`[HistoryLanding] WAL 留痕异常（忽略）kind=${input.kind ?? ""}: ${err}`);
    }
    return "landed";
  }
}

let singleton: HistoryLanding | null = null;

/** 幂等账本文件（WAL 目录内；日期文件过滤不会把它误读成 WAL 数据） */
function landedKeysFile(): string {
  return join(resolveDataPath(getShortTermMemoryConfig().walDir), "landed-ids.json");
}

/**
 * 生产唯一实例：管道、离线事件镜像、提醒、直接推送出口、任务完成留底共用，
 * 幂等账本落在 WAL 目录并原子写回——服务重启后同一条消息仍然只落一条历史。
 */
export function getHistoryLanding(): HistoryLanding {
  if (!singleton) {
    let initial: string[] = [];
    try {
      const parsed = JSON.parse(readFileSync(landedKeysFile(), "utf8")) as unknown;
      if (Array.isArray(parsed)) {
        initial = parsed.filter((key): key is string => typeof key === "string");
      }
    } catch {
      /* 账本文件不存在 = 首次运行 */
    }
    singleton = new HistoryLanding({
      reserveOrder: (actorId) => getTurnWalService().reserveOrder(actorId),
      loadLandedKeys: () => initial,
      persistLandedKeys: (keys) => {
        const file = landedKeysFile();
        const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(tmp, JSON.stringify(keys), "utf8");
        renameSync(tmp, file);
      },
    });
  }
  return singleton;
}

/**
 * 接入模型对话线程写入器（生产装配期调用一次）。
 *
 * 为什么单独一个函数：装配层不该直接摸单例的内部字段（attachThread 是实例方法，
 * 只为测试注入别的写入器时用）。
 */
export function attachHistoryThread(writer: (input: HistoryLandingInput) => void): void {
  getHistoryLanding().attachThread(writer);
}

/** 测试用：丢弃单例（下一个 getHistoryLanding() 重新读盘） */
export function resetHistoryLandingForTest(): void {
  singleton = null;
}
