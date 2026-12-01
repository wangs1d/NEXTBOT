import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const tests = [
  "runtime-capability-contract", "runtime-catalog-feedback", "runtime-lazy-loader", "runtime-mcp-pool",
  "composite-tool-invariants", "composite-action-routing", "composite-downstream", "composite-action-dispatch",
  "ride-hailing-safety", "domain-cards-pull", "tool-discover-promotion", "session-tool-order-stability",
  "exposure-guard", "capability-prompt-tool-name", "agent-browser-human-handoff", "agent-browser-page-state",
  "shared-browser-tools", "runtime-kernel",
  // 2026-12-01 工具面容量治理 + P1-2 调度器
  "tool-face-cap", "tool-action-risk-coverage", "runtime-lazy-loader-stamp", "tool-catalog-signature",
  "tool-adaptive-graph-cache", "tool-invoke-dispatch", "tool-schema-slim",
].map((name) => `server/test/${name}.test.ts`);
// Contract tests use local fixtures: never inherit a developer's live Redis or embedding provider.
const env = { ...process.env, AGENT_REDIS_URL: "", AGENT_TOOL_SEARCH_EMBEDDING: "off", AGENT_TOOL_SEARCH_ENABLED: "on", AGENT_NEURAL_EMBED_ENABLED: "off", AGENT_NEURAL_RERANK_ENABLED: "off", AGENT_NEURAL_INTENT_ENABLED: "off" };
for (const args of [
  ["node_modules/typescript/bin/tsc", "--noEmit", "--incremental", "false", "-p", "server/tsconfig.json"],
  ["--import", "tsx", "--test", ...tests],
]) {
  console.log(`[agent-runtime] node ${args.join(" ")}`);
  const result = spawnSync(process.execPath, args, { cwd, env, stdio: "inherit", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
