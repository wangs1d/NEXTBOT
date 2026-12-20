/**
 * 账号隔离 · 静态守门（2026-12-17）。
 *
 * 项目没有 ESLint 配置，用测试钉死（与 travel-map-routes.test.ts 同一套路）：
 * 凡 `src/routes/http/` 下的路由文件，**不得**从 `request.query` / `request.body`
 * 里**读取** `userId` / `actorId` 作为归属——身份只能来自 `http/request-actor.ts`
 * 的 `requireActor` / `actorOf`（周界裁决结果）。
 *
 * 只匹配"读取"形态（`(…).actorId` / `request.query.userId` / 解构赋值），
 * `as { actorId?: string }` 这类纯类型标注不算。
 *
 * 白名单（每条都必须有理由；新增前先问：这真是平台侧/机器通道能力吗？）：
 *  - admin-console.ts          管理后台：跨用户是职能，全部接口 requireAdmin；
 *  - life-signals.ts           读路径参数只为比对「与裁决身份不一致 → 403」，不参与归属；
 *  - phone-bridge-captures.ts  手机桥接上传：PHONE_BRIDGE_TOKEN 机器通道，无登录态，
 *                              actorId 只是落盘分区的标签（单租户桥接，文档已注明）。
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROUTES_DIR = join(process.cwd(), "src", "routes", "http");

const ALLOWED = new Set([
  "admin-console.ts",
  "life-signals.ts",
  "phone-bridge-captures.ts",
]);

/** 载荷里"读取"身份字段的三种形态 */
const RAW_IDENTITY_READ =
  /(?:\)\s*\.\s*(?:actorId|userId)\b)|(?:\b(?:request|req)\??\.(?:query|body)\??\.(?:actorId|userId)\b)|(?:const\s*\{\s*[^}]*\b(?:userId|actorId)\b[^}]*\}\s*=\s*(?:request|req)\.(?:query|body)\b)/;

function listRouteFiles(dir: string): string[] {
  return readdirSync(dir)
    .filter((n) => n.endsWith(".ts"))
    .map((n) => join(dir, n))
    .filter((p) => statSync(p).isFile());
}

test("routes/http：不得从请求载荷里读 userId / actorId 作归属（白名单外一律失败）", () => {
  const offenders: string[] = [];
  for (const file of listRouteFiles(ROUTES_DIR)) {
    const name = file.slice(ROUTES_DIR.length + 1);
    if (ALLOWED.has(name)) continue;
    // 去掉注释行，避免文档里举例的 `?userId=` 触发
    const code = readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join("\n");
    if (RAW_IDENTITY_READ.test(code)) offenders.push(name);
  }
  assert.deepEqual(
    offenders,
    [],
    "这些路由仍在读载荷里的身份字段；请改用 http/request-actor.ts 的 requireActor / actorOf。" +
      "确属平台侧/机器通道能力才可加入白名单，并在文件头写明理由。",
  );
});

/**
 * 归属校验下沉（2026-12-18）：路由层不得再调用不带 actor 的资源级 service 方法
 * （`getTask(taskId)` / `getProfile(sessionId)` / `listForSession(sessionId)` …），
 * 一律走 `*ForActor(actorId, …)`，由 service 在数据访问层判定归属。
 */
const RAW_SERVICE_CALL =
  /\b(?:scheduleTaskService|companionService|moodInferenceService)\s*\.\s*(?:getTask|updateTask|deleteTask|skipOccurrence|rescheduleOccurrence|clearOccurrenceExceptions|triggerNow|completeTask|snoozeTask|listRuns|listTasksBySession|listTaskViewsBySession|createTask|getProfile|upsertProfile|getGreetingMessage|addPriceWatch|listPriceWatches|listForSession|dailyAggregates|todayMood)\s*\(/;

test("routes/http：不得调用无 actor 的资源级 service 方法（必须走 *ForActor）", () => {
  const offenders: string[] = [];
  for (const file of listRouteFiles(ROUTES_DIR)) {
    const name = file.slice(ROUTES_DIR.length + 1);
    // 去掉注释行，避免文档里举例的方法名触发
    const code = readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
      .join("\n");
    const match = code.match(RAW_SERVICE_CALL);
    if (match) offenders.push(`${name}: ${match[0]}`);
  }
  assert.deepEqual(
    offenders,
    [],
    "这些路由仍在调用不带 actor 的 service 方法；请改用 *ForActor(actorId, …)，" +
      "让归属校验落在数据访问层（service / 存储层）。",
  );
});
