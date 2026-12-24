import { backgroundRuntime } from "./background-scheduler.js";
/**
 * 数字人服务（avatar-talk-service / uvicorn :8765）随后端进程常驻。
 *
 * 演进（2026-11-28）：
 * v1 钩子只挂 dev-all / start-with-gateway 两条链 → tsx 直跑绕过，数字人没被拉起；
 * v2 改为后端 spawn detached 的 `ensure-digital-human.mjs` CLI 守护者 → 实测
 *    CLI 进程在宿主（dev-all 后台任务 / 启动器）被清理时会被连带回收，
 *    uvicorn（python）反而稳定存活 —— node 中间层不可靠。
 * v3（本版）守护逻辑内嵌后端进程：后端活着 = 数字人有守护；后端退出时
 *    uvicorn detached 常驻不倒，下次后端启动重新收编（端口复用 + 巡检接管）。
 *
 * 服务目录解析（2026-11-28 桌面端）：
 * 开发态在仓库根；装机/桌面端在 runtime 根（安装器 staging 随包落地）。
 * 不能只按固定相对层级算：dist-bundle 的 index.js 会让 `../../..` 指到
 * 安装目录，数字人永远找不到 → 桌面端从来不起。这里按候选列表 + 逐级上溯。
 *
 * 语义：
 * - 单实例锁（logs/digital-human/supervisor.lock，与 ensure-digital-human.mjs
 *   共用同一把）：dev-all / start-with-gateway / 后端自身可能同时启动，
 *   引擎加载窗口期端口是空闲的，没有锁会各 spawn 一个实例抢显存 → 崩溃循环。
 * - 启动时端口占用 = 服务已在（引擎可能在加载）→ 只开巡检，不抢占；
 * - 端口空闲且拿到锁 → spawn detached 的 uvicorn（python，实测脱离一切宿主存活）；
 * - 巡检（15s）：uvicorn 死透（端口空闲）→ 指数退避重拉（3s → 30s 封顶）；
 *   引擎就绪后退避归零。引擎加载期间端口同样空闲，但那种情况下 child 存活，
 *   巡检的 child 判空会跳过，不会重复拉；
 * - 无 GPU Python 环境 → 静默跳过，绝不影响后端主流程。
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const asBool = (v: string | undefined) =>
  ["1", "true", "yes", "on"].includes((v ?? "").trim().toLowerCase());

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

/** avatar-talk-service 目录：开发态仓库根 / 打包态 runtime 根（安装器随包）。 */
function resolveServiceDir(): string | null {
  const candidates: string[] = [];
  const envDir = (process.env.NEXTBOT_DIGITAL_HUMAN_DIR ?? "").trim();
  if (envDir) candidates.push(path.resolve(envDir));
  // 开发态：server/src/services → 仓库根；server/dist-bundle 也会命中仓库根
  candidates.push(path.resolve(MODULE_DIR, "..", "..", "..", "avatar-talk-service"));
  // 打包态：<runtime>/dist/bundle → <runtime>/avatar-talk-service
  candidates.push(path.resolve(MODULE_DIR, "..", "..", "avatar-talk-service"));
  // 兜底：自模块目录逐级上溯（windows_dist\Release\runtime\dist\bundle → 仓库根）
  let dir = MODULE_DIR;
  for (let i = 0; i < 7; i += 1) {
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
    candidates.push(path.join(dir, "avatar-talk-service"));
  }
  candidates.push(path.join(process.cwd(), "avatar-talk-service"));
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(path.join(candidate, "main.py"))) return candidate;
    } catch {
      /* 路径不可达，跳过 */
    }
  }
  return null;
}

const SERVICE_DIR = resolveServiceDir();
// 日志跟服务目录同级：开发态 repo/logs，打包态 <runtime>/logs。
const LOG_DIR = SERVICE_DIR
  ? path.resolve(SERVICE_DIR, "..", "logs", "digital-human")
  : path.resolve(MODULE_DIR, "..", "..", "..", "logs", "digital-human");
const SUPERVISOR_LOCK = path.join(LOG_DIR, "supervisor.lock");
const PORT = Number(process.env.NEXTBOT_DIGITAL_HUMAN_PORT ?? 8765);

// uvicorn 启动窗口：进程起来了但引擎还在加载，端口尚未绑定。这段时间里
// 「端口空闲」不代表没人管。后端重启（tsx 热重载 / 桌面端重启）时锁的持有者
// 正是后端自己，退出即失效 → 新后端会再 spawn 一个引擎，前一个已加载几十秒的
// 实例被丢弃（2026-12-01 13:00:46 / 13:01:14 实测两次 spawn，白等 28s）。
// 用锁里的 spawnTs 兜住这个窗口：短于该时长的空闲端口视为「正在加载」。
const SPAWN_GRACE_MS = 180_000;

// 锁心跳过期判定（2026-12-03 实锤）：Windows 的 PID 会复用——持锁的后端被杀后，
// 锁里的 pid 会被系统分配给无关进程（当天是 taskhostw），pidAlive 恒 true →
// acquireLock 永远失败、巡检一路「让权」，8765 静默躺了一整天没人重拉。
// 所以「pid 存活」不足以证明持有者还在：锁的 ts 由持有者每轮巡检刷新，
// 超过该时长没刷新即视为已死，允许抢占。
const STALE_LOCK_MS = 5 * 60_000;

// ─── 隐藏启动器 ────────────────────────────────────────────────────────
// Python 是控制台程序，从 GUI 进程（桌面端）直接 spawn 时 Windows 会分配一个
// 可见控制台窗口。wscript.exe 是 GUI 程序，由它用 WScript.Shell.Run(..., 0,
// True) 以隐藏窗口拉起 uvicorn，并把退出码原样带回（wait=True），后端
// 的退出重拉 / 巡检逻辑不受影响。
// 命令通过环境变量传入，VBS 本体保持纯 ASCII（WScript 按 ANSI 解码 .vbs）。
const LAUNCHER_VBS = path.join(os.tmpdir(), "nextbot-digital-human.vbs");
const WSCRIPT = process.platform === "win32"
  ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "wscript.exe")
  : null;
const LAUNCHER_SOURCE = [
  "' NEXTBOT: hidden launcher for the digital-human uvicorn sidecar.",
  "' Keep this file ASCII only; the command line comes from the environment.",
  "On Error Resume Next",
  'Set shell = CreateObject("WScript.Shell")',
  'command = shell.Environment("PROCESS")("NEXTBOT_DH_COMMAND")',
  "code = shell.Run(command, 0, True)",
  "If Err.Number <> 0 Then",
  "  WScript.Quit 1",
  "End If",
  "WScript.Quit code",
  "",
].join("\r\n");

/** uvicorn 输出落点：优先服务日志目录，不可写（如 Program Files）时落临时目录。 */
function resolveUvicornLogPath(): string {
  const name = `uvicorn-${new Date().toISOString().slice(0, 10)}.log`;
  const candidates = [LOG_DIR, path.join(os.tmpdir(), "nextbot-digital-human")];
  for (const dir of candidates) {
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.accessSync(dir, fs.constants.W_OK);
      return path.join(dir, name);
    } catch {
      /* 换下一个候选 */
    }
  }
  return path.join(os.tmpdir(), name);
}

let patrolTimer: (() => void) | null = null;
let child: ReturnType<typeof spawn> | null = null;
let respawnAttempts = 0;
let stopping = false;
let ownsLock = false;
let lastSkipReason = "";

function log(line: string): void {
  const text = `[${new Date().toLocaleString("sv-SE")}] [digital-human/backend] ${line}\n`;
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(
      path.join(LOG_DIR, `service-${new Date().toISOString().slice(0, 10)}.log`),
      text,
    );
  } catch {
    /* 日志失败不影响后端 */
  }
}

/** 跳过原因去重：巡检每 15s 一次，缺环境时不能刷屏。 */
function logSkip(reason: string): void {
  if (reason === lastSkipReason) return;
  lastSkipReason = reason;
  log(reason);
}

// ─── supervisor 单实例锁（与 scripts/ensure-digital-human.mjs 同一份实现） ──

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

function readLock(): { pid?: number; ts?: number; spawnTs?: number } | null {
  try {
    return JSON.parse(fs.readFileSync(SUPERVISOR_LOCK, "utf8")) as {
      pid?: number;
      ts?: number;
      spawnTs?: number;
    };
  } catch {
    return null;
  }
}

/**
 * 锁里记录最近一次 spawn 的时间（持有者死掉后锁文件仍在，这是唯一能跨
 * 进程传递「刚拉起的实例还在加载」的凭据）。
 */
function markSpawned(): void {
  try {
    const current = readLock() ?? {};
    fs.writeFileSync(
      SUPERVISOR_LOCK,
      JSON.stringify({ ...current, pid: current.pid ?? process.pid, spawnTs: Date.now() }),
    );
  } catch {
    /* 写不进去也不影响主流程 */
  }
}

/** 短于 SPAWN_GRACE_MS 的空闲端口 = 已有实例在加载引擎，不能再拉一个。 */
function spawnInProgress(): boolean {
  const lock = readLock();
  const ts = lock?.spawnTs;
  return typeof ts === "number" && Date.now() - ts < SPAWN_GRACE_MS;
}

/** 锁的 ts 是持有者心跳：过期 = 持有者已死，或锁里的 pid 已被系统复用。 */
function lockExpired(lock: { ts?: number } | null): boolean {
  const ts = lock?.ts;
  return typeof ts !== "number" || Date.now() - ts > STALE_LOCK_MS;
}

/** 刷新自己持有的锁（每轮巡检一次）；pid 写成自己，避免 markSpawned 留下别人的 pid。 */
function touchLock(): void {
  try {
    const current = readLock() ?? {};
    fs.writeFileSync(
      SUPERVISOR_LOCK,
      JSON.stringify({ ...current, pid: process.pid, ts: Date.now() }),
    );
  } catch {
    /* 写不进去不影响主流程 */
  }
}

/** 原子抢占锁；已有存活持有者时返回 false。持有者死亡 → 锁自愈可抢。 */
function acquireLock(): boolean {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
  } catch {
    return false;
  }
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const existing = readLock();
    if (
      existing &&
      typeof existing.pid === "number" &&
      pidAlive(existing.pid) &&
      !lockExpired(existing)
    ) {
      return false;
    }
    if (existing) {
      try {
        fs.unlinkSync(SUPERVISOR_LOCK);
      } catch {
        /* 被别的进程清了 */
      }
    }
    try {
      const fd = fs.openSync(SUPERVISOR_LOCK, "wx");
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "EEXIST") return false;
      // EEXIST：刚好被别人抢走，回头确认持有者是否存活
    }
  }
  return false;
}

function pickPython(): string | null {
  const candidates: string[] = [
    process.env.NEXTBOT_DIGITAL_HUMAN_PYTHON ?? "",
    // 用户指定：本机 Ditto 的 GPU 环境（torch cu130 + onnxruntime-gpu 等）
    "D:\\Ditto\\venv\\Scripts\\python.exe",
    // 本机（Legion 笔记本）重建的验证环境：miniconda stable-makeup
    // （py3.10 + torch cu124，引擎依赖已补齐；无 D:\Ditto\venv，见 ditto-runtime-machines）
    "D:\\miniconda3\\envs\\stable-makeup\\python.exe",
    ...(SERVICE_DIR
      ? [
          path.join(SERVICE_DIR, ".venv", "Scripts", "python.exe"),
          path.join(SERVICE_DIR, ".venv", "bin", "python"),
        ]
      : []),
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      if (fs.existsSync(p)) {
        // 相对值（如打包态 .env 烤的 python-env\python.exe）按 node 进程 cwd
        // （= runtime 根）解析成绝对路径：下游 VBS/直接 spawn 的 cwd 是
        // SERVICE_DIR（服务目录），带着相对值过去必然「系统找不到指定的路径」。
        return path.resolve(p);
      }
    } catch {
      /* 路径不可达，跳过 */
    }
  }
  return null;
}

function portInUse(): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: "127.0.0.1", port: PORT });
    const done = (ok: boolean) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(800, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

async function engineReady(): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${PORT}/api/health`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { service?: string; engine?: { ready?: boolean } };
    return body?.service === "ok" && body?.engine?.ready === true;
  } catch {
    return false;
  }
}

function spawnService(): void {
  if (stopping || child) return;
  if (!SERVICE_DIR) {
    logSkip(
      "skip：未找到 avatar-talk-service 目录（可用 NEXTBOT_DIGITAL_HUMAN_DIR 指定；"
      + "打包态应随安装器落在 runtime\\avatar-talk-service）",
    );
    return;
  }
  const python = pickPython();
  if (!python) {
    logSkip(
      "skip：未找到 GPU Python 环境（D:\\Ditto\\venv / avatar-talk-service\\.venv）；"
      + "需要时设 NEXTBOT_DIGITAL_HUMAN_PYTHON 指向 uvicorn 可用的解释器",
    );
    return;
  }
  lastSkipReason = "";

  // 2026-12-03：手机端同 WiFi 直连电脑的 8765（WebRTC 画面 + 控制面），
  // 必须监听 0.0.0.0 而不是回环。桌面端自身仍走 127.0.0.1，不受影响。
  // 需要收回回环时设 NEXTBOT_DIGITAL_HUMAN_HOST=127.0.0.1。
  const bindHost = process.env.NEXTBOT_DIGITAL_HUMAN_HOST?.trim() || "0.0.0.0";
  const pythonArgs = [
    "-m", "uvicorn", "main:app", "--host", bindHost, "--port", String(PORT),
  ];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PYTHONUNBUFFERED: "1",
    // BLAS/OMP 线程钉死：torch 默认按核数起线程池，小核机上会与后端主进程
    // 抢满 CPU。数字人链路是 CUDA 密集，CPU 侧并行收益可忽略（2C2G 优化）。
    // 尊重调用方已有的同名设置（12-Factor：外部环境优先于代码默认）。
    OMP_NUM_THREADS: process.env.OMP_NUM_THREADS?.trim() || "1",
    MKL_NUM_THREADS: process.env.MKL_NUM_THREADS?.trim() || "1",
    OPENBLAS_NUM_THREADS: process.env.OPENBLAS_NUM_THREADS?.trim() || "1",
    // 本机 stable-makeup 环境（torch 2.4.1+cu124 / WDDM）下 CUDA Graph 捕获
    // 失败且污染上下文，服务内回退兜不住 → 自启链默认禁用走逐帧；另一台
    // 机器（D:\Ditto\venv, torch cu130）不经此链启动，graph 优化不受影响。
    NEXTBOT_DH_DISABLE_CUDA_GRAPH:
      process.env.NEXTBOT_DH_DISABLE_CUDA_GRAPH?.trim() || "1",
  };

  // 优先走隐藏启动器；非 Windows / 写不出 VBS 时回退直接 spawn（windowsHide 兜底）。
  let launcherReady = false;
  if (WSCRIPT) {
    try {
      fs.writeFileSync(LAUNCHER_VBS, LAUNCHER_SOURCE, "ascii");
      launcherReady = true;
    } catch (err) {
      log(`隐藏启动器写入失败，回退直接启动：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (launcherReady) {
    const q = '"';
    const logFile = resolveUvicornLogPath();
    // cmd /c ""python" -m uvicorn ... >> "log" 2>&1"
    const command = `cmd /c ${q}${q}${python}${q} ${pythonArgs.join(" ")}`
      + ` >> ${q}${logFile}${q} 2>&1${q}`;
    child = spawn(WSCRIPT!, [LAUNCHER_VBS], {
      cwd: SERVICE_DIR,
      env: { ...env, NEXTBOT_DH_COMMAND: command },
      stdio: "ignore",
      windowsHide: true,
      detached: true,
    });
  } else {
    let outFd: number | "ignore" = "ignore";
    try {
      outFd = fs.openSync(resolveUvicornLogPath(), "a");
    } catch {
      /* 打开失败则静默 */
    }
    child = spawn(python, pythonArgs, {
      cwd: SERVICE_DIR,
      env,
      stdio: ["ignore", outFd, outFd],
      windowsHide: true,
      detached: true,
    });
  }
  log(`spawn uvicorn pid=${child.pid} python=${python} port=${PORT} attempt=${respawnAttempts}`
    + `${launcherReady ? "（hidden）" : "（direct）"}`);
  markSpawned();
  child.on("error", (err) => {
    log(`spawn 失败：${err.message}`);
    child = null;
  });
  child.once("exit", (code, signal) => {
    log(`uvicorn 退出 code=${code} signal=${signal ?? "-"}`);
    child = null;
    if (stopping) return;
    // 立即退避排队一次重拉；巡检定时器有 child 判空互斥，不会双重拉。
    const delay = Math.min(30_000, 3_000 * 2 ** respawnAttempts);
    respawnAttempts += 1;
    setTimeout(() => {
      if (stopping || child) return;
      void (async () => {
        // 退出后端口可能已被别的实例占住（serve_forever / 旧 detached 常驻）：
        // 复用不抢占，否则两套守护会互相拉扯成死循环（2026-11-28 实测）。
        if (await portInUse()) {
          if (await engineReady()) respawnAttempts = 0;
          return;
        }
        if (stopping || child) return;
        spawnService();
      })();
    }, delay).unref();
  });
  child.unref();
}

async function patrol(): Promise<void> {
  if (stopping) return;
  // 心跳先打：无论本次巡检走哪条分支，持有者都证明自己还活着（见 STALE_LOCK_MS）。
  if (ownsLock) touchLock();
  if (child) return; // 自己的 uvicorn 还活着（加载中或服务中）
  if (await portInUse()) {
    // 别人拉起的服务在跑：不抢占；若引擎已就绪则退避归零。
    if (await engineReady()) respawnAttempts = 0;
    return;
  }
  // 端口空闲不等于没人管：别的启动链（dev-all 的 ensure-digital-human）
  // 可能正在加载引擎（加载窗口期端口同样空闲）。拿不到锁就只巡检不 spawn，
  // 否则两套守护会各起一个实例抢显存 → 崩溃循环。
  if (!ownsLock) {
    // 上一任守护 spawn 出的 uvicorn 可能正在加载（端口未绑），锁持有者已死
    // 但实例还活着：这段宽限期内不重复拉起，等它自己绑定端口。
    if (spawnInProgress()) {
      logSkip(`端口空闲但 ${Math.round(SPAWN_GRACE_MS / 1000)}s 内已有实例在加载，跳过重复拉起`);
      return;
    }
    if (!acquireLock()) return;
    ownsLock = true;
  }
  log("巡检：端口空闲，重拉数字人服务");
  spawnService();
}

let started = false;

export function startDigitalHumanAutostart(): void {
  if (started) return;
  started = true;
  try {
    if (asBool(process.env.NEXTBOT_SKIP_DIGITAL_HUMAN)) return;

    void (async () => {
      if (await portInUse()) {
        const ok = await engineReady();
        log(`端口 ${PORT} 已占用，收编现有服务${ok ? "（引擎就绪）" : "（引擎加载中）"}`);
      } else if (spawnInProgress()) {
        // 后端重启的常见路径：上个守护拉起的 uvicorn 还在加载，锁随宿主退出
        // 而已失效。这里只巡检，宽限期过了端口还空才重拉。
        log(`端口 ${PORT} 空闲，但 ${Math.round(SPAWN_GRACE_MS / 1000)}s 内已有实例在加载，只巡检不重复拉起`);
      } else if (!acquireLock()) {
        const holder = readLock();
        log(`已有守护进程（pid=${holder?.pid ?? "?"}）在拉起/守护数字人，本进程只巡检`);
      } else {
        ownsLock = true;
        spawnService();
      }
      // 后端活着 = 数字人有守护：15s 巡检自愈。
      patrolTimer = backgroundRuntime.schedule({
        name: "digital-human-autostart-patrol",
        owner: "digital-human",
        criticality: "low",
        intervalMs: 15_000,
        firstDelayMs: 15_000,
        skipWhenBusy: true,
        timeoutMs: 15_000,
        run: () => patrol(),
      });
    })();
  } catch {
    /* 数字人失败不阻断后端 */
  }
}

export function stopDigitalHumanAutostart(): void {
  stopping = true;
  if (patrolTimer) {
    patrolTimer();
    patrolTimer = null;
  }
}
