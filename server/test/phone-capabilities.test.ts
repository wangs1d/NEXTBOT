import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { SourceStore } from "../src/proactivity/source-store.js";
import { PhoneDataService, normalizePhoneRecord } from "../src/services/phone-data-service.js";
import { PhoneBridgeCoordinator, type PhoneBridgeResult } from "../src/services/phone-bridge-coordinator.js";
import { AlarmClockService } from "../src/services/alarm-clock/alarm-clock-service.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import { registerPhoneBridgeTools, feedCallLog } from "../src/tools/phone-bridge-tools.js";
import { registerAlarmTools } from "../src/tools/alarm-tools.js";
import { COMPOSITE_SPECS, registerCompositeTools, resolveEffectiveToolName } from "../src/external-model/composite-chat-tools.js";

const ACTOR = "phone-owner";
const ctx = { sessionId: "chat-session", actorId: ACTOR, phoneBridgeOnline: false };

function harness(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "nextbot-phone-capability-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let online = true;
  let info: Record<string, unknown> = { smsReadGranted: true, callLogReadGranted: true, exactAlarmGranted: true };
  let impl = async (_action: string, _params: Record<string, unknown>): Promise<PhoneBridgeResult> => ({ ok: true, items: [], hasMore: false });
  const calls: Array<{ actorId: string; action: string; params: Record<string, unknown> }> = [];
  const bridge = {
    hasExecutor: () => online,
    getDeviceInfo: () => info,
    invoke: async (actorId: string, action: string, params: Record<string, unknown>) => {
      calls.push({ actorId, action, params });
      return impl(action, params);
    },
  } as unknown as PhoneBridgeCoordinator;
  const storeEnv = { SENSOR_SOURCE_RETENTION_DAYS: "30" };
  const store = new SourceStore({ dataPath: dir, env: storeEnv });
  const data = new PhoneDataService(bridge, store);
  const registry = new ToolRegistry();
  registerPhoneBridgeTools(registry, { bridge, data });
  const sent: Record<string, unknown>[] = [];
  const alarms = new AlarmClockService({
    dataDir: join(dir, "alarms"),
    wsRegistry: { trySend: (_actorId: string, wire: string) => { sent.push(JSON.parse(wire)); return true; } } as never,
    log: { info: () => {}, warn: () => {} }, env: {},
  });
  registerAlarmTools(registry, alarms, bridge);
  // Existing virtual-telephony tools are outside this change; only their routing is stubbed.
  registry.register("phone.ensure_my_number", async () => ({ ok: true }));
  registry.register("phone.call_user", async () => ({ ok: true }));
  registerCompositeTools(registry);
  return { dir, store, storeEnv, data, registry, alarms, sent, bridge, calls,
    setOnline(value: boolean) { online = value; },
    setInfo(value: Record<string, unknown>) { info = value; },
    setImpl(value: typeof impl) { impl = value; },
  };
}

test("native fields: dateMs/durationSec survive normalization and legacy feeder", () => {
  const at = Date.now() - 123_456;
  const item = { number: "13800138000", dateMs: at, durationSec: 77, type: "outgoing" };
  const signal = normalizePhoneRecord("call_log", ACTOR, item)!;
  assert.equal(signal.at, at);
  assert.equal(signal.payload?.durationSec, 77);
  assert.equal(normalizePhoneRecord("sms", ACTOR, { address: "10086", body: "bad date" }), null);
  const fed: unknown[] = [];
  feedCallLog((value) => fed.push(value), ACTOR, { calls: [item] });
  assert.equal((fed[0] as { at: number }).at, at);
  assert.equal((fed[0] as { payload: Record<string, unknown> }).payload.durationSec, 77);
});

for (const kind of ["sms", "call_log"] as const) {
  test(`${kind}: online compound read persists; offline/restart reads disk without loadRecent`, async (t) => {
    const h = harness(t);
    const dateMs = Date.now() - 9 * 86_400_000;
    const item = kind === "sms" ? { id: 1, address: "10086", body: "套餐余量", dateMs, direction: "inbound" }
      : { id: 2, number: "13800138000", name: "张三", dateMs, type: "missed", durationSec: 0 };
    h.setImpl(async () => ({ ok: true, items: [item], hasMore: false }));
    const first = await h.registry.execute("phone", { action: kind === "sms" ? "sms_list" : "call_log" }, ctx);
    assert.equal(first.ok, true);
    assert.equal(first.result.source, "phone_and_server");
    assert.equal((first.result.items as Record<string, unknown>[])[0].dateMs, dateMs);
    h.setOnline(false);
    const restarted = new PhoneDataService(h.bridge, new SourceStore({ dataPath: h.dir, env: { SENSOR_SOURCE_RETENTION_DAYS: "30" } }));
    const result = await restarted.query(ACTOR, kind, { query: kind === "sms" ? "套餐" : "张三", since: new Date(dateMs - 1000).toISOString() });
    assert.equal(result.ok, true);
    assert.equal(result.count, 1);
    assert.equal(result.stale, true);
    assert.equal(result.source, "server");
    assert.ok(result.syncedAt);
    assert.equal((await restarted.query("another-owner", kind, {})).ok, false);
  });
}

test("paged sync traverses >200 records, deduplicates, and keeps native cursors", async (t) => {
  const h = harness(t);
  const at = Date.now() - 5000;
  const entries = Array.from({ length: 251 }, (_, i) => ({ id: i + 1, address: "10086", body: `记录${i}`, dateMs: at - i, direction: "inbound" }));
  h.setImpl(async (_action, params) => params.cursor
    ? { ok: true, messages: entries.slice(200), hasMore: false }
    : { ok: true, messages: entries.slice(0, 200), hasMore: true, nextCursor: { dateMs: at - 199, id: 200 } });
  assert.equal((await h.data.query(ACTOR, "sms", { limit: 200 })).count, 200);
  assert.equal(h.calls.length, 2);
  assert.deepEqual(h.calls[1].params.cursor, { dateMs: at - 199, id: 200 });
  await h.data.refresh(ACTOR, "sms");
  const path = join(h.dir, "sensor-fabric", "streams", "sms");
  const records = readdirSync(path).flatMap((file) => readFileSync(join(path, file), "utf8").trim().split("\n").map((s) => JSON.parse(s)))
    .filter((s) => s.payload.recordType === "record");
  assert.equal(records.length, 251, "repeat sync must not append duplicate records");
  assert.equal(h.store.queryStream("sms", { actorId: ACTOR, limit: 1000 }).filter((s) => s.payload?.recordType === "record").length, 251);
});

test("background sync requires explicit grants, and records both SMS and calls", async (t) => {
  const h = harness(t);
  h.setInfo({});
  await h.data.syncActor(ACTOR);
  assert.equal(h.calls.length, 0);
  h.setInfo({ smsReadGranted: true, callLogReadGranted: true });
  await h.data.syncActor(ACTOR);
  assert.deepEqual(h.calls.map((c) => c.action).sort(), ["call_log", "sms_list"]);
});

test("统一 hook：syncKind 只同步变化的数据源，未授权时如实 no-op", async (t) => {
  const h = harness(t);

  await h.data.syncKind(ACTOR, "sms");
  assert.deepEqual(h.calls.map((c) => c.action), ["sms_list"], "短信变化只拉短信，不捎带通话记录");

  h.calls.length = 0;
  await h.data.syncKind(ACTOR, "call_log");
  assert.deepEqual(h.calls.map((c) => c.action), ["call_log"], "通话变化只拉通话记录");

  h.calls.length = 0;
  h.setInfo({ smsReadGranted: true, callLogReadGranted: false });
  await h.data.syncKind(ACTOR, "call_log");
  assert.equal(h.calls.length, 0, "未授权数据源不发起拉取");
});

test("permission denial propagates through compound; cached data does not bypass revocation", async (t) => {
  const h = harness(t);
  h.setImpl(async () => ({ ok: true, messages: [{ address: "10086", body: "余额", dateMs: Date.now() }], hasMore: false }));
  await h.data.refresh(ACTOR, "sms");
  h.setImpl(async () => ({ ok: false, error: "sms_permission_denied" }));
  const denied = await h.registry.execute("phone", { action: "sms_list" }, ctx);
  assert.equal(denied.ok, false);
  assert.equal(denied.result.ok, false);
  assert.equal(denied.result.error, "sms_permission_denied");
  h.setOnline(false);
  h.setInfo({ smsReadGranted: false });
  assert.equal((await h.data.query(ACTOR, "sms", {})).ok, false);
});

test("transport failure falls back to cache; never-synced is failure, not an empty success", async (t) => {
  const h = harness(t);
  h.setImpl(async () => ({ ok: true, messages: [], hasMore: false }));
  await h.data.refresh(ACTOR, "sms");
  h.setImpl(async () => ({ ok: false, error: "phone bridge invoke timeout" }));
  const cachedEmpty = await h.data.query(ACTOR, "sms", {});
  assert.equal(cachedEmpty.ok, true);
  assert.equal(cachedEmpty.count, 0);
  assert.equal(cachedEmpty.stale, true);
  h.setOnline(false);
  const neverSynced = await h.registry.execute("phone", { action: "call_log" }, ctx);
  assert.equal(neverSynced.ok, false);
  assert.equal(neverSynced.result.error, "phone_data_not_synced");
});

test("revocation is durable and a fresh authorized read can restore access", async (t) => {
  const h = harness(t);
  await h.data.query(ACTOR, "sms", {});
  h.setImpl(async () => ({ ok: false, error: "permission_denied:READ_SMS" }));
  assert.equal((await h.data.query(ACTOR, "sms", {})).ok, false);
  h.setOnline(false);
  h.setInfo({});
  const restarted = new PhoneDataService(h.bridge, new SourceStore({ dataPath: h.dir, env: h.storeEnv }));
  assert.equal((await restarted.query(ACTOR, "sms", {})).error, "sms_permission_denied");
  h.setOnline(true);
  h.setImpl(async () => ({ ok: true, messages: [], hasMore: false }));
  assert.equal((await restarted.query(ACTOR, "sms", {})).ok, true);
  h.setInfo({ smsReadGranted: false });
  await restarted.syncActor(ACTOR);
  h.setOnline(false);
  h.setInfo({});
  const again = new PhoneDataService(h.bridge, new SourceStore({ dataPath: h.dir, env: h.storeEnv }));
  assert.equal((await again.query(ACTOR, "sms", {})).ok, false);
});

test("background runtime permission denial is durable even before device info refreshes", async (t) => {
  const h = harness(t);
  await h.data.query(ACTOR, "sms", {});
  h.setInfo({ smsReadGranted: true });
  h.setImpl(async () => ({ ok: false, error: "permission_denied:READ_SMS" }));
  await h.data.syncActor(ACTOR);
  h.setOnline(false);
  h.setInfo({});
  const restarted = new PhoneDataService(h.bridge, new SourceStore({ dataPath: h.dir, env: h.storeEnv }));
  assert.equal((await restarted.query(ACTOR, "sms", {})).error, "sms_permission_denied");
});

test("concurrent reads share one sync and use trusted actor rather than session aliases", async (t) => {
  const h = harness(t);
  const results = await Promise.all([
    h.registry.execute("phone", { action: "sms_list" }, { ...ctx, userId: "legacy-user-alias" }),
    h.registry.execute("phone", { action: "sms_list" }, ctx),
  ]);
  assert.ok(results.every((result) => result.ok));
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].actorId, ACTOR);
  assert.equal((await h.data.query("anonymous", "sms", {})).ok, false);
  assert.equal(h.calls.length, 1, "anonymous calls must not reach the bridge");
});

test("disk write failure is visible, not reported as durable success", async (t) => {
  const h = harness(t);
  const blocked = join(h.dir, "not-a-directory");
  writeFileSync(blocked, "fixture blocks directory creation");
  const data = new PhoneDataService(h.bridge, new SourceStore({ dataPath: blocked, env: h.storeEnv }));
  h.setImpl(async () => ({ ok: true, messages: [{ address: "10086", body: "余额", dateMs: Date.now() }], hasMore: false }));
  const live = await data.query(ACTOR, "sms", {});
  assert.equal(live.ok, true);
  assert.equal(live.persisted, false);
  assert.equal(live.source, "phone");
  assert.ok(live.storageWarning);
  h.setOnline(false);
  const cached = await data.query(ACTOR, "sms", {});
  assert.equal(cached.source, "server_memory");
  const restarted = new PhoneDataService(h.bridge, new SourceStore({ dataPath: blocked, env: h.storeEnv }));
  assert.equal((await restarted.query(ACTOR, "sms", {})).ok, false);
});

test("retention expansion backfills; legacy results never claim complete history", async (t) => {
  const h = harness(t);
  await h.data.refresh(ACTOR, "sms");
  const initialSince = Number(h.calls.at(-1)?.params.sinceMs);
  await h.data.refresh(ACTOR, "sms");
  assert.ok(Number(h.calls.at(-1)?.params.sinceMs) > initialSince);
  h.storeEnv.SENSOR_SOURCE_RETENTION_DAYS = "60";
  await h.data.refresh(ACTOR, "sms");
  assert.ok(Number(h.calls.at(-1)?.params.sinceMs) < initialSince - 20 * 86_400_000);
  h.setImpl(async () => ({ ok: true, messages: [] }));
  assert.equal((await h.data.query(ACTOR, "sms", {})).complete, false);
});

test("durable query survives hot-window eviction and obeys actor/time/retention filters", (t) => {
  const h = harness(t);
  const at = Date.now();
  const sms = normalizePhoneRecord("sms", ACTOR, { address: "10086", body: "可检索的消息", dateMs: at - 1000 })!;
  h.store.feed(sms);
  for (let i = 0; i < 2100; i++) h.store.feed({ stream: "presence", actorId: "other", at, fingerprint: `flood:${i}`, salience: "low" });
  assert.equal(h.store.byStream("sms", { actorId: ACTOR }).length, 0);
  assert.equal(h.store.queryStream("sms", { actorId: ACTOR, query: "可检索" }).length, 1);
  assert.equal(h.store.queryStream("sms", { actorId: "other" }).length, 0);
  assert.equal(h.store.queryStream("sms", { actorId: ACTOR, until: at - 2000 }).length, 0);
  const expired = normalizePhoneRecord("sms", ACTOR, { address: "10086", body: "超期", dateMs: at - 31 * 86_400_000 })!;
  h.store.feed(expired);
  assert.equal(h.store.queryStream("sms", { actorId: ACTOR, query: "超期" }).length, 0);
});

test("invalid read inputs fail before contacting the phone", async (t) => {
  const h = harness(t);
  for (const params of [{ limit: -1 }, { limit: 201 }, { since: "bad" }, { since: "2026-12-02", until: "2026-12-01" }]) {
    assert.equal((await h.data.query(ACTOR, "sms", params)).ok, false);
  }
  assert.equal(h.calls.length, 0);
});

test("all declared phone actions have registered executors and consistent effective names", (t) => {
  const h = harness(t);
  const spec = COMPOSITE_SPECS.find((s) => s.name === "phone")!;
  for (const [action, branch] of Object.entries(spec.actions)) {
    assert.ok(h.registry.list().includes(branch.tool), `missing executor: ${action} -> ${branch.tool}`);
    assert.equal(resolveEffectiveToolName("phone", { action }), branch.tool);
  }
});

test("all phone bridge actions route with original parameters and preserve failures", async (t) => {
  const h = harness(t);
  h.setImpl(async (action) => ({ ok: action !== "locate", error: action === "locate" ? "location_permission_denied" : undefined }));
  for (const action of ["battery", "notifications", "ring", "camera_capture", "screen_record", "locate", "dial"]) {
    const result = await h.registry.execute("phone", { action, number: "13800138000", camera: "front", limit: 7 }, { ...ctx, phoneBridgeOnline: true });
    assert.equal(h.calls.at(-1)?.action, action);
    assert.equal(result.ok, action !== "locate");
    if (action === "camera_capture") assert.equal(h.calls.at(-1)?.params.camera, "front");
    if (action === "notifications") assert.equal(h.calls.at(-1)?.params.limit, 7);
  }
});

test("alarm compound lifecycle uses real persistent service and syncs each mutation", async (t) => {
  const h = harness(t);
  const exec = async (action: string, params: Record<string, unknown> = {}) => h.registry.execute("phone", { action, ...params }, ctx);
  const fireAt = new Date(Date.now() + 3_600_000).toISOString();
  const created = await exec("alarm_create", { label: "起床", fireAt });
  assert.equal(created.ok, true);
  const id = (created.result.alarm as { id: string }).id;
  assert.equal(h.alarms.getAlarm(id)?.actorId, ACTOR);
  assert.equal(created.result.deviceSync, "requested");
  const duplicate = await exec("alarm_create", { label: "起床", fireAt });
  assert.equal(duplicate.result.duplicate, true);
  assert.equal((await exec("alarm_list")).result.count, 1);
  assert.equal((await exec("alarm_update", { alarmId: id, label: "工作日叫醒", repeatRule: "RRULE:FREQ=DAILY" })).ok, true);
  assert.equal(h.alarms.getAlarm(id)?.label, "工作日叫醒");
  assert.equal((await exec("alarm_snooze", { alarmId: id, minutes: 10 })).ok, true);
  assert.equal(h.alarms.getAlarm(id)?.snoozeCount, 1);
  assert.equal((await exec("alarm_dismiss", { alarmId: id })).ok, true);
  assert.equal(h.alarms.getAlarm(id)?.status, "active");
  assert.equal((await exec("alarm_cancel", { alarmId: id })).ok, true);
  assert.equal(h.alarms.getAlarm(id)?.status, "canceled");
  assert.equal((await exec("alarm_list")).result.count, 0);
  assert.ok(h.sent.filter((frame) => frame.type === "alarm.sync").length >= 5);
  const restored = new AlarmClockService({ dataDir: join(h.dir, "alarms"), wsRegistry: {} as never, env: {}, log: { info: () => {}, warn: () => {} } });
  assert.equal(restored.getAlarm(id)?.status, "canceled");
});

test("alarm actions reject foreign ownership and invalid input without side effects", async (t) => {
  const h = harness(t);
  const { alarm } = h.alarms.createAlarm({ actorId: "another-owner", label: "private", fireAt: new Date(Date.now() + 60_000).toISOString() });
  const before = h.sent.length;
  for (const action of ["alarm_update", "alarm_cancel", "alarm_snooze", "alarm_dismiss"]) {
    const result = await h.registry.execute("phone", { action, alarmId: alarm.id, label: "changed" }, ctx);
    assert.equal(result.ok, false);
    assert.equal(result.result.error, "alarm_not_found");
  }
  for (const input of [
    { action: "alarm_create", label: "bad date", fireAt: "bad" },
    { action: "alarm_create", label: "no timezone", fireAt: "2030-01-01T08:00:00" },
    { action: "alarm_create", label: "bad repeat", fireAt: new Date().toISOString(), repeatRule: "RRULE:FREQ=HOURLY" },
    { action: "alarm_snooze", alarmId: alarm.id, minutes: 0 },
    { action: "alarm_update", alarmId: alarm.id, wakeMode: { level: "unknown" } },
    { action: "not_an_action" },
  ]) assert.equal((await h.registry.execute("phone", input, ctx)).ok, false);
  assert.equal(h.sent.length, before);
});

test("bridge emits permission updates and reconnects, but not duplicate registrations", () => {
  const synced: boolean[] = [];
  const bridge = new PhoneBridgeCoordinator({ onSync: (_actor, state) => synced.push(state.phoneBridgeOnline) });
  const socket = { send: (_wire: string) => {} };
  bridge.bindExecutor(ACTOR, socket, { smsReadGranted: false });
  bridge.bindExecutor(ACTOR, socket, { smsReadGranted: false });
  bridge.bindExecutor(ACTOR, socket, { smsReadGranted: true });
  bridge.bindExecutor(ACTOR, { send: (_wire: string) => {} }, { smsReadGranted: true });
  assert.deepEqual(synced, [true, true, true]);
});
