// HTTP 路由：统一主动性管道的诊断/结果回传 + 移动端推送通道注册（docs/proactivity-architecture.md §4）
//
// GET  /api/proactivity/diagnostics —— "为什么发/为什么没发"全程可解释：
//       待发提案、最近 30 条仲裁决策（verdict + reasonChain）、outcome、预算用量、在场。
//       ?funnel=1&days=7[&actorId=] 另附五级漏斗（候选→入 slot→放行→送达→接触→动作）。
// POST /api/proactivity/outcome —— 客户端回传触达结果（accepted/dismissed/...），
//       回灌自适应冷却：连续忽略的 kind 自动降频，高接受率自动回升。
// POST/DELETE /api/proactivity/push/register —— 客户端上报/注销推送 token（provider + token）。
// GET  /api/proactivity/push/status —— 已配置 provider、各 actor token 概览 + 统一离线推送目录。
// POST /api/proactivity/push/test —— 给指定 actor 发一条测试推送（验证通道连通）。
import { getDataDir } from "../../config/data-dir.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { requireActor, resolveRequestActor } from "../../http/request-actor.js";
import { describeOfflinePushCatalog } from "../../proactivity/offline-push-catalog.js";
import type { MailboxAccountInput } from "../../services/mail-watch-registry.js";
import type { ProactivePipeline } from "../../proactivity/proactive-pipeline.js";
import type { PhoneSignalBucketStore } from "../../proactivity/phone-signal-buckets.js";
import { buildFunnel } from "../../proactivity/funnel-metrics.js";
import type { MobilePushService } from "../../proactivity/mobile-push-service.js";
import type { ProactivitySuppressionStore } from "../../proactivity/suppression-store.js";
import type { PresenceService } from "../../proactivity/presence-service.js";
import type { ProactiveOutcome } from "../../proactivity/pipeline-types.js";

const ALLOWED_OUTCOMES = new Set<ProactiveOutcome>([
  "delivered",
  "viewed",
  "accepted",
  "dismissed",
  "snoozed",
  "ignored",
  "replied",
]);

const ALLOWED_PUSH_PROVIDERS = new Set(["huawei", "jpush", "bark", "webhook"]);

/** 用户语义化反馈动作（一键"太多了/别推这个"直通频控与静音表） */
const ALLOWED_FEEDBACK_ACTIONS = new Set(["too_many", "mute_topic", "resume_topic", "like"]);

/** 允许被反馈静音的触达类别：与抑制表路由白名单对齐（greeting 由问候/关怀类提案沿用） */
const FEEDBACK_SUPPRESSIBLE_KINDS = new Set([
  "greeting",
  "interest_share",
  "interest_alert",
  "followup",
  "task_celebration",
  "life_reminder",
  "monthly_report",
  "digest",
]);

export type ProactivityFabricDeps = {
  /** 树枝配置面（2026-10-22 树状架构 Phase 3）：信息源树枝清单/启停/精简预算 */
  branches?: () => unknown;
  branchSetConfig?: (patch: { id: string; enabled?: boolean; condense?: boolean; dailyBudget?: number }) => unknown;
  /** 盯梢任务面板（Muse 对齐件）：列表/删除/启停 */
  watchTasks?: (actorId?: string) => unknown;
  watchTaskRemove?: (actorId: string, id: string) => unknown;
  watchTaskSetActive?: (actorId: string, id: string, active: boolean) => unknown;
  /** 传感器健康快照（L1） */
  sensorHealth: () => unknown;
  /** 跨源统一采集库健康（2026-10-10）：窗口条数 / 各 stream 计数 / 实体索引规模 */
  sourceStats?: () => unknown;
  /** 情报链路（提炼池 + 择时判定）：池状态、今日已开口、逐条"为什么说/为什么没说" */
  intel?: () => unknown;
  /** 立即评审某用户的情报池（诊断/手动唤醒） */
  intelReview?: (actorId?: string) => Promise<unknown> | unknown;
  /** 内容源动态接入（2026-12-01 Muse 对齐件）：信号桥统计 + 轮询源清单游标 */
  intelSources?: () => unknown;
  /** 手动触发一轮轮询源拉取（诊断），返回入板条数 */
  intelSourcePoll?: () => Promise<number> | number;
  /** 跨源实体检索（"提到三亚的所有来源"）——Muse「汇聚」价值的查询面 */
  sourceFind?: (entity: string, opts?: { since?: number; streams?: string[]; limit?: number }) => unknown;
  /**
   * 票务邮件规则漏检埋点（2026-10-11）：预筛判定"像票务"但规则零产出 → 计数 + 最近样本。
   * 回答"规则漏了多少、漏的邮件长什么样"，是评估"要不要上 LLM 兜底"的数据面。
   */
  mailTicketMissStats?: () => unknown;
  /** 目标自驱循环状态（GoalRunner）：是否启用/扫描间隔/跟踪目标数 */
  goalRunnerStatus?: () => unknown;
  /** Goal 成本-产出报告（2026-10-19）：按 kind 的目标数/步骤数/达成率 + goal stage token 占比 */
  goalCost?: (actorId?: string) => unknown;
  /** Goal 夜间内省（确定性）：闲置/显著度/partial 验收 → 需要开口的 finding */
  goalIntrospect?: (actorId: string) => unknown;
  /** 在办事项统一视图（goal + 承诺只读合并）：前端「在办目标」面板的数据面 */
  goalView?: (actorId: string, opts?: { includeCompleted?: boolean }) => unknown;
  /**
   * 目标彻底删除（2026-11-07 手机端左滑删除）：goals.json 同步落盘。
   * 归属校验在 GoalBoard.remove 内做（actorId 不符返回 false），删不了别人的目标。
   */
  goalRemove?: (actorId: string, goalId: string) => boolean;
  /**
   * 目标详情（2026-12-12 目标页）：步骤骨架 + 达成判据 + 上次汇报。
   * 返回 null = 该 actor 名下没有这个 plan（调用方回 404）。
   */
  goalDetail?: (actorId: string, goalId: string) => unknown | null;
  /**
   * 目标页的步骤级操作（2026-12-12）：done/skip/reopen/edit/replan。
   * 与对话里的 goal.plan.* 工具同一实现，只是不顺手推进下一步——
   * 页面改完由用户自己点「继续推进」（goal.plan.advance）。
   */
  goalStepAction?: (
    actorId: string,
    goalId: string,
    action: {
      op: "done" | "skip" | "reopen" | "fail" | "edit" | "replan";
      stepId?: string;
      title?: string;
      note?: string;
      steps?: string[];
    },
  ) => { ok: boolean; error?: string; [k: string]: unknown };
  /**
   * 「想法」列表（2026-12-12，对齐 Muse Ideas）：冷静期内被压下的进展。
   * 数据源是助手动态台账里 kind 以 `idea.` 开头的条目。
   */
  goalIdeas?: (actorId: string, limit?: number) => unknown;
  /**
   * 目标页的「继续推进」（2026-12-12）：等价于对话里说「继续」——
   * 把下一步派给后台执行。返回 outcome（dispatched/awaiting_confirm/…）。
   */
  goalAdvance?: (
    actorId: string,
    goalId: string,
  ) => { ok: boolean; error?: string; outcome?: string; reason?: string };
  /**
   * 自由文本委托（2026-12-12，Muse Ideas 的「让它去办」）：把一段自然语言
   * 直接派给后台 agent 执行，不等用户回对话面再发一遍。
   *
   * 与对话轮的区别只在**入口**：执行体仍是 `dispatchBackgroundTask`
   * （同一套预算闸 / 并发闸 / 结果回灌 / 失败兜底），不是新造一条执行链。
   * 文本来自用户可见的「想法」，不信任额外参数——actorId 由路由层从身份取。
   */
  goalDelegate?: (
    actorId: string,
    text: string,
    opts?: { source?: string },
  ) => { ok: boolean; error?: string; taskId?: string; message?: string };
  /** 节律采样链健康（睡眠/桌面/屏幕条件化传感器是否还在产出观察） */
  rhythmHealth?: () => unknown;
  /** 当前仲裁快照 + 预览裁决（L3） */
  arbiterPreview: () => unknown;
  /** 目标板统计（L4） */
  goalStats: () => unknown;
  /**
   * P3 自诊断（2026-10-01）：按 actor 输出「为什么没说话」分层计数——
   * 活跃判定/状态板/事件/提案/投递各层最新数据，主动性健康一查即知。
   */
  whySilent?: (actorId?: string) => Record<string, unknown>;
  /**
   * 邮件反应链测试注入（2026-10-01）：模拟邮件走真实 handleIncoming 链
   * （分级→主动提醒→票务日程桥→消息中心），只跳过 IMAP 拉取（需授权码）。
   */
  mailTestInject?: (mail: {
    actorId?: string;
    from: string;
    subject: string;
    text: string;
    uid?: number;
    source?: Buffer;
  }) => Promise<{ importance: string; reasons: string[] }>;
  /** 邮箱接入状态（设置页；只看这一个账号——别人的授权码状态与邮箱地址不是可读项） */
  mailWatchStatus?: (actorId: string) => unknown;
  /** 邮箱账号+授权码提交（设置页）：凭据绑给提交者本人，即刻起盯这一个邮箱 */
  mailWatchApplyPass?: (input: MailboxAccountInput) => unknown;
  /** 成本校准快照（接受率 → alert 阈值） */
  calibration?: () => unknown;
  /** 评估器探针（L2：id/订阅流/状态键） */
  evaluatorProbes?: () => unknown;
  /** 主动话术生成器状态（内容型场景 LLM 用量） */
  phraseStats?: () => unknown;
  /** 主动呼叫器状态（通话轮次/冷却） */
  callStats?: () => unknown;
  /** 自检来电（?call=1 实拨一通测试电话验证呼叫闭环） */
  testCall?: (actorId: string) => Promise<unknown> | unknown;
  /** 设备信号上行（家居/手机/可穿戴 → 传感层 feeder）；带 delta 的内容流信号经信号桥进情报面板分诊 */
  emitDeviceSignal?: (input: {
    actorId: string;
    sensorId: string;
    kind: string;
    /** 信号流（缺省 device）；内容类流 + delta → 信号桥 → 情报面板 LLM 分诊 */
    stream?: string;
    /** 状态变化的自然语言描述（内容分诊的原料；缺省纯状态信号不开口） */
    delta?: string;
    /**
     * 跨源事件键：同一件现实事件（银行同笔交易的补发/详情更新）共用一个键 →
     * 情报面板合并成一条（说过的留墓碑，补发不再重复开口）。
     */
    /**
     * 跨源事件键：同一件现实事件（银行同笔交易的补发/详情更新）共用一个键 →
     * 情报面板合并成一条（说过的留墓碑，补发不再重复开口）。
     */
    eventKey?: string;
    fingerprint?: string;
    salience?: "high" | "medium" | "low";
    payload?: Record<string, unknown>;
    at?: number;
  }) => { ok: boolean; deduped?: boolean; error?: string };
  /** 真实链路自检：fire=true 时实际投递一条测试消息 */
  selftest: (fire: boolean) => Promise<Record<string, unknown>> | Record<string, unknown>;
};

export function registerProactivityPipelineRoutes(
  app: FastifyInstance,
  deps: {
    pipeline: ProactivePipeline | null;
    pushService?: MobilePushService | null;
    fabric?: ProactivityFabricDeps | null;
    suppressionStore?: ProactivitySuppressionStore | null;
    /** 端侧聚合的手机信号桶（§7.2），诊断页只读 */
    phoneBuckets?: PhoneSignalBucketStore | null;
    /** 在场服务：原生后台心跳入口（App 没打开时也能判断手机是否在线） */
    presence?: PresenceService | null;
  },
): void {
  const pipeline = deps.pipeline;

  // ─── 树枝配置面（2026-10-22 树状架构 Phase 3）───
  // GET  /api/proactivity/branches —— 信息源树枝清单（manifest+用户配置）+ 精简器用量。
  // POST /api/proactivity/branches/config —— 动态启停 / 开关 L3 精简 / 调每日预算。
  //        写穿 data/proactivity/branches.json，即刻生效无需重启。
  app.get("/api/proactivity/branches", async () => {
    if (!deps.fabric?.branches) return { ok: false, error: "树枝配置面未装配" };
    return { ok: true, ...(deps.fabric.branches() as Record<string, unknown>) };
  });

  app.post("/api/proactivity/branches/config", async (request, reply) => {
    if (!deps.fabric?.branchSetConfig) return { ok: false, error: "树枝配置面未装配" };
    const body = (request.body ?? {}) as {
      id?: string;
      enabled?: boolean;
      condense?: boolean;
      dailyBudget?: number;
    };
    const id = String(body.id ?? "").trim();
    if (!id) return reply.code(400).send({ ok: false, error: "id required" });
    if (
      body.enabled === undefined &&
      body.condense === undefined &&
      body.dailyBudget === undefined
    ) {
      return reply.code(400).send({ ok: false, error: "至少提供 enabled / condense / dailyBudget 之一" });
    }
    return deps.fabric.branchSetConfig({
      id,
      ...(body.enabled !== undefined ? { enabled: body.enabled === true } : {}),
      ...(body.condense !== undefined ? { condense: body.condense === true } : {}),
      ...(body.dailyBudget !== undefined ? { dailyBudget: Number(body.dailyBudget) } : {}),
    }) as Record<string, unknown>;
  });

  // ─── 盯梢任务面板（2026-10-22 Muse 对齐件）───
  // GET  /api/proactivity/watch-tasks —— 列表
  // POST /api/proactivity/watch-tasks/config —— remove / pause / resume
  app.get("/api/proactivity/watch-tasks", async (request, reply) => {
    if (!deps.fabric?.watchTasks) return { ok: false, error: "盯梢任务面未装配" };
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    return { ok: true, ...(deps.fabric.watchTasks(actorId) as Record<string, unknown>) };
  });

  app.post("/api/proactivity/watch-tasks/config", async (request, reply) => {
    if (!deps.fabric?.watchTaskRemove || !deps.fabric.watchTaskSetActive) {
      return { ok: false, error: "盯梢任务面未装配" };
    }
    const body = (request.body ?? {}) as { id?: string; actorId?: string; action?: string };
    const id = String(body.id ?? "").trim();
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const action = String(body.action ?? "").trim();
    if (!id) return reply.code(400).send({ ok: false, error: "id required" });
    if (action === "remove") return deps.fabric.watchTaskRemove(actorId, id);
    if (action === "pause") return deps.fabric.watchTaskSetActive(actorId, id, false);
    if (action === "resume") return deps.fabric.watchTaskSetActive(actorId, id, true);
    return reply.code(400).send({ ok: false, error: "action 可选：remove / pause / resume" });
  });

  // 邮箱接入状态（设置页「邮箱盯梢」块数据源）：只回请求者自己那个邮箱账号的状态。
  // 一台服务器服务多人时，别人的邮箱地址、授权码有没有配、轮询成败都不是可读项。
  // 这两个路由只依赖 fabric 与注册表，故放在 pipeline 守卫之前：主动管道没装时，
  // 用户也得能把授权码填进来（邮箱接入不该被主动提醒开关联动掉）。
  app.get("/api/mail-watch/status", async (request, reply) => {
    const status = deps.fabric?.mailWatchStatus;
    if (!status) return { ok: false, error: "mailWatchStatus not wired" };
    // 身份（2026-12-12）：从请求凭据裁决，不再读 query.userId/actorId——
    // 邮箱地址、授权码是否已配、轮询成败都是账号级数据。
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    return { ok: true, actorId, status: status(actorId) };
  });

  // 授权码提交（设置页填 IMAP 授权码）：绑到提交者自己名下并即刻起盯这一个邮箱。
  // 常见邮箱域按地址自动推断 IMAP 服务器；企业邮箱一并上送 host。
  // 留存：授权码加密落盘（主密钥缺失时拒写盘，返回 persisted:false 如实说明）——
  // 服务端不落明文，也不再靠客户端写 config.env。
  app.post("/api/mail-watch/pass", async (request, reply) => {
    const saveAccount = deps.fabric?.mailWatchApplyPass;
    if (!saveAccount) return reply.code(503).send({ ok: false, error: "mailWatchApplyPass not wired" });
    const body = (request.body ?? {}) as Record<string, unknown>;
    const pass = String(body.pass ?? "").trim();
    if (!pass) return reply.code(400).send({ ok: false, error: "pass required" });
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const result = saveAccount({
      actorId,
      pass,
      ...(body.email ? { email: String(body.email) } : {}),
      ...(body.host ? { host: String(body.host) } : {}),
      ...(body.mailbox ? { mailbox: String(body.mailbox) } : {}),
      ...(Number.isFinite(Number(body.port)) && Number(body.port) > 0 ? { port: Number(body.port) } : {}),
    }) as { ok: boolean; error?: string };
    if (!result.ok) return reply.code(400).send({ ok: false, error: result.error ?? "邮箱账号保存失败" });
    return { actorId, ...result };
  });

  // ─── Goal 成本-产出 / 夜间内省（2026-10-19）───
  // 放在 pipeline 守卫之前：成本面与内省是否可用，不该取决于主动性管道装没装。
  app.get("/api/proactivity/goals/cost", async (request, reply) => {
    if (!deps.fabric?.goalCost) return { ok: false, error: "goal 成本面未装配" };
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    return { ok: true, report: deps.fabric.goalCost(actorId) };
  });

  app.get("/api/proactivity/goals/introspect", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    if (!deps.fabric?.goalIntrospect) return { ok: false, error: "goal 内省未装配" };
    return { ok: true, actorId, findings: deps.fabric.goalIntrospect(actorId) };
  });

  // 在办事项统一视图（2026-10-19）：goal（goals.json）+ 承诺（SQLite）只读合并，
  // 前端「在办目标」面板与干预入口共用一个口子。
  app.get("/api/proactivity/goals/view", async (request, reply) => {
    const q = request.query as { includeDone?: string };
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    if (!deps.fabric?.goalView) return { ok: false, error: "在办视图未装配" };
    return {
      ok: true,
      actorId,
      view: deps.fabric.goalView(actorId, { includeCompleted: q.includeDone === "1" }),
    };
  });

  // 目标彻底删除（2026-11-07 手机端左滑删除）：确认后走这里，remove 内做
  // actorId 归属校验 + goals.json 落盘；不存在/非本人 → 404。
  app.delete("/api/proactivity/goals/:goalId", async (request, reply) => {
    const { goalId } = request.params as { goalId: string };
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    if (!deps.fabric?.goalRemove) return { ok: false, error: "目标删除未装配" };
    const removed = deps.fabric.goalRemove(actorId, goalId);
    if (!removed) {
      return reply.code(404).send({ ok: false, error: "目标不存在或不属于当前账号" });
    }
    return { ok: true, goalId };
  });

  // ─── 目标页：详情 / 步骤操作 / 想法（2026-12-12，对齐 Muse Goals + Ideas）───
  //
  // 身份口径（2026-12-12 收紧）：actorId 由 `requireActor` 从请求凭据裁决，
  // **不再读 query.userId/actorId**。此前这组路由依赖「周界 hook 会把 query
  // 钉死」这个外部前提——一旦路由落到公开面或 hook 没覆盖，裸传别人邮箱就能
  // 改别人的目标（写操作）。现在身份来源只有一个，路由自己不看客户端参数。
  //
  // 用法：`const actorId = requireActor(request, reply, { mode: "device" });`
  //       `if (!actorId) return;`  ← 不合格时错误响应已经写好
  const actorOfGoals = (request: FastifyRequest, reply: FastifyReply): string | null =>
    requireActor(request, reply, { mode: "device" });

  // 「想法」：冷静期里被压下的进展（对齐 Muse Ideas 的独立阅读面）。
  // 只读；不打扰用户，但用户能看见、能点「让它去办」。
  // 必须注册在 `/goals/:goalId` **之前**：Find-my-way 不做静态优先，
  // 后注册的 `/goals/:goalId` 会把 `/goals/ideas` 吃成 goalId="ideas"。
  app.get("/api/proactivity/goals/ideas", async (request, reply) => {
    const actorId = actorOfGoals(request, reply);
    if (!actorId) return;
    if (!deps.fabric?.goalIdeas) return { ok: false, error: "想法面未装配" };
    const q = request.query as { limit?: string };
    const limit = Math.max(1, Math.min(50, Number(q.limit) > 0 ? Number(q.limit) : 20));
    return { ok: true, actorId, ...(deps.fabric.goalIdeas(actorId, limit) as object) };
  });

  // 「继续推进」（2026-12-12 目标详情页）：等价于对话里说「继续」。
  // 注意**不带** confirmExternal：外部操作步骤的放行只能在对话里明确同意后
  // 由模型带 confirmExternal=true 调 —— 页面上「继续」不代表同意下单付款。
  app.post("/api/proactivity/goals/advance", async (request, reply) => {
    const actorId = actorOfGoals(request, reply);
    if (!actorId) return;
    if (!deps.fabric?.goalAdvance) return { ok: false, error: "目标推进未装配" };
    const body = (request.body ?? {}) as { goalId?: string };
    const goalId = String(body.goalId ?? "").trim();
    if (!goalId) return reply.code(400).send({ ok: false, error: "缺少 goalId" });
    const result = deps.fabric.goalAdvance(actorId, goalId);
    if (!result.ok) {
      const notFound = /不存在/.test(result.error ?? "");
      return reply.code(notFound ? 404 : 400).send(result);
    }
    return { ...result, actorId };
  });

  // 一键派发（2026-12-12）：把「想法」原文直接交给后台 agent 办，不用回对话面。
  //
  // 与「继续推进」的区别：advance 推的是已有计划里的下一步；delegate 收的是
  // 自由文本，由后台 agent 自己判断是建目标、派任务还是直接查一下。
  // 身份同样取 user 身份钉死后的 query.userId，客户端给的 text 是唯一输入。
  app.post("/api/proactivity/goals/delegate", async (request, reply) => {
    const actorId = actorOfGoals(request, reply);
    if (!actorId) return;
    if (!deps.fabric?.goalDelegate) return { ok: false, error: "委托通道未装配" };
    const body = (request.body ?? {}) as { text?: string; source?: string };
    const text = String(body.text ?? "").trim();
    if (!text) return reply.code(400).send({ ok: false, error: "委托内容为空" });
    // 上限与 task.dispatch 的 goal 上限一致（4000）：再长说明用户在粘整篇文章，
    // 那不是「一句话让它去办」，应该走对话面带着完整上下文。
    if (text.length > 4000) {
      return reply.code(400).send({ ok: false, error: "委托内容太长（上限 4000 字符）" });
    }
    const result = deps.fabric.goalDelegate(actorId, text, {
      source: String(body.source ?? "idea_delegate").slice(0, 40),
    });
    if (!result.ok) {
      // 预算/并发闸拒绝不是用户输入错误，用 429 让客户端知道「等会儿再点」
      const busy = /预算|额度|并发|繁忙|budget|quota|busy/i.test(result.error ?? "");
      return reply.code(busy ? 429 : 400).send(result);
    }
    return { ...result, actorId };
  });

  app.get("/api/proactivity/goals/:goalId", async (request, reply) => {
    const { goalId } = request.params as { goalId: string };
    const actorId = actorOfGoals(request, reply);
    if (!actorId) return;
    if (!deps.fabric?.goalDetail) return { ok: false, error: "目标详情未装配" };
    const detail = deps.fabric.goalDetail(actorId, goalId);
    if (!detail) return reply.code(404).send({ ok: false, error: "目标不存在或不属于当前账号" });
    return { ok: true, actorId, detail };
  });

  // 步骤级操作：done / skip / reopen / fail / edit（改某一步）/ replan（整体重排）。
  // 与 goal.plan.* 工具同一实现——页面与对话改的是同一份数据，不会出现两套真相。
  app.post("/api/proactivity/goals/:goalId/steps", async (request, reply) => {
    const { goalId } = request.params as { goalId: string };
    const actorId = actorOfGoals(request, reply);
    if (!actorId) return;
    if (!deps.fabric?.goalStepAction) return { ok: false, error: "目标步骤操作未装配" };
    const body = (request.body ?? {}) as {
      op?: string;
      stepId?: string;
      title?: string;
      note?: string;
      steps?: unknown;
    };
    const op = String(body.op ?? "").trim();
    const allowed = ["done", "skip", "reopen", "fail", "edit", "replan"] as const;
    if (!(allowed as readonly string[]).includes(op)) {
      return reply.code(400).send({ ok: false, error: `不支持的操作：${op || "(空)"}` });
    }
    const steps = Array.isArray(body.steps)
      ? body.steps.filter((s): s is string => typeof s === "string")
      : undefined;
    if (op !== "replan" && !String(body.stepId ?? "").trim()) {
      return reply.code(400).send({ ok: false, error: "缺少 stepId" });
    }
    if (op === "edit" && !String(body.title ?? "").trim()) {
      return reply.code(400).send({ ok: false, error: "缺少新的步骤描述" });
    }
    if (op === "replan" && (!steps || steps.length === 0)) {
      return reply.code(400).send({ ok: false, error: "重排需要给出新的步骤列表" });
    }
    const result = deps.fabric.goalStepAction(actorId, goalId, {
      op: op as "done" | "skip" | "reopen" | "fail" | "edit" | "replan",
      ...(body.stepId ? { stepId: String(body.stepId) } : {}),
      ...(body.title ? { title: String(body.title) } : {}),
      ...(body.note ? { note: String(body.note) } : {}),
      ...(steps ? { steps } : {}),
    });
    if (!result.ok) {
      // 「计划不存在 / 步骤不存在」是归属或输入问题 → 404；其余按 400 回
      const notFound = /不存在/.test(result.error ?? "");
      return reply.code(notFound ? 404 : 400).send(result);
    }
    return { ...result, actorId };
  });

  // 「想法」：冷静期里被压下的进展（对齐 Muse Ideas 的独立阅读面）。
  // 只读；不打扰用户，但用户能看见、能点「让它去办」。
  // ⚠️ 这一条已在上面 `/goals/:goalId` 之前注册过，此处不再重复注册。

  if (!pipeline) return;

  // 诊断快照。可选查询参数（沉默决策反问）：
  //   ?silenceKeyword=体检&silenceDays=7 → 附加 silenceSearch（效用评估沉默留痕检索）
  // 漏斗看板（§12.2，管理后台用）：
  //   ?funnel=1&days=7[&actorId=]        → 附加 funnel（按天/按 kind/按触点的五级漏斗）
  app.get("/api/proactivity/diagnostics", async (request) => {
    const result: Record<string, unknown> = { ok: true, ...pipeline.diagnostics() };
    const q = request.query as {
      silenceKeyword?: string;
      silenceDays?: string;
      funnel?: string;
      days?: string;
      actorId?: string;
    };
    if (q.silenceKeyword?.trim() || q.silenceDays) {
      const days = Math.max(1, Math.min(90, Number(q.silenceDays) > 0 ? Number(q.silenceDays) : 7));
      result.silenceSearch = pipeline.searchSilences({
        keyword: q.silenceKeyword?.trim() || undefined,
        sinceMs: Date.now() - days * 24 * 60 * 60 * 1000,
        limit: 20,
      });
    }
    if (q.funnel === "1" || q.funnel === "true") {
      const days = Math.max(1, Math.min(90, Number(q.days) > 0 ? Number(q.days) : 7));
      const window = pipeline.funnelWindow(days);
      result.funnel = buildFunnel({
        ...window,
        actorId: q.actorId?.trim() || undefined,
        days,
      });
    }
    // 手机信号底账（§7.2）：15 分钟桶按天汇总。挑时机的解释链在这里——
    // 「为什么这个点说话/不说话」的最终判据是用户的作息，不是我们的先验。
    if (deps.phoneBuckets) {
      const days = Math.max(1, Math.min(30, Number(q.days) > 0 ? Number(q.days) : 7));
      result.phoneSignals = deps.phoneBuckets.dailySummary(q.actorId?.trim() || undefined, days);
    }
    return result;
  });

  app.post("/api/proactivity/outcome", async (request, reply) => {
    const body = (request.body ?? {}) as { deliveryId?: string; outcome?: string };
    const deliveryId = String(body.deliveryId ?? "").trim();
    const outcome = String(body.outcome ?? "").trim() as ProactiveOutcome;
    if (!deliveryId) return reply.code(400).send({ ok: false, error: "deliveryId required" });
    if (!ALLOWED_OUTCOMES.has(outcome)) {
      return reply.code(400).send({
        ok: false,
        error: `未知 outcome「${outcome}」，可选：${[...ALLOWED_OUTCOMES].join(", ")}`,
      });
    }
  const applied = pipeline.recordOutcome(deliveryId, outcome);
  if (!applied) return reply.code(404).send({ ok: false, error: "deliveryId not found" });
  // 学习回灌（校准器/节律/提醒槽）统一走 proactive.outcome hook
  // （proactivity/outcome-fanout.ts）——这里再喂一次就是双计，EWMA 会失真。
  return { ok: true, deliveryId, outcome };
});

  // 用户语义化反馈：一键"太多了 / 这个话题别再推 / 喜欢"→ 频控自适应 + 话题静音。
  //   deliveryId 优先（主动消息卡片自带）；简报等无 deliveryId 的投递物用 kind + actorId。
  //   too_many / like → 自适应冷却（负反馈冷却×1.5、正反馈回落）；
  //   mute_topic / resume_topic → 抑制表（仲裁器与 Hub 发送前都会检查）。
  app.post("/api/proactivity/feedback", async (request, reply) => {
    const body = (request.body ?? {}) as {
      deliveryId?: string;
      actorId?: string;
      kind?: string;
      action?: string;
      keywords?: unknown;
      note?: string;
      target?: string;
    };
    const action = String(body.action ?? "").trim();
    if (!ALLOWED_FEEDBACK_ACTIONS.has(action)) {
      return reply.code(400).send({
        ok: false,
        error: `未知 action「${action}」，可选：${[...ALLOWED_FEEDBACK_ACTIONS].join(", ")}`,
      });
    }
    const deliveryId = String(body.deliveryId ?? "").trim();
    // 身份（2026-12-12）：归属恒为请求者本人；body.actorId 不再参与。
    // 有 deliveryId 时以投递记录核对归属，防止拿别人的 deliveryId 改别人频控。
    let actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    let kind = String(body.kind ?? "").trim();
    if (deliveryId) {
      const record = pipeline.describeDelivery(deliveryId);
      if (!record) {
        return reply.code(404).send({ ok: false, error: "deliveryId not found" });
      }
      if (record.actorId && record.actorId !== actorId) {
        return reply.code(403).send({ ok: false, error: "这条投递不属于当前账号" });
      }
      kind = kind || record.kind;
    }
    if (!kind) return reply.code(400).send({ ok: false, error: "kind required（或提供 deliveryId）" });

    const suppression = deps.suppressionStore ?? null;
    const suppressible = FEEDBACK_SUPPRESSIBLE_KINDS.has(kind);
    const applied: Record<string, unknown> = {};

    if (action === "too_many" || action === "like") {
      // 频控自适应：有投递记录走完整 outcome 状态机；否则直接回灌冷却
      const positive = action === "like";
      if (deliveryId) {
        applied.outcomeRecorded = pipeline.recordOutcome(
          deliveryId,
          positive ? "accepted" : "dismissed",
        );
      } else {
        pipeline.noteKindFeedback(kind, positive);
        applied.cooldownAdjusted = true;
      }
    }

    if (action === "mute_topic" || action === "resume_topic") {
      if (!actorId) {
        return reply.code(400).send({ ok: false, error: "actorId required for topic actions" });
      }
      if (!suppression) {
        return reply.code(503).send({ ok: false, error: "suppression store not wired" });
      }
      if (!suppressible) {
        return reply.code(400).send({
          ok: false,
          error: `类别「${kind}」暂不支持话题静音，可选：${[...FEEDBACK_SUPPRESSIBLE_KINDS].join(", ")}`,
        });
      }
      if (action === "mute_topic") {
        const keywords = Array.isArray(body.keywords)
          ? body.keywords.map((k) => String(k).trim()).filter(Boolean)
          : [];
        applied.suppressions = await suppression.add(actorId, kind, keywords, body.note);
        // 静音本身也是一次负反馈，同步回灌冷却
        if (deliveryId) pipeline.recordOutcome(deliveryId, "dismissed");
        else pipeline.noteKindFeedback(kind, false);
      } else {
        applied.suppressions = await suppression.remove(actorId, String(body.target ?? "").trim() || kind);
      }
    }

    return { ok: true, action, actorId: actorId || undefined, kind, ...applied };
  });

  // ─── 五层主动性架构观测端点 ───
  // GET /api/proactivity/sensors —— L1 传感层健康面板：谁活着、谁熔断、最近产出
  app.get("/api/proactivity/sensors", async () => {
    if (!deps.fabric) return { ok: false, error: "fabric not wired" };
    return {
      ok: true,
      sensors: deps.fabric.sensorHealth(),
      goals: deps.fabric.goalStats(),
      // 目标自驱循环（GoalRunner）：无人对话时 goal 是否在后台推进
      goalRunner: deps.fabric.goalRunnerStatus?.() ?? null,
      // 跨源统一采集库（"自己的数据库"）：外线信源收编后与内线同池
      sources: deps.fabric.sourceStats?.() ?? null,
      // 情报链路：池里还有什么、今天说了几条、每条为什么说/为什么先不说
      intel: deps.fabric.intel?.() ?? null,
      // 票务邮件规则漏检埋点：预筛命中却零产出的计数与样本（0 表示规则没漏）
      mailTicketMiss: deps.fabric.mailTicketMissStats?.() ?? null,
      // 节律采样链健康（rhythm 未启用时为 null）：per-sensor 计数 + stalled 红点
      rhythm: deps.fabric.rhythmHealth?.() ?? null,
    };
  });

  // GET /api/proactivity/intel-sources —— 内容源动态接入诊断面（2026-12-01 Muse 对齐件）：
  // 信号桥（内核→情报面板）的入板/过滤统计 + 轮询源注册表清单与游标。
  app.get("/api/proactivity/intel-sources", async () => {
    if (!deps.fabric?.intelSources) return { ok: false, error: "intelSources not wired" };
    return { ok: true, ...(deps.fabric.intelSources() as object) };
  });

  // POST /api/proactivity/intel-sources/poll —— 手动触发一轮轮询源拉取（诊断）
  app.post("/api/proactivity/intel-sources/poll", async () => {
    if (!deps.fabric?.intelSourcePoll) return { ok: false, error: "intelSourcePoll not wired" };
    return { ok: true, ingested: await deps.fabric.intelSourcePoll() };
  });

  // GET /api/proactivity/sources/find?entity=三亚 —— 跨源实体检索：
  // 一次返回**所有来源**里提到该实体的条目（邮件航班+日历行程+账单酒店可拼图）。
  // 这是 Muse「跨源汇聚」价值的直接查询面，替代过去"逐个服务去问"。
  app.get("/api/proactivity/sources/find", async (request) => {
    if (!deps.fabric?.sourceFind) return { ok: false, error: "sourceFind not wired" };
    const q = request.query as { entity?: string; since?: string; streams?: string; limit?: string };
    const entity = q.entity?.trim();
    if (!entity) return { ok: false, error: "entity required" };
    const streamsArg = q.streams?.split(",").map((s) => s.trim()).filter(Boolean);
    return {
      ok: true,
      entity,
      hits: deps.fabric.sourceFind(entity, {
        ...(q.since ? { since: Number(q.since) } : {}),
        ...(streamsArg && streamsArg.length ? { streams: streamsArg } : {}),
        ...(q.limit ? { limit: Number(q.limit) } : {}),
      }),
    };
  });

  // P3 自诊断（2026-10-01）：「主动性到底干没干活 / 为什么没说话」——
  // 按 actor 输出活跃判定、状态板当下层、事件/提案/投递计数与最近痕迹。
  app.get("/api/proactivity/why-silent", async (request, reply) => {
    if (!deps.fabric?.whySilent) return { ok: false, error: "whySilent not wired" };
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    return {
      ok: true,
      ...(deps.fabric.whySilent(actorId) as Record<string, unknown>),
    };
  });

  // 邮件反应链测试注入口（2026-10-01）：一封模拟邮件走真实 handleIncoming 链
  // （重要性分级 → 主动提醒 → 票务日程桥 → 消息中心落库），与 IMAP 轮询取到
  // 真邮件后的路径完全一致——只跳过 IMAP 拉取本身（需授权码）。
  // 正文按 RFC822 组装成原始 MIME（utf-8 base64），票务桥吃的 source 与真邮件同构。
  // 诊断/验收用：POST /api/proactivity/mail/test {from, subject, text, actorId?}
  app.post("/api/proactivity/mail/test", async (request, reply) => {
    const inject = deps.fabric?.mailTestInject;
    if (!inject) return reply.code(503).send({ ok: false, error: "mailTestInject not wired" });
    const body = (request.body ?? {}) as {
      from?: string;
      subject?: string;
      text?: string;
      actorId?: string;
      userId?: string;
      sessionId?: string;
    };
    if (!body.from || !body.subject) {
      return reply.code(400).send({ ok: false, error: "from / subject required" });
    }
    const source = Buffer.from(
      [
        `From: ${body.from}`,
        `To: user@example.com`,
        `Subject: ${body.subject}`,
        `Date: ${new Date().toUTCString()}`,
        `MIME-Version: 1.0`,
        `Content-Type: text/plain; charset=utf-8`,
        `Content-Transfer-Encoding: base64`,
        ``,
        Buffer.from(body.text ?? "", "utf8").toString("base64").replace(/(.{76})/g, "$1\r\n"),
      ].join("\r\n"),
      "utf8",
    );
    // 身份（2026-12-12）：从请求凭据裁决，不再读 body.actorId——
    // 这会把模拟邮件注入到**别人**的反应链与消息中心里。
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const classification = await inject({
      actorId,
      from: body.from,
      subject: body.subject,
      text: body.text ?? "",
      uid: Date.now(),
      source,
    });
    return { ok: true, classification };
  });


  // GET /api/proactivity/selftest —— 一键链路自检：上下文快照 + 打断成本 + 裁决预览。
  //   ?fire=1 实际投递一条测试消息（验证直达通道端到端可用）
  app.get("/api/proactivity/selftest", async (request) => {
    const q = request.query as { fire?: string; call?: string };
    const fire = q.fire === "1";
    if (!deps.fabric) return { ok: false, error: "fabric not wired" };
    const base = (await deps.fabric.selftest(fire)) as Record<string, unknown>;
    if (q.call === "1") {
      const actorId = String(base.actorId ?? "local_user");
      base.testCall = deps.fabric.testCall
        ? await deps.fabric.testCall(actorId)
        : { ok: false, error: "testCall not wired" };
    }
    return { ok: true, ...base };
  });

  // POST /api/proactivity/device-signal —— 物理设备/第三方内容信号统一上行入口
  // 第三方内容源上行（2026-12-01）：body 可带 `stream`（缺省 device）与 `delta`
  // （状态变化的自然语言描述）——带 delta 的内容类信号（finance/schedule/file/
  // shopping/weather/call_log 白名单）经内核信号桥自动进情报面板做 LLM 分诊，
  // 值得说的走统一管道主动开口。这是第三方内容源动态接入的唯一上行口。
  //
  // 身份（2026-12-12）：归属从请求凭据裁决，body.actorId 不再参与——否则
  // 任何人都能往别人的主动管道里灌信号（进而让 Agent 对别人开口）。
  // 家居网关/脚本这类没有用户凭证的机器源，请用 `inst_…` 设备标识或设备 token。
  app.post("/api/proactivity/device-signal", async (request, reply) => {
    const emit = deps.fabric?.emitDeviceSignal;
    if (!emit) return reply.code(503).send({ ok: false, error: "fabric not wired" });
    const body = (request.body ?? {}) as Record<string, unknown>;
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const sensorId = String(body.sensorId ?? "").trim();
    const kind = String(body.kind ?? "").trim();
    if (!sensorId || !kind) {
      return reply.code(400).send({ ok: false, error: "sensorId / kind required" });
    }
    const delta = typeof body.delta === "string" && body.delta.trim() ? body.delta.trim() : undefined;
    const stream = typeof body.stream === "string" && body.stream.trim() ? body.stream.trim() : "device";
    const eventKey = typeof body.eventKey === "string" && body.eventKey.trim() ? body.eventKey.trim() : undefined;
    const result = emit({
      actorId,
      sensorId,
      kind,
      stream,
      ...(delta ? { delta } : {}),
      ...(eventKey ? { eventKey } : {}),
      ...(typeof body.fingerprint === "string" ? { fingerprint: body.fingerprint } : {}),
      ...(body.salience === "high" || body.salience === "medium" || body.salience === "low"
        ? { salience: body.salience }
        : { ...(delta ? { salience: "medium" as const } : {}) }),
      ...(body.payload && typeof body.payload === "object" ? { payload: body.payload as Record<string, unknown> } : {}),
      ...(typeof body.at === "number" ? { at: body.at } : {}),
    });
    return reply.code(result.ok ? 200 : 400).send(result);
  });

  const pushService = deps.pushService ?? null;

  // 设备侧推送注册失败日志去重（2026-12-07 兜底）：同一 (actor, provider, err)
  // 30 分钟内只落一条，超窗口或换了错误内容再落。防旧版客户端（无进程内记忆）
  // 或未来客户端 bug 每 60s 刷爆日志——2026-12-07 实测 push-register-errors.log
  // 已积累 1815 条 907135003。诊断语义不变：首次失败必留痕，重复失败按窗口聚合。
  const pushErrLogSeen = new Map<string, number>();
  const PUSH_ERR_DEDUP_MS = 30 * 60 * 1000;

  app.post("/api/proactivity/push/register", async (request, reply) => {
    if (!pushService) return reply.code(503).send({ ok: false, error: "push service not wired" });
    const body = (request.body ?? {}) as { actorId?: string; provider?: string; token?: string; deviceId?: string; err?: string };
    const provider = String(body.provider ?? "").trim();
    // 身份（2026-12-12）：归属从请求凭据裁决。token 缺失时的诊断留痕用
    // 「裁决身份 or 自报值」——这只是日志，不参与任何数据归属。
    // 产品规则（2026-12-12 用户定调）：所有用户都必须注册，推送通道只属于
    // 注册账号；未注册设备身份（inst_…）不允许占 token（避免脏归属/跨账号
    // 串投）。登录态 HTTP 凭据是账号 token，source="token"，不受影响。
    const resolved = resolveRequestActor(request, { mode: "account" });
    const actorId = resolved.ok ? resolved.actorId : String(body.actorId ?? "").trim();
    // 设备侧诊断（2026-10-14）：token 拿不到时客户端把 HMS 报错带上来落日志，
    // 便于远程定位（无 token 不进注册表；放在身份校验之前——未登录时
    // actorId 可能为空，同样要留痕）
    if (!body.token?.trim()) {
      const errText = String(body.err ?? "token missing").slice(0, 300);
      const deviceId = String(body.deviceId ?? "").trim();
      // 统一 token 生命周期（2026-12-31）：设备明确上报「取不到可用 token」时，
      // 连同 deviceId 一起清理该设备名下的旧 token——否则服务端还会继续往一个
      // 客户端已无法刷新的死 token 推，回执反复判死、客户端又命中旧缓存重报。
      let prunedDevice = 0;
      if (deviceId && actorId && provider && ALLOWED_PUSH_PROVIDERS.has(provider)) {
        try {
          prunedDevice = pushService.pruneDevice(actorId, provider, deviceId);
        } catch {
          /* 清理失败不影响诊断落盘与响应 */
        }
      }
      const errKey = `${actorId || "(empty)"}|${provider || "?"}|${errText.slice(0, 120)}`;
      const lastSeen = pushErrLogSeen.get(errKey) ?? 0;
      const now = Date.now();
      if (now - lastSeen >= PUSH_ERR_DEDUP_MS) {
        pushErrLogSeen.set(errKey, now);
        // 防内存缓慢增长：超过 200 个 key 时清理已过窗口的旧条目
        if (pushErrLogSeen.size > 200) {
          for (const [k, t] of pushErrLogSeen) {
            if (now - t >= PUSH_ERR_DEDUP_MS) pushErrLogSeen.delete(k);
          }
        }
        const errLine =
          `${new Date().toISOString()} actor=${actorId || "(empty)"} provider=${provider || "?"} ` +
          `deviceId=${deviceId || "-"} pruned=${prunedDevice} err=${errText}\n`;
        try {
          const diagDir = join(getDataDir(), "debug");
          mkdirSync(diagDir, { recursive: true });
          appendFileSync(join(diagDir, "push-register-errors.log"), errLine);
        } catch {
          /* 落盘失败不影响响应 */
        }
      }
      return { ok: false, logged: now - lastSeen >= PUSH_ERR_DEDUP_MS, pruned: prunedDevice, error: "token missing (diag logged)" };
    }
    if (!resolved.ok) {
      return reply.code(resolved.status).send({ ok: false, code: resolved.code, error: "身份不足：注册推送 token 需要有效身份" });
    }
    if (!ALLOWED_PUSH_PROVIDERS.has(provider)) {
      return reply.code(400).send({
        ok: false,
        error: `未知 provider「${provider}」，可选：${[...ALLOWED_PUSH_PROVIDERS].join(", ")}`,
      });
    }
    const entries = pushService.register(actorId, { provider, token: body.token?.trim() || undefined, deviceId: body.deviceId?.trim() || undefined });
    return { ok: true, actorId, entries };
  });

  /**
   * 原生后台心跳（2026-12-03）：Android 前台服务在 App 没打开时，用系统 API 读
   * 亮屏/锁屏/通话/勿扰/充电，直连 HTTP 上报。它不建立 WS，只回答「手机还在不在」。
   *
   * 鉴权（2026-12-12）：本路由在周界公开面白名单里（后台 isolate 没有设备 token），
   * 所以**不能**用 `requireActor`。身份改为显式偏好：
   *   1. 有裁决身份（App 在前台带 token 时）→ 用裁决身份；
   *   2. 否则用 body.actorId，但**必须**附带与该 actor 已注册匹配的 push token。
   * 匹配不上的请求只留痕、不写在场状态——它拿不到任何数据，也影响不了别人的判定。
   */
  app.post("/api/proactivity/phone-presence", async (request, reply) => {
    if (!deps.presence) return reply.code(503).send({ ok: false, error: "presence not wired" });
    const body = (request.body ?? {}) as Record<string, unknown>;
    const resolved = resolveRequestActor(request, { mode: "device" });
    const claimedActor = String(body.actorId ?? "").trim();
    if (!resolved.ok && !claimedActor) {
      return reply.code(400).send({ ok: false, error: "actorId required" });
    }
    if (pushService) {
      const entries = pushService.listByActor(resolved.ok ? resolved.actorId : claimedActor);
      const token = String(body.pushToken ?? body.token ?? "").trim();
      if (entries.length > 0 && (!token || !entries.some((e) => e.token === token))) {
        return reply.code(401).send({ ok: false, error: "push token mismatch" });
      }
    }
    // 归属：有裁决身份就用它；没有则要求该 actor 确有注册的推送通道
    // （即「这台设备确实登记在这个账号名下」），否则不写在场状态。
    let actorId: string;
    if (resolved.ok) {
      actorId = resolved.actorId;
    } else {
      const entries = pushService?.listByActor(claimedActor) ?? [];
      if (entries.length === 0) {
        return reply.code(401).send({ ok: false, error: "需要设备凭据或已注册的推送 token" });
      }
      actorId = claimedActor;
    }
    const rawState =
      body.state && typeof body.state === "object"
        ? (body.state as Record<string, unknown>)
        : body;
    deps.presence.noteDeviceHeartbeat(actorId, {
      interactive: rawState.interactive === true,
      screenOn: rawState.screenOn !== false,
      inCall: rawState.inCall === true,
      dnd: rawState.dnd === true,
      charging: rawState.charging === true,
    });
    return { ok: true, actorId, online: true };
  });

  app.delete("/api/proactivity/push/register", async (request, reply) => {
    if (!pushService) return { ok: false, error: "push service not wired" };
    const body = (request.body ?? {}) as { actorId?: string; provider?: string; token?: string };
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const entries = pushService.unregister(actorId, String(body.provider ?? "").trim(), body.token?.trim() || undefined);
    return { ok: true, actorId, entries };
  });

  app.get("/api/proactivity/push/status", async () => {
    if (!pushService) return { ok: false, providers: [], error: "push service not wired" };
    return {
      ok: true,
      configuredProviders: pushService.configuredProviders(),
      tokens: pushService.listAll().map(([actorId, entries]) => ({ actorId, count: entries.length, providers: entries.map((e) => e.provider) })),
      // 推送幂等账本（2026-12-10）：在账的语义键数量，核对同一件事是否被判重、不再二次推送。
      dedupe: { inLedger: pushService.dedupeSize() },
      // 统一离线推送目录（2026-12-07）：所有可离线触达的消息类型登记处（单一事实源
      // offline-push-catalog.ts）——新增类型去目录加条目，这里自动可见。
      catalog: describeOfflinePushCatalog(),
    };
  });

  app.post("/api/proactivity/push/test", async (request, reply) => {
    if (!pushService) return reply.code(503).send({ ok: false, error: "push service not wired" });
    // 身份（2026-12-12）：只能给自己发测试推送（body.actorId 不再参与）——
    // 否则任何人都能对别人手机刷通知。
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    if (!pushService.hasChannel(actorId)) {
      return reply.code(409).send({
        ok: false,
        error: "该 actor 无可用推送通道：未注册 token 或 provider 未配置（检查 JPUSH_APP_KEY 等环境变量）",
      });
    }
    const result = await pushService.push({
      actorId,
      title: "推送通道测试",
      body: "这是一条测试推送：两端都不在线时，日程与重要提醒会通过这条通道送到你手机上。",
      importance: "high",
      kind: "push_test",
      deliveryId: `test_${Date.now().toString(36)}`,
    });
    return { ok: result.ok, provider: result.provider, reason: result.reason };
  });

  // ─── 「通知即界面」自检（2026-11-13）───
  // POST /api/proactivity/notify/test {actorId}
  //   走**真实**管道投递一条带按钮的提案：手机在后台应当收到一条带 3 个按钮的
  //   系统通知；点按钮 → 客户端后台 isolate 直连 /api/action-intents/execute →
  //   服务端执行 → 回执。这是 P0 全链路的验收入口。
  //   若设备不在线，仲裁会改判 deferred——如实返回 verdict，不假装已送达。
  app.post("/api/proactivity/notify/test", async (request, reply) => {
    if (!pipeline) return reply.code(503).send({ ok: false, error: "pipeline not wired" });
    // 身份（2026-12-12）：只能给自己投递自检通知。
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const now = Date.now();
    const decision = pipeline.submitProposal({
      proposalId: `notify_test_${now.toString(36)}`,
      actorId,
      kind: "action.notify_test",
      tier: "must",
      importance: "high",
      dedupKey: `notify_test:${actorId}:${now.toString(36)}`,
      title: "通知即界面 · 自检",
      summary: "带按钮的通知自检",
      evidence: [],
      directText:
        "自检：这条通知带三个按钮。点任意一个，服务端应该立刻收到执行请求并回一条回执。",
      createdAt: now,
      source: "notify_test",
    });
    return {
      ok: decision.verdict === "delivered",
      verdict: decision.verdict,
      reasonChain: decision.reasonChain,
      actorId,
    };
  });
}

/**
 * 自主性设置路由（GET/PUT /api/autonomy）：
 *   GET  ?userId=&sessionId=            → { level, dndUntil }
 *   PUT  { level?, dndUntil? }          → 更新并返回新设置
 * level: 0=只建议 1=标准 2=高效；dndUntil: epoch ms（0=关闭勿扰）。
 */
export function registerAutonomyRoutes(
  app: FastifyInstance,
  deps: {
    autonomySettings: { get: (actorId: string) => { level: number; dndUntil: number }; setLevel: (actorId: string, level: 0 | 1 | 2) => { level: number; dndUntil: number }; setDnd: (actorId: string, untilMs: number) => { level: number; dndUntil: number } } | null;
  },
): void {
  if (!deps.autonomySettings) return;

  app.get("/api/autonomy", async (request, reply) => {
    // 身份（2026-12-12）：从请求凭据裁决——自主级别与勿扰设置是账号级偏好，
    // 裸传别人邮箱不能读，更不能改（改别人的勿扰 = 关掉别人的打扰保护）。
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const settings = deps.autonomySettings!.get(actorId);
    return { ok: true, actorId, ...settings };
  });

  app.put("/api/autonomy", async (request, reply) => {
    const body = (request.body ?? {}) as { userId?: string; sessionId?: string; level?: number; dndUntil?: number };
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    let settings: { level: number; dndUntil: number } = deps.autonomySettings!.get(actorId);
    if (body.level !== undefined) {
      const level = Number(body.level);
      if (![0, 1, 2].includes(level)) {
        return reply.code(400).send({ ok: false, error: "level 必须是 0（只建议）/ 1（标准）/ 2（高效）" });
      }
      settings = deps.autonomySettings!.setLevel(actorId, level as 0 | 1 | 2);
    }
    if (body.dndUntil !== undefined) {
      const until = Number(body.dndUntil);
      if (!Number.isFinite(until) || until < 0) {
        return reply.code(400).send({ ok: false, error: "dndUntil 必须是非负 epoch 毫秒（0=关闭勿扰）" });
      }
      settings = deps.autonomySettings!.setDnd(actorId, until);
    }
    return { ok: true, actorId, ...settings };
  });
}
