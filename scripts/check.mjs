import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("../", import.meta.url));
const tests = ["semaphore", "worker-pool", "readiness", "runtime-lifecycle", "turn-trace", "actor-quota", "resource-pool", "client-telemetry"].map(name => `server/test/${name}.test.ts`);
const commands = [
  // 架构红线优先：纯文本扫描，几百毫秒出结果，新债当场拦下再进编译/测试
  ["scripts/arch-guard.mjs"],
  ["scripts/verify-ws-event-parity.mjs"],
  ["scripts/fast-prebuild.mjs", "--force"],
  ["node_modules/typescript/bin/tsc", "--noEmit", "-p", "server/tsconfig.json", "--pretty", "false"],
  ["--import", "tsx", "--test", ...tests],
];
for (const args of commands) {
  console.log(`[check] node ${args.join(" ")}`);
  const result = spawnSync(process.execPath, args, { cwd, stdio: "inherit", windowsHide: true });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
