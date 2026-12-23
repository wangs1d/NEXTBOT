// 统一上下文入口（Context Packet）：Provider 注册制 → 一份只读数据包。
// 主干复用 SharedContextSnapshot；扩展分区走 extra。
// 锁住：注册表 / 合并 / 失败隔离 / 过期丢弃 / 版号稳定 / 证据平铺 / 缓存 / 留位层不造数据。
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { buildSharedContext } from "../src/proactivity/context-snapshot.js";
import {
  ProactiveContextService,
  describeContextProviders,
  listContextProviders,
  registerBuiltinContextProviders,
  registerContextProvider,
  renderContextPromptLines,
  resetContextProvidersForTest,
  type ContextProvider,
} from "../src/proactivity/context/index.js";

const T0 = Date.UTC(2026, 11, 22, 6, 5, 0);

beforeEach(() => {
  resetContextProvidersForTest();
});

function provider(over: Partial<ContextProvider> & Pick<ContextProvider, "id" | "layer" | "collect">): ContextProvider {
  return { description: over.id, ...over };
}

test("注册表：同 id 覆盖、同层按 order 排序、全景可描述", () => {
  registerContextProvider(provider({ id: "b", layer: "budget", order: 20, collect: () => null }));
  registerContextProvider(provider({ id: "a", layer: "budget", order: 10, collect: () => null }));
  registerContextProvider(provider({ id: "b", layer: "budget", order: 20, description: "覆盖后", collect: () => null }));
  assert.deepEqual(listContextProviders({ layer: "budget" }).map((p) => p.id), ["a", "b"]);
  const panorama = describeContextProviders();
  assert.equal(panorama.total, 2);
  assert.deepEqual(panorama.byLayer.budget, ["a", "b"]);
  assert.deepEqual(panorama.byLayer.shared, []);
  assert.equal(panorama.providers.find((p) => p.id === "b")?.description, "覆盖后");
});

test("打包：同层多 provider 浅合并；空/过期分别记录；异常隔离不拖垮整包", async () => {
  registerContextProvider(provider({
    id: "budget.a", layer: "budget", order: 1,
    collect: () => ({ value: { remaining: 2, note: "standard" } }),
  }));
  registerContextProvider(provider({
    id: "budget.b", layer: "budget", order: 2,
    collect: () => ({ value: { remaining: 1, cooldown: "3h" } }),
  }));
  registerContextProvider(provider({
    id: "budget.stale", layer: "budget", order: 3,
    collect: () => ({ value: { suppressed: true }, validUntil: T0 - 1 }),
  }));
  registerContextProvider(provider({
    id: "budget.empty", layer: "budget", order: 4, emptyReason: "无设备",
    collect: () => null,
  }));
  registerContextProvider(provider({
    id: "budget.boom", layer: "budget", order: 5,
    collect: () => { throw new Error("boom"); },
  }));
  registerContextProvider(provider({
    id: "now.clock", layer: "now", order: 1,
    collect: () => ({ value: { text: "2026-12-22 14:05" } }),
  }));

  const svc = new ProactiveContextService({ now: () => T0, ttlMs: 0 });
  const packet = await svc.getPacket("u1");

  const budget = packet.extra.budget!;
  assert.deepEqual(budget.sources, ["budget.a", "budget.b"], "过期/空/异常的 provider 不贡献数据");
  assert.equal(budget.value.note, "standard");
  assert.equal(budget.value.remaining, 1, "同层后算的 provider 覆盖同键");
  assert.equal(budget.value.cooldown, "3h");
  assert.equal(budget.value.suppressed, undefined, "validUntil 已过 → 丢弃");

  const report = Object.fromEntries(packet.providers.map((r) => [r.id, r]));
  assert.equal(report["budget.a"]!.status, "ok");
  assert.equal(report["budget.stale"]!.status, "empty");
  assert.equal(report["budget.stale"]!.reason, "expired");
  assert.equal(report["budget.empty"]!.status, "empty");
  assert.equal(report["budget.empty"]!.reason, "无设备");
  assert.equal(report["budget.boom"]!.status, "error");
  assert.ok(report["budget.boom"]!.reason?.includes("boom"));
  assert.equal(packet.extra.now?.value.text, "2026-12-22 14:05");
});

test("主干 shared：多 provider 浅合并原始字段 → 由 buildSharedContext 统一成快照", async () => {
  registerContextProvider(provider({
    id: "user.a", layer: "shared", order: 1,
    collect: ({ at }) => ({ value: { presence: { state: "active", since: at - 8 * 60_000 }, mood: "stressed" } }),
  }));
  registerContextProvider(provider({
    id: "user.b", layer: "shared", order: 2,
    collect: () => ({ value: { screenFocus: { kind: "coding" }, mood: "positive" } }),
  }));
  registerContextProvider(provider({
    id: "conv", layer: "shared", order: 3,
    collect: () => ({ value: { idleMinutes: 125, recentTurns: ["我明天有个面试"], findings: ["相机降价"] } }),
  }));

  const svc = new ProactiveContextService({ now: () => T0, ttlMs: 0 });
  const packet = await svc.getPacket("u1");

  const shared = packet.shared;
  assert.equal(shared.presence?.state, "active");
  assert.equal(shared.presence?.sinceMinutes, 8);
  assert.equal(shared.screenFocus?.kind, "coding");
  assert.equal(shared.mood, "positive", "后合并的 provider 覆盖同键");
  assert.equal(shared.idleMinutes, 125);
  assert.deepEqual(shared.recentTurns, ["我明天有个面试"]);
  assert.deepEqual(shared.findings, ["相机降价"]);
  assert.equal(shared.version, buildSharedContext({
    actorId: "u1",
    at: T0,
    presence: { state: "active", since: T0 - 8 * 60_000 },
    screenFocus: { kind: "coding" },
    mood: "positive",
    idleMinutes: 125,
    recentTurns: ["我明天有个面试"],
    findings: ["相机降价"],
  }).version, "与直接调 buildSharedContext 完全同版号");
});

test("版号：时钟/相对时间前进但事实不变 → 版号不变；共享事实或扩展分区事实变 → 版号变", async () => {
  let tick = 0;
  let presenceState = "active";
  let budgetNote = "standard";
  registerContextProvider(provider({
    id: "shared.moving", layer: "shared",
    collect: ({ at }) => ({
      value: { presence: { state: presenceState, since: at - 8 * 60_000 }, idleMinutes: 100 + tick },
    }),
  }));
  registerContextProvider(provider({ id: "budget", layer: "budget", collect: () => ({ value: { note: budgetNote } }) }));
  registerContextProvider(provider({
    id: "now.clock", layer: "now",
    collect: ({ at }) => ({ value: { text: new Date(at).toISOString() } }),
  }));

  let at = T0;
  const svc = new ProactiveContextService({ now: () => at, ttlMs: 0 });
  const first = await svc.getPacket("u1");
  tick = 5;
  at = T0 + 10 * 60_000;
  const second = await svc.getPacket("u1");
  assert.equal(second.version, first.version, "时钟/idleMinutes 不进版号");

  presenceState = "offline";
  const third = await svc.getPacket("u1");
  assert.notEqual(third.version, second.version, "共享事实变了版号必须变");

  budgetNote = "chatty";
  const fourth = await svc.getPacket("u1");
  assert.notEqual(fourth.version, third.version, "扩展分区事实变了版号必须变");
});

test("证据：字符串叶子平铺成 ctx:* 证据，可被回执闸查到；同文本只留一条", async () => {
  registerContextProvider(provider({
    id: "signals.x", layer: "shared",
    collect: () => ({ value: { findings: ["快递已到驿站", "快递已到驿站"], recentTurns: ["明天 10:30 开会"] } }),
  }));
  registerContextProvider(provider({
    id: "budget", layer: "budget",
    collect: () => ({ value: { note: "剩余额度 1 条" } }),
  }));
  const svc = new ProactiveContextService({ now: () => T0, ttlMs: 0 });
  const packet = await svc.getPacket("u1");
  const texts = packet.evidence.map((e) => e.text);
  assert.ok(texts.includes("快递已到驿站"));
  assert.ok(texts.includes("明天 10:30 开会"));
  assert.ok(texts.includes("剩余额度 1 条"), "扩展分区叶子也进证据");
  assert.equal(texts.filter((t) => t === "快递已到驿站").length, 1, "同文本只留一条");
  assert.ok(packet.evidence.every((e) => e.id.startsWith("ctx:")));
  assert.ok(packet.evidence.every((e) => e.kind === "context"));
});

test("缓存：ttl 内复用同一份；fresh 强制作废；invalidate 后重算", async () => {
  let calls = 0;
  registerContextProvider(provider({
    id: "now.clock", layer: "now",
    collect: () => { calls += 1; return { value: { text: `call-${calls}` } }; },
  }));
  let at = T0;
  const svc = new ProactiveContextService({ now: () => at, ttlMs: 30_000 });
  const a = await svc.getPacket("u1");
  at = T0 + 10_000;
  const b = await svc.getPacket("u1");
  assert.equal(a, b, "ttl 内直接复用缓存对象");
  assert.equal(calls, 1);
  const c = await svc.getPacket("u1", { fresh: true });
  assert.notEqual(c, a, "fresh 必须重算");
  assert.equal(calls, 2);
  svc.invalidate("u1");
  const d = await svc.getPacket("u1");
  assert.equal(calls, 3);
  assert.equal(d.extra.now?.value.text, "call-3");
});

test("内置 provider：已有数据接进共享快照 + 节律/自身状态只留位不造数据", async () => {
  registerBuiltinContextProviders({
    readShared: (actorId) =>
      buildSharedContext({
        actorId,
        at: T0,
        presence: { state: "active", since: T0 - 8 * 60_000 },
        screenFocus: { kind: "coding", since: T0 - 52 * 60_000 },
        place: { kind: "home", label: "家", updatedMinutesAgo: 3 },
        activity: "still",
        mood: "stressed",
        idleMinutes: 125,
        openLoops: ["还没聊到：下午面试"],
        interests: ["网球"],
        findings: ["发现层：你关注的相机降价了"],
        recentTurns: ["我明天有个面试"],
      }),
  });
  const svc = new ProactiveContextService({ now: () => T0, ttlMs: 0 });
  const packet = await svc.getPacket("u1");

  // 扩展层：时钟有值；留位层不产数据、不造 key
  assert.equal(packet.extra.now?.value.quietHours, false);
  const local = new Date(T0);
  const hhmm = `${String(local.getHours()).padStart(2, "0")}:${String(local.getMinutes()).padStart(2, "0")}`;
  assert.ok(String(packet.extra.now?.value.text).includes(hhmm), "now 用本地时区时钟");
  assert.equal(packet.extra.rhythm, undefined, "节律层不造数据");
  assert.equal(packet.extra.agentSelf, undefined, "自身状态层不造数据");
  const rhythm = packet.providers.find((r) => r.id === "rhythm.window");
  assert.equal(rhythm?.status, "empty");
  assert.ok(rhythm?.reason?.includes("物理设备未接入"));
  // 后续数据源留位：空闲/可打扰度、旅游/出行位置——只登记不造数据
  assert.equal(packet.extra.where, undefined, "行踪补充层不造数据");
  for (const [id, needle] of [
    ["user.availability", "空闲/可打扰度"],
    ["user.travel", "出行/旅游状态"],
  ] as const) {
    const r = packet.providers.find((x) => x.id === id);
    assert.equal(r?.status, "empty", `${id} 应只留位`);
    assert.ok(r?.reason?.includes(needle) && r?.reason?.includes("框架已留位"), `${id} 留位原因`);
  }

  // 主干：与旧快照同口径（这些字段本来就来自 buildSharedContext）
  assert.equal(packet.shared.presence?.state, "active");
  assert.equal(packet.shared.presence?.sinceMinutes, 8);
  assert.equal(packet.shared.screenFocus?.sinceMinutes, 52);
  assert.equal(packet.shared.idleMinutes, 125);
  assert.deepEqual(packet.shared.findings, ["发现层：你关注的相机降价了"]);

  // 渲染：直接复用旧格式器
  const lines = renderContextPromptLines(packet).join("\n");
  for (const expected of [
    "【现在】",
    "【他此刻状态】在线：active（已持续 8 分钟）",
    "【他此刻在哪】家",
    "【距上次对话】2 小时 5 分钟前",
    "【没聊完的事】",
    "【他关注的话题】网球",
    "【最近对话（他已经知道，不要重复）】",
  ]) {
    assert.ok(lines.includes(expected), `渲染缺：${expected}\n实际：\n${lines}`);
  }
});

test("扩展分区接上数据后：value.text 自动渲染进提示词（节律/空闲可打扰、行踪/旅游）", async () => {
  registerContextProvider(provider({
    id: "user.availability", layer: "rhythm", order: 1,
    collect: () => ({ value: { text: "下午在开会，不方便打扰" } }),
  }));
  registerContextProvider(provider({
    id: "user.travel", layer: "where", order: 1,
    collect: () => ({ value: { text: "在大理旅游，行程第 2 天" } }),
  }));
  const svc = new ProactiveContextService({ now: () => T0, ttlMs: 0 });
  const packet = await svc.getPacket("u1");
  const lines = renderContextPromptLines(packet).join("\n");
  assert.ok(lines.includes("【他的状态节律】下午在开会，不方便打扰"));
  assert.ok(lines.includes("【他的行踪 / 出行】在大理旅游，行程第 2 天"));
  // 扩展分区事实进版号与证据（模型说出来可被回执闸查到出处）
  assert.ok(packet.evidence.some((e) => e.text.includes("在大理旅游")));
});

test("渲染：没有任何数据时零注入", async () => {
  const svc = new ProactiveContextService({ now: () => T0, ttlMs: 0, providers: () => [] });
  const packet = await svc.getPacket("u1");
  assert.deepEqual(packet.extra, {});
  assert.deepEqual(renderContextPromptLines(packet), []);
  assert.deepEqual(packet.evidence, []);
});