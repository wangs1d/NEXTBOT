/**
 * 数字人服务（avatar-talk-service / uvicorn :8765）按需生命周期管理（2026-12-29）。
 *
 * 语义变更（大哥要求：和服务绑定——用的时候可拉起，关掉就要释放所有端口）：
 *   - 后端启动时 **不再** 常驻拉起数字人服务，也不再每 15s 巡检重拉；
 *   - 客户端要用实时数字人时调 `POST /api/digital-human/ensure`（带租约）→
 *     按需拉起 uvicorn（隐藏窗口）并等待就绪；
 *   - 客户端关闭数字人界面 / 退到后台时调 `POST /api/digital-human/release` →
 *     停掉整棵 uvicorn 进程树，8765 端口与显存立即释放；
 *   - 客户端异常退出没来得及 release：租约到期（默认 90s，无心跳续租）由看门狗
 *     自动停止服务并释放端口；
 *   - 后端进程本身退出（桌面端/服务关闭）时同步清理自己拉起/接管的数字人进程，
 *     绝不留下后台孤岛占着端口。
 *
 * 保留的旧能力：
 *   - 打包态/开发态服务目录解析、Python 解释器探测；
 *   - Windows 下用 wscript 隐藏窗口拉起 uvicorn；
 *   - `NEXTBOT_SKIP_DIGITAL_HUMAN=1` 仍然作为硬开关（调试/禁用时 ensure 直接跳过）。
 */
import { execFileSync, spawn } from "node:child_process";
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

/** 客户端不续租后多久自动回收（毫秒）。客户端心跳 40s 一次，这里留足余量。 */
const DEFAULT_LEASE_MS = 90_000;
/** 空闲看门狗巡检周期。 */
const WATCHDOG_MS = 15_000;

// ─── 隐藏启动器（Windows 控制台程序隐藏窗口）──────────────────────────
// Python 是控制台程序，从 GUI 进程（桌面端）直接 spawn 时 Windows 会分配一个
// 可见控制台窗口。wscript.exe 是 GUI 程序，由它用 WScript.Shell.Run(..., 0,
// True) 以隐藏窗口拉起 uvicorn。命令通过环境变量传入，VBS 本体保持纯 ASCII。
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

// ─── 模块状态 ───────────────────────────────────────────────────────────
let lifecycleInitialized = false;
let watchdogTimer: NodeJS.Timeout | null = null;
/** 本后端拉起/接管数字人服务后为 true；退出时只有 true 才清理进程。 */
let ownsService = false;
/** wscript 启动器子进程（隐藏窗口；活着的句柄用于整棵进程树清理）。 */
let child: ReturnType<typeof spawn> | null = null;
/** 租约截止时间戳（ms）；0 = 无租约（未使用/已释放）。 */
let leaseDeadline = 0;
let lastSkipReason = "";
let lastReleasePromise: Promise<void> | null = null;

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

/** 跳过原因去重，避免 ensure 重试刷屏。 */
function logSkip(reason: string): void {
  if (reason === lastSkipReason) return;
  lastSkipReason = reason;
  log(reason);
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** 列出本机监听指定 TCP 端口的进程 PID（Windows 用 netstat 解析，免依赖）。 */
function portOwnerPids(port: number): number[] {
  if (process.platform !== "win32") return [];
  try {
    const out = execFileSync("netstat", ["-ano", "-p", "TCP"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 4000,
    });
    const pids: number[] = [];
    for (const line of out.split(/\r?\n/)) {
      const m = line.trim().match(/^TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)$/i);
      if (!m || Number(m[1]) !== port) continue;
      const pid = Number(m[2]);
      if (pid > 0 && !pids.includes(pid)) pids.push(pid);
    }
    return pids;
  } catch {
    return [];
  }
}

/** 结束进程及其整棵子进程树（Windows taskkill /T /F；POSIX SIGKILL）。 */
function taskkillTree(pid: number): void {
  if (!Number.isFinite(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
        timeout: 5000,
      });
    } catch {
      /* 进程已退出 */
    }
  } else {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      /* 进程已退出 */
    }
  }
}

/** 同步结束数字人服务进程树（退出钩子专用，不能 await）。 */
function killServiceTreeSync(): void {
  if (child?.pid) taskkillTree(child.pid);
  for (const pid of portOwnerPids(PORT)) taskkillTree(pid);
  child = null;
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
      if (fs.existsSync(p)) return path.resolve(p);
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

async function waitForEngineReady(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  do {
    if (await engineReady()) return true;
    await delay(500);
  } while (Date.now() < deadline);
  return engineReady();
}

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

/** 按需拉起 uvicorn（隐藏窗口），不等待就绪。 */
function spawnService(python: string): void {
  if (child) return;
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
    // 父进程绑定（2026-12-29）：后端进程无论怎么退出（关闭/崩溃/被宿主强杀），
    // uvicorn  watchdog 线程发现父 PID 消失后立即自毁，释放 8765 端口与显存。
    NEXTBOT_DH_PARENT_PID: String(process.pid),
    // BLAS/OMP 线程钉死：torch 默认按核数起线程池，小核机上会与后端主进程
    // 抢满 CPU。数字人链路是 CUDA 密集，CPU 侧并行收益可忽略（2C2G 优化）。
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
      cwd: SERVICE_DIR ?? undefined,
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
      cwd: SERVICE_DIR ?? undefined,
      env,
      stdio: ["ignore", outFd, outFd],
      windowsHide: true,
      detached: true,
    });
  }
  log(`spawn uvicorn pid=${child.pid} python=${python} port=${PORT}`
    + `${launcherReady ? "（hidden）" : "（direct）"}`);
  const spawned = child;
  spawned.on("error", (err) => {
    log(`spawn 失败：${err.message}`);
    if (child === spawned) child = null;
  });
  spawned.once("exit", (code, signal) => {
    if (child === spawned) child = null;
    log(`uvicorn 启动器退出 code=${code} signal=${signal ?? "-"}`);
  });
  spawned.unref();
}

/** 是否正在执行一次 spawn（并发 ensure 单飞）。 */
let spawning = false;

export interface DigitalHumanServiceStatus {
  port: number;
  /** 端口在监听（服务进程在）。 */
  running: boolean;
  /** /api/health 报引擎已就绪可出帧。 */
  ready: boolean;
  /** 监听 8765 的进程 PID（无则 null）。 */
  pid: number | null;
  /** 正在启动/端口尚未绑定。 */
  starting: boolean;
  /** 当前租约剩余毫秒数（0 = 无租约）。 */
  leaseRemainingMs: number;
}

export interface EnsureDigitalHumanResult extends DigitalHumanServiceStatus {
  ok: boolean;
  skipped?: boolean;
  reason?: string;
}

export async function digitalHumanStatus(): Promise<DigitalHumanServiceStatus> {
  const pids = portOwnerPids(PORT);
  const listening = pids.length > 0 || (await portInUse());
  const ready = listening ? await engineReady() : false;
  return {
    port: PORT,
    running: listening,
    ready,
    pid: pids[0] ?? null,
    starting: !listening && (child !== null || spawning),
    leaseRemainingMs: leaseDeadline > Date.now() ? leaseDeadline - Date.now() : 0,
  };
}

/**
 * 按需确保数字人服务在跑（并续租）：
 *   - 端口已占用（启动中/已就绪）→ 直接复用并续租，不重复拉起；
 *   - 空闲 → 拉起 uvicorn（隐藏窗口）；waitMs > 0 时等待引擎就绪后返回；
 *   - 并发调用单飞：只有第一次真正 spawn。
 */
export async function ensureDigitalHuman(
  options: { leaseMs?: number; waitMs?: number } = {},
): Promise<EnsureDigitalHumanResult> {
  initDigitalHumanLifecycle();
  if (asBool(process.env.NEXTBOT_SKIP_DIGITAL_HUMAN)) {
    return {
      ok: false,
      skipped: true,
      reason: "NEXTBOT_SKIP_DIGITAL_HUMAN",
      ...(await digitalHumanStatus()),
    };
  }
  const leaseMs = Math.max(10_000, Math.min(options.leaseMs ?? DEFAULT_LEASE_MS, 10 * 60_000));
  const waitMs = Math.max(0, Math.min(options.waitMs ?? 0, 180_000));

  const listening = await portInUse();
  const alreadyUp = listening || child !== null || spawning;
  if (!alreadyUp) {
    if (!SERVICE_DIR) {
      logSkip("skip：未找到 avatar-talk-service 目录（可用 NEXTBOT_DIGITAL_HUMAN_DIR 指定；"
        + "打包态应随安装器落在 runtime\\avatar-talk-service）");
      return { ok: false, reason: "service-dir-missing", ...(await digitalHumanStatus()) };
    }
    const python = pickPython();
    if (!python) {
      logSkip("skip：未找到 GPU Python 环境（D:\\Ditto\\venv / avatar-talk-service\\.venv）；"
        + "需要时设 NEXTBOT_DIGITAL_HUMAN_PYTHON 指向 uvicorn 可用的解释器");
      return { ok: false, reason: "python-missing", ...(await digitalHumanStatus()) };
    }
    spawning = true;
    try {
      ownsService = true;
      leaseDeadline = Date.now() + leaseMs;
      spawnService(python);
    } finally {
      spawning = false;
    }
  } else {
    ownsService = true;
    leaseDeadline = Date.now() + leaseMs;
  }

  if (waitMs > 0) await waitForEngineReady(waitMs);
  const status = await digitalHumanStatus();
  return { ok: status.running || status.starting, ...status };
}

/**
 * 立即停止数字人服务并释放 8765 端口（幂等）。
 * 关闭数字人界面 / 退出使用 / 后端关闭 / 租约到期都会走这里。
 */
export async function releaseDigitalHuman(reason = "release"): Promise<DigitalHumanServiceStatus> {
  leaseDeadline = 0;
  const pids = portOwnerPids(PORT);
  const hadService = ownsService || child !== null || pids.length > 0 || (await portInUse());

  if (hadService) {
    log(`${reason}：停止数字人服务并释放端口 ${PORT}`);
    for (let attempt = 0; attempt < 24; attempt += 1) {
      const currentPids = portOwnerPids(PORT);
      if (child?.pid) taskkillTree(child.pid);
      for (const pid of currentPids) taskkillTree(pid);
      if (child && child.pid && !pidAlive(child.pid)) child = null;
      if (currentPids.length === 0 && child === null && !(await portInUse())) break;
      await delay(250);
    }
    child = null;
    try {
      fs.unlinkSync(SUPERVISOR_LOCK);
    } catch {
      /* 可能不存在 */
    }
  }
  ownsService = false;
  return digitalHumanStatus();
}

/** 空闲看门狗：租约到期且无人续租 → 自动停止服务，释放端口和显存。 */
async function patrolIdle(): Promise<void> {
  if (leaseDeadline <= 0 || Date.now() <= leaseDeadline) return;
  if (lastReleasePromise) return;
  lastReleasePromise = releaseDigitalHuman("lease 到期无人续租，自动回收")
    .then(() => undefined)
    .catch(() => undefined)
    .finally(() => {
      lastReleasePromise = null;
    });
  await lastReleasePromise;
}

/**
 * 初始化数字人生命周期管理（幂等）：
 *   - 只注册退出清理与空闲看门狗，**不** 在启动时拉起服务；
 *   - 后端进程退出（应用关闭 / 重启）时同步停掉自己拉起/接管的 uvicorn 进程树。
 */
export function initDigitalHumanLifecycle(): void {
  if (lifecycleInitialized) return;
  lifecycleInitialized = true;
  try {
    fs.unlinkSync(SUPERVISOR_LOCK);
  } catch {
    /* 旧锁不存在 */
  }
  process.once("exit", () => {
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
    if (ownsService || child) {
      try {
        killServiceTreeSync();
      } catch {
        /* 退出清理失败不阻塞退出 */
      }
    }
  });
  watchdogTimer = setInterval(() => {
    void patrolIdle();
  }, WATCHDOG_MS);
  watchdogTimer.unref?.();
}

/** 兼容旧调用名：现在等同于初始化生命周期（不再自动拉起服务）。 */
export function startDigitalHumanAutostart(): void {
  initDigitalHumanLifecycle();
}

export function stopDigitalHumanAutostart(): void {
  void releaseDigitalHuman("stopDigitalHumanAutostart");
}