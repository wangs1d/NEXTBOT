import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const SRC_ROOT = fileURLToPath(new URL("../src", import.meta.url));

/**
 * 架构守卫：以后新增后台扫描 / 信息源 / 常驻循环，默认必须走 BackgroundRuntime。
 * 这里只豁免「非后台任务」的短生命周期定时器与浏览器内联脚本；新增豁免必须写明原因。
 */
const RAW_SET_INTERVAL_ALLOWLIST: Record<string, string> = {
  "services/background-scheduler.ts": "BackgroundRuntime 自身实现与迁移说明注释",
  "routes/http/accounts-web.ts": "HTML 页面内联倒计时脚本，非服务端后台任务",
  "routes/http/admin-console-page.ts": "管理后台 HTML 页面内联轮询脚本，非服务端后台任务",
  "routes/http/internal-manifest-events.ts": "SSE 单连接 keepalive ping，随连接关闭",
  "ws/connection.ts": "单个 WebSocket 连接心跳，随连接关闭",
  "ws/handlers/chat-user-message.ts": "单轮对话进度计时器，随请求结束清理",
};

const ALLOW_RAW_CLEAR_INTERVAL = new Set([
  "services/background-scheduler.ts",
  "routes/http/accounts-web.ts",
  "routes/http/admin-console-page.ts",
  "routes/http/internal-manifest-events.ts",
  "ws/connection.ts",
  "ws/handlers/chat-user-message.ts",
]);

function walkTs(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkTs(full, out);
    else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(full);
  }
  return out;
}

test("后台架构守卫：生产代码不得新增裸 setInterval，后台循环统一走 BackgroundRuntime", () => {
  const violations: string[] = [];
  const allowedHits: string[] = [];
  for (const file of walkTs(SRC_ROOT)) {
    const rel = relative(SRC_ROOT, file).split(sep).join("/");
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (!/\bsetInterval\s*\(/.test(line)) return;
      if (RAW_SET_INTERVAL_ALLOWLIST[rel]) {
        allowedHits.push(`${rel}:${idx + 1}`);
      } else {
        violations.push(`${rel}:${idx + 1}: ${line.trim()}`);
      }
    });
  }
  assert.deepEqual(
    violations,
    [],
    `发现未接入 BackgroundRuntime 的裸 setInterval：\n${violations.join("\n")}\n` +
      "请改用 backgroundRuntime.schedule({ name, owner, criticality, intervalMs, run })。",
  );
  // 防止 allowlist 腐烂：豁免文件确实存在且确实包含定时器；新豁免必须显式评审。
  const allowedFiles = new Set(allowedHits.map((x) => x.split(":")[0]));
  for (const file of Object.keys(RAW_SET_INTERVAL_ALLOWLIST)) {
    assert.ok(allowedFiles.has(file), `allowlist 中的 ${file} 已不再包含 setInterval，请从豁免表移除`);
  }
});

test("后台架构守卫：clearInterval 只允许出现在受豁免的短生命周期/页面脚本中", () => {
  const violations: string[] = [];
  for (const file of walkTs(SRC_ROOT)) {
    const rel = relative(SRC_ROOT, file).split(sep).join("/");
    if (ALLOW_RAW_CLEAR_INTERVAL.has(rel)) continue;
    const lines = readFileSync(file, "utf8").split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (/\bclearInterval\s*\(/.test(line)) violations.push(`${rel}:${idx + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(violations, [], `后台定时器请用 backgroundRuntime.schedule 返回的取消函数：\n${violations.join("\n")}`);
});

test("后台架构守卫：重要日子 Outbox 唯一创建、LLM 写入唯一消费者入口", () => {
  const files = walkTs(SRC_ROOT);
  const outboxCreators: string[] = [];
  const ingestCallers: string[] = [];
  const scheduleFiles = new Set<string>();
  let scheduleCalls = 0;

  for (const file of files) {
    const rel = relative(SRC_ROOT, file).split(sep).join("/");
    const text = readFileSync(file, "utf8");
    if (/\bnew DomainEventOutbox\s*\(/.test(text)) outboxCreators.push(rel);
    if (/\.ingestLLM\s*\(/.test(text)) ingestCallers.push(rel);
    const matches = text.match(/backgroundRuntime\.schedule\s*\(/g);
    if (matches) {
      scheduleCalls += matches.length;
      scheduleFiles.add(rel);
    }
  }

  assert.deepEqual(outboxCreators, ["bootstrap/create-app-services.ts"], "Outbox 只允许在启动装配处创建一个实例");
  assert.deepEqual(
    ingestCallers,
    ["services/important-date-event-consumer.ts"],
    "importantDateService.ingestLLM 只允许由 ImportantDateEventConsumer 消费事件调用，禁止业务侧直写",
  );
  assert.ok(scheduleCalls >= 45, `统一调度注册点不应回退，当前 ${scheduleCalls}`);
  assert.ok(scheduleFiles.size >= 35, `接入 BackgroundRuntime 的后台模块不应回退，当前 ${scheduleFiles.size}`);
});