// 移动端推送通道单测：token 注册表持久化 / provider 请求契约 / 管道离线升级链路
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  BarkProvider,
  HuaweiPushProvider,
  JPushProvider,
  MobilePushService,
  WebhookPushProvider,
} from "../src/proactivity/mobile-push-service.js";
import { DELIVERY_RETRY_MS } from "../src/proactivity/arbiter.js";
import { ProactiveDeliveryService } from "../src/proactivity/delivery-service.js";
import { FrequencyGovernor } from "../src/proactivity/frequency-governor.js";
import { OutcomeStore } from "../src/proactivity/outcome-store.js";
import { PresenceService } from "../src/proactivity/presence-service.js";
import { ProactivePipeline } from "../src/proactivity/proactive-pipeline.js";
import type { ProactiveProposal } from "../src/proactivity/pipeline-types.js";

const NOON = new Date(2026, 7, 30, 12, 0, 0).getTime();

function proposal(overrides: Partial<ProactiveProposal> = {}): ProactiveProposal {
  return {
    proposalId: "p_test",
    actorId: "user-a",
    kind: "schedule_reminder",
    tier: "must",
    importance: "high",
    dedupKey: "k1",
    title: "评审",
    summary: "马上评审",
    evidence: [],
    directText: "15分钟后评审",
    createdAt: NOON,
    source: "schedule",
    ...overrides,
  };
}

// ─── fetch 桩（provider HTTP 契约验证） ───

type FetchCall = { url: string; init: RequestInit };

function stubFetch(handler: (url: string, init: RequestInit) => { status: number; body?: string }): { calls: FetchCall[]; restore: () => void } {
  const calls: FetchCall[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: unknown, init?: unknown) => {
    const u = String(url);
    const i = (init ?? {}) as RequestInit;
    calls.push({ url: u, init: i });
    const r = handler(u, i);
    return new Response(r.body ?? "{}", { status: r.status });
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = original; } };
}

// ─── token 注册表 ───

test("huawei provider: click_action 用 type=1 深链（点通知直达对话/决策页）", async () => {
  const { calls, restore } = stubFetch((url) => {
    if (url.includes("oauth-login")) {
      return { status: 200, body: JSON.stringify({ access_token: "tok", expires_in: 3600 }) };
    }
    return { status: 200, body: JSON.stringify({ code: "80000000", msg: "Success" }) };
  });
  try {
    const provider = new HuaweiPushProvider("app-id", "secret");
    const r = await provider.push(
      { provider: "huawei", token: "hms-token" },
      {
        actorId: "a@x.com",
        title: "该睡觉啦",
        body: "该睡觉啦",
        importance: "high",
        kind: "greeting",
        deliveryId: "d1",
        messageId: "pm_abc123",
        intentId: "i1",
        actionIntent: {
          intentId: "i1",
          title: "该睡觉啦",
          body: "该睡觉啦",
          risk: "L1",
          expiresAt: NOON + 60_000,
          actions: [
            { actionId: "a1", label: "已完成", kind: "execute", token: "tk1" },
          ],
        },
      },
    );
    assert.equal(r.ok, true);
    const pushCall = calls.find((c) => c.url.includes("messages:send"));
    assert.ok(pushCall, "应调用华为推送接口");
    const payload = JSON.parse(String(pushCall.init.body)) as {
      message: {
        android: { notification: { click_action: { type: number; intent: string } } };
      };
    };
    const click = payload.message.android.notification.click_action;
    assert.equal(click.type, 1, "type=1 才能带参数（type=3 只能拉起 App）");
    assert.match(click.intent, /^intent:\/\/push#Intent;/);
    assert.match(click.intent, /scheme=nextbot/);
    assert.match(click.intent, /package=com\.nextbot\.app/);
    assert.match(click.intent, /S\.nb_widget_route=chat/);
    assert.match(click.intent, /S\.nb_push_intent=i1/);
    assert.match(click.intent, /S\.nb_push_delivery=d1/);
    assert.match(click.intent, /end$/);

    // 2026-11-25 透传写穿：通知消息之后再补一条 data-only（无 notification），
    // HMS 会拉起被杀进程投递到 onMessageReceived，客户端据此落本地对话。
    const pushes = calls.filter((c) => c.url.includes("messages:send"));
    assert.equal(pushes.length, 2, "通知 + 透传各一条");
    const dataPayload = JSON.parse(String(pushes[1]!.init.body)) as {
      message: { android: { notification?: unknown; data: string } };
    };
    assert.equal(dataPayload.message.android.notification, undefined, "透传消息不带 notification");
    const data = JSON.parse(dataPayload.message.android.data) as {
      body: string;
      stableKey: string;
      messageId?: string;
      intentId: string;
      actionIntent?: { actions?: Array<{ label?: string }> };
    };
    assert.equal(data.body, "该睡觉啦");
    assert.equal(data.intentId, "i1");
    assert.equal(data.stableKey, "d1", "未显式给 stableKey 时退回 deliveryId");
    // 消息身份统一（2026-12-13）：透传带上这条消息在对话历史里的 messageId
    assert.equal(data.messageId, "pm_abc123", "客户端落泡用 WAL 的 messageId");
    // 2026-12-03：动作视图随透传写穿，点通知只回对话时按钮挂在气泡上
    assert.equal(data.actionIntent?.actions?.[0]?.label, "已完成");
  } finally {
    restore();
  }
});

test("huawei provider: 空 title 兜底为非空，避免 80100003（title cannot be null）", async () => {
  const { calls, restore } = stubFetch((url) => {
    if (url.includes("oauth-login")) {
      return { status: 200, body: JSON.stringify({ access_token: "tok", expires_in: 3600 }) };
    }
    return { status: 200, body: JSON.stringify({ code: "80000000", msg: "Success" }) };
  });
  try {
    const provider = new HuaweiPushProvider("app-id", "secret");
    const r = await provider.push(
      { provider: "huawei", token: "hms-token" },
      {
        actorId: "a@x.com",
        title: "",
        body: "",
        importance: "medium",
        kind: "agent_pulse",
        deliveryId: "d-empty",
      },
    );
    assert.equal(r.ok, true);
    const pushCall = calls.find((c) => c.url.includes("messages:send"));
    const payload = JSON.parse(String(pushCall!.init.body)) as {
      message: { android: { notification: { title: string; body: string } } };
    };
    assert.equal(payload.message.android.notification.title, "NEXTBOT", "空 title 必须兜底");
    assert.equal(payload.message.android.notification.body, "NEXTBOT", "空 body 回退到 title");
  } finally {
    restore();
  }
});

test("huawei provider: 明日预览走 WORK 通知并透传完整 evening.digest 帧", async () => {
  const { calls, restore } = stubFetch((url) => {
    if (url.includes("oauth-login")) {
      return { status: 200, body: JSON.stringify({ access_token: "tok", expires_in: 3600 }) };
    }
    return { status: 200, body: JSON.stringify({ code: "80000000", msg: "Success" }) };
  });
  try {
    const provider = new HuaweiPushProvider("119933823", "secret");
    const wire = JSON.stringify({
      type: "evening.digest",
      payload: {
        messageId: "evening-digest-2026-11-28",
        narrationText: "明天有小雨，记得带伞。",
        digest: { date: "2026-11-28", narrationText: "明天有小雨，记得带伞。" },
      },
    });
    const result = await provider.push(
      { provider: "huawei", token: "hms-token" },
      {
        actorId: "a@x.com",
        title: "明日速览",
        body: "明天有小雨，记得带伞。",
        importance: "medium",
        kind: "evening_digest",
        deliveryId: "evening-digest-2026-11-28",
        stableKey: "evening-digest-2026-11-28",
        event: "evening.digest",
        wire,
      },
    );
    assert.equal(result.ok, true);
    const pushes = calls.filter((c) => c.url.includes("messages:send"));
    assert.equal(pushes.length, 2);
    const notification = JSON.parse(String(pushes[0]!.init.body)) as {
      message: { android: { category: string; notification: unknown } };
    };
    assert.equal(notification.message.android.category, "WORK");
    assert.ok(notification.message.android.notification, "明日预览必须弹系统通知");
    const data = JSON.parse(String(pushes[1]!.init.body)) as {
      message: { android: { data: string } };
    };
    const passThrough = JSON.parse(data.message.android.data) as Record<string, string>;
    assert.equal(passThrough.type, "evening.digest");
    assert.equal(passThrough.wire, wire);
  } finally {
    restore();
  }
});

test("push registry: 注册/注销 + 落盘重启恢复", () => {
  const dir = mkdtempSync(join(tmpdir(), "mobile-push-"));
  try {
    const path = join(dir, "push-tokens.json");
    const service = new MobilePushService({ registryPath: path, providers: [new JPushProvider("ak", "sk")] });
    service.register("user-a", { provider: "jpush", token: "reg-1", deviceId: "phone" });
    service.register("user-a", { provider: "bark" });
    service.register("user-a", { provider: "jpush", token: "reg-1" }); // 同 provider+token 去重
    assert.equal(service.listByActor("user-a").length, 2);
    service.flush();

    const restored = new MobilePushService({ registryPath: path, providers: [new JPushProvider("ak", "sk")] });
    assert.equal(restored.listByActor("user-a").length, 2);
    assert.equal(restored.unregister("user-a", "jpush").length, 1, "注销 provider 清掉其条目");
    assert.equal(restored.hasChannel("user-a"), false, "仅剩未配置的 bark 条目时无通道");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("push registry: pruneToken 死亡清理触发 onTokenPruned 钩子（push.re_register 闭环）", () => {
  const dir = mkdtempSync(join(tmpdir(), "mobile-push-prune-"));
  try {
    const service = new MobilePushService({ registryPath: join(dir, "t.json"), providers: [new JPushProvider("ak", "sk")] });
    service.register("user-a", { provider: "jpush", token: "dead-tok" });
    service.register("user-b", { provider: "jpush", token: "alive-tok" });
    const notified: Array<[string, string, string]> = [];
    service.onTokenPruned = (actorId, provider, token) => notified.push([actorId, provider, token]);

    assert.equal(service.pruneToken("dead-tok"), 1, "死亡 token 清除");
    assert.equal(service.pruneToken("unknown-tok"), 0, "未知 token 零清理");
    assert.equal(service.listByActor("user-a").length, 0, "条目已清");
    assert.equal(service.listByActor("user-b").length, 1, "其他 actor 不受影响");
    assert.equal(notified.length, 1, "只通知被清的 actor");
    assert.deepEqual(notified[0], ["user-a", "jpush", "dead-tok"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── provider HTTP 契约 ───

test("jpush provider: REST v3 请求契约（Basic 鉴权 + registration_id + 双端通知体）", async () => {
  const provider = new JPushProvider("my-appkey", "my-secret");
  const { calls, restore } = stubFetch(() => ({ status: 200, body: '{"sendno":"0","msg_id":"1"}' }));
  try {
    const result = await provider.push({ provider: "jpush", token: "reg-9" }, {
      actorId: "u", title: "评审", body: "15分钟后评审", importance: "high", kind: "schedule_reminder", deliveryId: "d1",
    });
    assert.equal(result.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, "https://api.jpush.cn/v3/push");
    const headers = calls[0]!.init.headers as Record<string, string>;
    assert.equal(headers.Authorization, `Basic ${Buffer.from("my-appkey:my-secret").toString("base64")}`);
    const body = JSON.parse(String(calls[0]!.init.body));
    assert.deepEqual(body.audience, { registration_id: ["reg-9"] });
    assert.match(body.notification.android.alert, /评审/);
    assert.ok(body.options.time_to_live > 0);
  } finally {
    restore();
  }
});

test("jpush provider: HTTP 500 → 失败带原因", async () => {
  const provider = new JPushProvider("ak", "sk");
  const { restore } = stubFetch(() => ({ status: 500, body: "internal" }));
  try {
    const result = await provider.push({ provider: "jpush", token: "t" }, {
      actorId: "u", title: "t", body: "b", importance: "high", kind: "k", deliveryId: "d",
    });
    assert.equal(result.ok, false);
    assert.match(result.reason ?? "", /HTTP 500/);
  } finally {
    restore();
  }
});

test("bark/webhook provider: 请求契约", async () => {
  const bark = new BarkProvider("https://api.day.app/dev-key");
  const hook = new WebhookPushProvider("https://relay.example.com/push", "tok-1");
  const { calls, restore } = stubFetch(() => ({ status: 200 }));
  try {
    const input = { actorId: "u", title: "站会", body: "10分钟后", importance: "critical", kind: "schedule_reminder", deliveryId: "d2" };
    assert.equal((await bark.push({ provider: "bark" }, input)).ok, true);
    assert.equal((await hook.push({ provider: "webhook" }, input)).ok, true);
    assert.equal(calls[0]!.url, "https://api.day.app/dev-key");
    assert.equal((calls[1]!.init.headers as Record<string, string>).Authorization, "Bearer tok-1");
    const hookBody = JSON.parse(String(calls[1]!.init.body));
    assert.equal(hookBody.actorId, "u");
    assert.equal(hookBody.deliveryId, "d2");
  } finally {
    restore();
  }
});

// ─── MobilePushService 聚合 ───

test("push service: hasChannel 按已配置 provider 判定；push 任一成功即止", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mobile-push-"));
  try {
    const service = new MobilePushService({
      registryPath: join(dir, "tokens.json"),
      providers: [new JPushProvider("ak", "sk")],
    });
    assert.equal(service.hasChannel("user-a"), false, "未注册 token");
    service.register("user-a", { provider: "jpush", token: "reg-1" });
    assert.equal(service.hasChannel("user-a"), true);
    assert.deepEqual(service.configuredProviders(), ["jpush"]);

    const { restore } = stubFetch(() => ({ status: 200 }));
    try {
      const result = await service.push({ actorId: "user-a", title: "t", body: "b", importance: "high", kind: "k", deliveryId: "d" });
      assert.equal(result.ok, true);
      assert.equal(result.provider, "jpush");
    } finally {
      restore();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("push service: 全部失败返回最后一个原因", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mobile-push-"));
  try {
    const service = new MobilePushService({
      registryPath: join(dir, "tokens.json"),
      providers: [new JPushProvider("ak", "sk")],
    });
    service.register("user-a", { provider: "jpush", token: "reg-1" });
    const { restore } = stubFetch(() => ({ status: 503 }));
    try {
      const result = await service.push({ actorId: "user-a", title: "t", body: "b", importance: "high", kind: "k", deliveryId: "d" });
      assert.equal(result.ok, false);
      assert.match(result.reason ?? "", /HTTP 503/);
    } finally {
      restore();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 管道离线升级链路 ───

type Harness = {
  pipeline: ProactivePipeline;
  presence: PresenceService;
  delivered: Array<{ actorId: string; json: string }>;
  pushes: Array<{ actorId: string; title: string }>;
  transcripts: Array<{ actorId: string; userText: string; assistantText: string }>;
  flags: { pushEnabled: boolean; pushOk: boolean; pushReason: string };
  clock: { t: number };
  dir: string;
};

function makeHarness(opts: { pushOk?: boolean; pushReason?: string } = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), "proactive-push-"));
  const presence = new PresenceService();
  const delivered: Array<{ actorId: string; json: string }> = [];
  const pushes: Array<{ actorId: string; title: string }> = [];
  const transcripts: Harness["transcripts"] = [];
  const clock = { t: NOON };
  const flags = {
    pushEnabled: true,
    pushOk: opts.pushOk ?? true,
    pushReason: opts.pushReason ?? "stub_down",
  };
  const pipeline = new ProactivePipeline({
    dataPath: dir,
    governor: new FrequencyGovernor({ ignoreEnv: true, }),
    suppression: { isSuppressed: () => ({ suppressed: false, reason: "" }) },
    presence,
    delivery: new ProactiveDeliveryService({
      trySend: (actorId, json) => {
        delivered.push({ actorId, json });
        return true;
      },
    }),
    outcomes: new OutcomeStore(join(dir, "outcomes.json")),
    nowFn: () => clock.t,
    historyLanding: {
      land: (input) => {
        transcripts.push({
          actorId: input.actorId,
          userText: "",
          assistantText: input.text,
        });
        return "landed";
      },
    },
    mobilePush: {
      hasChannel: () => flags.pushEnabled,
      push: async (input) => {
        pushes.push({ actorId: input.actorId, title: input.title });
        return flags.pushOk
          ? { ok: true, provider: "stub" }
          : { ok: false, provider: "stub", reason: flags.pushReason };
      },
    },
  });
  return { pipeline, presence, delivered, pushes, transcripts, flags, clock, dir };
}

test("pipeline: 桌面在线、手机 WS 离线 → 即使手机状态是 phone_active 也补推", async () => {
  const dir = mkdtempSync(join(tmpdir(), "proactive-gray-"));
  const presence = new PresenceService();
  presence.markConnected("user-a");
  const pushes: Array<{ actorId: string; title: string }> = [];
  const pipeline = new ProactivePipeline({
    dataPath: dir,
    governor: new FrequencyGovernor({ ignoreEnv: true }),
    suppression: { isSuppressed: () => ({ suppressed: false, reason: "" }) },
    presence,
    delivery: new ProactiveDeliveryService({
      // 桌面在线：WS 直投成功
      trySend: () => true,
    }),
    outcomes: new OutcomeStore(join(dir, "outcomes.json")),
    historyLanding: { land: () => "landed" },
    // 关键：手机 WS 不在线。旧逻辑会再去看 phoneGrade（客户端上报，可能滞后
    // 30 分钟仍是 phone_active），于是跳过推送 → 手机实际什么都没收到。
    isMobileOnline: () => false,
    mobilePush: {
      hasChannel: () => true,
      push: async (input) => {
        pushes.push({ actorId: input.actorId, title: input.title });
        return { ok: true, provider: "stub" };
      },
    },
  });
  try {
    const d = pipeline.submitProposal(proposal());
    assert.equal(d.verdict, "delivered", "桌面在线 → 直投成功");
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(pushes.length, 1, "手机 WS 离线就必须补推，不能被滞后的手机状态档拦住");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pipeline: 两端离线 + 推送通道 → must 提案自动升级系统推送并出队", async () => {
  const h = makeHarness();
  try {
    const d = h.pipeline.submitProposal(proposal());
    assert.equal(d.verdict, "deferred", "离线先按挂起仲裁");
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(h.pushes.length, 1, "推送通道触发一次");
    assert.equal(h.pipeline.diagnostics().pending.length, 0, "推送成功即出队（重连后不重复投递）");
    // 对话留底（2026-11-25 用户拍板）：推完对话里也要有同一条，打开 App 才找得到
    assert.equal(h.transcripts.length, 1, "推送成功写一条主会话轮次");
    assert.equal(h.transcripts[0]!.userText, "", "留底是助手轮，不伪造用户原话");
    assert.equal(h.transcripts[0]!.assistantText, "15分钟后评审", "正文与推送一致");
    await new Promise((r) => setImmediate(r));
    const outcome = h.pipeline.diagnostics().recentOutcomes.at(-1);
    assert.equal(outcome?.channel, "mobile_push");
    assert.equal(outcome?.outcome, "delivered");
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("pipeline: social 层离线也走厂商推送（§4.2 目标态：被杀时闲聊弹不出来就没有第二次机会）", async () => {
  const h = makeHarness();
  try {
    h.pipeline.submitProposal(proposal({ tier: "social", importance: "medium", kind: "greeting", dedupKey: "g1" }));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    // 通道只管送达，少说几句是频控的活（§3.10 的社交日预算在 canTrigger 里判，见 proactivity-frequency-tier）
    assert.equal(h.pushes.length, 1, "有推送通道时 social 也升级系统推送");
    assert.equal(h.pipeline.diagnostics().pending.length, 0, "推送成功即出队");
    assert.equal(h.pipeline.diagnostics().recentOutcomes.at(-1)?.tier, "social");
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("pipeline: 推送失败 → 留待发区退避重试，超出内容时效才丢弃", async () => {
  const h = makeHarness({ pushOk: false });
  try {
    h.pipeline.submitProposal(proposal({ dedupKey: "k-retry" }));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(h.pushes.length, 1, "第一次推送");
    assert.equal(h.pipeline.diagnostics().pending.length, 1, "失败不丢，留在待发区重试");

    // 退避 1 分钟：到点自动重试（仍失败 → 继续留）
    h.clock.t += 61_000;
    h.pipeline.flushDue(h.clock.t);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(h.pushes.length, 2, "退避到点自动重试");
    assert.equal(h.pipeline.diagnostics().pending.length, 1, "仍在待发区");

    // 超过 must 类 6h 内容时效 → 如实丢弃（不无限重试）
    h.clock.t = NOON + 7 * 60 * 60_000;
    h.pipeline.flushDue(h.clock.t);
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(h.pipeline.diagnostics().pending.length, 0, "超出时效丢弃");
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("pipeline: push token 失效（80300002）→ 不重试，直接丢弃等重注册", async () => {
  const h = makeHarness({ pushOk: false, pushReason: "huawei code=80300002: token 无效" });
  try {
    h.pipeline.submitProposal(proposal({ dedupKey: "k-token-dead" }));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(h.pushes.length, 1, "只推一次");
    assert.equal(h.pipeline.diagnostics().pending.length, 0, "死 token 不重试");
    h.clock.t += 60 * 60_000;
    h.pipeline.flushDue(h.clock.t);
    await new Promise((r) => setImmediate(r));
    assert.equal(h.pushes.length, 1, "时间推进也不重试");
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("pipeline: 未注入推送通道时离线不挂起，消息写入对话历史", async () => {
  const dir = mkdtempSync(join(tmpdir(), "proactive-nopush-"));
  try {
    const wal: Array<{ actorId: string; assistantText: string; userText: string }> = [];
    const pipeline = new ProactivePipeline({
      dataPath: dir,
      governor: new FrequencyGovernor({ ignoreEnv: true, }),
      suppression: { isSuppressed: () => ({ suppressed: false, reason: "" }) },
      presence: new PresenceService(),
      delivery: new ProactiveDeliveryService({ trySend: () => false }),
      outcomes: new OutcomeStore(join(dir, "outcomes.json")),
      nowFn: () => NOON,
      historyLanding: {
        land: (input) => {
          wal.push({ actorId: input.actorId, userText: "", assistantText: input.text });
          return "landed";
        },
      },
    });
    const d = pipeline.submitProposal(proposal({ dedupKey: "k-x" }));
    assert.equal(d.verdict, "deferred");
    await new Promise((r) => setImmediate(r));
    assert.equal(pipeline.diagnostics().pending.length, 0, "无通道不挂起等重连");
    assert.equal(pipeline.diagnostics().offlinePush.enabled, false);
    // 没有通知外壳，但消息留在历史里（2026-12-13：通知与消息分离）
    assert.equal(wal.length, 1, "无推送通道也写入 WAL");
    assert.equal(wal[0]!.assistantText, "15分钟后评审");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pipeline: WS 竞态失败也触发离线推送升级", async () => {
  const dir = mkdtempSync(join(tmpdir(), "proactive-race-"));
  try {
    const presence = new PresenceService();
    const pushes: unknown[] = [];
    const pipeline = new ProactivePipeline({
      dataPath: dir,
      governor: new FrequencyGovernor({ ignoreEnv: true, }),
      suppression: { isSuppressed: () => ({ suppressed: false, reason: "" }) },
      presence,
      delivery: new ProactiveDeliveryService({ trySend: () => false }), // 恒失败=竞态
      outcomes: new OutcomeStore(join(dir, "outcomes.json")),
      nowFn: () => NOON,
      mobilePush: {
        hasChannel: () => true,
        push: async () => {
          pushes.push(1);
          return { ok: true, provider: "stub" };
        },
      },
      historyLanding: { land: () => "landed" },
    });
    presence.markConnected("user-a", NOON - 5 * 60_000);
    pipeline.submitProposal(proposal({ dedupKey: "k-race" }));
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(pushes.length, 1, "竞态失败升级推送一次");
    assert.equal(pipeline.diagnostics().pending.length, 0, "竞态失败也出队，不留待发区");
    void DELIVERY_RETRY_MS;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── 系统推送幂等账本（统一汇聚点，2026-12-10）───

test("push 幂等：同一 stableKey 只真推一次，第二次短路返回 deduped", async () => {
  const dir = mkdtempSync(join(tmpdir(), "push-dedupe-"));
  try {
    let calls = 0;
    const counting = {
      name: "counting",
      isConfigured: () => true,
      push: async () => { calls++; return { ok: true }; },
    };
    const service = new MobilePushService({
      registryPath: join(dir, "tokens.json"),
      providers: [counting],
      dedupePath: join(dir, "ledger.json"),
    });
    service.register("user-a", { provider: "counting", token: "t1" });
    const input = (deliveryId: string) => ({
      actorId: "user-a", title: "t", body: "b", importance: "high",
      kind: "schedule_reminder", deliveryId, stableKey: "reminder-task-1:run",
    });

    const first = await service.push(input("dp_random_1"));
    assert.equal(first.ok, true);
    assert.equal(first.deduped, undefined, "首次真推，不标记 deduped");
    assert.equal(calls, 1);

    // 同一语义键、不同（随机）deliveryId —— 到点提醒触发两次的实况
    const second = await service.push(input("dp_random_2"));
    assert.equal(second.ok, true);
    assert.equal(second.deduped, true, "第二次被幂等短路");
    assert.equal(second.provider, "dedup");
    assert.equal(calls, 1, "厂商通道只被调用一次");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("push 幂等：不同 stableKey 各推一次；失败不记账可重试；跨实例持久化", async () => {
  const dir = mkdtempSync(join(tmpdir(), "push-dedupe-"));
  try {
    const ledgerPath = join(dir, "ledger.json");
    let calls = 0;
    let failNext = false;
    const counting = {
      name: "counting",
      isConfigured: () => true,
      push: async () => { calls++; if (failNext) { failNext = false; return { ok: false, reason: "503" }; } return { ok: true }; },
    };
    const service = new MobilePushService({
      registryPath: join(dir, "tokens.json"),
      providers: [counting],
      dedupePath: ledgerPath,
    });
    service.register("user-a", { provider: "counting", token: "t1" });
    const base = { actorId: "user-a", title: "t", body: "b", importance: "high", kind: "k" };

    // 失败不记账 → 重试真推
    failNext = true;
    const failed = await service.push({ ...base, deliveryId: "d-fail", stableKey: "key-fail" });
    assert.equal(failed.ok, false);
    const retried = await service.push({ ...base, deliveryId: "d-fail-2", stableKey: "key-fail" });
    assert.equal(retried.ok, true);
    assert.equal(retried.deduped, undefined, "失败后的重试仍是真推");
    assert.equal(calls, 2);

    // 不同 stableKey 互不影响
    await service.push({ ...base, deliveryId: "d-other", stableKey: "key-other" });
    assert.equal(calls, 3);

    // 重启后的新实例仍认旧账（磁盘持久化）
    const restarted = new MobilePushService({
      registryPath: join(dir, "tokens.json"),
      providers: [counting],
      dedupePath: ledgerPath,
    });
    const afterRestart = await restarted.push({ ...base, deliveryId: "d-fail-3", stableKey: "key-fail" });
    assert.equal(afterRestart.ok, true);
    assert.equal(afterRestart.deduped, true, "重启后同一语义键仍被短路");
    assert.equal(calls, 3, "重启后没有再打厂商通道");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("push 幂等：同键并发合并为一次厂商调用", async () => {
  const dir = mkdtempSync(join(tmpdir(), "push-dedupe-"));
  try {
    let calls = 0;
    let release: (() => void) | null = null;
    const gate = new Promise<void>((r) => { release = r; });
    const counting = {
      name: "counting",
      isConfigured: () => true,
      push: async () => { calls++; await gate; return { ok: true }; },
    };
    const service = new MobilePushService({
      registryPath: join(dir, "tokens.json"),
      providers: [counting],
      dedupePath: join(dir, "ledger.json"),
    });
    service.register("user-a", { provider: "counting", token: "t1" });
    const input = { actorId: "user-a", title: "t", body: "b", importance: "high", kind: "k", deliveryId: "d1", stableKey: "same-key" };

    const p1 = service.push(input);
    const p2 = service.push({ ...input, deliveryId: "d2" });
    assert.ok(release);
    release!();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(calls, 1, "并发同键只打一次厂商通道");
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true, "第二个并发调用复用同一在途结果，视为送达");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("push 幂等：账号隔离——不同账号同 stableKey 各自真推一次", async () => {
  const dir = mkdtempSync(join(tmpdir(), "push-dedupe-scope-"));
  try {
    const sent: string[] = [];
    const counting = {
      name: "counting",
      isConfigured: () => true,
      push: async (target: { token?: string }) => {
        sent.push(target.token ?? "");
        return { ok: true };
      },
    };
    const service = new MobilePushService({
      registryPath: join(dir, "tokens.json"),
      providers: [counting],
      dedupePath: join(dir, "ledger.json"),
    });
    service.register("actor-a", { provider: "counting", token: "tok-a" });
    service.register("actor-b", { provider: "counting", token: "tok-b" });
    const digest = (actorId: string) => ({
      actorId, title: "明日速览", body: "明天有雨", importance: "medium",
      kind: "evening_digest", deliveryId: "evening-digest-2026-12-12",
      stableKey: "evening-digest-2026-12-12",
    });

    const a = await service.push(digest("actor-a"));
    assert.equal(a.ok, true);
    assert.equal(a.deduped, undefined, "账号 A 首次真推");
    const b = await service.push(digest("actor-b"));
    assert.equal(b.ok, true);
    assert.equal(b.deduped, undefined, "账号 B 不能被 A 的账本短路（跨账号吞推送根因）");
    assert.deepEqual(sent, ["tok-a", "tok-b"], "两个账号各打一次自己的 token");
    // 同一账号重试仍被幂等挡住
    const retry = await service.push({ ...digest("actor-a"), deliveryId: "evening-digest-2026-12-12-retry" });
    assert.equal(retry.deduped, true);
    assert.equal(sent.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("push registry: 同 token 跨账号归属唯一（换号回收旧账号）", () => {
  const dir = mkdtempSync(join(tmpdir(), "push-scope-token-"));
  try {
    const service = new MobilePushService({
      registryPath: join(dir, "tokens.json"),
      providers: [new JPushProvider("ak", "sk")],
    });
    // 同一台手机先后登录两个账号，HMS token 相同
    service.register("old-account", { provider: "jpush", token: "same-device-token", deviceId: "phone-1" });
    assert.equal(service.listByActor("old-account").length, 1);
    service.register("new-account", { provider: "jpush", token: "same-device-token", deviceId: "phone-1" });
    assert.equal(service.listByActor("new-account").length, 1);
    assert.equal(
      service.listByActor("old-account").length,
      0,
      "token 归属被新登录账号接管，旧账号不再收到这台手机的推送",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
