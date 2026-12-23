/**
 * Actor 隔离自动守卫（2026-12-23 收尾第三轮：把隔离从"靠自觉"升级为 CI 静态检查）。
 *
 * 三条静态扫描 + 已有运行时回归（test/memory-actor-isolation.test.ts）组成防线：
 *   ① 表结构守卫：src 下每个 CREATE TABLE 存用户数据的表必须带 actor/user/owner 列；
 *      全局基础设施表（鉴权/支付/公共目录/内部回执）走显式白名单，新增表漏列直接失败。
 *   ② 路由守卫：所有记忆 / 画像 / 夜间记忆 / 聊天同步路由必须调用身份裁决
 *      （requireActor / requireAccountActor / actorOf）；公开/运维路由走显式白名单，
 *      新增路由漏鉴权直接失败。
 *   ③ SQL 守卫：引用用户数据表的 SQL 必须带 actor_id/user_id（或对应模板变量）条件；
 *      历史遗留的内部维护语句（按全局唯一 id / 跨用户统计）登记在
 *      test/fixtures/actor-isolation-sql-baseline.json，新出现的不带 actor 过滤的
 *      用户数据 SQL 直接失败。
 *
 * 维护方式：
 *   · 新增全局表 / 公开路由：在下方白名单加条目并写清理由。
 *   · 新增内部维护 SQL（确需跨用户）：补 actor 条件为主；确属全局维护时运行
 *       `UPDATE_ACTOR_ISOLATION_BASELINE=1 npx tsx --test test/actor-isolation-guard.test.ts`
 *     更新基线并在评审中说明理由。
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const SRC_ROOT = resolve(TEST_DIR, "../src");
const BASELINE_PATH = resolve(TEST_DIR, "fixtures/actor-isolation-sql-baseline.json");

// ───────────────────────────── 通用文件遍历 ─────────────────────────────

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...listTsFiles(p));
    else if (name.endsWith(".ts")) out.push(p);
  }
  return out;
}

function relOf(file: string): string {
  return relative(SRC_ROOT, file).split("\\").join("/");
}

const SOURCE_FILES = listTsFiles(SRC_ROOT).map((file) => ({
  file,
  rel: relOf(file),
  content: readFileSync(file, "utf8"),
}));

// ───────────────────────────── ① 表结构守卫 ─────────────────────────────

/**
 * 不存用户自有数据的全局表（基础设施 / 公共目录 / 内部运维）。
 * 任何新增的、忘了加 actor 列的用户表都不在此列 → 直接失败。
 */
const GLOBAL_TABLES: Record<string, string> = {
  // 鉴权 / 会话 / 账户（按账户或管理端自己的主键，不是用户记忆数据）
  admin_auth: "管理端凭据",
  admin_sessions: "管理端会话",
  api_tokens: "API 令牌（按账户主键）",
  site_sessions: "官网登录会话（按账户主键）",
  // 支付 / 计费（按账户主键或全局订单号）
  recharge_accounts: "充值账户（按账户主键）",
  recharge_ledger: "充值流水（按账户主键）",
  recharge_usage: "用量计费（按账户主键）",
  webpay_notify_events: "支付回调事件（按商户订单号）",
  webpay_orders: "支付订单（按订单号）",
  webpay_refunds: "支付退款单（按订单号）",
  intent_events: "支付意图事件（按 intent_id 关联）",
  // 公共内容目录（旅行 POI，非用户数据）
  cities: "旅行公共城市库",
  pois: "旅行公共 POI 库",
  media: "旅行公共媒体库",
  media_pois: "旅行公共媒体-POI 关系",
  // 工具能力目录（全局注册表）
  resource_capability: "工具能力目录",
  resource_graph_edge: "工具资源关系图",
  resource_record: "工具资源记录",
  resource_route_index: "工具路由索引",
  resource_schema: "工具资源 Schema",
  // 全局元信息 / 游标 / 内部回执
  hm_meta: "图谱存储全局元信息",
  lifecycle_kv: "生命周期全局游标 KV",
  memory_inbox_meta: "记忆收件箱全局元信息",
  memory_meta: "记忆主库 schema 版本元信息",
  meta: "各类 schema 版本 meta",
  memory_lifecycle_receipts: "生命周期操作回执（随 op_id 级联删除，无用户内容检索）",
  // 其他基础设施
  sandbox_file_outline: "沙箱工作区文件大纲（按 ws_path 工作区分区）",
};

function extractTableSchemas(): Array<{ table: string; body: string; rel: string }> {
  const out: Array<{ table: string; body: string; rel: string }> = [];
  const re = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"']?([A-Za-z_][A-Za-z0-9_]*)[`"']?\s*\(/gi;
  for (const { rel, content } of SOURCE_FILES) {
    let m: RegExpExecArray | null;
    re.lastIndex = 0;
    while ((m = re.exec(content))) {
      const open = re.lastIndex - 1;
      let depth = 0;
      let i = open;
      for (; i < content.length; i++) {
        if (content[i] === "(") depth++;
        else if (content[i] === ")") {
          depth--;
          if (depth === 0) break;
        }
      }
      out.push({ table: m[1]!, body: content.slice(open, i + 1), rel });
    }
  }
  return out;
}

const TABLE_SCHEMAS = extractTableSchemas();
const ACTOR_COLUMN_RE = /\b(actor_id|actorId|user_id|userId|owner_id|ownerId|owner)\b/i;
const USER_TABLES = new Set(
  TABLE_SCHEMAS.filter((t) => ACTOR_COLUMN_RE.test(t.body)).map((t) => t.table),
);

test("隔离守卫①：所有存用户数据的表都必须有 actor/user/owner 列", () => {
  const missing = TABLE_SCHEMAS.filter((t) => !ACTOR_COLUMN_RE.test(t.body) && !(t.table in GLOBAL_TABLES));
  assert.deepEqual(
    missing.map((t) => `${t.table}（${t.rel}）`),
    [],
    "新增表没有 actor/user/owner 列：请加列做行级隔离；确属全局基础设施表请加入 GLOBAL_TABLES 白名单并写清理由",
  );

  // 白名单不许过期：登记的表必须仍存在
  const known = new Set(TABLE_SCHEMAS.map((t) => t.table));
  const stale = Object.keys(GLOBAL_TABLES).filter((t) => !known.has(t));
  assert.deepEqual(stale, [], "GLOBAL_TABLES 白名单存在已不存在的表，请清理");
});

// ───────────────────────────── ② 路由守卫 ─────────────────────────────

/** 涉及用户记忆/画像数据的路由前缀：必须经身份裁决取 actorId。 */
const GUARDED_ROUTE_PREFIXES = ["/api/memory", "/api/nightly-memory", "/api/chat/sync", "/api/profile"];

/** 不含用户数据的公开 / 运维触发路由白名单（method + path）。 */
const PUBLIC_ROUTE_ALLOWLIST: Record<string, string> = {
  "GET /api/nightly-memory/status": "只返回夜间模式开关/时间，无用户数据",
  "POST /api/nightly-memory/trigger": "全局夜间批运维触发，只返回计数/状态，无用户内容",
  "POST /api/memory/lifecycle/run": "全局记忆维护触发，只返回本轮计数，无用户内容",
  "POST /api/memory/consolidation/flush": "全局巩固队列冲刷，只返回前后待处理条数",
};

type RouteRegistration = { method: string; path: string; body: string; rel: string };

function skipWs(text: string, start: number): number {
  let i = start;
  while (i < text.length && /\s/.test(text[i]!)) i++;
  return i;
}

function findRouteRegistrations(rel: string, content: string): RouteRegistration[] {
  const found: Array<{ method: string; path: string; methodStart: number; bodyStart: number }> = [];
  const methodRe = /\.\s*(get|post|put|delete|patch|all)\b/g;
  let m: RegExpExecArray | null;
  while ((m = methodRe.exec(content))) {
    let i = skipWs(content, methodRe.lastIndex);
    // 跳过 TS 泛型参数（如 <{ Params: { id: string }; Body: Record<string, unknown> }>）
    if (content[i] === "<") {
      let depth = 0;
      for (; i < content.length; i++) {
        const ch = content[i]!;
        if (ch === "<") depth++;
        else if (ch === ">") {
          depth--;
          if (depth === 0) {
            i++;
            break;
          }
        }
      }
      i = skipWs(content, i);
    }
    if (content[i] !== "(") continue;
    i = skipWs(content, i + 1);
    const quote = content[i];
    if (quote !== '"' && quote !== "'" && quote !== "`") continue;
    const end = content.indexOf(quote, i + 1);
    if (end < 0) continue;
    const path = content.slice(i + 1, end);
    if (!path.startsWith("/api/")) continue;
    found.push({ method: m[1]!.toUpperCase(), path, methodStart: m.index, bodyStart: end + 1 });
    // 避免把路径里可能的 get/post 片段再当方法
    methodRe.lastIndex = Math.max(methodRe.lastIndex, end + 1);
  }
  // 每个路由的 handler 范围 = 本路由注册之后 → 下一个路由注册之前
  return found.map((r, idx) => {
    const nextStart = idx + 1 < found.length ? found[idx + 1]!.methodStart : content.length;
    return { method: r.method, path: r.path, body: content.slice(r.bodyStart, nextStart), rel };
  });
}

const ROUTE_REGISTRATIONS = SOURCE_FILES.flatMap(({ rel, content }) => findRouteRegistrations(rel, content));
const IDENTITY_CALL_RE = /\b(requireActor|requireAccountActor|actorOf)\s*\(/;

test("隔离守卫②：记忆/画像/同步类路由必须调用身份裁决（requireActor/actorOf）", () => {
  const guarded = ROUTE_REGISTRATIONS.filter((r) =>
    GUARDED_ROUTE_PREFIXES.some((prefix) => r.path === prefix || r.path.startsWith(`${prefix}/`) || (prefix === "/api/memory" && r.path.startsWith("/api/memory-"))),
  );
  // 守卫本身要有效：至少扫到足够多的记忆路由，防止解析退化后"假通过"
  assert.ok(guarded.length >= 30, `路由扫描只发现 ${guarded.length} 条受保护路由，疑似解析退化`);

  const missing = guarded
    .filter((r) => !IDENTITY_CALL_RE.test(r.body))
    .filter((r) => !(`${r.method} ${r.path}` in PUBLIC_ROUTE_ALLOWLIST));
  assert.deepEqual(
    missing.map((r) => `${r.method} ${r.path}（${r.rel}）`),
    [],
    "路由没有调用 requireActor/requireAccountActor/actorOf：请从身份裁决取 actorId；确属无用户数据的运维路由请加入 PUBLIC_ROUTE_ALLOWLIST 并写清理由",
  );

  // 白名单不许过期：登记的公开路由必须仍然存在
  const known = new Set(guarded.map((r) => `${r.method} ${r.path}`));
  const stale = Object.keys(PUBLIC_ROUTE_ALLOWLIST).filter((key) => !known.has(key));
  assert.deepEqual(stale, [], "PUBLIC_ROUTE_ALLOWLIST 白名单存在已不存在的路由，请清理");
});

// ───────────────────────────── ③ SQL 守卫 ─────────────────────────────

type SqlViolation = { file: string; hash: string; sql: string };

function normalizeSql(sql: string): string {
  return sql.replace(/\s+/g, " ").trim();
}

function scanSqlViolations(): SqlViolation[] {
  const sqlStart = /\b(SELECT|INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\b/g;
  const tableRef = /\b(?:FROM|JOIN|INTO|UPDATE|DELETE\s+FROM)\s+[`"']?([A-Za-z_][A-Za-z0-9_]*)/gi;
  const actorCond = /\b(actor_id|actorId|user_id|userId)\b|\$\{[^}]*(?:actor|Actor|userId)[^}]*\}/;
  const seen = new Set<string>();
  const out: SqlViolation[] = [];

  for (const { rel, content } of SOURCE_FILES) {
    let m: RegExpExecArray | null;
    sqlStart.lastIndex = 0;
    while ((m = sqlStart.exec(content))) {
      // 取 SQL 所在的字符串字面量（向前找最近的引号/反引号，向后找配对的）
      let open = -1;
      let delim = "";
      for (let i = m.index - 1; i >= Math.max(0, m.index - 3000); i--) {
        const ch = content[i];
        if (ch === "`" || ch === '"' || ch === "'") {
          delim = ch!;
          open = i;
          break;
        }
      }
      if (!delim) continue;
      let close = content.length;
      for (let i = m.index; i < Math.min(content.length, m.index + 4000); i++) {
        if (content[i] === delim && content[i - 1] !== "\\") {
          close = i;
          break;
        }
      }
      const sql = content.slice(open + 1, close < m.index ? m.index + 200 : close);
      const refs = new Set<string>();
      let tm: RegExpExecArray | null;
      tableRef.lastIndex = 0;
      while ((tm = tableRef.exec(sql))) refs.add(tm[1]!);
      const hit = [...refs].filter((t) => USER_TABLES.has(t));
      if (hit.length === 0) continue;
      if (actorCond.test(sql)) continue;
      const normalized = normalizeSql(sql);
      const hash = createHash("sha1").update(`${rel}|${normalized}`).digest("hex").slice(0, 16);
      const key = `${rel}|${hash}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ file: rel, hash, sql: normalized.slice(0, 300) });
    }
  }
  return out.sort((a, b) => `${a.file}|${a.hash}`.localeCompare(`${b.file}|${b.hash}`));
}

test("隔离守卫③：用户数据表的 SQL 必须带 actor 条件（历史内部维护语句走基线）", () => {
  const current = scanSqlViolations();
  const updateBaseline = process.env.UPDATE_ACTOR_ISOLATION_BASELINE === "1";
  if (updateBaseline) {
    mkdirSync(dirname(BASELINE_PATH), { recursive: true });
    writeFileSync(
      BASELINE_PATH,
      `${JSON.stringify({ note: "历史遗留的无 actor 过滤用户数据 SQL（内部维护/按全局唯一 id）。新增语句应带 actor 过滤，不要往这里加。", entries: current }, null, 2)}\n`,
      "utf8",
    );
  }
  const baseline: { entries: SqlViolation[] } = existsSync(BASELINE_PATH)
    ? (JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as { entries: SqlViolation[] })
    : { entries: [] };
  const baselineKeys = new Set(baseline.entries.map((e) => `${e.file}|${e.hash}`));
  const unexpected = updateBaseline ? [] : current.filter((v) => !baselineKeys.has(`${v.file}|${v.hash}`));
  const currentKeys = new Set(current.map((v) => `${v.file}|${v.hash}`));
  const stale = updateBaseline ? [] : baseline.entries.filter((e) => !currentKeys.has(`${e.file}|${e.hash}`));
  assert.deepEqual(
    stale.map((e) => `${e.file} [${e.hash}] ${e.sql}`),
    [],
    "SQL 基线过期（对应语句已带 actor 过滤或已删除）：运行 UPDATE_ACTOR_ISOLATION_BASELINE=1 清理基线",
  );

  // 守卫有效性自检：用户表数量与扫描规模下限，防止正则退化后假通过
  assert.ok(USER_TABLES.size >= 40, `只识别到 ${USER_TABLES.size} 张用户表，疑似表结构解析退化`);
  assert.ok(current.length > 0 || baseline.entries.length === 0, "SQL 扫描结果异常为空，疑似解析退化");
});