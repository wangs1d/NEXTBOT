/**
 * 飞猪 FlyAI 报价源：把飞猪官方 flyai CLI（search-hotel / search-flight / search-train）适配成 QuoteSource。
 *
 * flyai 是飞猪 AI 开放平台的官方 CLI/skill（flyai.open.fliggy.com，npm: @fly-ai/flyai-cli），
 * 底层连飞猪 MCP API，覆盖酒店/机票/火车票等全品类实时查询，结果自带预订链接：
 *   - 酒店 itemList[].detailUrl（酒店详情/预订页）
 *   - 机票 / 火车票 itemList[].jumpUrl（订票跳转链接）
 * 无需 API Key 即可使用；安装：npm install -g @fly-ai/flyai-cli（或 FLYAI_BIN 指定路径）。
 *
 * 结构：FlyAiRunner 是最小执行依赖面（mock 测试注入桩，见 test/travel-booking-golden-path.test.ts）；
 * 两个工厂函数把 CLI 参数与返回 JSON（data.itemList）解析成 TravelQuote。
 *
 * 诚实边界：CLI 结果标 priceSource=api（真实平台接口），note 说明「以飞猪下单页实价为准」；
 * 预订链接放 quote.bookingUrl（随选项 extra 透出，可直接作 travel_booking.book 的 cashierUrl）；
 * CLI 未安装/调用失败/解析失败返回 ok:false 或空 quotes，绝不编造。
 */

import { exec, execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { readCachedFlyaiStdout, writeCachedFlyaiStdout } from "./flyai-response-cache.js";
import type {
  QuoteRequest,
  QuoteSource,
  QuoteSourceResult,
  QuoteType,
  TravelQuote,
} from "./quote-source.js";

/** flyai CLI 最小执行依赖面（便于测试注入桩）。 */
export interface FlyAiRunResult {
  ok: boolean;
  /** CLI stdout（单行 JSON） */
  stdout: string;
  stderr: string;
}

export type FlyAiRunner = (args: string[], timeoutMs?: number) => Promise<FlyAiRunResult>;

const SOURCE_LABEL = "飞猪 FlyAI（实时API）";
const DEFAULT_TIMEOUT_MS = 18_000;
/** CLI 退出崩溃把 stdout 截成空时的重试次数（有输出、或有别的报错都不重试）。 */
const EMPTY_STDOUT_RETRIES = 2;
/** 飞猪风控的报错特征：调用过于频繁被临时拦截（HTTP 403，stdout 为空）。 */
const RISK_CONTROL_RE = /HTTP 403|risk control|Abnormal access behavior/i;
const RISK_CONTROL_ERROR =
  "飞猪风控限制：调用过于频繁，被临时拦截（HTTP 403），稍后再试或配置正式 API Key";
/** 触发风控后的熔断时长。 */
const RISK_CONTROL_COOLDOWN_MS = 120_000;
/** 触发风控后的熔断截止时刻：期间不再起 CLI（每次都只会再撞一次 403）。 */
let riskControlUntil = 0;
/**
 * 飞猪 MCP 限流（HTTP 429，stdout 为空）。实测 2026-12-18：ai-search 规划轮
 * 并发补 4 个景点官图时，飞猪对后两个直接回 429。429 是瞬时错误，退避重试即可；
 * 与 403 风控不同，不能直接当失败（否则缺图且被写入失败缓存）。
 */
const RATE_LIMIT_RE = /HTTP 429|Too Many Requests|rate limit/i;
const RATE_LIMIT_RETRIES = 2;
const RATE_LIMIT_BACKOFF_MS = 450;

/** 退出崩溃的断言每回都有，不算信息；其余 stderr（风控/鉴权/网络）才是真报错。 */
function stderrNotes(stderr: string): string {
  return stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/Assertion failed/.test(line))
    .join(" ")
    .slice(0, 200);
}

// 同时在跑的 CLI 进程数上限（FLYAI_MAX_CONCURRENCY 可调，缺省 4）。规划一步会并行
// 发起十几条查询；实测并发越高空输出越多（6 路并发 24 次里 3 次），飞猪对高频
// 访问另有风控（HTTP 403）。排队只摊平峰值，总查询数不变。
let activeCli = 0;
const cliWaiters: Array<() => void> = [];

function acquireCliSlot(): Promise<void> {
  const max = Math.max(1, Number(process.env.FLYAI_MAX_CONCURRENCY) || 4);
  return new Promise<void>((resolve) => {
    if (activeCli < max) {
      activeCli += 1;
      resolve();
    } else {
      cliWaiters.push(resolve);
    }
  });
}

function releaseCliSlot(): void {
  // 名额直接交给下一位等待者（activeCli 不变），没人等才真正腾出
  const next = cliWaiters.shift();
  if (next) next();
  else activeCli -= 1;
}

interface ExecOnceResult {
  /** true = 可执行文件不存在（未安装） */
  missing: boolean;
  stdout: string;
  stderr: string;
}

function execOnce(cmd: string, args: string[], timeoutMs: number): Promise<ExecOnceResult> {
  // Windows 上 npm 全局 shim 是 .cmd 批处理：Node ≥20.12 出于 CVE-2024-27980 禁止
  // 直接 spawn 批处理（EINVAL），必须经 cmd.exe 执行并按 cmd 规则手工加引号。
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd)) {
    const q = (a: string) => (/^[\w.\-]+$/.test(a) ? a : `"${a.replace(/"/g, '""')}"`);
    const cmdline = [cmd, ...args].map(q).join(" ");
    return new Promise((resolve) => {
      exec(cmdline, { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        const stderrText = String(stderr ?? "");
        if (err && ((err as NodeJS.ErrnoException).code === "ENOENT" || /不是内部或外部命令|is not recognized/.test(stderrText))) {
          resolve({ missing: true, stdout: "", stderr: "" });
          return;
        }
        resolve({ missing: false, stdout: String(stdout ?? ""), stderr: stderrText || err?.message || "" });
      });
    });
  }
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err && (err as NodeJS.ErrnoException).code === "ENOENT") {
          resolve({ missing: true, stdout: "", stderr: "" });
          return;
        }
        // 非零退出码也交回 stdout（flyai 结果走 stdout、错误走 stderr；Windows 上 CLI
        // 退出时偶发 libuv 断言崩溃 exit=127，但 stdout 已完整输出），由调用方判定
        resolve({ missing: false, stdout: String(stdout ?? ""), stderr: String(stderr ?? err?.message ?? "") });
      },
    );
  });
}

/**
 * 在 PATH 目录里定位 flyai 可执行文件（存在性判定，不依赖本地化报错文本——
 * Windows cmd.exe 的「不是内部或外部命令」是 GBK 编码，按 UTF-8 解码成乱码后
 * 文本匹配永远失败）。返回绝对路径；找不到返回 null。
 */
export function resolveFlyAiBin(bin: string): string | null {
  const extList = (name: string): string[] =>
    process.platform === "win32"
      ? /\.(cmd|bat|exe)$/i.test(name)
        ? [""]
        : [".cmd", ".exe", ""]
      : [""];
  const findIn = (list: string[], name: string): string | null => {
    for (const dir of list) {
      if (!dir) continue;
      for (const ext of extList(name)) {
        const full = join(dir, name + ext);
        if (existsSync(full)) return full;
      }
    }
    return null;
  };
  // 桌面应用从资源管理器启动时 PATH 往往不含 npm 全局目录（本机实测
  // D:\cache\npm-global 不在 PATH），只靠 PATH 会把已安装的 flyai 判成未安装。
  // 依次补：NPM_CONFIG_PREFIX → ~/.npmrc 的 prefix → 各平台默认全局目录。
  const prefixDirs: string[] = [];
  const envPrefix = process.env.NPM_CONFIG_PREFIX?.trim();
  if (envPrefix) prefixDirs.push(envPrefix);
  try {
    const npmrc = readFileSync(join(homedir(), ".npmrc"), "utf-8");
    for (const line of npmrc.split(/\r?\n/)) {
      const m = /^\s*prefix\s*=\s*(.+?)\s*$/.exec(line);
      if (m?.[1]) prefixDirs.push(m[1].replace(/^["']|["']$/g, ""));
    }
  } catch {
    /* 没有 .npmrc 就走默认目录 */
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA?.trim();
    if (appData) prefixDirs.push(join(appData, "npm"));
  } else {
    prefixDirs.push("/usr/local/bin", "/usr/local/lib/node_modules/.bin");
    // Node 官方压缩包 / nvm 安装的全局 bin 不在 PATH 也不在上面的固定目录里
    //（ECS 实测 flyai 在 /usr/local/lib/nodejs/<ver>/bin），逐个版本目录补进来。
    for (const base of ["/usr/local/lib/nodejs", join(homedir(), ".nvm/versions/node")]) {
      try {
        for (const ver of readdirSync(base)) {
          const bin = join(base, ver, "bin");
          if (existsSync(bin)) prefixDirs.push(bin);
        }
      } catch {
        /* 该发行方式不存在就走固定目录 */
      }
    }
  }
  const resolveByName = (name: string): string | null => {
    const dirs = (process.env.PATH ?? "")
      .split(process.platform === "win32" ? ";" : ":")
      .filter(Boolean);
    return findIn(dirs, name) ?? findIn(prefixDirs, name);
  };
  if (bin.includes("\\") || bin.includes("/")) {
    if (existsSync(bin)) return bin;
    // 显式路径失效（典型：服务端 FLYAI_BIN 写死 /usr/local/bin/flyai，
    // 实际 npm 全局前缀在 Node 安装目录下）不能直接判未安装——按文件名
    // 回退 PATH/全局前缀再找一次，否则明明装了就永久报「CLI 未安装」。
    const base = bin.split(/[\\/]/).pop() ?? "";
    return base ? resolveByName(base) : null;
  }
  return resolveByName(bin);
}

/**
 * 真正要起的命令：Windows 上 npm 全局 shim（flyai.cmd）改用当前 node 直接跑包里的 bundle。
 *
 * 经 cmd.exe 调 shim 时，CLI 退出必崩（libuv 断言），cmd.exe 这一档会把已经写完的
 * stdout 弄丢——本机实测 14 次里 5 次空输出，表现为零星的「实时票价查询失败」。
 * 直接用 node 跑 bundle 后 14/14 都拿得到结果（断言仍在，但 stdout 完整）。
 * 不是 shim、或 shim 旁找不到 bundle：按原路径调，行为不变。
 */
export function resolveFlyAiCommand(bin: string): { cmd: string; preArgs: string[] } {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(bin)) {
    const bundle = join(
      dirname(bin),
      "node_modules",
      "@fly-ai",
      "flyai-cli",
      "dist",
      "flyai-bundle.cjs",
    );
    if (existsSync(bundle)) return { cmd: process.execPath, preArgs: [bundle] };
  }
  return { cmd: bin, preArgs: [] };
}

/** 默认 runner：调 PATH 里的 flyai（Windows 下 npm 全局 shim 是 flyai.cmd）。 */
export function createDefaultFlyAiRunner(): FlyAiRunner {
  return async (args, timeoutMs = DEFAULT_TIMEOUT_MS) => {
    const command = args[0] ?? "";
    const startedAt = Date.now();
    stats.calls += 1;
    stats.byCommand[command] = (stats.byCommand[command] ?? 0) + 1;
    // 第二层响应缓存：同一份「命令 + 参数」在 TTL 内不再 spawn CLI
    const cached = readCachedFlyaiStdout(args);
    if (cached != null) {
      stats.cacheHits += 1;
      traceFlyaiCall(command, args, startedAt, "hit");
      return { ok: true, stdout: cached, stderr: "" };
    }
    const bin = process.env.FLYAI_BIN?.trim() || "flyai";
    const cmd = resolveFlyAiBin(bin);
    if (!cmd) {
      stats.errors += 1;
      traceFlyaiCall(command, args, startedAt, "error", "CLI 未安装");
      return {
        ok: false,
        stdout: "",
        stderr: "flyai CLI 未安装（npm install -g @fly-ai/flyai-cli，或用 FLYAI_BIN 指定可执行文件路径）",
      };
    }
    if (Date.now() < riskControlUntil) {
      stats.errors += 1;
      traceFlyaiCall(command, args, startedAt, "error", "风控熔断中");
      return { ok: false, stdout: "", stderr: RISK_CONTROL_ERROR };
    }
    const launch = resolveFlyAiCommand(cmd);
    const runArgs = [...launch.preArgs, ...args];
    await acquireCliSlot();
    let retries = 0;
    let r: ExecOnceResult;
    try {
      r = await execOnce(launch.cmd, runArgs, timeoutMs);
      // CLI 退出时的 libuv 断言在并发下仍可能把 stdout 截成空（6 路并发实测 24 次
      // 里 3 次）。只在「空输出、且除退出断言外没有别的报错」时在原超时预算内重试：
      // 风控/鉴权/网络这类确定性失败重试只会白打，风控时还会越打越久。
      while (
        !r.missing &&
        !r.stdout.trim() &&
        !stderrNotes(r.stderr) &&
        retries < EMPTY_STDOUT_RETRIES
      ) {
        const left = timeoutMs - (Date.now() - startedAt);
        if (left < 1_000) break;
        retries += 1;
        r = await execOnce(launch.cmd, runArgs, left);
      }
    } finally {
      releaseCliSlot();
    }
    // 429 限流退避重试（2026-12-18 根因修复）：日志实证 search-poi 补官图撞
    // `MCP HTTP 429` 时 stdout 为空、stderr 带 429，此前既不重试、又被景点缓存
    // 当「成功结果（无图/无价）」存 10 分钟 → 景点整轮缺图。这里在超时预算内
    // 释放 CLI 槽再等待（不堵其它查询），指数退避 + 抖动重试至多 2 次。
    let rateRetries = 0;
    while (
      !r.missing &&
      !r.stdout.trim() &&
      RATE_LIMIT_RE.test(stderrNotes(r.stderr)) &&
      rateRetries < RATE_LIMIT_RETRIES
    ) {
      const left = timeoutMs - (Date.now() - startedAt);
      if (left < 1_500) break;
      rateRetries += 1;
      const wait =
        RATE_LIMIT_BACKOFF_MS * 2 ** (rateRetries - 1) + Math.floor(Math.random() * 150);
      console.log(
        `[flyai] ${command} 限流(429)，${wait}ms 后重试（${rateRetries}/${RATE_LIMIT_RETRIES}）`,
      );
      await new Promise((resolve) => setTimeout(resolve, wait));
      await acquireCliSlot();
      try {
        r = await execOnce(
          launch.cmd,
          runArgs,
          Math.max(1_000, timeoutMs - (Date.now() - startedAt)),
        );
      } finally {
        releaseCliSlot();
      }
    }
    if (r.missing) {
      stats.errors += 1;
      traceFlyaiCall(command, args, startedAt, "error", "CLI 未安装");
      return {
        ok: false,
        stdout: "",
        stderr: "flyai CLI 未安装（npm install -g @fly-ai/flyai-cli，或用 FLYAI_BIN 指定可执行文件路径）",
      };
    }
    // 只缓存成功信封：失败/空输出下次仍走真实请求
    if (isCacheableStdout(r.stdout)) writeCachedFlyaiStdout(args, r.stdout);
    const notes = stderrNotes(r.stderr);
    if (!r.stdout.trim()) {
      // 飞猪风控：调用过于频繁被临时拦截（HTTP 403，stdout 为空）。再打只会继续撞
      // 403、还可能延长拦截——熔断一段时间，期间只有缓存能出数据。
      if (RISK_CONTROL_RE.test(notes)) riskControlUntil = Date.now() + RISK_CONTROL_COOLDOWN_MS;
      stats.errors += 1;
      traceFlyaiCall(
        command,
        args,
        startedAt,
        "error",
        notes.slice(0, 80) || `空输出（已重试 ${retries} 次）`,
      );
      return {
        ok: false,
        stdout: "",
        stderr: notes || "flyai CLI 无输出（退出时崩溃截断了 stdout）",
      };
    }
    traceFlyaiCall(
      command,
      args,
      startedAt,
      "ok",
      [
        notes.slice(0, 80),
        retries ? `空输出重试 ${retries} 次` : "",
        rateRetries ? `限流重试 ${rateRetries} 次` : "",
      ]
        .filter(Boolean)
        .join(" · "),
    );
    return { ok: true, stdout: r.stdout, stderr: r.stderr };
  };
}

// ── 调用埋点：一眼看清「这次规划打了多少次飞猪」 ──

export interface FlyAiCallStats {
  /** 进程启动以来的总请求数（含缓存命中） */
  calls: number;
  /** 命中响应缓存、未出网的次数 */
  cacheHits: number;
  /** CLI 未安装 / 无输出的失败次数 */
  errors: number;
  /** 按命令拆分 */
  byCommand: Record<string, number>;
}

const stats: FlyAiCallStats = { calls: 0, cacheHits: 0, errors: 0, byCommand: {} };

/** 读取累计调用统计（缓存命中率、按命令分布），供健康检查/日志使用。 */
export function flyaiCallStats(): FlyAiCallStats {
  return { ...stats, byCommand: { ...stats.byCommand } };
}

function traceFlyaiCall(
  command: string,
  args: string[],
  startedAt: number,
  outcome: "hit" | "ok" | "error",
  extra = "",
): void {
  // 默认开启：后台日志能直接按 [flyai] 统计调用次数；FLYAI_TRACE=0 关闭
  if (process.env.FLYAI_TRACE === "0") return;
  const query = args.slice(1).join(" ").slice(0, 120);
  const suffix = extra ? ` (${extra})` : "";
  console.log(`[flyai] ${command} ${query} ${Date.now() - startedAt}ms ${outcome}${suffix}`.trim());
}

/** 成功信封（status=0）才值得缓存；错误信封/非 JSON 一律不缓存。 */
function isCacheableStdout(stdout: string): boolean {
  const parsed = parseEnvelope(stdout);
  if (!parsed.envelope) return false;
  const status = parsed.envelope.status;
  return status === undefined || status === 0;
}

// ── 返回 JSON 解析（flyai 顶层信封：{ data: { itemList }, message, systemMessage, status }） ──

interface FlyAiEnvelope {
  status?: number;
  message?: string;
  systemMessage?: string;
  data?: { itemList?: unknown } | null;
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

export function strOf(rec: Record<string, unknown> | null, key: string): string {
  return rec && typeof rec[key] === "string" ? (rec[key] as string).trim() : "";
}

function parseEnvelope(stdout: string): { envelope: FlyAiEnvelope | null; error?: string } {
  const text = stdout.trim();
  if (!text) return { envelope: null, error: "flyai 无输出" };
  try {
    return { envelope: JSON.parse(text) as FlyAiEnvelope };
  } catch {
    return { envelope: null, error: "flyai 输出不是合法 JSON" };
  }
}

function itemList(envelope: FlyAiEnvelope): Array<Record<string, unknown>> {
  const list = envelope.data?.itemList;
  return Array.isArray(list) ? list.filter(isRecord) : [];
}

/** "¥618" / "¥400.0" / 618 / "618" → number；体验模式脱敏价（"¥2x"/"¥2xx"）与非数一律 NaN。 */
export function parsePriceCny(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : NaN;
  if (typeof v === "string") {
    // 必须是完整数字：脱敏价「¥2x」若宽松匹配会谎报成 ¥2，这里直接拒绝
    const m = v.replace(/,/g, "").trim().match(/^¥?\s*(\d+(?:\.\d+)?)$/);
    if (m) return Number(m[1]);
  }
  return NaN;
}

function nightsBetween(checkIn?: string, checkOut?: string): number {
  if (!checkIn || !checkOut) return 1;
  const a = Date.parse(checkIn.replace(" ", "T"));
  const b = Date.parse(checkOut.replace(" ", "T"));
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return 1;
  return Math.max(1, Math.round((b - a) / 86_400_000));
}

/** 公共失败分支：runner 失败 / 非 JSON / status 非 0，一律 ok:false 如实带原因。 */
export async function callFlyAi(
  runner: FlyAiRunner,
  args: string[],
): Promise<{ items: Array<Record<string, unknown>>; systemMessage: string } | { error: string }> {
  const run = await runner(args);
  if (!run.ok) return { error: run.stderr.trim() || "flyai 调用失败" };
  const parsed = parseEnvelope(run.stdout);
  if (!parsed.envelope) return { error: parsed.error ?? "flyai 输出解析失败" };
  const envelope = parsed.envelope;
  if (typeof envelope.status === "number" && envelope.status !== 0) {
    return { error: envelope.message || envelope.systemMessage || `flyai status=${envelope.status}` };
  }
  return { items: itemList(envelope), systemMessage: envelope.systemMessage ?? "" };
}

/** 体验模式（未配 FLYAI_API_KEY）：价格被脱敏（「¥2x」），必须如实说明而非当作实价。 */
export function isTrialMode(systemMessage: string): boolean {
  return systemMessage.includes("体验模式");
}

// ── 酒店：flyai search-hotel ──

/** 飞猪 search-hotel 合法排序值（--help 实测口径）。 */
const FLYAI_HOTEL_SORTS = new Set(["price_asc", "price_desc", "rate_desc", "distance_asc", "no_rank"]);

/** 档次 → 星级段（与 travel-live-pricing 的 HOTEL_TIER_STARS 同口径）；仅在用户明确表达档次时使用。 */
function tierStars(tier: string | undefined): string | null {
  if (tier === "budget") return "1,2";
  if (tier === "mid") return "3,4";
  if (tier === "luxury") return "5";
  return null;
}

/**
 * QuoteRequest → flyai search-hotel CLI 参数（酒店两个报价源共用）。
 *
 * 动态原则：所有筛选都来自 req.filters / req.tier / req.hotelName——用户没提的
 * 条件一律不进参数，绝不写死排序或星级。排序缺省 no_rank（平台相关度），
 * 由飞猪按查询相关度混排；按价格升序只有在用户要「便宜」时才出现。
 */
export function flyAiHotelSearchArgs(req: QuoteRequest): string[] {
  const city = (req.city || req.to || "").trim();
  const args = ["search-hotel", "--dest-name", city];
  const f = req.filters ?? {};
  // 定向酒店名与特色关键词合并进 key-words（如「亚特兰蒂斯」+「海景房」）
  const keywords = [req.hotelName?.trim(), f.keywords?.trim()].filter(Boolean).join(" ");
  if (keywords) args.push("--key-words", keywords);
  if (f.poiName?.trim()) args.push("--poi-name", f.poiName.trim());
  const stars = f.hotelStars?.trim() || tierStars(req.tier);
  if (stars) args.push("--hotel-stars", stars);
  if (f.hotelTypes?.trim()) args.push("--hotel-types", f.hotelTypes.trim());
  if (typeof f.maxPrice === "number" && Number.isFinite(f.maxPrice) && f.maxPrice > 0) {
    args.push("--max-price", String(Math.round(f.maxPrice)));
  }
  const sort = f.sort && FLYAI_HOTEL_SORTS.has(f.sort) ? f.sort : "no_rank";
  args.push("--sort", sort);
  if (req.checkInDate) args.push("--check-in-date", req.checkInDate.slice(0, 10));
  if (req.checkOutDate) args.push("--check-out-date", req.checkOutDate.slice(0, 10));
  return args;
}

export function createFlyAiHotelSource(runner: FlyAiRunner): QuoteSource {
  const id = "flyai.hotel";
  return {
    id,
    label: SOURCE_LABEL,
    supports: (t: QuoteType) => t === "hotel",
    async fetch(req: QuoteRequest): Promise<QuoteSourceResult> {
      const city = (req.city || req.to || "").trim();
      if (!city) return { ok: true, quotes: [], note: `${SOURCE_LABEL} 不处理该查询（缺 city）` };
      const args = flyAiHotelSearchArgs(req);

      const res = await callFlyAi(runner, args);
      if ("error" in res) return { ok: false, error: `${SOURCE_LABEL}：${res.error}` };

      const now = Date.now();
      const nights = nightsBetween(req.checkInDate, req.checkOutDate);
      const trial = isTrialMode(res.systemMessage);
      const note = trial ? "飞猪体验模式报价（部分结果受限，以飞猪下单页实价为准）" : "飞猪实时报价，以飞猪下单页实价为准";
      const quotes: TravelQuote[] = [];
      for (const item of res.items) {
        const name = strOf(item, "name");
        const price = parsePriceCny(item.price ?? item.adultPrice);
        if (!name || !Number.isFinite(price) || price <= 0) continue;
        const rating = parsePriceCny(item.rate ?? item.score);
        quotes.push({
          source: id,
          sourceLabel: SOURCE_LABEL,
          type: "hotel",
          name,
          to: city,
          checkInDate: req.checkInDate,
          seat: strOf(item, "star") || undefined,
          amountCny: Math.round(price),
          nights,
          currency: "CNY",
          priceSource: "api",
          bookingUrl: strOf(item, "detailUrl") || undefined,
          mainPicUrl: strOf(item, "mainPic") || undefined,
          rating: Number.isFinite(rating) && rating > 0 ? rating : undefined,
          note,
          fetchedAt: now,
        });
      }
      if (quotes.length === 0 && trial) {
        return { ok: false, error: `${SOURCE_LABEL} 体验模式价格已脱敏，未取到可报价项（配置 FLYAI_API_KEY 解锁实价）` };
      }
      return { ok: true, quotes, note: quotes.length > 0 ? undefined : `${SOURCE_LABEL} 本次未取到报价` };
    },
  };
}

// ── 机票 / 火车票：flyai search-flight / search-train（同一信封与航段结构） ──

function createFlyAiJourneySource(runner: FlyAiRunner, type: "flight" | "train"): QuoteSource {
  const id = `flyai.${type}`;
  const cmd = type === "flight" ? "search-flight" : "search-train";
  return {
    id,
    label: SOURCE_LABEL,
    supports: (t: QuoteType) => t === type,
    async fetch(req: QuoteRequest): Promise<QuoteSourceResult> {
      const from = (req.from || "").trim();
      const to = (req.to || "").trim();
      if (!from || !to) return { ok: true, quotes: [], note: `${SOURCE_LABEL} 不处理该查询（缺 from/to）` };
      const args = [cmd, "--origin", from, "--destination", to, "--sort-type", "3"];
      const dep = (req.departTime ?? "").slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(dep)) args.push("--dep-date", dep);
      if (req.code) args.push("--transport-no", req.code);
      if (req.seat) args.push("--seat-class-name", req.seat);

      const res = await callFlyAi(runner, args);
      if ("error" in res) return { ok: false, error: `${SOURCE_LABEL}：${res.error}` };

      const now = Date.now();
      const trial = isTrialMode(res.systemMessage);
      const note = trial ? "飞猪体验模式报价（部分结果受限，以飞猪下单页实价为准）" : "飞猪实时报价，以飞猪下单页实价为准";
      const quotes: TravelQuote[] = [];
      for (const item of res.items) {
        // 文档写 adultPrice，实机（1.0.6 实测）机票返回 ticketPrice、火车票返回 price——全部试
        const price = parsePriceCny(item.adultPrice ?? item.ticketPrice ?? item.price);
        const journey = Array.isArray(item.journeys) && isRecord(item.journeys[0]) ? (item.journeys[0] as Record<string, unknown>) : null;
        const segs = journey && Array.isArray(journey.segments) ? journey.segments : [];
        // 飞猪会把中转 itinerary 的每一段都放进 segments[]：必须全读，
        // 否则「上海→吉隆坡→马累」会被写成「上海→马累直飞」（2026-12-11）。
        const legs = segs.filter(isRecord);
        const firstSeg = legs[0];
        const lastSeg = legs[legs.length - 1];
        if (!firstSeg) continue;
        const codes = legs
          .map((s) => strOf(s, "marketingTransportNo"))
          .filter(Boolean);
        if (codes.length === 0 || !Number.isFinite(price) || price <= 0) continue;
        quotes.push({
          source: id,
          sourceLabel: SOURCE_LABEL,
          type,
          code: codes.join(" / "),
          from: strOf(firstSeg, "depCityName") || from,
          to: strOf(lastSeg, "arrCityName") || to,
          departTime: strOf(firstSeg, "depDateTime") || undefined,
          arriveTime: strOf(lastSeg, "arrDateTime") || undefined,
          seat: strOf(firstSeg, "seatClassName") || req.seat,
          amountCny: Math.round(price),
          currency: "CNY",
          priceSource: "api",
          bookingUrl: strOf(item, "jumpUrl") || undefined,
          note,
          fetchedAt: now,
        });
      }
      if (quotes.length === 0 && trial) {
        return { ok: false, error: `${SOURCE_LABEL} 体验模式价格已脱敏，未取到可报价项（配置 FLYAI_API_KEY 解锁实价）` };
      }
      return { ok: true, quotes, note: quotes.length > 0 ? undefined : `${SOURCE_LABEL} 本次未取到报价` };
    },
  };
}

export function createFlyAiFlightSource(runner: FlyAiRunner): QuoteSource {
  return createFlyAiJourneySource(runner, "flight");
}

export function createFlyAiTrainSource(runner: FlyAiRunner): QuoteSource {
  return createFlyAiJourneySource(runner, "train");
}
