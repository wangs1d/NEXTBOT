// 移动端推送通道（MobilePushService）—— 管道的离线必达升级通道。
//
// 投递模型：WS 在线直推（电脑端+手机端 fan-out）优先；两端都不在线（或投递竞态失败）时，
// 必达层/critical 提案自动升级到手机系统级推送——App 被杀也能收到系统通知（通知即弹窗）。
//
// Provider 可插拔（env 门控，未配置自动禁用）：
//   jpush   : 极光推送 REST API v3（JPUSH_APP_KEY + JPUSH_MASTER_SECRET；国内首选，
//             聚合华为/小米/OPPO/vivo/FCM 厂商通道），设备以 registration_id 定位
//   bark    : iOS Bark（BARK_URL，个人设备秒接入，无需客户端改造）
//   webhook : 通用 HTTP 出站（MOBILE_PUSH_WEBHOOK_URL，可接 ntfy/Server酱/WxPusher/自建网关）
//
// 设备 token 注册表：data/proactivity/push-tokens.json（客户端启动时经
// POST /api/proactivity/push/register 上报 actorId + provider + token）。
import { dirname, join } from "node:path";
import { readJson, writeJson } from "./persist-file.js";
import { notificationIdFor } from "./notification-id.js";
import type { ClientActionIntent } from "./action-intent-service.js";
import { PushDeliveryLedger, actorScopedPushKey, pushDedupeKey } from "./push-delivery-ledger.js";
import { stripDisplayProtocol } from "../utils/stream-marker-guard.js";
import { stripUnknownProtocolTags } from "../utils/protocol-markers.js";

export type PushInput = {
  actorId: string;
  title: string;
  body: string;
  importance: string;
  kind: string;
  deliveryId: string;
  /**
   * 动作意图 id（2026-11-13「通知即界面」）：厂商推送落地的是系统模板通知，
   * **带不了按钮**——但带 intentId 后，点开通知能进 App 处理这个决策。
   * 通知 id 的口径统一走 notificationIdFor(intentId ?? deliveryId)。
   */
  intentId?: string;
  /** 动作视图（带按钮的决策）：厂商通道只能降级成「点开处理」，不能渲染按钮 */
  actionIntent?: ClientActionIntent | null;
  /**
   * 稳定去重键（同一件事多次推送尝试保持不变，如提案 dedupKey）。
   * 透传写穿到本地对话时以它为消息 id，推送重试不会在聊天里留下两条同样的内容。
   */
  stableKey?: string;
  /**
   * 这条消息在对话历史（turn WAL）里的 messageId（2026-12-13 统一消息身份）。
   * 一条主动消息只有一个 id：WS 气泡、系统通知、WAL 历史、删除墓碑全部认它。
   * 随透传 data 下发给客户端落泡，客户端据此与历史回填按 id 精确对上，
   * 在哪台设备删掉它，其他设备同步时都能按同一个 id 移除。
   */
  messageId?: string;
  /**
   * 仅透传写穿、不弹系统通知（2026-11-26 离线事件统一降级）。
   * 卡片原地更新 / 看板变更这类“状态同步”不该再弹一条横幅；提醒/聊天回复仍走通知。
   */
  silent?: boolean;
  /** 完整 WS 事件帧（chat.assistant_done / card.update / evening.digest / agent.today_board），超长时省略并带 needHistory */
  wire?: string;
  /** 事件 type，客户端据此分派到既有 handler */
  event?: string;
  /**
   * 调用方已自行把正文写回对话线程 / WAL（主动管道的离线推送路径）。
   * 统一推送出口据此跳过二次留痕，避免同一句话在对话里出现两遍。
   */
  skipChatMirror?: boolean;
};

/** 通知 id 的唯一口径：有 intent 用 intent，没有就用 delivery（两端必须一致）。
 *
 * 注意：不要改成 stableKey。客户端收起/更新通知时用的是 intentId||deliveryId
 * （local_notification_service.dart 的 notificationIdFor），服务端换口径会让
 * 「厂商通知」与「App 本地通知」变成两条不同 id 的通知，反而叠两条。
 */
export function pushNotificationKey(input: PushInput): string {
  return input.intentId?.trim() || input.deliveryId;
}

/**
 * 厂商通知的点击深链（2026-11-25 用户拍板「点通知直达」）。
 *
 * 华为 `click_action.type=1` 允许带自定义 intent：点开通知直接拉起 App 并落到
 * 对话页；带 intentId 时再把它捎进原生队列，App 起来可拉取意图端出决策半屏页。
 * 参数名与 Android 原生 ShareIntakeStore 的 extra 逐字一致（nb_widget_route 等），
 * 复用既有「原生中转队列 → Dart 取件」那条路，不另开一套深链解析。
 * 包名必须与 android/app/build.gradle.kts 的 applicationId 一致（AGC 也按它登记）。
 */
export function buildNotificationClickIntent(input: PushInput): string {
  const pkg = process.env.MOBILE_APP_PACKAGE?.trim() || "com.nextbot.app";
  const extras = [
    "S.nb_widget_route=chat",
    ...(input.intentId?.trim()
      ? [`S.nb_push_intent=${encodeURIComponent(input.intentId.trim())}`]
      : []),
    ...(input.deliveryId?.trim()
      ? [`S.nb_push_delivery=${encodeURIComponent(input.deliveryId.trim())}`]
      : []),
  ];
  return `intent://push#Intent;scheme=nextbot;package=${pkg};${extras.join(";")};end`;
}

/** deduped=true 表示被幂等账本短路、没有真的打厂商通道（调用方据此跳过镜像写穿）。 */
export type PushAttemptResult = { ok: boolean; provider: string; reason?: string; deduped?: boolean };

export type PushTarget = { provider: string; token?: string };

export interface PushProvider {
  readonly name: string;
  isConfigured(): boolean;
  push(target: PushTarget, input: PushInput): Promise<{ ok: boolean; reason?: string }>;
}

/** 管道消费的结构化通道接口（MobilePushService 满足；测试可注入桩） */
export type MobilePushChannel = {
  hasChannel(actorId: string): boolean;
  push(input: PushInput): Promise<PushAttemptResult>;
};

/** 注册表条目：actorId → 设备推送凭据（provider + token） */
export type PushTokenEntry = { provider: string; token?: string; deviceId?: string; updatedAt: number };

const FETCH_TIMEOUT_MS = 10_000;
const MAX_ENTRIES_PER_ACTOR = 10;
/** HMS data-only 单条载荷留余量（厂商上限约 4KB）；超长只带稳定键，由冷启动历史补齐。 */
const MAX_PUSH_WIRE_BYTES = 3_200;

/**
 * 华为自分类权益 kind → category 映射（2026-11-23 AGC 审批通过 4 个云端类型：
 * 出行 TRAVEL / 工作事项提醒 WORK / 音视频通话 VOIP / 即时聊天 IM）。
 *
 * 规则（华为《消息分类标准》，违者会被暂停/取消权益）：
 *  - category 必须大写、且必须是**已审批通过**的类型，逐字一致；
 *  - 「闹钟/计时器」只有本地通知类型（CATEGORY_ALARM），云端推送没有它；
 *  - 未审批的内容类型（如财经动态、内容推荐）按规范属于资讯营销 → 传
 *    "MARKETING"（静默通知、仅通知栏展示），而不是硬塞进服务类；
 *  - 不认识的 kind 一律回落 MARKETING，宁可少弹不可错标。
 */
const KIND_CATEGORY: Record<string, string> = {
  // 闹钟/计时器：**云端通知没有这个类型**（官方分类标准标注「不涉及」，
  // 只有本地通知才有 CATEGORY_ALARM）→ 云端兜底推送归 WORK（日程安排）。
  // DEVICE_REMINDER 是 IoT 设备提醒，我们不是 IoT 应用，传了会被判无效打回
  // 营销类（2026-11-23 实测 result=256）。
  alarm: "WORK",
  alarm_fallback: "WORK",
  timer: "WORK",
  wake: "WORK",
  // 出行 → TRAVEL（打车/机票/酒店/旅游行程/位置到达离开）
  travel: "TRAVEL",
  trip: "TRAVEL",
  flight: "TRAVEL",
  hotel: "TRAVEL",
  ride: "TRAVEL",
  location_arrival: "TRAVEL",
  location_enter: "TRAVEL",
  place_home_arrival: "TRAVEL",
  place_home_departure: "TRAVEL",
  place_work_arrival: "TRAVEL",
  place_new_city: "TRAVEL",
  // 工作事项提醒 → WORK（日程/待办/会议/DDL/各类简报）
  reminder: "WORK",
  schedule_reminder: "WORK",
  intelligent_reminder: "WORK",
  life_reminder: "WORK",
  deadline: "WORK",
  task: "WORK",
  task_followup: "WORK",
  task_progress: "WORK",
  task_approval: "WORK",
  task_celebration: "WORK",
  goal_progress: "WORK",
  goal_ready: "WORK",
  goal_blocked: "WORK",
  goal_confirm: "WORK",
  weather_brief: "WORK",
  daily: "WORK",
  weekly: "WORK",
  digest: "WORK",
  evening_digest: "WORK",
  monthly_report: "WORK",
  sleep_boundary: "WORK",
  message_watch: "WORK",
  // 批量简报（扫到几件事合成一条）：内容是日程/账单/快递类工作事项，归 WORK；
  // 未登记会回落 MARKETING（静默通知），用户就看不到弹窗了
  briefing: "WORK",
  push_test: "WORK",
  // 订阅续费提醒（2026-12-13）：账单到期类的工作事项提醒，同样是未登记会静默的那一类
  "action.subscription_renewal": "WORK",
  // 音频、视频通话 → VOIP（来电/通话邀请）
  voip: "VOIP",
  phone_call: "VOIP",
  call_invite: "VOIP",
  // 即时聊天 → IM（Agent 主动发起的聊天内容：关怀、分享、追问等）
  greeting: "IM",
  followup: "IM",
  interest_share: "IM",
  interest_alert: "IM",
  message: "IM",
  chat: "IM",
  im: "IM",
  agent_pulse: "IM",
  agent_task: "IM",
  mood: "IM",
  emotion_pause: "IM",
  topic: "IM",
  topic_switch: "IM",
  dialogue: "IM",
  first_meeting_intro: "IM",
};

/** 未登记的 kind 一律按资讯营销类（静默通知）——合规优先，不冒用服务类权益。 */
function categoryForKind(kind?: string): string {
  const key = String(kind ?? "").toLowerCase();
  return KIND_CATEGORY[key] ?? "MARKETING";
}

async function postJson(url: string, headers: Record<string, string>, body: unknown): Promise<{ ok: boolean; status: number; text: string }> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  return { ok: response.ok, status: response.status, text: (await response.text().catch(() => "")).slice(0, 200) };
}

/** 极光推送（REST API v3）：国内聚合厂商通道的首选 */
export class JPushProvider implements PushProvider {
  readonly name = "jpush";
  constructor(private readonly appKey: string, private readonly masterSecret: string, private readonly apnsProduction = false) {}

  static fromEnv(env: NodeJS.ProcessEnv = process.env): JPushProvider | null {
    const appKey = env.JPUSH_APP_KEY?.trim() ?? "";
    const secret = env.JPUSH_MASTER_SECRET?.trim() ?? "";
    return appKey && secret ? new JPushProvider(appKey, secret, env.JPUSH_APNS_PRODUCTION === "1") : null;
  }

  isConfigured(): boolean {
    return true;
  }

  async push(target: PushTarget, input: PushInput): Promise<{ ok: boolean; reason?: string }> {
    if (!target.token) return { ok: false, reason: "jpush 需要 registration_id token" };
    try {
      const auth = Buffer.from(`${this.appKey}:${this.masterSecret}`).toString("base64");
      const result = await postJson(
        "https://api.jpush.cn/v3/push",
        { Authorization: `Basic ${auth}` },
        {
          platform: "all",
          audience: { registration_id: [target.token] },
          notification: {
            alert: `${input.title}：${input.body}`,
            android: {
              alert: `${input.title}：${input.body}`,
              title: input.title,
              // 顶部横幅弹窗（heads-up）：channel_id 指向客户端 init 时创建的
              // HIGH 重要性渠道（LocalNotificationService），priority=2 为
              // Android 8.0 以下的遗留横幅优先级
              channel_id: "proactive",
              priority: 2,
              category: "reminder",
            },
            ios: { alert: `${input.title}：${input.body}`, sound: "default", badge: 1 },
          },
          options: { apns_production: this.apnsProduction, time_to_live: 86400 },
        },
      );
      return result.ok ? { ok: true } : { ok: false, reason: `jpush HTTP ${result.status}: ${result.text}` };
    } catch (err) {
      return { ok: false, reason: `jpush 请求失败: ${err}` };
    }
  }
}

/** Bark（iOS 个人推送）：BARK_URL 即设备端点，零客户端改造 */
export class BarkProvider implements PushProvider {
  readonly name = "bark";
  constructor(private readonly url: string) {}

  static fromEnv(env: NodeJS.ProcessEnv = process.env): BarkProvider | null {
    const url = env.BARK_URL?.trim() ?? "";
    return url ? new BarkProvider(url) : null;
  }

  isConfigured(): boolean {
    return true;
  }

  async push(_target: PushTarget, input: PushInput): Promise<{ ok: boolean; reason?: string }> {
    try {
      // Bark 是纯文本推送：带按钮时在正文末尾标一句「可回复/可处理」，
      // 让用户知道点进去能拍板，而不是以为只是一条提醒。
      const actions = input.actionIntent?.actions ?? [];
      const body =
        actions.length > 0
          ? `${input.body}\n— 可在 App 里直接处理：${actions.map((a) => a.label).join(" / ")}`
          : input.body;
      const result = await postJson(
        this.url,
        {},
        { title: input.title, body, group: "nextbot", level: input.importance === "critical" ? "timeSensitive" : "active" },
      );
      return result.ok ? { ok: true } : { ok: false, reason: `bark HTTP ${result.status}: ${result.text}` };
    } catch (err) {
      return { ok: false, reason: `bark 请求失败: ${err}` };
    }
  }
}

/** 通用 HTTP 出站：可接 ntfy / Server酱 / WxPusher / 自建推送网关 */
export class WebhookPushProvider implements PushProvider {
  readonly name = "webhook";
  constructor(private readonly url: string, private readonly bearer?: string) {}

  static fromEnv(env: NodeJS.ProcessEnv = process.env): WebhookPushProvider | null {
    const url = env.MOBILE_PUSH_WEBHOOK_URL?.trim() ?? "";
    return url ? new WebhookPushProvider(url, env.MOBILE_PUSH_WEBHOOK_TOKEN?.trim() || undefined) : null;
  }

  isConfigured(): boolean {
    return true;
  }

  async push(_target: PushTarget, input: PushInput): Promise<{ ok: boolean; reason?: string }> {
    try {
      const result = await postJson(
        this.url,
        this.bearer ? { Authorization: `Bearer ${this.bearer}` } : {},
        {
          actorId: input.actorId,
          title: input.title,
          body: input.body,
          importance: input.importance,
          kind: input.kind,
          deliveryId: input.deliveryId,
          // 「通知即界面」：动作视图随推送下发，网关侧若能渲染按钮就能直接决策
          intentId: input.intentId ?? "",
          // 通知 id 与幂等键同口径：账号 + 语义键（否则两个账号的同名通知
          // 在同一台设备上会互相覆盖，2026-12-12）
          notificationId: notificationIdFor(
            actorScopedPushKey(input.actorId, pushNotificationKey(input)),
          ),
          actionIntent: input.actionIntent ?? null,
        },
      );
      return result.ok ? { ok: true } : { ok: false, reason: `webhook HTTP ${result.status}: ${result.text}` };
    } catch (err) {
      return { ok: false, reason: `webhook 请求失败: ${err}` };
    }
  }
}

/** 华为 Push Kit 直连（2026-10-13 用户定调：移除极光，高可控直连）：
 *  OAuth client_credentials 换 access token（内存缓存）→ push-api messages:send。
 *  凭据来源 AGC「OAuth 2.0 客户端 ID」：HUAWEI_PUSH_APP_ID + HUAWEI_PUSH_CLIENT_SECRET。 */
export class HuaweiPushProvider implements PushProvider {
  readonly name = "huawei";
  private accessToken: string | null = null;
  private tokenExpiresAt = 0;

  constructor(private readonly appId: string, private readonly clientSecret: string) {}

  static fromEnv(env: NodeJS.ProcessEnv = process.env): HuaweiPushProvider | null {
    const appId = env.HUAWEI_PUSH_APP_ID?.trim() ?? "";
    const secret = env.HUAWEI_PUSH_CLIENT_SECRET?.trim() ?? "";
    return appId && secret ? new HuaweiPushProvider(appId, secret) : null;
  }

  isConfigured(): boolean {
    return true;
  }

  private async getAccessToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.tokenExpiresAt - 60_000) return this.accessToken;
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: this.appId,
      client_secret: this.clientSecret,
    });
    const resp = await fetch("https://oauth-login.cloud.huawei.com/oauth2/v3/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    const data = (await resp.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
    if (!resp.ok || !data.access_token) {
      throw new Error(`huawei OAuth HTTP ${resp.status}`);
    }
    this.accessToken = data.access_token;
    this.tokenExpiresAt = Date.now() + (data.expires_in ?? 3600) * 1000;
    return data.access_token;
  }

  async push(target: PushTarget, input: PushInput): Promise<{ ok: boolean; reason?: string }> {
    if (!target.token) return { ok: false, reason: "huawei 需要 HMS push token" };
    // 华为 messages:send 对 notification 的 title/body 做非空校验：空串会被判成
    // `80100003 Illegal payload, title cannot be null in body` 直接整条丢弃
    //（2026-12-02 线上实证：agent_pulse 提案 title 为空串，连续 7 次重试全被拒）。
    // 调用方可能传空串（`p.title ?? "提醒"` 拦不住 ""），统一在通道边界兜底。
    const title = input.title?.trim() || "NEXTBOT";
    const body = input.body?.trim() || title;
    try {
      const accessToken = await this.getAccessToken();
      // 自分类权益（2026-11-23 AGC 审批通过：出行 TRAVEL / 工作事项提醒 WORK /
      // 音视频通话 VOIP / 即时聊天 IM）：不带 category 的通知消息默认按资讯营销
      // 类计频（每设备每天个位数），超限后华为仍返回 80000000 但**静默丢弃**——
      // 回执 result=256（2026-11-23 实测 11 连丢）。取值必须与 AGC 已审批类型
      // 逐字一致（大写）；无效值会被打回营销类。
      // 归类：Agent 主动消息/发现推送 = 即时聊天 IM；日程/提醒/简报等 = 工作事项提醒 WORK。
      const category = categoryForKind(input.kind);
      // silent 事件（卡片换卡 / 看板变更）只走 data-only：系统模板通知已经在
      // 远端弹过一次，再弹一条同内容横幅就是打扰。
      const notificationPayload = input.silent ? null : {
        validate_only: false,
        message: {
          android: {
            collapse_key: -1,
            urgency: "HIGH",
            category,
            notification: {
              title,
              body,
              // 顶部横幅弹窗（heads-up）：channel_id 指向客户端 init 时创建的
              // HIGH 重要性渠道（LocalNotificationService："proactive"）
              channel_id: "proactive",
              // 点击行为：华为 Push API v1 的 ClickAction.type 合法取值为
              // 1=自定义动作（必填 intent）/ 2=打开 HTTPS 网页（必填 url）/
              // 3=启动本地应用 / 4=富媒体（必填 rich_resource）。**没有 0**——
              // 0 是 HarmonyOS NEXT 的 clickAction.actionType 取值，不是这个字段。
              // 此前写 0 导致华为一律回 80100003「no valid click type」，全部推送
              // 失败（2026-11-24 实测：改为 3 后返回 80000000 Success）。
              // 2026-11-25 改为 1 + 深链：type=3 只能「拉起 App」，带不动任何参数，
              // 用户点开只会落到首页再自己翻对话；type=1 的 intent 能带 route/intentId，
              // 点开直达对话、决策类直接端半屏页（见 buildNotificationClickIntent）。
              click_action: {
                type: 1,
                intent: buildNotificationClickIntent(input),
              },
              // 通知 id 统一口径（2026-11-13）：与 App 自建通知、华为推送、Webhook
              // 三处同源——此前这里用 title+body 哈希、App 侧用 deliveryId.hashCode，
              // 后果是同一条决策跨层投递变成两条通知（其中一条的按钮是死的）。
              // 2026-12-12：口径再加账号维度（actorScopedPushKey），同一台手机
              // 换号登录后，两个账号的同名通知不再互相覆盖。
              notify_id: notificationIdFor(
                actorScopedPushKey(input.actorId, pushNotificationKey(input)),
              ),
              // 标识符随通知一起下去：click_action.type=3 时
              // 华为不会把它透传给应用（透传需要 type=1 的自定义 intent），
              // 所以这一份是给「以后接原生深链」留的口子；当前客户端拿 intentId 的
              // 真实路径是重连补投（replay 带 pushed:true + actionIntent）。
              // 字段名与客户端 LocalNotificationService 的通知载荷**逐字一致**
              // （deliveryId / intentId / hasActions），两端不许各写一套键名。
              data: {
                deliveryId: input.deliveryId,
                intentId: input.intentId ?? "",
                hasActions: input.actionIntent ? "1" : "0",
              },
            },
          },
          token: [target.token],
        },
      };
      // 华为 messages:send 的业务错误（如 80300002 token 无效/指纹不匹配）也走
      // HTTP 200 + body.code —— 只看 HTTP 状态会把被拒的推送误记成「已送达」。
      // 必须解析 body：code 缺失或 80000000 才算成功（实测 2026-10-14）。
      const send = async (body: unknown): Promise<{ ok: boolean; reason?: string }> => {
        const response = await fetch(
          `https://push-api.cloud.huawei.com/v1/${this.appId}/messages:send`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          },
        );
        const text = (await response.text().catch(() => "")).slice(0, 500);
        let bodyCode = "";
        try {
          bodyCode = (JSON.parse(text) as { code?: string }).code ?? "";
        } catch {
          /* 非 JSON 响应按 HTTP 状态判定 */
        }
        if (!response.ok) return { ok: false, reason: `huawei HTTP ${response.status}: ${text}` };
        if (bodyCode && bodyCode !== "80000000") {
          return { ok: false, reason: `huawei code=${bodyCode}: ${text}` };
        }
        return { ok: true };
      };

      const notifyResult = notificationPayload
        ? await send(notificationPayload)
        : { ok: true, reason: "silent" };

      // 透传写穿（2026-11-25 → 2026-11-26 扩展）：通知消息只负责弹窗，内容进不了
      // App 进程。补一条 data-only 把事件帧带进去，HMS 会把被杀掉的 App 拉起来
      // 交给 onMessageReceived；客户端按 type 分派到既有聊天/卡片/看板 handler。
      // 事件帧超长时只带稳定键，冷启动由 WAL 历史补齐（不在厂商通道上赌大包）。
      const wire = input.wire;
      const wireTooLarge = !!wire && new TextEncoder().encode(wire).length > MAX_PUSH_WIRE_BYTES;
      // 动作视图随透传一起写穿（2026-12-03）：点通知只回对话，按钮必须能在气泡里点。
      // 超过 1.5KB 就不带（厂商 data 载荷有上限），气泡仍可长按看详情。
      const actionIntentJson = input.actionIntent
        ? JSON.stringify(input.actionIntent)
        : "";
      const dataPayload: Record<string, unknown> = {
        // 账号归属随透传下发（2026-12-12 用户隔离）：客户端落泡/点开前先比对
        // 当前登录账号，别的账号的推送绝不写进本账号的对话线程。
        actorId: input.actorId,
        title,
        body,
        text: body,
        deliveryId: input.deliveryId,
        intentId: input.intentId ?? "",
        kind: input.kind,
        importance: input.importance,
        stableKey: input.stableKey ?? input.deliveryId,
        // 消息身份（2026-12-13）：客户端落泡直接用 WAL 的 messageId
        ...(input.messageId ? { messageId: input.messageId } : {}),
        ...(input.actionIntent && actionIntentJson.length <= 1500
          ? { actionIntent: input.actionIntent }
          : {}),
        ts: Date.now(),
        ...(input.event ? { type: input.event } : {}),
        ...(wire && !wireTooLarge ? { wire } : {}),
        ...(wireTooLarge ? { needHistory: true } : {}),
        ...(input.silent ? { silent: true } : {}),
      };
      if (notifyResult.ok) {
        try {
          await send({
            validate_only: false,
            message: {
              android: {
                collapse_key: -1,
                urgency: input.silent ? "LOW" : "HIGH",
                category,
                // 写穿只补「同一晚/同一上午」的内容：超过 12h 的老消息不该再插进对话
                ttl: "43200s",
                data: JSON.stringify(dataPayload),
              },
              token: [target.token],
            },
          });
        } catch {
          /* 透传是增强通道：silent 事件本身没有通知兜底，失败就等 WAL 历史补齐 */
        }
      }
      return notifyResult;
    } catch (err) {
      return { ok: false, reason: `huawei 请求失败: ${err}` };
    }
  }
}

type PersistedTokens = Record<string, PushTokenEntry[]>;

export type MobilePushDeps = {
  registryPath: string;
  env?: NodeJS.ProcessEnv;
  providers?: PushProvider[];
  /** 推送幂等账本落盘路径；缺省同目录下 push-delivery-ledger.json */
  dedupePath?: string;
  dedupeTtlMs?: number;
  now?: () => number;
};

export class MobilePushService {
  private readonly providers: PushProvider[];
  private readonly tokens: Map<string, PushTokenEntry[]> = new Map();
  private readonly ledger: PushDeliveryLedger;
  /** 同语义键的并发 push 合并到同一在途 Promise，防「同键两个并发各推一次」。 */
  private readonly inFlight = new Map<string, Promise<PushAttemptResult>>();
  private dirty = false;

  constructor(private readonly deps: MobilePushDeps) {
    const dedupePath =
      deps.dedupePath ??
      join(dirname(deps.registryPath), "push-delivery-ledger.json");
    this.ledger = new PushDeliveryLedger({
      statePath: dedupePath,
      ttlMs: deps.dedupeTtlMs,
      now: deps.now,
    });
    // 极光 2026-10-15 短暂重接后再次移除（用户定调）：小米厂商通道需应用上架 +
    // 企业开发者账号，当前不具备。JPushProvider 类保留仅供参考，不再进激活列表。
    const envProviders = [HuaweiPushProvider.fromEnv(deps.env), BarkProvider.fromEnv(deps.env), WebhookPushProvider.fromEnv(deps.env)].filter(
      (p) => p !== null,
    );
    this.providers = deps.providers ?? envProviders;
    const raw = readJson<PersistedTokens>(deps.registryPath, {});
    for (const [actorId, entries] of Object.entries(raw)) this.tokens.set(actorId, entries);
  }

  flush(): void {
    if (!this.dirty) return;
    const out: PersistedTokens = {};
    for (const [actorId, entries] of this.tokens) out[actorId] = entries;
    writeJson(this.deps.registryPath, out);
    this.dirty = false;
  }

  register(actorId: string, entry: Omit<PushTokenEntry, "updatedAt"> & { updatedAt?: number }): PushTokenEntry[] {
    let list = this.tokens.get(actorId) ?? [];
    // 设备归属唯一（2026-12-12 账号隔离根修）：同一个厂商 token 只属于最近一次
    // 注册的账号。实盘：2378709729 与 1657687600 两个账号在 push-tokens.json 里
    // 挂着**完全相同**的 huawei token（同一台手机换号），服务端会继续把旧账号的
    // 消息推到这台手机上——用户隔离在这一层就已经破了。换号即回收旧归属。
    const rawToken = entry.token?.trim();
    if (rawToken) {
      for (const [otherActor, otherList] of [...this.tokens]) {
        if (otherActor === actorId) continue;
        const next = otherList.filter(
          (e) => !(e.provider === entry.provider && e.token === rawToken),
        );
        if (next.length === otherList.length) continue;
        if (next.length === 0) this.tokens.delete(otherActor);
        else this.tokens.set(otherActor, next);
        this.dirty = true;
      }
    }
    // 同设备动态跟随（2026-11-23）：带 deviceId 的注册按 (provider, deviceId) 做
    // upsert——重装/清数据后 HMS 会签发新 token，旧 token 立即被替换，不再残留
    // 失效条目（残留导致每次推送都先白发一条，回执 result=5：Token 不匹配）。
    // deviceId 用安装标识（Android 上由 ANDROID_ID 派生，同签名卸载重装不变）。
    const deviceId = entry.deviceId?.trim();
    if (deviceId) {
      list = list.filter((e) => !(e.provider === entry.provider && e.deviceId === deviceId));
      // 同设备跨账号回收（2026-12-31）：换号且 token 已轮换时，仅按 token 值匹配
      // 删不掉旧账号名下的旧条目——按 (provider, deviceId) 一并清掉，同一台设备
      // 只保留最近一次注册的 token，旧账号不再占着死 token。
      for (const [otherActor, otherList] of [...this.tokens]) {
        if (otherActor === actorId) continue;
        const next = otherList.filter(
          (e) => !(e.provider === entry.provider && e.deviceId === deviceId),
        );
        if (next.length === otherList.length) continue;
        if (next.length === 0) this.tokens.delete(otherActor);
        else this.tokens.set(otherActor, next);
        this.dirty = true;
      }
    }
    // 同 token 去重：无论 deviceId 是否一致，同一个 token 不允许占两个坑
    list = list.filter((e) => !(e.provider === entry.provider && e.token === entry.token));
    list.push({ ...entry, updatedAt: Date.now() });
    while (list.length > MAX_ENTRIES_PER_ACTOR) list.shift();
    this.tokens.set(actorId, list);
    this.dirty = true;
    // 写穿：注册即落盘。此前只在内存置 dirty、flush 无调用方，重启丢 token
    // → 离线必达升级推送静默失效
    this.flush();
    return list;
  }

  /**
   * token 被清除后的通知钩子（2026-11-24 闭环自愈）：厂商回执确认 token 死亡
   * → 清出注册表时触发。装配层把它接到 WS 控制事件 push.re_register 上，
   * 让在线设备立即重新申请/上报 token——否则表里没 token 后所有系统推送
   * no_registered_token 静默丢弃，客户端毫无感知（2026-11-24 实际事故）。
   */
  onTokenPruned?: (actorId: string, provider: string, token: string) => void;

  /** 按 token 值清理失效条目（华为回执 result=1/2/5 = token 失效/被卸载/不匹配） */
  pruneToken(token: string): number {
    let removed = 0;
    for (const [actorId, list] of this.tokens) {
      const next = list.filter((e) => e.token !== token);
      if (next.length !== list.length) {
        removed += list.length - next.length;
        if (next.length === 0) this.tokens.delete(actorId);
        else this.tokens.set(actorId, next);
        // 通知钩子：按 provider 派发（同 token 只属一个 provider，取被删条目）
        const prunedProvider = list.find((e) => e.token === token)?.provider ?? "";
        try {
          this.onTokenPruned?.(actorId, prunedProvider, token);
        } catch {
          /* 钩子失败不影响清理 */
        }
      }
    }
    if (removed > 0) {
      this.dirty = true;
      this.flush();
    }
    return removed;
  }

  /**
   * 按设备清理该账号名下的 token（2026-12-31 统一 token 生命周期）。
   *
   * 客户端上报「本设备取不到可用 token」（无缓存 / HMS 不可用 / 缓存失效）时带
   * deviceId 调用：服务端必须把该设备的旧 token 清掉，否则会继续往一个客户端
   * 已经无法刷新的死 token 上推送（回执 result=1/2/5 反复判死，客户端又命中
   * 旧缓存重报，形成死循环）。
   */
  pruneDevice(actorId: string, provider: string, deviceId: string): number {
    const list = this.tokens.get(actorId) ?? [];
    const next = list.filter((e) => !(e.provider === provider && e.deviceId === deviceId));
    if (next.length === list.length) return 0;
    const removed = list.length - next.length;
    if (next.length === 0) this.tokens.delete(actorId);
    else this.tokens.set(actorId, next);
    this.dirty = true;
    this.flush();
    return removed;
  }

  unregister(actorId: string, provider: string, token?: string): PushTokenEntry[] {
    const list = (this.tokens.get(actorId) ?? []).filter((e) => e.provider !== provider || (token !== undefined && e.token !== token));
    if (list.length === 0) this.tokens.delete(actorId);
    else this.tokens.set(actorId, list);
    this.dirty = true;
    this.flush();
    return list;
  }

  listByActor(actorId: string): PushTokenEntry[] {
    return this.tokens.get(actorId) ?? [];
  }

  /** 全部注册概览（诊断/状态接口用） */
  listAll(): Array<[string, PushTokenEntry[]]> {
    return [...this.tokens.entries()];
  }

  /** 幂等账本在账条目数（诊断：核对同一件事是否已被判重、不会二次推送）。 */
  dedupeSize(): number {
    return this.ledger.size();
  }

  /** 该 actor 是否有可用推送通道（存在注册条目 且 对应 provider 已配置） */
  hasChannel(actorId: string): boolean {
    return this.listByActor(actorId).some((e) => this.providers.some((p) => p.name === e.provider && p.isConfigured()));
  }

  configuredProviders(): string[] {
    return this.providers.filter((p) => p.isConfigured()).map((p) => p.name);
  }

  /**
   * 推送到该 actor 的全部设备：按注册条目逐个尝试，任一成功即止。
   *
   * 幂等汇聚点（2026-12-10）：所有系统推送出口都过这里，按 stableKey ?? deliveryId
   * 去重——推过的语义键直接短路，不再打厂商通道（双弹窗的根因就是这层零去重）。
   *   - 只在受理成功后记账，失败不记 → 保留退避重试语义；
   *   - 同键并发合并到同一在途 Promise → 两次同时到达也只推一次；
   *   - 判重返回 deduped=true，调用方据此跳过对话镜像写穿（同一句不落两条）。
   */
  async push(input: PushInput): Promise<PushAttemptResult> {
    // 系统通知/锁屏横幅也是用户可见出口：统一清展示协议与自造协议标签，
    // 防止模型文本未经 guard 直接进通知标题/正文（含离线镜像 wire 字段）。
    const cleanTitle = stripDisplayProtocol(input.title).replace(/\s+/g, " ").trim();
    const cleanBody = stripDisplayProtocol(input.body);
    const cleanInput: PushInput = {
      ...input,
      title: cleanTitle,
      body: cleanBody,
      ...(input.wire ? { wire: stripUnknownProtocolTags(input.wire) } : {}),
    };
    // 幂等键按账号隔离（2026-12-12 根修，口径收敛在 pushDedupeKey 内）：
    // stableKey 是跨账号共享的语义键（如 evening-digest-2026-12-12），此前
    // 只按语义键记账——多账号同晚触发时，先推送的账号把键写进账本，后一个
    // 账号被判 dedup 静默短路，厂商通道完全没发（实盘 22:35/22:48）。
    const key = pushDedupeKey(cleanInput.actorId, cleanInput);
    if (this.ledger.wasPushed(key)) return { ok: true, provider: "dedup", deduped: true };
    const running = this.inFlight.get(key);
    if (running) return running;
    const task = this.pushOnce(cleanInput, key);
    this.inFlight.set(key, task);
    try {
      return await task;
    } finally {
      this.inFlight.delete(key);
    }
  }

  private async pushOnce(input: PushInput, key: string): Promise<PushAttemptResult> {
    const entries = this.listByActor(input.actorId).filter((e) => this.providers.some((p) => p.name === e.provider && p.isConfigured()));
    if (entries.length === 0) return { ok: false, provider: "none", reason: "no_registered_token" };
    let lastReason = "all_failed";
    for (const entry of entries.slice(0, 3)) {
      const provider = this.providers.find((p) => p.name === entry.provider)!;
      try {
        const result = await provider.push({ provider: entry.provider, token: entry.token }, input);
        if (result.ok) {
          this.ledger.markPushed(key);
          return { ok: true, provider: provider.name };
        }
        lastReason = result.reason ?? "provider_failed";
      } catch (err) {
        lastReason = `${provider.name} 异常: ${err}`;
      }
    }
    return { ok: false, provider: "none", reason: lastReason };
  }
}
