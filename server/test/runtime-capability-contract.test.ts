import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMPOSITE_CAPABILITIES, COMPOSITE_CHAT_TOOLS, getCompositeCapability, registerCompositeTools, resolveCompositeCall, resolveCompositeActionDetailed } from "../src/external-model/composite-chat-tools.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import { classifyToolRisk } from "../src/services/tool-risk.js";
import { classifyToolSensitivity } from "../src/security/sensitive-action.js";
import { ToolCallGuard } from "../src/services/tool-call-guard.js";
import { ToolContextFactory } from "../src/agent/execution/tool-context-factory.js";
import { projectToolExposure } from "../src/tools/exposure/tool-exposure-policy.js";
import { toolExecutionMetrics } from "../src/tools/execution-metrics.js";
import { validateCapabilityInput } from "../src/tools/capability-contract.js";
import { checkChatToolDriftAtStartup, reportChatToolDrift, warnOnChatToolDrift } from "../src/tools/chat-tool-drift.js";
import { getRegisteredToolSearchText } from "../src/tools/tool-search/search-text-registry.js";
import { getRegisteredDisplayParameters } from "../src/tools/tool-search/schema-display-registry.js";
import { buildDeferredCatalog } from "../src/tools/tool-search/catalog.js";
import { AGENT_BROWSER_CHAT_TOOLS } from "../src/tools/capability-modules/agent-browser/chat-tools.js";
import { AGENT_BROWSER_ACTIONS, createAgentBrowserHandler } from "../src/tools/capability-modules/agent-browser/handlers.js";

const context = { sessionId: "runtime-contract", actorId: "runtime-contract", agentAccessMode: "full" as const };

test("every central composite action declares risk, approval, sensitivity and valid required fields", () => {
  assert.ok(COMPOSITE_CAPABILITIES.length > 60);
  const registeredToolNames = [...new Set(COMPOSITE_CAPABILITIES.flatMap((capability) => [capability.exposedTool, capability.effectiveTool]))];
  assert.deepEqual(reportChatToolDrift({ schemas: COMPOSITE_CHAT_TOOLS, registeredToolNames }), {
    schemaOnly: [], executorOnly: [], actionDrift: [],
  }, "all central exposed schemas must match their manifests and executor routes");
  for (const capability of COMPOSITE_CAPABILITIES) {
    assert.ok(["read_only", "write", "money", "irreversible"].includes(capability.risk));
    assert.ok(["none", "required", "two_phase", "tool_enforced"].includes(capability.approval));
    if (["money", "irreversible"].includes(capability.risk)) assert.equal(capability.idempotency, "required");
    const properties = capability.inputSchema.properties as Record<string, unknown>;
    for (const field of capability.inputSchema.required as string[]) assert.ok(Object.hasOwn(properties, field), `${capability.exposedTool}.${capability.action}: ${field}`);
    assert.equal(classifyToolRisk(capability.exposedTool, { action: capability.action }), capability.risk);
    assert.equal(classifyToolSensitivity(capability.exposedTool, { action: capability.action }), capability.sensitivity);
  }
});

test("missing, non-string, unknown and tied actions fail closed; only unique read candidates are inferred", () => {
  for (const input of [{ action: false }, { action: "" }, { action: "toString" }]) {
    assert.equal(resolveCompositeCall("ride_hailing", input)?.ok, false);
  }
  assert.equal(resolveCompositeCall("voice", { action: "message" }), null, "voice 复合入口已删除");
  assert.equal(resolveCompositeActionDetailed("web_fetch", { url: "https://example.test", question: "what", goal: "where" }).status, "ambiguous");
  const weather = resolveCompositeCall("web_search", { city: "北京" });
  assert.equal(weather?.ok, true);
  if (weather?.ok) assert.equal(weather.capability.effectiveTool, "weather.get_local");
  assert.equal(resolveCompositeCall("ride_hailing", { action: "book" })?.ok, false);
  assert.equal(resolveCompositeCall("ride_hailing", { action: "book", optionId: "eco" })?.ok, true);
});

test("payment read and write classifications agree through exposed and direct names", () => {
  for (const action of ["status", "receipt", "pay", "confirm", "refund"]) {
    const capability = getCompositeCapability("payment", { action })!;
    assert.ok(capability);
    assert.equal(classifyToolRisk(capability.effectiveTool), capability.risk, action);
    assert.equal(classifyToolRisk("payment", { action }), capability.risk, action);
  }
});

test("every declared action resolves to its executor; shared targets require an explicit sub-action", () => {
  const sample = (schema: Record<string, unknown>): unknown => {
    if (Array.isArray(schema.enum)) return schema.enum[0];
    const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
    if (type === "number" || type === "integer") return Math.max(1, Number(schema.minimum ?? 0));
    if (type === "boolean") return true;
    if (type === "array") return [];
    if (type === "object") return {};
    return "contract-test";
  };
  for (const capability of COMPOSITE_CAPABILITIES) {
    const properties = capability.inputSchema.properties as Record<string, Record<string, unknown>>;
    const input: Record<string, unknown> = { action: capability.action };
    for (const field of capability.inputSchema.required as string[]) input[field] = sample(properties[field]);
    const resolved = resolveCompositeCall(capability.exposedTool, input);
    assert.equal(resolved?.ok, true, `${capability.exposedTool}.${capability.action}: ${JSON.stringify(resolved)}`);
    if (resolved?.ok) assert.equal(resolved.capability.effectiveTool, capability.effectiveTool);
  }
  assert.equal(resolveCompositeCall("finance", { action: "finance.bills.auto_fetch" })?.ok, false);
  const on = resolveCompositeCall("finance", { action: "auto_fetch_on" });
  assert.equal(on?.ok && on.input.action, "on");
});

test("composite delegation emits one success event, not a duplicate wrapper event", async () => {
  const registry = new ToolRegistry();
  const notified: string[] = [];
  registry.register("payment.list_methods", async () => ({ methods: [] }));
  registry.setToolExecutedNotifier((event) => notified.push(event.tool));
  registerCompositeTools(registry);
  assert.equal((await registry.execute("payment", { action: "methods" }, context)).ok, true);
  assert.deepEqual(notified, ["payment.list_methods"]);
});

test("schema subset checks nested required, array elements and numeric bounds", () => {
  const errors = validateCapabilityInput({ items: [{ amount: -1 }, {}] }, { type: "object", properties: {
    items: { type: "array", items: { type: "object", required: ["amount"], properties: { amount: { type: "number", minimum: 0 } } } },
  } });
  assert.equal(errors.length, 2);
});

test("business failures and thrown handlers are failures, not successful execution events", async () => {
  const registry = new ToolRegistry();
  let notifications = 0;
  registry.setToolExecutedNotifier(() => { notifications++; });
  registry.register("test.business_failure", async () => ({ ok: false, error: "declined" }));
  registry.register("test.throw_failure", async () => { throw new Error("offline"); });
  assert.equal((await registry.execute("test.business_failure", {}, context)).ok, false);
  assert.equal((await registry.execute("test.throw_failure", {}, context)).ok, false);
  assert.equal(notifications, 0);
  assert.equal(toolExecutionMetrics("test.business_failure")?.failures, 1);
  assert.equal(toolExecutionMetrics("test.throw_failure")?.failures, 1);
});

test("availability fails closed and the shared exposure projection prunes unavailable composite actions", async () => {
  const registry = new ToolRegistry();
  registry.register("test.unavailable", async () => ({ ok: true }), { checkFn: () => { throw new Error("unconfigured"); } });
  assert.equal((await registry.checkCallable("test.unavailable", context)).ok, false);
  assert.equal((await registry.execute("test.unavailable", {}, context)).ok, false);
  assert.equal((await registry.checkCallable("missing", context)).ok, false);
  const payment = COMPOSITE_CHAT_TOOLS.find((tool) => tool.type === "function" && tool.function.name === "payment")!;
  const projected = await projectToolExposure([payment], async (name) => ["payment", "payment.list_methods"].includes(name));
  assert.equal(projected.length, 1);
  const params = projected[0].type === "function" ? projected[0].function.parameters as { properties: { action: { enum: string[] } } } : undefined;
  assert.deepEqual(params?.properties.action.enum, ["methods"]);
  assert.equal((await projectToolExposure([payment], async () => false)).length, 0);
});

test("partial exposure preserves branch semantics and never reopens an upstream-pruned action", async () => {
  const original = COMPOSITE_CHAT_TOOLS.find((tool) => tool.type === "function" && tool.function.name === "web_search")!;
  assert.equal(original.type, "function");
  if (original.type !== "function") return;
  const narrowed = structuredClone(original);
  narrowed.function.parameters = { ...narrowed.function.parameters, properties: { action: { type: "string", enum: ["weather"] } } };
  const projected = await projectToolExposure([narrowed], async () => true);
  assert.equal(projected.length, 1);
  if (projected[0].type !== "function") return assert.fail("function expected");
  const params = projected[0].function.parameters as { properties: { action: { enum: string[] } } };
  assert.deepEqual(params.properties.action.enum, ["weather"]);
  const description = projected[0].function.description ?? "";
  // 2026-12-01 瘦身后：裁剪分支只影响「动作清单」，展示面用 `action=说明` 形式，
  // 不再带触发语/原工具溯源（那些在检索旁路里，与可见面裁剪无关）。
  assert.ok(description.includes("weather="), `裁剪后应保留可用分支（实际 ${description.slice(0, 120)}）`);
  assert.ok(!description.includes("deep="), "被上游裁掉的分支不得出现在动作清单里");
  assert.ok(!description.includes("search.deep"));
  const searchText = getRegisteredToolSearchText(projected[0]) ?? "";
  assert.ok(searchText.includes("weather.get_local"));
  assert.ok(searchText.includes("触发语"));
  assert.ok(!searchText.includes("deep（"));
  const catalog = buildDeferredCatalog(projected);
  assert.ok(catalog.entries[0].searchText.includes("weather.get_local"));
  assert.ok(JSON.stringify(original.function.parameters).includes("images_batch"), "projection must not mutate the source descriptor");
});

test("availability projection preserves full retrieval metadata and restricts display parameters on partial projection", async () => {
  const original = COMPOSITE_CHAT_TOOLS.find((tool) => tool.type === "function" && tool.function.name === "web_search")!;
  const full = await projectToolExposure([original], async () => true);
  assert.equal(full[0], original);
  assert.ok(getRegisteredToolSearchText(full[0])?.includes("weather.get_local"));
  const partial = await projectToolExposure([original], async (name) => ["web_search", "weather.get_local"].includes(name));
  const display = getRegisteredDisplayParameters(partial[0]) as { properties: { action: { enum: string[] } } };
  assert.deepEqual(display.properties.action.enum, ["weather"]);
  assert.ok(!getRegisteredToolSearchText(partial[0])?.includes("deep（"));
});

test("action-level drift catches a missing target and strict mode refuses startup", (t) => {
  const payment = COMPOSITE_CHAT_TOOLS.find((tool) => tool.type === "function" && tool.function.name === "payment")!;
  const opts = { schemas: [payment], registeredToolNames: ["payment", ...new Set(COMPOSITE_CAPABILITIES.map((capability) => capability.effectiveTool))] };
  assert.deepEqual(reportChatToolDrift(opts).actionDrift, []);
  opts.registeredToolNames = opts.registeredToolNames.filter((name) => name !== "payment.refund");
  assert.deepEqual(reportChatToolDrift(opts).actionDrift, ["payment.refund: missing executor payment.refund"]);
  const strictBefore = process.env.TOOL_CONTRACT_STRICT;
  t.mock.method(console, "error", () => {});
  try {
    process.env.TOOL_CONTRACT_STRICT = "1";
    assert.throws(() => warnOnChatToolDrift(opts), /refusing startup/);
    assert.throws(() => checkChatToolDriftAtStartup(opts), /refusing startup/, "bootstrap entry must not swallow strict failures");
  } finally {
    if (strictBefore === undefined) delete process.env.TOOL_CONTRACT_STRICT;
    else process.env.TOOL_CONTRACT_STRICT = strictBefore;
  }
});

test("startup drift checks actual action enums and exposed required fields, not just manifest targets", () => {
  const original = COMPOSITE_CHAT_TOOLS.find((tool) => tool.type === "function" && tool.function.name === "payment")!;
  const schema = structuredClone(original);
  if (schema.type !== "function") return assert.fail("function expected");
  const opts = { schemas: [schema], registeredToolNames: ["payment", ...new Set(COMPOSITE_CAPABILITIES.map((capability) => capability.effectiveTool))] };
  const params = schema.function.parameters as { properties: Record<string, unknown> & { action: { type: string; enum: string[] } }; required: string[] };
  params.properties.action.enum = params.properties.action.enum.filter((action) => action !== "refund");
  params.properties.action.enum.push("ghost", "toString", "ghost");
  delete params.properties.intentId;
  params.required = [];
  const drift = reportChatToolDrift(opts).actionDrift;
  assert.ok(drift.includes("payment.refund: missing schema action"));
  assert.ok(drift.includes("payment.ghost: unknown schema action"));
  assert.ok(drift.includes("payment.toString: unknown schema action"));
  assert.ok(drift.includes("payment: duplicate schema actions"));
  assert.ok(drift.includes("payment: schema must require action"));
  assert.ok(drift.includes("payment.refund: required field not in exposed schema: intentId"));
  params.properties.action.type = "number";
  assert.ok(reportChatToolDrift(opts).actionDrift.includes("payment: schema action must declare a string enum"));
  assert.ok(original.type === "function" && JSON.stringify(original.function.parameters).includes('"refund"'), "audit fixture must not mutate source schema");
});

test("inflight receipts cannot bypass a follower's brain safety or wrapper availability", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nextbot-runtime-follower-"));
  try {
    let finish!: () => void, entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    let blocked = false;
    const registry = new ToolRegistry();
    registry.register("payment.refund", async () => { entered(); await gate; return { ok: true }; });
    registerCompositeTools(registry);
    registry.register("payment", async () => assert.fail("wrapper must not execute"), { checkFn: () => false });
    const factory = new ToolContextFactory({ toolRegistry: registry, toolCallGuard: new ToolCallGuard({ dirPath: dir }),
      getBrainCenter: () => ({ checkSafety: () => ({ allowed: !blocked, reason: "revoked", severity: "high" }), getBodyGateway: () => undefined }) as never });
    const base = { ...context, source: "test" };
    const args = { intentId: "i2", reason: "test" };
    const owner = factory.execute("payment.refund", args, base);
    await started;
    assert.equal((await factory.execute("payment", { action: "refund", ...args }, base)).ok, false);
    blocked = true;
    assert.equal((await factory.execute("payment.refund", args, base)).result.blockedBy, "brain_center");
    finish();
    assert.equal((await owner).ok, true);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("composite/direct sensitive calls share inflight execution and persisted replay; revocation blocks replay", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nextbot-runtime-guard-"));
  try {
    let calls = 0;
    let available = true;
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    const registry = new ToolRegistry();
    registry.register("payment.refund", async () => { calls++; await gate; return { ok: true, receipt: "test" }; }, { checkFn: () => available });
    registerCompositeTools(registry);
    const guard = new ToolCallGuard({ dirPath: dir });
    const factory = new ToolContextFactory({ toolRegistry: registry, toolCallGuard: guard, getBrainCenter: () => null });
    const base = { ...context, source: "test" };
    const first = factory.execute("payment", { action: "refund", intentId: "i1", reason: "test" }, base);
    const controller = new AbortController();
    const follower = factory.execute(" PAYMENT.REFUND ", { intentId: "i1", reason: "test" }, base, controller.signal);
    controller.abort(new Error("follower cancelled"));
    await assert.rejects(follower, /follower cancelled/);
    finish();
    assert.equal((await first).ok, true);
    assert.equal(calls, 1);
    assert.ok(guard.checkReplay(context.actorId, "payment.refund", { intentId: "i1", reason: "test" }));
    assert.ok(guard.checkReplay(context.actorId, "payment_refund", { intentId: "i1", reason: "test" }));
    assert.ok(guard.checkReplay(context.actorId, " PAYMENT.REFUND ", { intentId: "i1", reason: "test" }));
    available = false;
    assert.equal((await factory.execute("payment.refund", { intentId: "i1", reason: "test" }, base)).ok, false);
    assert.equal(calls, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("browser enum and dispatcher share a manifest; invalid actions and missing sessions never reach the service", async () => {
  const parameters = AGENT_BROWSER_CHAT_TOOLS[0].type === "function" ? AGENT_BROWSER_CHAT_TOOLS[0].function.parameters as { properties: { action: { enum: string[] } } } : undefined;
  assert.deepEqual(parameters?.properties.action.enum, AGENT_BROWSER_ACTIONS);
  let calls = 0;
  const service = new Proxy({}, { get: () => async () => { calls++; return { ok: true }; } });
  const handler = createAgentBrowserHandler(service as never);
  for (const input of [{ action: "toString" }, { action: "click" }, { action: "type", sessionId: "s" }, { action: "open" }]) {
    assert.equal((await handler(input, context)).ok, false);
  }
  assert.equal(calls, 0);
  assert.equal((await handler({ action: "open", url: "https://example.test" }, context)).ok, true);
  assert.equal(calls, 1);
});
