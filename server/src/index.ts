import { loadServerEnv } from "./config/load-server-env.js";
import { setupGlobalHttpAgent } from "./config/http-agent.js";
import { exitIfDevPortInUse, isDevListenConflict } from "./utils/port-in-use.js";
import { getRuntimeConfig, getRuntimeTopologyConfig, getServerEdition, getHttpsRuntimeConfig } from "./config/env.js";
import { writeServerInstance } from "./config/server-instance.js";
import { startDevHttpsListener } from "./utils/dev-https.js";

// 必须显式调用：tsc 会消除只 import 不引用的语句，构建产物靠这行才读 .env / .env.local（幂等）。
loadServerEnv();

// remote 拓扑下本入口（embedded 单进程形态）不再使用：改用 runtime-main + gateway-main，
// 否则会出现双世界装配与 sidecar 端口冲突。
if (getRuntimeTopologyConfig().mode === "remote") {
  console.error(
    "[server] RUNTIME_MODE=remote 下请运行 runtime 进程与 gateway：npm run start:runtime / start:gateway（开发态 npm run dev:remote）",
  );
  process.exit(2);
}

// ─── 全局 HTTP Agent 配置：必须在第一次 fetch 之前执行 ───
// 配置 undici 连接池 / keepAlive / strictContentLength=false，
// 从根源上减少 undici Parser 在 socket 异常关闭时抛出 AssertionError 的频率。
setupGlobalHttpAgent();

// ─── 数字人服务随后端进程拉起（2026-11-28 下沉到进程自身） ───
// 之前钩子只挂在 dev-all / start-with-gateway 两条启动链，tsx watch 直跑
// 后端时绕过了它们。现在任何启动路径都会带起 8765；detached + 幂等，
// 8765 已占用时复用，无 GPU Python 时静默跳过，绝不阻断 :3000。
startDigitalHumanAutostart();
import {
  createExternalChatProviderFromEnv,
  resolvePrimaryExternalModelBinding,
} from "./external-model/index.js";
import { createAppServices } from "./bootstrap/create-app-services.js";
import { beginBoot, markBootDone, markBootStopping, measureBootStage } from "./bootstrap/boot-readiness.js";
import { initializeRuntimeState } from "./bootstrap/initialize-runtime-state.js";
import { logTravelSourceHealth } from "./skills/travel-planning/source-health-check.js";
import { startOpenClawModelSyncWatcher } from "./services/openclaw-config-sync.js";
import {
  isWechatClawBridgeEnabled,
  readWechatClawBridgeConfig,
} from "./services/wechat-claw-bridge-service.js";
import { isWechatClawFeatureEnabled } from "./services/openclaw-gateway-client.js";
import { isTcpPortInUse } from "./utils/port-in-use.js";
import { startAdaptiveConcurrency, stopAdaptiveConcurrency } from "./services/concurrency-limiter.js";
import { initResourcePool } from "./services/resource-pool.js";
import { initClusterRouter } from "./services/cluster-router.js";
import { resolveEmbeddingEndpoint } from "./services/openai-embedding-client.js";
import { stopClientUpdatePusher } from "./services/client-update-pusher.js";
import { backgroundScheduler } from "./services/background-scheduler.js";
import { startDigitalHumanAutostart } from "./services/digital-human-autostart.js";

// server/.env + server/.env.local 已在 load-server-env.ts 模块加载时自动执行

// ─── 提前声明 shutdown（避免 uncaughtException 触发时遇到 const 暂时性死区） ───
let shutdown: (() => void) | null = null;

// ─── 全局异常处理：防止未捕获异常导致进程意外崩溃 ───

// 判定是否为 undici HTTP parser 在 socket 异常关闭时抛出的良性断言错误。
// 这类错误源自 node:internal/deps/undici 的 Parser.finish / onHttpSocketEnd，
// 属于网络层偶发问题（对端在响应未完成时 RST 或 FIN），与业务逻辑无关，
// 且从 socket 事件回调同步抛出、无法被业务 try/catch 捕获。
// 若让这类错误触发 shutdown，会因一次外部网络抖动拖垮整个后端。
function isBenignUndiciParserError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const stack = err.stack ?? "";
  if (!stack.includes("node:internal/deps/undici")) return false;
  // 典型特征：AssertionError [ERR_ASSERTION]: false == true
  // 或 stack 中出现 Parser.finish / onHttpSocketEnd
  return (
    err.name === "AssertionError" ||
    stack.includes("Parser.finish") ||
    stack.includes("onHttpSocketEnd")
  );
}

process.on("uncaughtException", (err: Error) => {
  // undici parser 的良性断言错误：仅记录警告，不退出进程，不触发 shutdown
  if (isBenignUndiciParserError(err)) {
    console.warn(
      "[WARN] swallowed benign undici parser error (socket closed mid-response):",
      err.message,
    );
    return;
  }
  console.error("[FATAL] uncaughtException:", err.message || err);
  console.error(err.stack || "(no stack)");
  // 记录错误后优雅退出，让外部进程管理器（如 node --watch / pm2）决定是否重启
  shutdown?.();
  setTimeout(() => process.exit(1), 2000).unref();
});

process.on("unhandledRejection", (reason: unknown, promise: Promise<unknown>) => {
  const msg = reason instanceof Error ? reason.message : String(reason ?? "unknown");
  const stack = reason instanceof Error ? reason.stack ?? "" : "";
  console.error("[WARN] unhandledRejection:", msg);
  // 不退出进程，仅记录警告；如果是严重错误会触发后续的 uncaughtException
});

await (process.env.NEXTBOT_SOCKET_FROM_PARENT === "1" ? Promise.resolve() : exitIfDevPortInUse(getRuntimeConfig().port));

const runtime = getRuntimeConfig();
const externalChatProbe = createExternalChatProviderFromEnv();
if (externalChatProbe?.isEnabled()) {
  // 日志里的模型名按 provider 自己的键位取（此前只认 MOONSHOT/OPENAI/MINIMAX，
  // 配 deepseek 时会打出别家的模型名，看着像 provider 没生效）。
  const probeModel =
    resolvePrimaryExternalModelBinding()?.model ??
    process.env.MOONSHOT_MODEL ??
    process.env.OPENAI_MODEL ??
    process.env.MINIMAX_MODEL ??
    "default";
  console.log(
    `[external-model] 已启用 ${externalChatProbe.displayLabel}（${probeModel}）`,
  );
} else {
  console.warn(
    "[external-model] 未启用：请在 server/.env 配置 MOONSHOT_API_KEY / MINIMAX_API_KEY / DEEPSEEK_API_KEY 或 OPENAI_API_KEY 后重启服务",
  );
}
const socketFromParent = process.env.NEXTBOT_SOCKET_FROM_PARENT === "1";
beginBoot();
const services = await measureBootStage("composition", () => createAppServices({ socketMode: socketFromParent }));
if (socketFromParent) {
  // 端口由 supervisor 持有：把路由装好再通知它放连接，之后逐条喂 socket。
  await services.app.ready();
  process.send?.({ type: "ready" });
  process.on("message", (msg: { type?: string } | null, socket: import("node:net").Socket | undefined) => {
    if (msg?.type === "socket" && socket) services.app.server.emit("connection", socket);
  });
  // supervisor 死了就跟着退，避免孤儿进程占着数据根
  process.on("disconnect", () => {
    shutdown?.();
    setTimeout(() => process.exit(0), 1_000).unref();
  });
} else {
  try {
    await services.app.listen({
      port: runtime.port,
      host: runtime.host,
    });
  } catch (err) {
    if (isDevListenConflict(err)) process.exit(0);
    throw err;
  }
  // 身份档案：端口被谁、用哪个数据根占着（启动器与 watchdog 据此做异数据根互斥）
  writeServerInstance(runtime.port, "embedded");
}

// 端口先开：/health 立即可答（带 ready 标记），其余路由在就绪闸后放行；初始化失败则退出进程。
try {
  await measureBootStage("runtime-state", () => initializeRuntimeState(services));
} catch (err) {
  services.app.log.error(
    `[boot] 运行状态初始化失败，进程退出：${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
  );
  process.exit(1);
}
markBootDone();

// ─── 旅游数据源启动自检（2026-10-27）：把「静默降级」变启动期显式告警 ───
// 10-15 至 10-27 事故链（FSQ key 从未配置 / Nominatim 不可达 / 高德冒充国际地名）
// 的共同根因是降级无告警；此处并行探活 5 个外部源打一张健康表，缺配置当场给修复指引。
void logTravelSourceHealth();

// ─── HTTPS 双监听：浏览器访问 https://<本机IP>:3443/chat 时地址栏不再显示"不安全" ───
// 与 HTTP 同实例同路由（含 wss）；HTTP 端口行为零变化，Flutter/WS 客户端不受影响。
// 失败（无 openssl / 端口占用 / 自动信任被拒）只降级提示，不阻塞启动。
let devHttpsHandle: Awaited<ReturnType<typeof startDevHttpsListener>> = null;
try {
  devHttpsHandle = await startDevHttpsListener(services.app, getHttpsRuntimeConfig(), (line) =>
    services.app.log.info(line),
  );
} catch (err) {
  services.app.log.warn(`[https] HTTPS 监听启动失败，回退纯 HTTP：${err instanceof Error ? err.message : String(err)}`);
}

// ─── Webhook: Agent 上线事件（通过 HookBus 自动外推） ───
services.hookBus.emit("agent.online", {
  port: runtime.port,
  version: "1.0",
  uptime: new Date().toISOString(),
});

// 发行版本横幅（打包冒烟会断言本行，用于证明 .env 的 NEXTBOT_EDITION 真实生效）
services.app.log.info(
  `[edition] NEXTBOT_EDITION=${getServerEdition()} —— ${
    getServerEdition() === "oss"
      ? "开源版：内测独占能力（旅游/虚拟电话/好友/比价/社交外联/手机桥接）已剔除"
      : "内测版：能力全量"
  }`,
);

// 先量一次机器真实容量（cgroup 优先），之后闸口与淘汰都是同步读
void initResourcePool();
// 集群节点注册表（NEXTBOT_NODES；未设时只有自己，路由直通）
initClusterRouter();
// 并发闸心跳：AIMD 判决与资源池机器上限取交集下发，同时清扫超时空闲的常驻缓存
startAdaptiveConcurrency();

const stopOpenClawModelSync = isWechatClawBridgeEnabled(process.env)
  ? (() => {
      const bridge = readWechatClawBridgeConfig(process.env);
      console.log(
        `[wechat-claw] 消息桥已启用 → POST http://127.0.0.1:${bridge.serverPort}/integrations/wechat-claw/bridge/chat（OpenClaw 插件 before_dispatch）`,
      );
      if (isWechatClawFeatureEnabled(process.env)) {
        const gwPort = Number(
          process.env.OPENCLAW_GATEWAY_WS_URL?.match(/:(\d+)/)?.[1] ?? "18789",
        );
        void isTcpPortInUse(gwPort, "127.0.0.1").then((inUse) => {
          if (!inUse) {
            console.warn(
              `[wechat-claw] Gateway 未在 127.0.0.1:${gwPort} 监听，微信将无法回复。请重启 dev:all 或单独运行: openclaw gateway`,
            );
          }
        });
      }
      return () => {};
    })()
  : startOpenClawModelSyncWatcher(process.env);

let shutdownStarted = false;
const performShutdown = (): void => {
  if (shutdownStarted) return;
  shutdownStarted = true;
  markBootStopping();
  const deadline = setTimeout(() => {
    services.app.log.error("[shutdown] exceeded 15s drain deadline");
    process.exit(1);
  }, 15_000);
  deadline.unref();
  // ─── Webhook: Agent 下线事件（通过 HookBus 自动外推） ───
  services.hookBus.emit("agent.offline", {
    port: runtime.port,
    reason: "graceful_shutdown",
    timestamp: new Date().toISOString(),
  });
  // 统一记忆写入者：关停前尽力补一次候选整合（队列已持久化，失败也不丢数据）
  const flushMemory = async () => {
    const { getMemoryConsolidationService } = await import("./services/memory-consolidation-service.js");
    await getMemoryConsolidationService()?.flushAll();
  };
  services.webhookService.stop();
  stopClientUpdatePusher();
  stopOpenClawModelSync();
  // 统一后台调度器：一次停掉全部已迁移的周期任务（错峰/降频调度的那些）。
  backgroundScheduler.stopAll();
  stopAdaptiveConcurrency();
  // 重启预告（2026-11-18 手机端「老是重连」治理）：先广播一帧，再用
  // 1001(Going Away) + reason=server_restart 关闭全部 WS。客户端据此走 ~1s
  // 快重连，不会把这次发版当成网络故障按 2s→30s 指数退避干等。
  try {
    services.wsConnectionRegistry.broadcastAll(
      JSON.stringify({
        type: "server.restarting",
        payload: {
          reason: "deploy",
          retryAfterMs: 800,
          at: new Date().toISOString(),
        },
      }),
    );
    services.wsConnectionRegistry.closeAll(1001, "server_restart");
  } catch {
    /* 关闭广播失败不阻塞进程退出 */
  }
  void Promise.allSettled([flushMemory(), devHttpsHandle?.close(), services.app.close()]).then(results => {
    clearTimeout(deadline);
    const failures = results.filter(result => result.status === "rejected");
    for (const failure of failures) services.app.log.error(failure, "[shutdown] resource cleanup failed");
    process.exit(failures.length ? 1 : 0);
  });
};
shutdown = performShutdown;
process.once("SIGINT", performShutdown);
process.once("SIGTERM", performShutdown);
const worldStandalone = process.env.AGENT_WORLD_STANDALONE_URL?.trim() || "http://127.0.0.1:3333";
console.log(
  `[dev] server http://127.0.0.1:${runtime.port} | Agent World ${worldStandalone}`,
);
