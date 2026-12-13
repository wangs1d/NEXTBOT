import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * flyai 的启动方式与空输出重试（2026-12-13）。
 *
 * Windows 上 npm 全局入口是 flyai.cmd。经 cmd.exe 调它时，CLI 退出必崩（libuv
 * 断言），cmd.exe 这一档会把已经写完的 stdout 弄丢——本机实测 14 次里 5 次空
 * 输出，表现为零星的「实时票价查询失败」。两层修复：
 *   1. shim 旁找得到包里的 bundle 时，用当前 node 直接跑它（实测 14/14 拿得到结果）；
 *   2. 并发下退出崩溃仍可能把 stdout 截成空（6 路并发 24 次里 3 次）→ 空输出重试。
 * CLI 用桩替代（按次数控空输出），全程不出网。
 */

process.env.NEXTBOT_DATA_DIR = path.join(os.tmpdir(), "flyai-launch-command-data");

const { createDefaultFlyAiRunner, resolveFlyAiCommand } = await import(
  "../src/services/booking/quote/flyai-quote-source.js"
);

const IS_WIN = process.platform === "win32";
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flyai-launch-command-"));
const shim = path.join(tmpDir, IS_WIN ? "flyai.cmd" : "flyai");
const bundle = path.join(tmpDir, "node_modules", "@fly-ai", "flyai-cli", "dist", "flyai-bundle.cjs");
const counter = path.join(tmpDir, "calls.txt");

// 桩 CLI：前 N 次调用没有 stdout（模拟退出崩溃截断 stdout / 风控拦截），之后回一份合法信封；
// 空输出的那几次往 stderr 写 FLYAI_STUB_STDERR（不设就是纯退出崩溃：只有断言、没有别的报错）。
// FLYAI_STUB_SLEEP_MS 让每次调用慢一点、FLYAI_STUB_LOG 记起止时刻（并发上限用例用）。
const STUB_BUNDLE = `
const fs = require("fs");
const pid = process.pid;
const log = process.env.FLYAI_STUB_LOG
  ? (line) => fs.appendFileSync(process.env.FLYAI_STUB_LOG, Date.now() + " " + line + "\\n")
  : () => {};
const finish = () => {
  // 计数用追加写：并发时「读-改-写」同一个文件会丢计数
  fs.appendFileSync(process.env.FLYAI_STUB_COUNT, "x\\n");
  const n = fs.readFileSync(process.env.FLYAI_STUB_COUNT, "utf8").split("\\n").filter(Boolean).length;
  if (n <= Number(process.env.FLYAI_STUB_EMPTY_TIMES || "0")) {
    process.stderr.write("Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\\\\win\\\\async.c, line 94\\n");
    if (process.env.FLYAI_STUB_STDERR) process.stderr.write(process.env.FLYAI_STUB_STDERR + "\\n");
  } else {
    process.stdout.write(JSON.stringify({ status: 0, data: { itemList: [{ name: "鼓浪屿" }] } }));
  }
  log("end " + pid);
};
log("start " + pid);
const sleep = Number(process.env.FLYAI_STUB_SLEEP_MS || "0");
if (sleep) setTimeout(finish, sleep); else finish();
`;
fs.mkdirSync(path.dirname(bundle), { recursive: true });
fs.writeFileSync(bundle, STUB_BUNDLE);
if (IS_WIN) fs.writeFileSync(shim, "@echo off\r\n");
else {
  fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${bundle}" "$@"\n`, { mode: 0o755 });
}
fs.writeFileSync(counter, "0");
// .env.local（override:true）在 import 时会盖掉 FLYAI_BIN：加载完再指向桩
process.env.FLYAI_BIN = shim;
process.env.FLYAI_STUB_COUNT = counter;

const calls = () =>
  fs.readFileSync(counter, "utf8").split(/\r?\n/).filter((line) => line.trim()).length;
const reset = (emptyTimes: number) => {
  fs.writeFileSync(counter, "0");
  process.env.FLYAI_STUB_EMPTY_TIMES = String(emptyTimes);
};

test("Windows：npm shim 旁有 bundle → 用当前 node 直接跑 bundle", { skip: !IS_WIN }, () => {
  const launch = resolveFlyAiCommand(shim);
  assert.equal(launch.cmd, process.execPath);
  assert.deepEqual(launch.preArgs, [bundle]);
});

test("Windows：shim 旁找不到 bundle（别的包管理器布局）→ 按原路径调", { skip: !IS_WIN }, () => {
  const other = path.join(tmpDir, "elsewhere", "flyai.cmd");
  fs.mkdirSync(path.dirname(other), { recursive: true });
  fs.writeFileSync(other, "@echo off\r\n");

  assert.deepEqual(resolveFlyAiCommand(other), { cmd: other, preArgs: [] });
});

test("不是 shim（可执行文件 / node 脚本）→ 原样返回", () => {
  const bin = path.join(tmpDir, "flyai-bin");
  fs.writeFileSync(bin, "#!/bin/sh\n");
  assert.deepEqual(resolveFlyAiCommand(bin), { cmd: bin, preArgs: [] });
});

test("空输出会重试：前两次空、第三次有结果 → 调用方拿到完整信封", async () => {
  reset(2);
  const run = createDefaultFlyAiRunner();
  const res = await run(["search-poi", "--city-name", "厦门"]);
  assert.equal(res.ok, true);
  assert.equal(JSON.parse(res.stdout).data.itemList[0].name, "鼓浪屿");
  assert.equal(calls(), 3, "首次 + 两次重试");
});

test("一直是空输出：重试有上限，不无限打；空结果不冒充成功", async () => {
  reset(99);
  const run = createDefaultFlyAiRunner();
  const res = await run(["search-poi", "--city-name", "厦门"]);
  assert.equal(res.stdout, "", "拿不到就是空，由上层标「查询失败」");
  assert.equal(calls(), 3, "首次 + 2 次重试后放弃");
});

test("有输出就不重试（只有空输出才算退出崩溃）", async () => {
  reset(0);
  const run = createDefaultFlyAiRunner();
  await run(["search-flight", "--origin", "甲城", "--destination", "乙城"]);
  assert.equal(calls(), 1);
});

test("空输出但带着别的报错（网络/鉴权）：确定性失败不重试，报错原样带回", async () => {
  reset(99);
  process.env.FLYAI_STUB_STDERR = "MCP HTTP 500: upstream unavailable";
  const run = createDefaultFlyAiRunner();
  const res = await run(["search-poi", "--city-name", "厦门"]);
  assert.equal(res.ok, false);
  assert.ok(res.stderr.includes("upstream unavailable"), `报错要带回给上层，实际：${res.stderr}`);
  assert.ok(!res.stderr.includes("Assertion failed"), "退出断言不算信息，不混进报错");
  assert.equal(calls(), 1, "重试只会白打");
  delete process.env.FLYAI_STUB_STDERR;
});

test("同时在跑的 CLI 进程有上限：超出的排队，结果照常拿得到", async () => {
  reset(0);
  const overlapLog = path.join(tmpDir, "overlap.log");
  fs.writeFileSync(overlapLog, "");
  process.env.FLYAI_STUB_LOG = overlapLog;
  process.env.FLYAI_STUB_SLEEP_MS = "300";
  process.env.FLYAI_MAX_CONCURRENCY = "2";
  const run = createDefaultFlyAiRunner();

  const results = await Promise.all(
    Array.from({ length: 6 }, (_, i) =>
      run(["search-poi", "--city-name", "厦门", "--keyword", `景点${i}`]),
    ),
  );
  assert.ok(results.every((r) => r.ok && JSON.parse(r.stdout).status === 0), "排队的调用不能丢");
  assert.equal(calls(), 6);

  // 用桩记下的起止时刻数同时在跑的进程峰值
  const events = fs
    .readFileSync(overlapLog, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [at, kind] = line.split(" ");
      return { at: Number(at), delta: kind === "start" ? 1 : -1 };
    })
    .sort((a, b) => a.at - b.at || b.delta - a.at);
  let running = 0;
  let peak = 0;
  for (const e of events) {
    running += e.delta;
    peak = Math.max(peak, running);
  }
  assert.equal(peak, 2, `同时最多只该跑 2 个 CLI 进程，实际峰值 ${peak}`);
  delete process.env.FLYAI_STUB_LOG;
  delete process.env.FLYAI_STUB_SLEEP_MS;
  delete process.env.FLYAI_MAX_CONCURRENCY;
});

// 放最后：这条会触发熔断，同一进程里后面的用例都会被挡住。
test("飞猪风控（HTTP 403）：不重试，并熔断一段时间不再起 CLI", async () => {
  reset(99);
  process.env.FLYAI_STUB_STDERR =
    "MCP HTTP 403: \\nBody: {\"error\":{\"code\":-32603,\"message\":\"Abnormal access behavior detected by risk control\"}}";
  const run = createDefaultFlyAiRunner();

  const first = await run(["search-poi", "--city-name", "厦门"]);
  assert.equal(first.ok, false);
  assert.ok(first.stderr.includes("403"), `风控报错要带回，实际：${first.stderr}`);
  assert.equal(calls(), 1, "被风控时重试只会继续撞 403、还可能延长拦截");

  const second = await run(["search-hotel", "--dest-name", "厦门"]);
  assert.equal(second.ok, false);
  assert.ok(second.stderr.includes("风控限制"), `熔断期间要说明原因，实际：${second.stderr}`);
  assert.equal(calls(), 1, "熔断期间不再起 CLI 进程");
});

test.after(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* 临时目录清理尽力而为 */
  }
});
