import assert from "node:assert/strict";
import test from "node:test";
import { ToolContextFactory } from "../src/agent/execution/tool-context-factory.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";

/**
 * 端型贯通（2026-12-13）：HandleUserMessageOptions.deviceClass → 编排层 access →
 * ToolContext。手机端不连云端浏览器，报价代查等能力靠 ctx.deviceClass 让位；
 * 这条链任何一环断掉，手机端就会重新开页推预览帧。
 */
function setup() {
  const registry = new ToolRegistry();
  const seen: Array<"desktop" | "mobile" | undefined> = [];
  registry.register("probe.device_class", async (_input, ctx) => {
    seen.push(ctx.deviceClass);
    return { ok: true };
  });
  const factory = new ToolContextFactory({ toolRegistry: registry, getBrainCenter: () => null });
  return { factory, seen };
}

test("ToolContextFactory：access.deviceClass 原样落到工具上下文", async () => {
  const { factory, seen } = setup();

  await factory.execute("probe.device_class", {}, {
    actorId: "a",
    sessionId: "s",
    source: "test",
    access: { deviceClass: "mobile" },
  });
  await factory.execute("probe.device_class", {}, {
    actorId: "a",
    sessionId: "s",
    source: "test",
    access: { deviceClass: "desktop" },
  });

  assert.deepEqual(seen, ["mobile", "desktop"]);
});

test("ToolContextFactory：未带端型（自主任务/后台工具/旧客户端）保持 undefined，不误判成手机端", async () => {
  const { factory, seen } = setup();
  const base = { actorId: "a", sessionId: "s", source: "test" } as const;

  await factory.execute("probe.device_class", {}, { ...base });
  await factory.execute("probe.device_class", {}, { ...base, access: {} });

  assert.deepEqual(seen, [undefined, undefined]);
});
