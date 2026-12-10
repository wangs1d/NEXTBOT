/**
 * 邮箱 IMAP 盯梢服务（MailWatchService）——"Agent 帮用户盯消息"的入站邮件地基。
 *
 * 为什么是 IDLE 常驻连接：
 *   - 连接建立并打开邮箱后由 imapflow 自动进入 IDLE，服务器用 EXISTS 主动推新邮件，
 *     不再每 2 分钟重建 TLS 连接空转拉取；断线按 30s→5min 指数退避重连。
 *   - 服务器不支持 IDLE 时，imapflow 以 `maxIdleTime`（上限 2 分钟）自动 NOOP 轮询，
 *     这是协议能力协商；仅当客户端完全没有 IDLE 能力（旧实现/测试假件）才退化为
 *     低频 pollOnce 调度（fallback-poll）。
 *   - 每轮差量：取最新 N 封（uid/信封/正文摘要）→ 与落盘的已处理 UID 集合
 *     （data/mail-watch/processed-uids.json，原子写）做差量 → 新邮件逐条分级
 *     （VIP 白名单 → 关键词规则 → normal，仅用于营销过滤与消息中心标注；
 *     说不说由情报链路的模型判断）→ onNewMessage 回调 + message-hub 落库。
 *   - 外部提示（手动刷新/重连/唤醒）调 wake() 立即差量或重连，不等退避走完。
 *
 * 诚实失败约定：未启用 / 未配置 / 连不上邮箱都如实反映在 status()（reason / mode /
 * lastError / consecutiveFailures），绝不假装在盯；任何失败只退避重试，不 crash 主进程。
 *
 * UID 幂等约定：默认不标记邮件已读（MAIL_WATCH_MARK_SEEN=0），"处理过没有"只看本地
 * 已处理 UID 集合——用户邮箱里的已读状态不被 Agent 污染。UIDVALIDITY 变化（服务器
 * 重建邮箱）或首次接入时，把当前窗口整体记为已处理基线，只盯之后到达的新邮件，
 * 避免开启开关瞬间把历史邮件轰炸给用户。
 *
 * env 键（文档由主任务统一写进 .env.example）：
 *   MAIL_WATCH_ENABLED     默认 0（显式开启才工作）
 *   MAIL_WATCH_HOST        IMAP 服务器地址（启用时必填）
 *   MAIL_WATCH_PORT        默认 993（IMAPS）
 *   MAIL_WATCH_USER        登录账号（启用时必填）
 *   MAIL_WATCH_PASS        登录密码/授权码（启用时必填）
 *   MAIL_WATCH_MAILBOX     默认 INBOX
 *   MAIL_WATCH_POLL_SEC    仅 IDLE 客户端不可用时的降级轮询间隔秒（默认 120，下限 30）
 *   MAIL_WATCH_IDLE_MAX_SEC 降级轮询在安静时的间隔上限秒，默认 300
 *   MAIL_WATCH_MARK_SEEN   默认 0：不标已读，只在本地记录已处理 UID
 *   MAIL_WATCH_ACTOR_ID    消息归属用户；默认沿用消息桥的既有约定
 *                          MESSAGE_BRIDGE_DEFAULT_ACTOR_ID，再兜底 "default_user"
 *   MAIL_WATCH_VIP_SENDERS 逗号分隔的发件人白名单（命中即 critical），支持 @domain 整域
 *   MAIL_WATCH_FILTER_PROMO 默认 1：营销/广告邮件自动过滤（不推送、不进消息中心）；置 0 关闭
 *   MAIL_WATCH_FILTER_NOISE  默认 1：系统通知邮件（no-reply/notifications 等机器发件人，
 *                            且未命中重要规则）自动过滤（不推送、不进消息中心）；置 0 关闭
 */
import { getDataDir } from "../config/data-dir.js";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import iconv from "iconv-lite";

import { readJson, writeJson } from "../proactivity/persist-file.js";
import type { MessageHubService } from "./message-hub-service.js";

// ---------------------------------------------------------------------- //
// 类型
// ---------------------------------------------------------------------- //

/** 邮件重要性：critical（VIP 直接置顶提醒）/ high（命中确定性重要场景）/ normal / promotional（营销邮件，过滤不推送）/ noise（系统通知，过滤不推送）/ otp（验证码，2026-11-14 用户定稿：整封丢弃，不推送不落库）。 */
export type MailImportance = "critical" | "high" | "normal" | "promotional" | "noise" | "otp";

export interface MailWatchClassification {
  importance: MailImportance;
  /** 命中原因（规则标签 / VIP 地址），供 ProactivityHub 提案 evidence 与排障用 */
  reasons: string[];
}

/** 轮询取到的一封邮件（生产实现来自 imapflow envelope + 正文摘要）。 */
export interface MailWatchFetchedMail {
  uid: number;
  from: string;
  to: string;
  subject: string;
  /** ISO 时间（信封 Date 优先，退 internalDate） */
  date?: string;
  textSnippet?: string;
  /** 原始 RFC822 字节（截 256KB）：票务/日历提取从这里面拿全文与附件 */
  source?: Buffer;
}

/** handleIncoming 入参（对外稳定形状；uid/messageId 为轮询层可选补充，用于判重）。 */
export interface IncomingMail {
  actorId: string;
  from: string;
  to: string;
  subject: string;
  date?: string;
  textSnippet?: string;
  /** 原始 RFC822 字节（与 MailWatchFetchedMail.source 同源；提取层用） */
  source?: Buffer;
  /** 邮箱 UID：拼进 message-hub external_message_id 做稳定判重 */
  uid?: number;
  /** 未提供 uid 时的替代判重键 */
  messageId?: string;
}

/**
 * 最小 IMAP 客户端接口：按 imapflow 实际方法（connect/logout/mailboxOpen/
 * fetch/messageFlagsAdd）抽象出的最小面。测试注入假实现，生产用
 * {@link createImapflowClient}。
 *
 * IDLE 能力为可选：实现 `onExists` 的客户端走常驻长连接（服务器主动推新邮件）；
 * 未实现的旧实现/测试假件自动回落到低频 pollOnce 调度。
 */
export interface MailWatchClient {
  connect(): Promise<void>;
  logout(): Promise<void>;
  /** 打开邮箱；uidValidity 用于检测服务器端 UID 空间重置（重建邮箱后旧 UID 作废） */
  mailboxOpen(mailbox: string): Promise<{ uidValidity: number | bigint; exists: number }>;
  /** 取最新 limit 封（按 uid 升序返回），含信封与正文文本摘要 */
  fetchRecentMessages(limit: number): Promise<MailWatchFetchedMail[]>;
  /** 标记 \Seen（仅 MAIL_WATCH_MARK_SEEN=1 时被调用） */
  markSeen(uid: number): Promise<void>;
  /** 新邮件到达（IMAP IDLE 的 EXISTS）；存在即表示客户端支持常驻推送 */
  onExists?(cb: () => void): void;
  /** 连接断开（含服务端踢连接/网络错误）；存在即表示客户端支持常驻推送 */
  onClose?(cb: (err?: Error) => void): void;
  /** 保活探活（IMAP NOOP）；常驻连接空闲较久时调用 */
  noop?(): Promise<void>;
}

export type MailWatchLogger = (level: "info" | "warn" | "error", message: string) => void;

export interface MailWatchDeps {
  /** 每轮 poll 调用一次，产出一个全新连接的客户端（测试注入假实现，不发真网络请求） */
  clientFactory?: (cfg: {
    host: string;
    port: number;
    user: string;
    pass: string;
    mailbox: string;
  }) => MailWatchClient | Promise<MailWatchClient>;
  /** 新邮件分级完成后的回调（ProactivityHub 主动提醒接线点）；异常被吞掉，不阻断落库 */
  onNewMessage?: (mail: IncomingMail, classification: MailWatchClassification) => void | Promise<void>;
  /**
   * 订阅邮件识别（2026-12-08）：在营销/noise/otp 短路**之前**调用。
   * 订阅收据常由 no-reply 机器发件人发出、正文还带退订尾巴，按普通过滤会被
   * 整封丢掉；订阅识别只读不推送，提前喂给它不会制造未读。异常被吞掉。
   */
  onSubscriptionMail?: (mail: IncomingMail) => void | Promise<void>;
  /** 可选：邮件同步 ingest 进消息聚合中心（bootstrap 传 messageHubService） */
  messageHub?: Pick<MessageHubService, "ingestInbound"> | null;
  /**
   * 可选：账单/快递识别汇入（2026-11-13）。
   *
   * 邮件侧的账单（信用卡对账单、水电费）与快递通知此前只停在 importance 分级，
   * 没有落到可汇总的台账里——"这个月账单多少钱""快递单号是多少"都答不出来。
   * 这里把分级后的邮件交给统一汇入服务，与短信侧共用同一套规则与台账。
   */
  billParcel?: {
    ingest(input: {
      actorId: string;
      source: "email";
      title?: string;
      text: string;
      at?: number;
      externalId?: string;
    }): unknown;
  } | null;
  logger?: MailWatchLogger;
  /** 配置来源 env（默认 process.env；测试注入） */
  env?: NodeJS.ProcessEnv;
  /** processed-uids.json 落盘路径（默认 data/mail-watch/processed-uids.json，相对 cwd） */
  persistPath?: string;
  /** 差量窗口大小（每轮取最新 N 封），默认 50 */
  windowSize?: number;
  /**
   * 本实例要盯的邮箱账号（凭据 + 归属）。不传时沿用 env 里的 MAIL_WATCH_*，
   * 即"部署方自己的那一个邮箱"——云端多租户下由 MailWatchRegistry 逐账号注入。
   */
  account?: MailboxAccount;
}

/**
 * 一个可轮询的邮箱账号。一台服务器服务多人时凭据必须带归属：
 * 没有 actorId 的邮箱不知道该把新邮件交给谁，只配当部署方的自用邮箱。
 */
export interface MailboxAccount {
  /** 归属用户（新邮件、日程、账单都落在这个账号名下） */
  actorId: string;
  host: string;
  port: number;
  /** 邮箱地址 = IMAP 登录名 */
  user: string;
  mailbox?: string;
  /** IMAP 授权码（非邮箱登录密码）；缺省时 start() 如实报"等待授权码" */
  pass?: string;
  /** 账号级开关：false 时如实报已关闭，不静默空转 */
  enabled?: boolean;
}

export interface MailWatchConfig {
  enabled: boolean;
  /** MAIL_WATCH_ENABLED 被显式写成关（部署级硬闸）：接入账号也不点亮轮询 */
  hardStop: boolean;
  host: string;
  port: number;
  user: string;
  pass: string;
  /** 部署方声明那份 MAIL_WATCH_PASS 归谁（裸 userId/actorId）；空=无归属，走单机形态收编规则 */
  passOwner: string;
  mailbox: string;
  pollSec: number;
  /** 安静时的间隔上限秒（自适应退避封顶） */
  idleMaxSec: number;
  markSeen: boolean;
  actorId: string;
  vipSenders: string[];
  /** 营销邮件过滤开关（默认开；MAIL_WATCH_FILTER_PROMO=0 显式关闭） */
  filterPromotional: boolean;
  /** 系统通知邮件过滤开关（默认开；MAIL_WATCH_FILTER_NOISE=0 显式关闭） */
  filterNoise: boolean;
}

export interface MailWatchStatus {
  enabled: boolean;
  /** 部署级硬闸（MAIL_WATCH_ENABLED 显式关）：为真时任何账号都不会去拉邮件 */
  hardStop: boolean;
  configured: boolean;
  running: boolean;
  /** 当前连接模式：idle=常驻长连接（服务器推 EXISTS）；reconnect=断线重连等待 */
  mode: "idle" | "reconnect" | "fallback-poll" | null;
  /** 是否有一轮拉取正在进行 */
  polling: boolean;
  /** 未运行时的如实原因（未启用/未配置/手动停止）；运行中为 null */
  reason: string | null;
  host: string;
  port: number;
  user: string;
  mailbox: string;
  pollSec: number;
  idleMaxSec: number;
  markSeen: boolean;
  actorId: string;
  vipSenderCount: number;
  /** 营销邮件过滤开关状态（与 cfg.filterPromotional 一致，供设置页展示） */
  filterPromotional: boolean;
  /** 已累计过滤的营销邮件数（观测过滤是否生效） */
  promotionalFiltered: number;
  /** 系统通知过滤开关状态（与 cfg.filterNoise 一致，供设置页展示） */
  filterNoise: boolean;
  /** 已累计过滤的系统通知邮件数（观测过滤是否生效） */
  noiseFiltered: number;
  /** 已累计过滤的验证码邮件数（2026-11-14 用户定稿：验证码整封丢弃，不落库） */
  otpFiltered: number;
  windowSize: number;
  lastPollAt: string | null;
  lastSuccessAt: string | null;
  /** 最近一轮失败原因（诚实失败：连不上就如实暴露，不假装在盯） */
  lastError: string | null;
  consecutiveFailures: number;
  /** 下一轮计划间隔秒（退避时大于 pollSec）；未运行时为 null */
  retryDelaySec: number | null;
  /** 连续空轮数（自适应退避的当前档位） */
  idleRounds: number;
  /** 新邮件后的快节奏跟进剩余轮数 */
  burstRounds: number;
  processedUidCount: number;
  uidValidity: string | null;
  newMessagesHandled: number;
}

// ---------------------------------------------------------------------- //
// 配置
// ---------------------------------------------------------------------- //

/** 与 message-bridge-service 同一套布尔 env 解析（1/true/yes/on）。 */
function parseBooleanEnv(raw: string | undefined): boolean {
  if (!raw) return false;
  const v = raw.trim().toLowerCase();
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

const DEFAULT_POLL_SEC = 120;
const MIN_POLL_SEC = 30;
const MAX_POLL_SEC = 3600;
/** 收件箱安静时的间隔上限（自适应退避封顶；再长就等于"不盯"了） */
const DEFAULT_IDLE_MAX_SEC = 300;
/** 新邮件后的快节奏跟进间隔（可能还有同批/补发邮件） */
const BURST_INTERVAL_MS = 60_000;
const BURST_ROUNDS = 2;
/** 外部唤醒的最小间隔（防手动连点把邮箱拉黑） */
const MIN_WAKE_INTERVAL_MS = 5_000;
/** IDLE 断线重连退避：30s 起步指数翻倍，5 分钟封顶（与失败重试同量级） */
const RECONNECT_BASE_MS = 30_000;
const RECONNECT_MAX_MS = 5 * 60_000;
/** EXISTS 去抖：同一批到达的多封邮件合并成一次差量拉取 */
const EXISTS_DEBOUNCE_MS = 1_000;
const DEFAULT_WINDOW_SIZE = 50;

/**
 * 自适应轮询间隔（ms）：新邮件后快节奏跟进，空轮逐级翻倍，封顶 idleMaxSec。
 * 远程订阅类信源的通用节奏：省的是空转，不是该看的时刻。
 */
export function adaptiveMailDelayMs(pollSec: number, idleRounds: number, idleMaxSec: number, burstRounds: number): number {
  const baseMs = pollSec * 1000;
  if (burstRounds > 0) return Math.max(MIN_POLL_SEC * 1000, Math.min(baseMs, BURST_INTERVAL_MS));
  if (idleRounds <= 0) return baseMs;
  return Math.min(idleMaxSec * 1000, baseMs * 2 ** Math.min(idleRounds, 4));
}

let warnedDefaultMailActor = false;

/**
 * 邮件盯梢的归属 actor。
 *
 * 显式配置优先；都没有时保留 `default_user` 兜底（部署方自用邮箱的单机形态
 * 仍要能跑），但只告警一次：强鉴权后占位身份不代表任何账号，邮件落进去
 * 用户就查不到、提醒也投不到人。
 */
function resolveMailWatchActor(env: NodeJS.ProcessEnv): string {
  const explicit =
    env.MAIL_WATCH_ACTOR_ID?.trim() || env.MESSAGE_BRIDGE_DEFAULT_ACTOR_ID?.trim();
  if (explicit) return explicit;
  // 不在这里告警：配置读取发生在账号接入之前，此时还不知道最终归属。
  // 真正需要提醒的是「最终仍落到 default_user」——那由 applyAccount 之后的
  // 状态检查来报（见 start() 里的归属确认）。此前这条告警在每次启动都刷屏，
  // 而实际账号接入后 actorId 已被改成真实邮箱（accounts.json 里的 actorId），
  // 归属本来是对的 —— 告警指向了一个不存在的问题。
  return "default_user";
}

export function readMailWatchConfig(env: NodeJS.ProcessEnv = process.env): MailWatchConfig {
  const portRaw = Number(env.MAIL_WATCH_PORT ?? "");
  const pollRaw = Number(env.MAIL_WATCH_POLL_SEC ?? "");
  const idleRaw = Number(env.MAIL_WATCH_IDLE_MAX_SEC ?? "");
  const pollSec = Math.min(
    MAX_POLL_SEC,
    Math.max(MIN_POLL_SEC, Number.isFinite(pollRaw) && pollRaw > 0 ? Math.trunc(pollRaw) : DEFAULT_POLL_SEC),
  );
  return {
    enabled: parseBooleanEnv(env.MAIL_WATCH_ENABLED),
    // 显式写 0/false/off/no 才算部署级硬闸：这时任何账号（含自动接入、用户自助配的）
    // 都不点亮轮询，一条 env 就能把整机邮箱盯梢停摆
    hardStop: ["0", "false", "off", "no"].includes((env.MAIL_WATCH_ENABLED ?? "").trim().toLowerCase()),
    host: env.MAIL_WATCH_HOST?.trim() ?? "",
    port: Number.isFinite(portRaw) && portRaw > 0 ? Math.trunc(portRaw) : 993,
    user: env.MAIL_WATCH_USER?.trim() ?? "",
    pass: env.MAIL_WATCH_PASS?.trim() ?? "",
    passOwner: env.MAIL_WATCH_PASS_OWNER?.trim() ?? "",
    mailbox: env.MAIL_WATCH_MAILBOX?.trim() || "INBOX",
    // 下限 30s：太频繁的轮询容易被邮箱服务商判定滥用封号；上限 1h 防止配置成"永不盯"
    pollSec,
    // 安静上限不低于基础间隔、不超过 1h
    idleMaxSec: Math.min(MAX_POLL_SEC, Math.max(pollSec, Number.isFinite(idleRaw) && idleRaw > 0 ? Math.trunc(idleRaw) : DEFAULT_IDLE_MAX_SEC)),
    markSeen: parseBooleanEnv(env.MAIL_WATCH_MARK_SEEN),
    // actorId 归属约定：优先显式 MAIL_WATCH_ACTOR_ID；否则沿用消息桥的默认用户 env；
    // 都没有时兜底 default_user，但**必须告警**——强鉴权后占位身份不再代表任何
    // 账号，新邮件落进共享桶后，设置页按账号查不到、提醒也投不到人。
    actorId: resolveMailWatchActor(env),
    vipSenders: (env.MAIL_WATCH_VIP_SENDERS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    // 营销过滤默认开启；仅显式 MAIL_WATCH_FILTER_PROMO=0/false 才关闭（误杀兜底阀门）
    filterPromotional: !["0", "false", "off", "no"].includes(env.MAIL_WATCH_FILTER_PROMO?.trim().toLowerCase() ?? ""),
    // 系统通知过滤默认开启；仅显式 MAIL_WATCH_FILTER_NOISE=0/false 才关闭（误杀兜底阀门）
    filterNoise: !["0", "false", "off", "no"].includes(env.MAIL_WATCH_FILTER_NOISE?.trim().toLowerCase() ?? ""),
  };
}

// ---------------------------------------------------------------------- //
// 重要性分级（零 LLM，确定性规则，数据驱动便于扩充）
// ---------------------------------------------------------------------- //

/**
 * 确定性重要邮件关键词规则表：按序匹配，命中第一条即返回 high。
 * 覆盖国内高频重要场景（账单/逾期/传票/面试/机票/火车票/登机牌/快递驿站等），
 * 中英文都收。新增场景直接在数组里加一行即可，无需改逻辑。
 * fields 控制该规则看哪些字段（默认主题 + 正文摘要都看）。
 *
 * 2026-11-13 用户定稿：**验证码不算「需要汇报的事」**。此前验证码规则排在最前，
 * 命中即 high —— 实测 35 条邮件信号里 29 条是自家系统的登录验证码，把真正的
 * 账单/快递信号全挤出了高优先级通道。
 * 2026-11-14 用户加码：**验证码连落库都不要**——不允许验证码进入动态页等任何
 * 消费面，从来源就避免。现在验证码命中即判 otp，整封丢弃（与营销/系统通知同
 * 一处置：不回调、不进消息中心、不进传感链路、不落库）。
 *
 * 与之配套：账单/还款、话费/流量扣费、快递/物流/取件码全部升为 high 且**排在
 * 验证码之前** —— 用户明确要求「快递|物流|取件码|话费|账单|快递单号允许进入，
 * 只是验证码不需要」。
 */
const IMPORTANCE_RULES: ReadonlyArray<{
  label: string;
  pattern: RegExp;
  fields?: ReadonlyArray<"subject" | "text">;
}> = [
  // —— 财务类（用户明确要求进入汇报：账单/还款/扣款/话费）——
  // 2026-12-02 补英文事务词（receipt/renewal/subscription/charged）：订阅收据类
  // 账单邮件（Autodesk/Adobe 等）此前主题不命中任何规则，整封被当 noise 拦掉，
  // 账单台账永远等不来数据（实证：用户连了邮箱但动态页账单区恒空）。
  { label: "账单/还款", pattern: /(账单|扣款|还款|付款提醒|代扣|对账单|话费|流量费|套餐费|通信费|缴费|收据|回执|发票|月结|invoice|payment\s*(?:due|reminder|received|successful)|billing|receipt|renewal|subscription|charged)/i },
  { label: "逾期/欠费", pattern: /(逾期|欠费|滞纳|违约金|overdue|past\s*due)/i },
  // —— 生活服务类（用户明确要求进入汇报：快递/物流/取件码/快递单号）——
  { label: "快递/驿站取件", pattern: /(快递|包裹|取件码|取件码|驿站|物流|运单|快递单号|发货|收货|签收|parcel|pickup\s*code|tracking\s*(?:no|number))/i },
  // —— 法律类（传票/法院文书，绝不许漏看）——
  { label: "传票/法院文书", pattern: /(传票|开庭|应诉|起诉|立案通知|法院|法律文书|subpoena|court\s*(?:summons|notice))/i },
  // —— 求职/职业类 ——
  { label: "面试/入职", pattern: /(面试|入职通知|offer\s*(?:确认|通知)|interview\s*(?:invitation|invite|confirmation))/i },
  // —— 出行类 ——
  { label: "机票/航班", pattern: /(机票|航班|登机牌|值机|出票|flight|boarding\s*pass)/i },
  { label: "火车票/车票", pattern: /(火车票|高铁|动车|车票|列车时刻|train\s*ticket)/i },
  // —— 票务/预订类（2026-11-02 用户定稿：预订出票是"关于用户的"核心场景；
  //     出票通知多由 no-reply 机器发件人发出，必须先于 noise 判定命中，防误拦）——
  { label: "预订/出票确认", pattern: /(预订(?:成功|确认)|酒店订单|酒店确认|电影票|门票|演出票|景区票|票面信息|booking\s*(?:confirmed|confirmation)|reservation\s*(?:confirmed|confirmation)|e-?ticket)/i },
  // —— 日程/预约类 ——
  { label: "预约/日程变动", pattern: /(预约(?:成功|确认|变动)|改期|改签|日程调整|appointment\s*(?:confirmed|changed)|reschedul)/i },
  // —— 教育/升学类 ——
  { label: "成绩/录取/考试", pattern: /(成绩单?|录取|准考证|admission|exam\s*result)/i },
];

/**
 * 验证码/一次性密码：**整封丢弃**（2026-11-14 用户定稿，加码自 11-13 的「降级不丢弃」）。
 * 不允许验证码进入动态页等任何消费面，从来源就避免——命中即判 otp，
 * handleIncoming 处与营销/系统通知同一短路：不回调、不进消息中心、不进传感
 * 链路、不落库。
 * 注意：取件码不属于验证码（「取件码 8-2-3010」是快递通知），
 * 故此处用独立正则，不复用 IMPORTANCE_RULES 的「取件码」那条。
 */
const OTP_RULES: ReadonlyArray<{
  label: string;
  pattern: RegExp;
  fields?: ReadonlyArray<"subject" | "text">;
}> = [
  { label: "验证码/安全码", pattern: /(验证码|校验码|动态码|确认码|安全码|verification\s*code|security\s*code|one[-\s]?time\s*(?:code|password)|\botp\b)/i },
];

/**
 * 验证码文本兜底匹配（动态页读取过滤 / 历史数据清理共用）：
 * 对任意文本（主题/摘要/信号 delta）判是否验证码类内容。
 * 与 OTP_RULES 同一正则，独立导出避免重复定义。
 */
const OTP_TEXT_PATTERN = OTP_RULES[0]!.pattern;

/** 判一段文本是否验证码类内容（动态页读取兜底 + 历史信号清理共用）。 */
export function looksLikeOtpText(text: string): boolean {
  return OTP_TEXT_PATTERN.test(text ?? "");
}

/**
 * 清除跨源采集库里**已落库**的验证码历史信号（2026-11-14 用户定稿「全部删除」）。
 *
 * 背景：11-13 的旧策略把验证码降级为 normal 仍落库，salience=medium，于是漏进
 * 了 /api/dynamics 的 mail 区块。源头短路只管新邮件，历史分区里已存的验证码信号
 * 在这里一次性清掉：扫描 `<streamsRoot>/mail/*.ndjson`，凡命中
 * （payload.importance==="otp" 或 主题/摘要/描述像验证码）的行剔除后重写文件。
 *
 * 启动时调用一次（须在 SourceStore.loadRecent 之前，重建的内存窗口才是干净的）。
 * 返回 { removed, files } 供启动日志观测。
 */
export function purgeStoredOtpMailSignals(streamsRoot: string): { removed: number; files: number } {
  const dir = join(streamsRoot, "mail");
  if (!existsSync(dir)) return { removed: 0, files: 0 };
  let removed = 0;
  let files = 0;
  try {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".ndjson")) continue;
      const path = join(dir, name);
      let lines: string[];
      try {
        lines = readFileSync(path, "utf8").split("\n");
      } catch {
        continue;
      }
      const kept: string[] = [];
      let fileRemoved = 0;
      for (const line of lines) {
        if (!line.trim()) {
          if (line) kept.push(line);
          continue;
        }
        let otp = false;
        try {
          const sig = JSON.parse(line) as {
            delta?: string;
            payload?: { importance?: string; subject?: string; text?: string };
          };
          const p = sig.payload ?? {};
          otp =
            p.importance === "otp" ||
            looksLikeOtpText(sig.delta ?? "") ||
            looksLikeOtpText(p.subject ?? "") ||
            looksLikeOtpText(p.text ?? "");
        } catch {
          /* 损坏行原样保留，不当验证码删 */
        }
        if (otp) fileRemoved += 1;
        else kept.push(line);
      }
      if (fileRemoved > 0) {
        try {
          writeFileSync(path, kept.join("\n"));
          removed += fileRemoved;
          files += 1;
        } catch {
          /* 重写失败不影响其余文件 */
        }
      }
    }
  } catch {
    /* 目录读失败按无历史处理 */
  }
  return { removed, files };
}

/** 从 "Name <a@b>" / "a@b" 形态提取纯邮箱地址。 */
export function extractEmailAddress(from: string): string {
  const m = (from ?? "").match(/<([^>]+)>/);
  return (m?.[1] ?? from ?? "").trim();
}

/** 从 "Name <a@b>" 提取显示名（无则返回空串）。 */
export function extractDisplayName(from: string): string {
  const m = (from ?? "").match(/^\s*"?([^"<]*?)"?\s*</);
  return m?.[1]?.trim() ?? "";
}

/** VIP 白名单匹配：支持精确地址与 "@domain" 整域两种写法；命中返回命中项，未命中 null。 */
function matchesVipSender(from: string, vipSenders: readonly string[]): string | null {
  const addr = extractEmailAddress(from).toLowerCase();
  if (!addr) return null;
  for (const entry of vipSenders) {
    const t = entry.trim().toLowerCase();
    if (!t) continue;
    if (t.startsWith("@") ? addr.endsWith(t) : addr === t) return t;
  }
  return null;
}

// ---------------------------------------------------------------------- //
// 营销/广告邮件识别（零 LLM 确定性规则；命中即过滤：不推送、不进消息中心）
// ---------------------------------------------------------------------- //

/**
 * 主题级营销关键词：命中即判营销。只看主题不看正文——验证码/账单这类
 * 事务性邮件正文里也可能带营销尾巴，主题误杀率最低。
 * 中英文都收；英文用词边界防 "wholesale" 这类子串误伤。
 */
const PROMO_SUBJECT_PATTERN =
  /(促销|优惠|折扣|特惠|秒杀|满减|满赠|立减|返现|返券|红包|优惠券|代金券|大促|清仓|闪购|拼团|免单|0元购|0元领|免费领|扫码领|立省|抽奖|专享|会员日|双十一|双11|黑五|年货节|购物节|退订|取消订阅|\b(?:sale|promos?|promotions?|discount|discounts|coupon|coupons|deals?|cashback|clearance|newsletter|unsubscribe|exclusive\s+offer|limited[-\s]?time\s+offer)\b)/i;

/** 发件人地址营销位特征（local part）：promo@/marketing@/newsletter@ 这类明显营销身份。 */
const PROMO_FROM_LOCAL_PATTERN = /(?:^|[._-])(?:promo|promotion|marketing|newsletter|edm|deals|offers|sales|advertising)(?:[._-]|$)/i;

/** 正文退订尾巴：营销邮件的行业标配信号（RFC 合规要求带退订入口）。 */
const PROMO_UNSUBSCRIBE_TEXT_PATTERN = /(退订|取消订阅|不再接收|停止接收|拒收此类邮件|unsubscribe|opt[-\s]?out\s+of\s+(?:these\s+)?emails)/i;

/** 正文营销关键词（与退订尾巴组合使用才判营销，单独出现不判）。 */
const PROMO_TEXT_KEYWORD_PATTERN = /(促销|优惠|折扣|特惠|秒杀|满减|立减|返现|红包|优惠券|大促|清仓|闪购|拼团|抽奖|\b(?:sale|promos?|promotions?|discount|coupon|deals?|cashback|clearance)\b)/i;

/**
 * List-Unsubscribe 头探测（RFC 2369/8058）：合规营销邮件的最强信号，
 * 误杀率极低（事务性邮件不带此头）。只扫顶部头区（首个空行之前），
 * 防止正文里恰好出现同样字样造成误判。
 */
function hasListUnsubscribeHeader(source: Buffer | null | undefined): boolean {
  if (!source || source.length === 0) return false;
  try {
    const head = source.subarray(0, 32768).toString("latin1");
    const sep = head.indexOf("\r\n\r\n") >= 0 ? head.indexOf("\r\n\r\n") : head.indexOf("\n\n");
    const headerBlock = sep >= 0 ? head.slice(0, sep) : head;
    return /^list-unsubscribe(?:-post)?:/im.test(headerBlock);
  } catch {
    return false;
  }
}

/**
 * 营销/广告邮件识别（确定性规则，数据驱动便于扩充）：
 *   a) List-Unsubscribe 头（最强信号，直接命中）；
 *   b) 主题命中营销关键词（营销邮件的主题必带钩子词）；
 *   c) 发件人是营销位地址（promo@/newsletter@）且正文带退订尾巴；
 *   d) 正文同时带退订尾巴与营销关键词（有退订入口兜底的优惠内容）。
 * 保守策略：纯正文关键词不判营销（事务邮件也会提"优惠"），必须主题/头/发件人佐证。
 */
export function detectPromotionalMail(
  mail: Pick<IncomingMail, "from" | "subject" | "textSnippet" | "source">,
): { promotional: boolean; reason: string } {
  if (hasListUnsubscribeHeader(mail.source)) {
    return { promotional: true, reason: "promo:list_unsubscribe_header" };
  }
  const subject = mail.subject ?? "";
  if (PROMO_SUBJECT_PATTERN.test(subject)) {
    return { promotional: true, reason: "promo:subject_keyword" };
  }
  const text = mail.textSnippet ?? "";
  const addr = extractEmailAddress(mail.from);
  const local = addr.split("@")[0] ?? "";
  const fromPromo = PROMO_FROM_LOCAL_PATTERN.test(local);
  const unsubTail = PROMO_UNSUBSCRIBE_TEXT_PATTERN.test(text);
  if (fromPromo && unsubTail) {
    return { promotional: true, reason: "promo:from_role+unsub_footer" };
  }
  if (unsubTail && PROMO_TEXT_KEYWORD_PATTERN.test(text)) {
    return { promotional: true, reason: "promo:unsub_footer+promo_keyword" };
  }
  return { promotional: false, reason: "" };
}

/**
 * 系统通知发件人角色特征（local part）：机器身份，不是真人（2026-11-02 用户定稿）。
 * 国内邮箱的日常进信绝大多数是这类机器通知（GitHub/Autodesk/SaaS 状态信、云服务
 * 回执……）——它们与营销邮件同样"与用户无关"，默认不进消息中心、不制造未读。
 * 只认 local part 的完整词（词边界锚定）：noreply123 这类真人账号不会误伤。
 * 注意：机器发件人 ≠ 一定不重要——12306/携程/银行的出票、账单通知也常走
 * no-reply，所以 noise 判定必须在 IMPORTANCE_RULES 全部未命中**之后**兜底。
 */
const NOISE_FROM_LOCAL_PATTERN =
  /^(?:no[-_.]?reply|donotreply|do[-_.]?not[-_.]?reply|notifications?|notify|alerts?|updates?|auto[-_.]?reply|mailer-daemon|mdaemon|postmaster|bounce|newsletter|edm)(?:[._+-]|$)/i;

/**
 * 系统通知邮件识别（确定性规则）：发件人是机器角色地址即判 noise。
 * 真人来信（个人邮箱、客服人工席位）不在此列，照常进入消息中心。
 */
export function detectNoiseMail(
  mail: Pick<IncomingMail, "from">,
): { noise: boolean; reason: string } {
  const addr = extractEmailAddress(mail.from);
  const local = addr.split("@")[0] ?? "";
  if (NOISE_FROM_LOCAL_PATTERN.test(local)) {
    return { noise: true, reason: "noise:machine_sender" };
  }
  return { noise: false, reason: "" };
}

/**
 * 邮件重要性分级：
 *   a) VIP 白名单命中 → "critical"（用户钦点的发件人，永远最高优先级，
 *      即便发的是营销邮件也照常提醒——白名单是用户的显式意志）；
 *   b) 营销/广告邮件识别命中且过滤开关开启 → "promotional"（不推送不落库）；
 *   c) 确定性关键词规则命中 → "high"（按 IMPORTANCE_RULES 顺序，命中第一条即返回）——
 *      账单/快递/取件码/话费/物流都在这条线上（2026-11-13 用户定稿）；
 *   d) 验证码/一次性密码命中 → "otp"（**整封丢弃**：不推送、不落库、不进传感
 *      链路——2026-11-14 用户定稿「不允许验证码进入，从来源就避免」。判定放在
 *      high 之后，这样「账单验证码」这类复合邮件仍按账单走 high）；
 *   e) 系统通知发件人（no-reply/notifications 等机器身份）且过滤开关开启 →
 *      "noise"（不推送不落库）。放在 high 之后：出票/账单类机器通知先被规则救回；
 *   f) 其余（即真人来信）→ "normal"。
 * 返回 { importance, reasons[] }，reasons 记录命中来源便于解释与排障。
 */
/**
 * 交易性财务主题词（2026-12-02 加，只看主题）：订阅收据/账单确认信多为机器发件人
 * 且常带 List-Unsubscribe 头——按原顺序会先被营销过滤整封拦掉，账单台账永远
 * 等不到数据。这里先于营销/噪声判定命中；只认强财务词，且主题同时命中营销词时
 * 让位（营销优先，防「电费缴费优惠」这类促销混进来）。与票务邮件「先于 noise
 * 命中」同一设计先例（出票通知多由 no-reply 发出）。
 */
const BILL_SUBJECT_PATTERN =
  /(账单|对账单|月结|缴费|扣款|扣费|代扣|还款|收据|回执|电子发票|发票|invoice|receipt|renewal|payment|charged|billing)/i;

/** 账单/财务专用发件人身份（local part）：billing@/invoice@/receipts@ 这类。 */
const BILL_SENDER_LOCAL_PATTERN =
  /(?:^|[._-])(?:billing|invoice|receipt|payment|payments|billcenter)(?:[._-]|$)/i;

export function classifyMailImportance(
  mail: Pick<IncomingMail, "from" | "subject" | "textSnippet" | "source">,
  vipSenders: readonly string[] = [],
  opts: { filterPromotional?: boolean; filterNoise?: boolean } = {},
): MailWatchClassification {
  const vipHit = matchesVipSender(mail.from ?? "", vipSenders);
  if (vipHit) {
    return { importance: "critical", reasons: [`vip_sender:${vipHit}`] };
  }
  const subject = mail.subject ?? "";
  if (!PROMO_SUBJECT_PATTERN.test(subject)) {
    // 账单专用发件人（billing@/invoice@…）主题再中性也按财务件处理
    const addr = extractEmailAddress(mail.from ?? "").toLowerCase();
    const local = addr.split("@")[0] ?? "";
    if (local && BILL_SENDER_LOCAL_PATTERN.test(local)) {
      return { importance: "high", reasons: ["rule:bill_sender", "field:from"] };
    }
    if (BILL_SUBJECT_PATTERN.test(subject)) {
      return { importance: "high", reasons: ["rule:transactional_bill", "field:subject"] };
    }
  }
  if (opts.filterPromotional !== false) {
    const promo = detectPromotionalMail(mail);
    if (promo.promotional) {
      return { importance: "promotional", reasons: [promo.reason] };
    }
  }
  const text = mail.textSnippet ?? "";
  for (const rule of IMPORTANCE_RULES) {
    const fields = rule.fields ?? (["subject", "text"] as const);
    if (fields.includes("subject") && rule.pattern.test(subject)) {
      return { importance: "high", reasons: [`rule:${rule.label}`, "field:subject"] };
    }
    if (fields.includes("text") && rule.pattern.test(text)) {
      return { importance: "high", reasons: [`rule:${rule.label}`, "field:text"] };
    }
  }
  // 验证码整封丢弃（2026-11-14）：命中即 otp，handleIncoming 处短路不落库。
  for (const rule of OTP_RULES) {
    const fields = rule.fields ?? (["subject", "text"] as const);
    if (fields.includes("subject") && rule.pattern.test(subject)) {
      return { importance: "otp", reasons: [`otp:${rule.label}`, "field:subject"] };
    }
    if (fields.includes("text") && rule.pattern.test(text)) {
      return { importance: "otp", reasons: [`otp:${rule.label}`, "field:text"] };
    }
  }
  if (opts.filterNoise !== false) {
    const noise = detectNoiseMail(mail);
    if (noise.noise) {
      return { importance: "noise", reasons: [noise.reason] };
    }
  }
  return { importance: "normal", reasons: [] };
}

// ---------------------------------------------------------------------- //
// 原始邮件正文摘要提取（生产适配器用；尽力而为，失败返回空串）
// ---------------------------------------------------------------------- //

const MAIL_TEXT_SNIPPET_MAX = 1500;

/**
 * 从原始邮件字节中尽力提取正文文本摘要（text/plain 优先，退 HTML 去标签）。
 * 为什么自写而不用 mailparser：这里只需要"摘要"级文本（给规则分级用），不值得多引一个
 * 重依赖；任何解析失败一律返回 ""（分类退化为只看主题，不影响主链路）。
 * 仅处理 latin1 字符串域的切分（字节 1:1 往返无损），真正解码时再转回 Buffer。
 */
export function extractMailTextSnippet(source: Buffer | null | undefined, maxLen = MAIL_TEXT_SNIPPET_MAX): string {
  if (!source || source.length === 0) return "";
  try {
    const raw = source.toString("latin1");
    const top = splitHeaderBody(raw);
    const found = extractPartText(top.headers, top.body, 0);
    if (!found) return "";
    return found.text.length > maxLen ? `${found.text.slice(0, maxLen)}…` : found.text;
  } catch {
    return "";
  }
}

function splitHeaderBody(raw: string): { headers: string; body: string } {
  const iCrlf = raw.indexOf("\r\n\r\n");
  const iLf = raw.indexOf("\n\n");
  let idx = -1;
  let sepLen = 0;
  if (iCrlf >= 0 && iLf >= 0) {
    if (iCrlf <= iLf) {
      idx = iCrlf;
      sepLen = 4;
    } else {
      idx = iLf;
      sepLen = 2;
    }
  } else if (iCrlf >= 0) {
    idx = iCrlf;
    sepLen = 4;
  } else if (iLf >= 0) {
    idx = iLf;
    sepLen = 2;
  }
  if (idx < 0) return { headers: raw, body: "" };
  return { headers: raw.slice(0, idx), body: raw.slice(idx + sepLen) };
}

/** 递归提取实体文本：multipart 下钻（深度限 5 防恶意嵌套），text/* 解码，其他跳过。 */
function extractPartText(headersBlock: string, body: string, depth: number): { mime: string; text: string } | null {
  const ct = parseContentType(headersBlock);
  if (ct.type.startsWith("multipart/")) {
    const boundary = ct.params.boundary;
    if (!boundary || depth >= 5) return null;
    for (const child of splitMultipart(body, boundary)) {
      const found = extractPartText(child.headers, child.body, depth + 1);
      if (found) return found; // multipart/alternative 中 text/plain 约定在前，自然优先
    }
    return null;
  }
  if (!ct.type.startsWith("text/")) return null;
  const cte = readHeader(headersBlock, "content-transfer-encoding");
  const decoded = decodeCharset(decodeTransferEncoding(body, cte), ct.params.charset);
  const text = (ct.type === "text/html" ? htmlToText(decoded) : decoded).replace(/\s+/g, " ").trim();
  if (!text) return null;
  return { mime: ct.type, text };
}

/** 按 boundary 切分 multipart body，返回各子件的 {headers, body}（跳过 preamble/epilogue）。 */
function splitMultipart(body: string, boundary: string): Array<{ headers: string; body: string }> {
  const out: Array<{ headers: string; body: string }> = [];
  const sections = body.split(`--${boundary}`);
  for (let i = 1; i < sections.length; i++) {
    const seg = sections[i] ?? "";
    if (seg.startsWith("--")) break; // closing delimiter，后面是 epilogue
    let s = seg;
    if (s.startsWith("\r\n")) s = s.slice(2);
    else if (s.startsWith("\n")) s = s.slice(1);
    const pair = splitHeaderBody(s);
    out.push(pair);
  }
  return out;
}

function parseContentType(headersBlock: string): { type: string; params: Record<string, string> } {
  const raw = readHeader(headersBlock, "content-type");
  if (!raw) return { type: "text/plain", params: {} }; // RFC 5322 缺省即 text/plain
  const [rawType, ...rest] = raw.split(";");
  const type = rawType.trim().toLowerCase() || "text/plain";
  const params: Record<string, string> = {};
  for (const kv of rest) {
    const eq = kv.indexOf("=");
    if (eq < 0) continue;
    const k = kv.slice(0, eq).trim().toLowerCase();
    const v = kv.slice(eq + 1).trim().replace(/^"(.*)"$/, "$1");
    if (k) params[k] = v;
  }
  return { type, params };
}

/** 读单个头（先折叠续行再匹配，大小写不敏感）。 */
function readHeader(headersBlock: string, name: string): string {
  const unfolded = headersBlock.replace(/\r?\n[ \t]+/g, " ");
  const re = new RegExp(`^${name}:\\s*(.*)$`, "im");
  return unfolded.match(re)?.[1]?.trim() ?? "";
}

function decodeTransferEncoding(bodyLatin: string, cte: string): Buffer {
  const enc = cte.toLowerCase().trim();
  if (enc === "base64") {
    return Buffer.from(bodyLatin.replace(/[^A-Za-z0-9+/=]/g, ""), "base64");
  }
  if (enc === "quoted-printable") return decodeQuotedPrintable(bodyLatin);
  return Buffer.from(bodyLatin, "latin1");
}

/** quoted-printable 手工解码（软换行剔除 + =XX 十六进制还原字节）。 */
function decodeQuotedPrintable(body: string): Buffer {
  const noSoftBreaks = body.replace(/=\r?\n/g, "");
  const out: number[] = [];
  for (let i = 0; i < noSoftBreaks.length; i++) {
    const ch = noSoftBreaks[i];
    if (ch === "=" && /^[0-9A-Fa-f]{2}$/.test(noSoftBreaks.slice(i + 1, i + 3))) {
      out.push(parseInt(noSoftBreaks.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      out.push(noSoftBreaks.charCodeAt(i) & 0xff);
    }
  }
  return Buffer.from(out);
}

/** 字符集解码：GBK/Big5 系走 iconv-lite（与 web-fetch-enhancer 同一约定），其余 TextDecoder。 */
function decodeCharset(buf: Buffer, charset?: string): string {
  const enc = (charset ?? "utf-8").toLowerCase().replace(/^"+|"+$/g, "");
  if (enc.includes("gb") || enc === "big5") {
    try {
      return iconv.decode(buf, enc.includes("big5") ? "big5" : "gbk");
    } catch {
      /* 落到 TextDecoder 兜底 */
    }
  }
  try {
    return new TextDecoder(enc, { fatal: false }).decode(buf);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(buf);
  }
}

/**
 * 常用命名 HTML 实体表（营销邮件正文的最低频集合；数字实体由通用规则兜底全量解码）。
 * shy 映射空串：soft hyphen 是隐形断字提示，解码后直接删除而非保留。
 */
const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", shy: "",
  copy: "©", reg: "®", trade: "™", hellip: "…", mdash: "—", ndash: "–",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", sbquo: "‚", bdquo: "„",
  laquo: "«", raquo: "»", deg: "°", plusmn: "±", middot: "·", bull: "•",
  cent: "¢", pound: "£", yen: "¥", euro: "€", sect: "§", para: "¶",
  times: "×", divide: "÷", frac12: "½", frac14: "¼", frac34: "¾",
  larr: "←", uarr: "↑", rarr: "→", darr: "↓", infin: "∞",
  iexcl: "¡", iquest: "¿", szlig: "ß", micro: "µ", dagger: "†", Dagger: "‡",
  permil: "‰", prime: "′", Prime: "″", oline: "‾", frasl: "⁄",
  agrave: "à", aacute: "á", acirc: "â", atilde: "ã", auml: "ä", aring: "å", ccedil: "ç",
  egrave: "è", eacute: "é", ecirc: "ê", euml: "ë", igrave: "ì", iacute: "í", icirc: "î", iuml: "ï",
  ntilde: "ñ", ograve: "ò", oacute: "ó", ocirc: "ô", otilde: "õ", ouml: "ö", oslash: "ø",
  ugrave: "ù", uacute: "ú", ucirc: "û", uuml: "ü", yacute: "ý",
};

/**
 * 解码 HTML 实体（数字十进制/十六进制全量 + 上表命名实体）。
 * 邮件 HTML 正文里 &#847;（组合字形连接符）、&shy;（软连字符）等隐形字符是
 * 营销邮件对抗过滤器的常见伎俩，必须解码后清除（见 stripInvisibleMailChars）。
 */
export function decodeHtmlEntities(text: string): string {
  if (!text) return text;
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, body: string) => {
    if (body.startsWith("#")) {
      const hex = body[1] === "x" || body[1] === "X";
      const code = hex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return whole;
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    }
    const mapped = NAMED_HTML_ENTITIES[body] ?? NAMED_HTML_ENTITIES[body.toLowerCase()];
    return mapped ?? whole;
  });
}

/**
 * 清除邮件文本中的隐形/零宽字符：软连字符、组合字形连接符（&#847;）、
 * 零宽空格系列、双向文本控制符、BOM、替换符。这些字符肉眼不可见但会污染
 * 展示文本（截图里整屏 &#847; &shy; 的乱码来源），也干扰关键词匹配。
 */
export function stripInvisibleMailChars(text: string): string {
  return text.replace(/[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u206A-\u206F\uFEFF\uFFF9-\uFFFB\uFFFD]/g, "");
}

/** 邮件短文本（主题/显示名）净化：解码实体 + 清除隐形字符 + 折叠空白。 */
export function sanitizeMailText(text: string): string {
  return stripInvisibleMailChars(decodeHtmlEntities(text ?? "")).replace(/\s+/g, " ").trim();
}

function htmlToText(html: string): string {
  return stripInvisibleMailChars(
    decodeHtmlEntities(
      html
        .replace(/<style[\s\S]*?<\/style>/gi, " ")
        .replace(/<script[\s\S]*?<\/script>/gi, " ")
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/(p|div|tr|li|h[1-6])>/gi, "\n")
        .replace(/<[^>]+>/g, " ")
        .replace(/&nbsp;/gi, " "),
    ),
  );
}

/**
 * 提取邮件全文与 ICS 日历附件（票务→日程提取用；尽力而为，失败返回空）。
 * 与 extractMailTextSnippet 共用同一套手写 MIME 解析件，区别：
 *   - fullText 收全部 text/* 部件（plain 优先、HTML 去标签），拼接后截 12000 字符（规则正则用）；
 *   - icsTexts 收 text/calendar 部件或 .ics 附件（保真解码，不折叠空白——喂 RFC5545 解析器）。
 */
export function extractMailCalendarParts(
  source: Buffer | null | undefined,
): { fullText: string; icsTexts: string[] } {
  const empty = { fullText: "", icsTexts: [] as string[] };
  if (!source || source.length === 0) return empty;
  try {
    const raw = source.toString("latin1");
    const top = splitHeaderBody(raw);
    const texts: string[] = [];
    const icsTexts: string[] = [];
    const walk = (headersBlock: string, body: string, depth: number): void => {
      const ct = parseContentType(headersBlock);
      if (ct.type.startsWith("multipart/")) {
        const boundary = ct.params.boundary;
        if (!boundary || depth >= 5) return;
        for (const child of splitMultipart(body, boundary)) walk(child.headers, child.body, depth + 1);
        return;
      }
      if (!ct.type.startsWith("text/")) return;
      const cte = readHeader(headersBlock, "content-transfer-encoding");
      const decoded = decodeCharset(decodeTransferEncoding(body, cte), ct.params.charset);
      const disposition = readHeader(headersBlock, "content-disposition").toLowerCase();
      const filenameHint = `${ct.params.name ?? ""} ${/filename\s*=\s*"?([^";]+)"?/.exec(disposition)?.[1] ?? ""}`;
      if (ct.type === "text/calendar" || /\.ics\b/i.test(filenameHint.trim())) {
        icsTexts.push(decoded);
        return;
      }
      const text = (ct.type === "text/html" ? htmlToText(decoded) : decoded).replace(/[ \t]+/g, " ").trim();
      if (text) texts.push(text);
    };
    walk(top.headers, top.body, 0);
    return {
      fullText: texts.join("\n").slice(0, 12000),
      icsTexts,
    };
  } catch {
    return empty;
  }
}

// ---------------------------------------------------------------------- //
// 生产默认客户端工厂（imapflow）
// ---------------------------------------------------------------------- //

export interface ImapflowClientConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
}

function formatAddressList(list?: Array<{ name?: string; address?: string }>): string {
  if (!list?.length) return "";
  return list
    .map((a) => (a.name ? `${sanitizeMailText(a.name)} <${a.address ?? ""}>` : a.address ?? ""))
    .filter(Boolean)
    .join(", ");
}

/**
 * 生产默认 IMAP 客户端：imapflow 实现。
 *
 * 常驻模式（IDLE）：连接建立并打开邮箱后，imapflow 自动进入 IDLE，服务器用
 * EXISTS 主动推新邮件（`client.idle()` / `on('exists')`），因此不需要每轮重建连接。
 * 服务器不支持 IDLE 时，imapflow 会按 `maxIdleTime`（上限 2 分钟）自动用 NOOP
 * 轮询兜底（`missingIdleCommand`），属于协议能力协商，不再叠加自建定时器。
 * 动态 import：测试/未启用场景完全不加载 imapflow 模块。
 */
export async function createImapflowClient(cfg: ImapflowClientConfig): Promise<MailWatchClient> {
  const { ImapFlow } = await import("imapflow");
  // 143 端口走 STARTTLS（imapflow 自动升级），其余（993）显式 TLS
  const client = new ImapFlow({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.port !== 143,
    auth: { user: cfg.user, pass: cfg.pass },
    logger: false, // imapflow 自带日志过啰嗦；统一走本服务 logger
    emitLogs: false,
    // IDLE 常驻推送：连接空闲 1s 后自动进入 IDLE；每 29 分钟重进一次（IMAP 建议 ≤30 分钟）。
    autoIdleDelay: 1000,
    maxIdleTime: 29 * 60_000,
    missingIdleCommand: "NOOP",
  });
  // mailboxOpen 后记录 exists，fetchRecentMessages 直接用（避免依赖 client.mailbox 内部状态类型）
  let openedExists = 0;

  // 事件在 connect 之前就注册：避免「刚连上/刚打开邮箱」时的 EXISTS 落在注册前空窗。
  const existsListeners: Array<() => void> = [];
  const closeListeners: Array<(err?: Error) => void> = [];
  client.on("exists", () => {
    try {
      if (client.mailbox && typeof client.mailbox === "object") {
        openedExists = client.mailbox.exists;
      }
    } catch {
      /* mailbox 状态不可读时保持旧快照 */
    }
    for (const cb of existsListeners) {
      try {
        cb();
      } catch {
        /* 单个监听异常不影响连接 */
      }
    }
  });
  const notifyClose = (err?: Error): void => {
    for (const cb of closeListeners) {
      try {
        cb(err);
      } catch {
        /* 单个监听异常不影响连接 */
      }
    }
  };
  client.on("close", () => notifyClose());
  client.on("error", (err: Error) => notifyClose(err));

  return {
    async connect() {
      await client.connect();
    },
    async logout() {
      try {
        await client.logout();
      } catch {
        // 连接可能已断（对端重置/超时）：直接关闭 socket，不向上抛
        try {
          client.close();
        } catch {
          /* 已断开，忽略 */
        }
      }
    },
    async mailboxOpen(mailbox) {
      const box = await client.mailboxOpen(mailbox);
      openedExists = box.exists;
      return { uidValidity: box.uidValidity, exists: box.exists };
    },
    onExists(cb) {
      existsListeners.push(cb);
    },
    onClose(cb) {
      closeListeners.push(cb);
    },
    async noop() {
      await client.noop();
    },
    async fetchRecentMessages(limit) {
      if (openedExists < 1) return [];
      // 按序列号取"最新 limit 封"窗口；source 截断 256KB 防大附件拖垮轮询
      const start = Math.max(1, openedExists - limit + 1);
      const out: MailWatchFetchedMail[] = [];
      for await (const msg of client.fetch(`${start}:*`, {
        uid: true,
        envelope: true,
        source: { maxLength: 262144 },
      })) {
        const env = msg.envelope;
        const date =
          msg.internalDate instanceof Date
            ? msg.internalDate.toISOString()
            : env?.date instanceof Date
              ? env.date.toISOString()
              : undefined;
        out.push({
          uid: msg.uid,
          from: formatAddressList(env?.from),
          to: formatAddressList(env?.to),
          // 主题/显示名同样可能带 HTML 实体与隐形字符（营销邮件干扰手段），统一净化
          subject: sanitizeMailText(env?.subject ?? ""),
          date,
          textSnippet: extractMailTextSnippet(msg.source),
          source: msg.source ?? undefined,
        });
      }
      return out.sort((a, b) => a.uid - b.uid);
    },
    async markSeen(uid) {
      await client.messageFlagsAdd(String(uid), ["\\Seen"], { uid: true });
    },
  };
}

// ---------------------------------------------------------------------- //
// 服务主体
// ---------------------------------------------------------------------- //

const STATE_VERSION = 1;
/** 已处理 UID 集合上限：只保留最近 N 个，防止几十年后文件膨胀（实际远用不到） */
const MAX_PERSISTED_UIDS = 2000;
/** 轮询失败退避：30s 起步指数翻倍，5min 封顶 */
const POLL_BACKOFF_BASE_MS = 30_000;
const POLL_BACKOFF_MAX_MS = 5 * 60_000;

interface MailWatchState {
  version: number;
  initialized: boolean;
  uidValidity: string;
  uids: number[];
}

function emptyState(uidValidity = ""): MailWatchState {
  return { version: STATE_VERSION, initialized: false, uidValidity, uids: [] };
}

export class MailWatchService {
  private readonly deps: MailWatchDeps;
  /** 配置（构造固化自 env；applyAutoAccount 可写 host/user/port/actorId/enabled） */
  private readonly cfg: MailWatchConfig;
  private readonly statePath: string;
  private readonly windowSize: number;

  private running = false;
  private polling = false;
  /** 当前连接模式：常驻 IDLE / 断线重连 / 客户端不支持 IDLE 时的降级轮询 */
  private mode: "idle" | "reconnect" | "fallback-poll" | null = null;
  /** IDLE 常驻连接（null=未建立或已断开） */
  private idleClient: MailWatchClient | null = null;
  /** 常驻连接打开邮箱时返回的 uidValidity/exists 快照 */
  private idleBox: { uidValidity: number | bigint; exists: number } | null = null;
  /** 常驻连接是否已打开邮箱并完成首轮同步 */
  private idleReady = false;
  /** 断线重连定时器 */
  private reconnectTimer: NodeJS.Timeout | null = null;
  /** EXISTS 去抖：同批到达的多封邮件合并成一次差量拉取 */
  private existsDebounceTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private reason: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private consecutiveFailures = 0;
  private lastPollAt: string | null = null;
  private lastPollStartedMs = 0;
  private lastSuccessAt: string | null = null;
  private lastError: string | null = null;
  private retryDelaySec: number | null = null;
  private idleRounds = 0;
  private burstRounds = 0;
  private pendingWake = false;
  private newMessagesHandled = 0;
  private promotionalFiltered = 0;
  private noiseFiltered = 0;
  private otpFiltered = 0;
  /**
   * 最近处理过的邮件环形缓冲（2026-10-10，供 SensorKernel 收编读取）：
   * `fetchNewSince(since)` 从这里取，不重连 IMAP。内核轮询内核水位，
   * 服务自身轮询照旧——两者共享同一份处理结果，零重复网络开销。
   */
  private readonly recentMails: Array<{ uid: number; at: number; mail: IncomingMail; importance: string }> = [];

  constructor(deps: MailWatchDeps = {}) {
    this.deps = deps;
    this.cfg = readMailWatchConfig(deps.env ?? process.env);
    if (deps.account) this.applyAccount(deps.account);
    // 数据路径与其他服务一致：统一数据目录（config/data-dir）
    this.statePath = deps.persistPath ?? join(getDataDir(), "mail-watch", "processed-uids.json");
    this.windowSize = deps.windowSize ?? DEFAULT_WINDOW_SIZE;
  }

  // ---------------- 生命周期 ----------------

  /**
   * 启动盯梢：优先建立 IMAP IDLE 常驻连接（服务器推 EXISTS）；
   * 客户端不支持 IDLE 时回落为低频 pollOnce 调度。
   * 未启用或未配置时直接 no-op（不抛错），并在 status().reason 里如实说明。
   */
  start(): void {
    if (this.running) return; // 幂等：重复 start 忽略
    if (!this.cfg.enabled) {
      this.reason = this.cfg.hardStop
        ? "MAIL_WATCH_ENABLED=0：本机已停用邮箱盯梢（部署级硬闸，任何账号都不拉）"
        : "邮箱盯梢未启用（MAIL_WATCH_ENABLED 未开）";
      this.log("info", `未启动：${this.reason}`);
      return;
    }
    if (!this.isConfigured()) {
      this.reason = this.cfg.host && this.cfg.user
        ? "等待邮箱授权码：IMAP 需要授权码而非登录密码，请在设置页填入这个邮箱的授权码"
        : "邮箱盯梢未配置：需要 MAIL_WATCH_HOST / MAIL_WATCH_USER / MAIL_WATCH_PASS";
      this.log("info", `未启动：${this.reason}`);
      return;
    }
    this.reason = null;
    this.running = true;
    this.log(
      "info",
      `邮箱盯梢已启动：${this.cfg.user}@${this.cfg.host}:${this.cfg.port}（${this.cfg.mailbox}，IDLE 长连接，断线自动重连）`,
    );
    void this.startConnection();
  }

  /**
   * 建立连接：支持 IDLE 的客户端走常驻推送；否则回落为一次性 poll 调度。
   * 首次启动、断线重连与外部唤醒共用此入口。
   */
  private async startConnection(): Promise<void> {
    if (!this.running) return;
    if (!this.deps.clientFactory) {
      this.recordFailure("clientFactory 未注入（未接生产 imapflow 工厂）");
      this.scheduleReconnect();
      return;
    }
    this.lastPollStartedMs = Date.now();
    let client: MailWatchClient;
    try {
      client = await this.deps.clientFactory({
        host: this.cfg.host,
        port: this.cfg.port,
        user: this.cfg.user,
        pass: this.cfg.pass,
        mailbox: this.cfg.mailbox,
      });
    } catch (e) {
      this.recordFailure(`创建 IMAP 客户端失败：${errorMessage(e)}`);
      this.scheduleReconnect();
      return;
    }
    if (typeof client.onExists === "function" && typeof client.onClose === "function") {
      await this.openIdleConnection(client);
      return;
    }
    // 兼容旧客户端/测试假件：没有 IDLE 能力就退回「连接→拉取→断开」的降级调度
    try {
      await client.logout();
    } catch {
      /* 尚未连接，忽略 */
    }
    if (!this.running) return;
    this.mode = "fallback-poll";
    this.log("warn", "IMAP 客户端不支持 IDLE：降级为低频轮询（服务器不支持推送时的兜底）");
    this.scheduleTick(0);
  }

  /** 建立常驻 IDLE 连接：打开邮箱 → 首轮差量 → 交给 imapflow 自动 IDLE。 */
  private async openIdleConnection(client: MailWatchClient): Promise<void> {
    try {
      await client.connect();
      const box = await client.mailboxOpen(this.cfg.mailbox);
      if (!this.running) {
        try {
          await client.logout();
        } catch {
          /* 停止期间断开，忽略 */
        }
        return;
      }
      this.idleClient = client;
      this.idleBox = box;
      this.idleReady = true;
      this.mode = "idle";
      this.reconnectAttempts = 0;
      this.retryDelaySec = null;
      this.reason = null;
      this.lastPollAt = new Date().toISOString();
      client.onExists?.(() => this.onIdleExists());
      client.onClose?.((err) => this.onIdleClose(client, err));
      this.log("info", "IMAP IDLE 长连接已建立：新邮件由服务器 EXISTS 主动推送");
      await this.syncFromClient(client, box);
    } catch (e) {
      this.recordFailure(errorMessage(e));
      this.idleClient = null;
      this.idleBox = null;
      this.idleReady = false;
      try {
        await client.logout();
      } catch {
        /* 连接未建立或已断，忽略 */
      }
      this.scheduleReconnect();
    }
  }

  /** 服务器推来 EXISTS：去抖合并后做一次差量拉取。 */
  private onIdleExists(): void {
    if (!this.running || !this.idleClient) return;
    if (this.existsDebounceTimer) clearTimeout(this.existsDebounceTimer);
    this.existsDebounceTimer = setTimeout(() => {
      this.existsDebounceTimer = null;
      void this.syncIdle();
    }, EXISTS_DEBOUNCE_MS);
    this.existsDebounceTimer.unref?.();
  }

  /** 常驻连接上的差量拉取（复用首轮同步的 UID 判重与落库路径）。 */
  private async syncIdle(): Promise<void> {
    const client = this.idleClient;
    const box = this.idleBox;
    if (!this.running || !client || !box || !this.idleReady) return;
    if (this.polling) {
      this.pendingWake = true;
      return;
    }
    this.polling = true;
    try {
      const r = await this.syncFromClient(client, box);
      if (r.ok && r.handled > 0) this.log("info", `IDLE 推送：本轮处理 ${r.handled} 封新邮件`);
    } finally {
      this.polling = false;
    }
    if (this.pendingWake) {
      this.pendingWake = false;
      void this.syncIdle();
    }
  }

  /** 常驻连接断开：清理状态并按指数退避重连（同一连接只处理一次）。 */
  private onIdleClose(client: MailWatchClient, err?: Error): void {
    if (this.idleClient !== client) return;
    this.idleClient = null;
    this.idleBox = null;
    this.idleReady = false;
    if (!this.running) return;
    if (err) this.recordFailure(errorMessage(err));
    try {
      void client.logout();
    } catch {
      /* 已断开，忽略 */
    }
    this.scheduleReconnect();
  }

  /** 断线重连（幂等：已有重连定时器时不重复排程）。 */
  private scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer) return;
    this.reconnectAttempts += 1;
    const delayMs = Math.min(RECONNECT_BASE_MS * 2 ** (this.reconnectAttempts - 1), RECONNECT_MAX_MS);
    this.mode = "reconnect";
    this.retryDelaySec = Math.round(delayMs / 1000);
    this.log(
      "warn",
      `IMAP 连接断开/建立失败（第 ${this.reconnectAttempts} 次，${this.retryDelaySec}s 后重连）：${this.lastError ?? ""}`,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.startConnection();
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  /**
   * 外部唤醒：立即拉一轮（手动刷新 / 手机重连 / 内核提示有新数据）。
   * 退避省的是空转，不是该看的时刻——但 5s 内重复唤醒忽略，防连点把邮箱拉黑。
   */
  wake(reason = "manual"): void {
    if (!this.running) return;
    const now = Date.now();
    if (this.polling) {
      this.pendingWake = true;
      return;
    }
    if (now - this.lastPollStartedMs < MIN_WAKE_INTERVAL_MS) return;
    this.lastPollStartedMs = now; // 连点节流：这次唤醒已算一次拉取承诺
    if (this.mode === "idle" && this.idleClient) {
      this.log("info", `外部唤醒（${reason}）：IDLE 连接立即差量拉取`);
      void this.syncIdle();
      return;
    }
    if (this.mode === "fallback-poll") {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      this.scheduleTick(0);
      return;
    }
    // 重连等待中：不空等退避，立即重建连接
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.log("info", `外部唤醒（${reason}）：立即建立连接`);
    void this.startConnection();
  }

  stop(): void {
    const wasRunning = this.running;
    // 先落 running=false：停机期间 close 回调不再触发重连
    this.running = false;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.existsDebounceTimer) {
      clearTimeout(this.existsDebounceTimer);
      this.existsDebounceTimer = null;
    }
    const client = this.idleClient;
    this.idleClient = null;
    this.idleBox = null;
    this.idleReady = false;
    this.mode = null;
    if (client) {
      void client.logout().catch(() => {
        /* 连接可能已断，忽略 */
      });
    }
    if (!wasRunning) return;
    this.retryDelaySec = null;
    this.reason = "已手动停止";
    this.log("info", "邮箱盯梢已停止");
  }

  /** 配置是否齐备（host/user/pass）。 */
  isConfigured(): boolean {
    return Boolean(this.cfg.host && this.cfg.user && this.cfg.pass);
  }

  /**
   * 只读扫描最近 limit 封邮件（订阅自动发现用，2026-12-08）。
   *
   * 与 pollOnce 的区别：不读写已处理 UID、不动用户邮箱已读状态，用完即断；
   * 明确由用户绑定邮箱/主动重扫触发，所以允许在轮询未启动时使用，但部署级
   * 硬闸（MAIL_WATCH_ENABLED=0）仍然优先——不绕过部署方的停机决定。
   */
  async fetchRecentForScan(limit: number): Promise<MailWatchFetchedMail[]> {
    if (this.cfg.hardStop) {
      throw new Error("MAIL_WATCH_ENABLED=0：本机已停用邮箱盯梢（部署级硬闸）");
    }
    if (!this.isConfigured()) {
      throw new Error(
        this.cfg.host && this.cfg.user
          ? "等待邮箱授权码：请先在能力接入页填入这个邮箱的 IMAP 授权码"
          : "邮箱未配置：需要 IMAP 地址、账号与授权码",
      );
    }
    if (!this.deps.clientFactory) throw new Error("clientFactory 未注入（未接生产 imapflow 工厂）");

    const client = await this.deps.clientFactory({
      host: this.cfg.host,
      port: this.cfg.port,
      user: this.cfg.user,
      pass: this.cfg.pass,
      mailbox: this.cfg.mailbox,
    });
    try {
      await client.connect();
      await client.mailboxOpen(this.cfg.mailbox);
      return await client.fetchRecentMessages(Math.max(1, Math.trunc(limit) || 1));
    } finally {
      try {
        await client.logout();
      } catch {
        /* 连接已断：忽略 */
      }
    }
  }

  /**
   * 换绑/补全本实例盯的邮箱账号（host/user/mailbox/pass/归属一次给全）。
   * 归属（actorId）跟账号一起走：新邮件、日程、账单只落这个账号名下。
   * 接入即开盯（自动接入的语义），除非部署侧用 MAIL_WATCH_ENABLED=0 钉了硬闸。
   */
  applyAccount(acct: MailboxAccount): void {
    this.cfg.host = acct.host.trim();
    this.cfg.port = acct.port > 0 ? Math.trunc(acct.port) : 993;
    this.cfg.user = acct.user.trim();
    if (acct.mailbox?.trim()) this.cfg.mailbox = acct.mailbox.trim();
    // 授权码以账号为准：没带就是没带。留空回落到 env 会把部署方那份码错发给别人的邮箱连接
    this.cfg.pass = acct.pass?.trim() ?? "";
    this.cfg.actorId = acct.actorId.trim();
    if (!this.cfg.hardStop) this.cfg.enabled = true;
    // 归属确认（2026-11-13）：只有真正落到 default_user 才告警。
    // 账号接入时 actorId 会被改成真实账号（accounts.json 的 actorId），
    // 此前在配置读取阶段就告警 —— 那时账号还没接入，告警指向了一个
    // 并不存在的问题（实际启动的账号归属是对的）。
    if (this.cfg.actorId === "default_user" && !warnedDefaultMailActor) {
      warnedDefaultMailActor = true;
      console.warn(
        "[mail-watch] 该邮箱账号未绑定 actorId：新邮件/日程/账单会落到 default_user 共享桶，" +
          "按账号查询的设置页与提醒都看不到。请在设置页把账号绑定到你的账号邮箱。",
      );
    }
  }

  /** 当前快照（管理面/工具查询用；含诚实失败信息）。 */
  status(): MailWatchStatus {
    const state = this.loadState();
    return {
      enabled: this.cfg.enabled,
      hardStop: this.cfg.hardStop,
      configured: this.isConfigured(),
      running: this.running,
      mode: this.mode,
      polling: this.polling,
      reason: this.reason,
      host: this.cfg.host,
      port: this.cfg.port,
      user: this.cfg.user,
      mailbox: this.cfg.mailbox,
      pollSec: this.cfg.pollSec,
      idleMaxSec: this.cfg.idleMaxSec,
      markSeen: this.cfg.markSeen,
      actorId: this.cfg.actorId,
      vipSenderCount: this.cfg.vipSenders.length,
      filterPromotional: this.cfg.filterPromotional,
      promotionalFiltered: this.promotionalFiltered,
      filterNoise: this.cfg.filterNoise,
      noiseFiltered: this.noiseFiltered,
      otpFiltered: this.otpFiltered,
      windowSize: this.windowSize,
      lastPollAt: this.lastPollAt,
      lastSuccessAt: this.lastSuccessAt,
      lastError: this.lastError,
      consecutiveFailures: this.consecutiveFailures,
      retryDelaySec: this.retryDelaySec,
      idleRounds: this.idleRounds,
      burstRounds: this.burstRounds,
      processedUidCount: state.uids.length,
      uidValidity: state.uidValidity || null,
      newMessagesHandled: this.newMessagesHandled,
    };
  }

  // ---------------- 拉取 ----------------

  /**
   * 单轮拉取（不抛错）：连接 → 打开邮箱 → 差量 → 断开。
   *
   * 常态由 {@link openIdleConnection} 建立常驻 IDLE 连接推送新邮件；本方法保留给
   * 不支持 IDLE 的客户端降级调度、外部一次性校验与测试。
   */
  async pollOnce(): Promise<{ ok: true; handled: number } | { ok: false; error: string }> {
    this.lastPollStartedMs = Date.now();
    if (!this.deps.clientFactory) {
      const err = "clientFactory 未注入（未接生产 imapflow 工厂）";
      this.recordFailure(err);
      return { ok: false, error: err };
    }
    this.lastPollAt = new Date().toISOString();
    let client: MailWatchClient;
    try {
      client = await this.deps.clientFactory({
        host: this.cfg.host,
        port: this.cfg.port,
        user: this.cfg.user,
        pass: this.cfg.pass,
        mailbox: this.cfg.mailbox,
      });
    } catch (e) {
      const err = `创建 IMAP 客户端失败：${errorMessage(e)}`;
      this.recordFailure(err);
      return { ok: false, error: err };
    }
    try {
      await client.connect();
      const box = await client.mailboxOpen(this.cfg.mailbox);
      return await this.syncFromClient(client, box);
    } catch (e) {
      const err = errorMessage(e);
      this.recordFailure(err);
      return { ok: false, error: err };
    } finally {
      // 一次性连接用完即弃：logout 失败（连接已断）吞掉
      try {
        await client.logout();
      } catch {
        /* 忽略 */
      }
    }
  }

  /**
   * 在已打开的连接上做一次 UID 差量拉取并逐封处理。
   * 常驻 IDLE 连接复用同一连接反复调用；错误就地记账并返回 ok:false，不向上抛。
   */
  private async syncFromClient(
    client: MailWatchClient,
    box: { uidValidity: number | bigint; exists: number },
  ): Promise<{ ok: true; handled: number } | { ok: false; error: string }> {
    try {
      const uidValidity = String(box.uidValidity);
      let state = this.loadState();
      if (state.initialized && state.uidValidity && state.uidValidity !== uidValidity) {
        // UIDVALIDITY 变化 = 服务器重建了邮箱（旧 UID 全部作废）：旧记录不可再用于判重，
        // 重新以当前窗口为基线（不轰炸历史邮件）
        this.log("warn", `UIDVALIDITY 变化（${state.uidValidity} → ${uidValidity}）：旧已处理记录作废，重建基线`);
        state = emptyState();
      }

      const mails = await client.fetchRecentMessages(this.windowSize);
      const known = new Set(state.uids);
      const fresh = mails.filter((m) => !known.has(m.uid)).sort((a, b) => a.uid - b.uid);

      if (!state.initialized) {
        // 首次接入（或基线重建）：当前窗口整体记为已处理，只盯"之后到达"的新邮件，
        // 避免开启开关瞬间把最近 50 封历史邮件全部当成新消息轰炸用户
        this.saveState({
          version: STATE_VERSION,
          initialized: true,
          uidValidity,
          uids: mails.map((m) => m.uid).sort((a, b) => a - b).slice(-MAX_PERSISTED_UIDS),
        });
        this.noteSuccess();
        return { ok: true, handled: 0 };
      }

      let handled = 0;
      for (const mail of fresh) {
        await this.handleIncoming({
          actorId: this.cfg.actorId,
          from: mail.from,
          to: mail.to,
          subject: mail.subject,
          date: mail.date,
          textSnippet: mail.textSnippet,
          // 原文透传：票务桥解 MIME/ICS、营销过滤探 List-Unsubscribe 头都靠它
          // （此前漏传导致生产上票务桥永远拿不到 source、直接空返回）
          source: mail.source,
          uid: mail.uid,
          messageId: `mailwatch:${this.cfg.user}:${mail.uid}`,
        });
        known.add(mail.uid);
        handled += 1;
        if (this.cfg.markSeen) {
          try {
            await client.markSeen(mail.uid);
          } catch (e) {
            // 标已读失败不影响消息处理（消息已回调/落库）；下轮该邮件也不会重推（UID 已记录）
            this.log("warn", `标记已读失败（uid=${mail.uid}，忽略）：${errorMessage(e)}`);
          }
        }
      }
      this.saveState({
        version: STATE_VERSION,
        initialized: true,
        uidValidity,
        uids: Array.from(known).sort((a, b) => a - b).slice(-MAX_PERSISTED_UIDS),
      });
      this.noteSuccess();
      return { ok: true, handled };
    } catch (e) {
      const err = errorMessage(e);
      this.recordFailure(err);
      return { ok: false, error: err };
    }
  }

  // ---------------- 消息处理 ----------------

  /**
   * 单封新邮件处理：分级 → onNewMessage 抛给装配层（ProactivityHub 接线点）→
   * 可选 ingest 进 message-hub。回调/落库异常均吞掉记日志（监控链路故障不能
   * 反过来打断轮询主循环）；返回分级结果供调用方与测试断言。
   *
   * 营销（promotional）、系统通知（noise）与验证码（otp）在此短路：不回调、
   * 不进消息中心、不进传感环形缓冲——三者都与用户无关或用户明确不要，不制造
   * 未读、不触发主动链路（UID 照常记入已处理集合，不会反复重判）。VIP 白名单
   * 发的邮件不受影响（classify 里 VIP 先于一切判定）。
   */
  async handleIncoming(mail: IncomingMail): Promise<MailWatchClassification> {
    const classification = classifyMailImportance(mail, this.cfg.vipSenders, {
      filterPromotional: this.cfg.filterPromotional,
      filterNoise: this.cfg.filterNoise,
    });
    this.newMessagesHandled += 1;

    // 订阅识别先于过滤：收据邮件常是 no-reply 机器发件人、正文带退订尾巴，
    // 按营销/noise 规则会被整封丢掉；这里只读取不推送，不影响后面的分级处置。
    if (this.deps.onSubscriptionMail) {
      try {
        await this.deps.onSubscriptionMail(mail);
      } catch (e) {
        this.log("warn", `onSubscriptionMail 回调失败（忽略）：${errorMessage(e)}`);
      }
    }

    if (
      classification.importance === "promotional" ||
      classification.importance === "noise" ||
      classification.importance === "otp"
    ) {
      const isPromo = classification.importance === "promotional";
      const isOtp = classification.importance === "otp";
      if (isPromo) this.promotionalFiltered += 1;
      else if (isOtp) this.otpFiltered += 1;
      else this.noiseFiltered += 1;
      this.log(
        "info",
        `${isPromo ? "营销邮件" : isOtp ? "验证码邮件" : "系统通知"}已过滤（${classification.reasons[0] ?? "unknown"}，不推送不落库）：${extractEmailAddress(mail.from)}「${mail.subject}」`,
      );
      return classification;
    }

    if (this.deps.onNewMessage) {
      try {
        await this.deps.onNewMessage(mail, classification);
      } catch (e) {
        this.log("warn", `onNewMessage 回调失败（忽略）：${errorMessage(e)}`);
      }
    }
    if (this.deps.messageHub) {
      try {
        await this.ingestToHub(mail, classification);
      } catch (e) {
        this.log("warn", `邮件 ingest 进消息中心失败（忽略）：${errorMessage(e)}`);
      }
    }
    // 账单/快递识别汇入（2026-11-13）：与短信侧共用同一套规则与台账。
    // 放在 messageHub 之后 —— 汇入失败不该影响消息中心落库。
    if (this.deps.billParcel) {
      try {
        this.deps.billParcel.ingest({
          actorId: mail.actorId,
          source: "email",
          title: mail.subject,
          text: mail.textSnippet ?? "",
          at: mail.date ? Date.parse(mail.date) : undefined,
          externalId: mail.messageId,
        });
      } catch (e) {
        this.log("warn", `账单/快递识别失败（忽略）：${errorMessage(e)}`);
      }
    }
    // 处理结果留在环形缓冲，供只读工具（mail.recent 等）按需读取；
    // 传感层不再从这里回放（2026-12-10 邮件统一收编：onNewMessage 即事件驱动 feeder）
    this.rememberRecent(mail, classification.importance);
    return classification;
  }

  /**
   * 只读取数口（2026-10-10）：返回 `since` 以来**已处理**的邮件。
   * 不发起新的 IMAP 连接——直接从处理环形缓冲取。供只读工具（mail.recent 等）
   * 调用；未启用邮箱时返回空数组（不抛错）。
   */
  fetchNewSince(since: number): Array<{ uid: number; at: number; mail: IncomingMail; importance: string }> {
    return this.recentMails
      .filter((r) => r.at > since)
      .sort((a, b) => a.at - b.at)
      .map((r) => ({ uid: r.uid, at: r.at, mail: r.mail, importance: r.importance }));
  }

  /** 写入处理环形缓冲（容量封顶，防长期运行膨胀） */
  private rememberRecent(mail: IncomingMail, importance: string): void {
    const at = mail.date ? Date.parse(mail.date) : NaN;
    this.recentMails.push({
      uid: mail.uid ?? -1,
      at: Number.isFinite(at) ? at : Date.now(),
      mail,
      importance,
    });
    while (this.recentMails.length > 200) this.recentMails.shift();
  }

  /** 邮件 → message-hub：platform="email"，每个发件人地址一个会话（与 IM 联系人粒度一致）。 */
  private async ingestToHub(mail: IncomingMail, classification: MailWatchClassification): Promise<void> {
    const fromAddr = extractEmailAddress(mail.from) || mail.from || "unknown@unknown";
    const fromName = extractDisplayName(mail.from) || fromAddr;
    const text = [mail.subject?.trim(), mail.textSnippet?.trim()].filter(Boolean).join("\n") || "(空邮件)";
    // 判重键：有 uid 用 uid（稳定），否则用 from+subject+date 指纹兜底
    const externalId =
      mail.messageId ??
      `mailwatch:fp:${createHash("sha1").update(`${fromAddr}|${mail.subject ?? ""}|${mail.date ?? ""}`).digest("hex").slice(0, 16)}`;
    await this.deps.messageHub!.ingestInbound({
      actorId: mail.actorId,
      platform: "email",
      channelId: fromAddr,
      text: text.slice(0, 4000),
      participantId: fromAddr,
      participantName: fromName,
      title: `邮箱 · ${fromName}`,
      senderId: fromAddr,
      senderName: fromName,
      externalMessageId: externalId,
      meta: {
        source: "mail_watch",
        // hub 会用自己的规则写 meta.importance（high/normal 两档），这里保留邮件侧分级供提醒中枢用
        mailImportance: classification.importance,
        mailReasons: classification.reasons,
        mailDate: mail.date,
      },
    });
  }

  // ---------------- 内部：循环与落盘 ----------------

  private scheduleTick(delayMs: number): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tick();
    }, delayMs);
    this.timer.unref?.(); // 不阻止进程退出
  }

  private async tick(): Promise<void> {
    if (!this.running) return;
    this.polling = true;
    let result: Awaited<ReturnType<MailWatchService["pollOnce"]>>;
    try {
      result = await this.pollOnce();
      if (result.ok && result.handled > 0) {
        this.log("info", `本轮拉到 ${result.handled} 封新邮件`);
      }
    } catch (e) {
      // pollOnce 约定不抛错且自带失败记账；这里是防御性兜底
      this.recordFailure(errorMessage(e));
      result = { ok: false, error: errorMessage(e) };
    } finally {
      this.polling = false;
    }
    if (!this.running) return;

    // 自适应节奏的输入：有新邮件 → 快节奏跟进两轮（同批/补发）；空手而归 → 逐级拉长
    if (result.ok && result.handled > 0) {
      this.idleRounds = 0;
      this.burstRounds = BURST_ROUNDS;
    } else if (result.ok) {
      this.idleRounds += 1;
      if (this.burstRounds > 0) this.burstRounds -= 1;
    }

    // 唤醒请求在轮询期间到达：当前轮结束立刻接上
    if (this.pendingWake) {
      this.pendingWake = false;
      this.retryDelaySec = 0;
      this.scheduleTick(0);
      return;
    }

    // 失败退避：30s 起步指数翻倍、5min 封顶；连续失败计数在 status() 可见，绝不 crash
    let delayMs: number;
    if (this.consecutiveFailures > 0) {
      delayMs = Math.min(POLL_BACKOFF_BASE_MS * 2 ** (this.consecutiveFailures - 1), POLL_BACKOFF_MAX_MS);
      this.log("warn", `轮询失败（连续第 ${this.consecutiveFailures} 次，${Math.round(delayMs / 1000)}s 后重试）：${this.lastError ?? ""}`);
    } else {
      delayMs = this.nextDelayMs();
    }
    this.retryDelaySec = Math.round(delayMs / 1000);
    this.scheduleTick(delayMs);
  }

  /** 自适应间隔：基础 → 空轮逐级翻倍（封顶 idleMaxSec）；新邮件后先 60s 快节奏跟进 */
  private nextDelayMs(): number {
    return adaptiveMailDelayMs(this.cfg.pollSec, this.idleRounds, this.cfg.idleMaxSec, this.burstRounds);
  }

  /** 失败记账（诚实失败：发生在哪记在哪，status() 直接可见）。 */
  private recordFailure(error: string): void {
    this.consecutiveFailures += 1;
    this.lastError = error;
  }

  /** 成功记账：更新最后成功时间并清零失败计数（退避窗口随之结束）。 */
  private noteSuccess(): void {
    this.lastSuccessAt = new Date().toISOString();
    this.consecutiveFailures = 0;
    this.lastError = null;
  }

  private loadState(): MailWatchState {
    const raw = readJson<Partial<MailWatchState>>(this.statePath, emptyState());
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.uids)) return emptyState();
    return {
      version: typeof raw.version === "number" ? raw.version : STATE_VERSION,
      initialized: raw.initialized === true,
      uidValidity: typeof raw.uidValidity === "string" ? raw.uidValidity : "",
      uids: raw.uids.filter((n): n is number => typeof n === "number" && Number.isFinite(n)),
    };
  }

  /** 原子写（tmp + rename）；落盘失败不影响内存态轮询。 */
  private saveState(state: MailWatchState): void {
    writeJson(this.statePath, state);
  }

  private log(level: "info" | "warn" | "error", message: string): void {
    if (this.deps.logger) {
      this.deps.logger(level, message);
      return;
    }
    const fn = level === "error" ? console.error : level === "warn" ? console.warn : console.log;
    fn(`[MailWatch] ${message}`);
  }
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
