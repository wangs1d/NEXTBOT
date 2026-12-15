/**
 * 诊断：模拟生产装配链（setCapabilityModuleDeps 注入）后，
 * travel / travel.navigate 是否真的进入 getBuiltinAgentChatTools 与统一常驻面。
 */
import {
  setCapabilityModuleDeps,
  getBuiltinAgentChatTools,
} from "../server/src/external-model/openai-compatible-tool-loop.js";
import { buildResidentTools, RESIDENT_TOOL_NAMES } from "../server/src/external-model/tool-exposure-sets.js";

async function main() {
  const stub = {} as never;
  // 只关心 schema 合并；handler 注册不在本诊断范围（register 为惰性）。
  setCapabilityModuleDeps({
    financeDeepService: stub,
    subscriptionAuditService: stub,
    billManagementService: stub,
    codeSandboxService: stub,
    shoppingOrderService: stub,
    shoppingCompareService: stub,
    agentBrowserService: stub,
    sharedBrowserCoordinator: stub,
    bookingService: stub,
    pictureKits: stub,
    mcpClientService: stub,
  } as never);

  const builtin = getBuiltinAgentChatTools();
  const names = builtin.map((t) => (t.type === "function" ? t.function?.name ?? "" : ""));
  console.log("builtin corpus:", builtin.length);
  console.log("has travel:", names.includes("travel"), "| has travel.navigate:", names.includes("travel.navigate"));
  const travelTool = builtin.find((t) => t.type === "function" && t.function?.name === "travel");
  const navTool = builtin.find((t) => t.type === "function" && t.function?.name === "travel.navigate");
  if (travelTool?.type === "function") {
    const props = (travelTool.function.parameters as { properties?: Record<string, unknown> })?.properties ?? {};
    console.log("travel params:", Object.keys(props).join(","));
    console.log("travel actions:", JSON.stringify((props.action as { enum?: string[] })?.enum));
  }
  if (navTool?.type === "function") {
    console.log("travel.navigate desc len:", (navTool.function.description ?? "").length);
  }

  const resident = buildResidentTools(builtin);
  const rNames = resident.map((t) => (t.type === "function" ? t.function?.name ?? "" : ""));
  console.log("resident count:", resident.length);
  console.log("resident names:", rNames.join(","));
  console.log("resident has travel:", rNames.includes("travel"), "| travel.navigate:", rNames.includes("travel.navigate"));

  const declared = new Set(RESIDENT_TOOL_NAMES);
  const missing = [...declared].filter((n) => !rNames.includes(n));
  console.log("declared but unresolved:", missing.join(",") || "(none)");

  const totalChars = JSON.stringify(resident).length;
  console.log("resident schema chars:", totalChars);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
