import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { resolveActorId } from "../../../agent/actor-id.js";
import { getTaskPlanStore, taskPlanKey } from "../../../agent/task-plan-store.js";
import { requestBrowserHumanHandoff } from "../../../services/browser-runtime/browser-human-handoff.js";
import type { SharedBrowserCoordinator } from "../../../services/shared-browser-coordinator.js";
import type { ToolContext, ToolHandler, ToolRegistry } from "../../tool-registry.js";
import {
  HOME_ACTIONS,
  HOME_ACTION_SKILLS,
  HOME_TOOL_NAME,
  type HomeAction,
} from "./chat-tools.js";
import {
  ensureFreshHaConfig,
  HOME_CONFIG_FILENAME,
  homeConfigFilePath,
  isHaOAuthConfig,
} from "./ha-oauth.js";

/**
 * 智能家居复合工具 `home` 的实现层（2026-12-22）。
 *
 * 架构：NextBot 不直接对接米家/美的/海尔/Matter… 的云端协议，而是把所有设备接入
 * 用户的 Home Assistant（HA），本工具用 HA REST API 做统一适配：
 *   - 配置：<数据根>/home-assistant.json（{url, token}，由 action=configure 校验后写入；
 *     环境变量 NEXTBOT_HOME_ASSISTANT_URL / NEXTBOT_HOME_ASSISTANT_TOKEN 优先）
 *   - 认证：Authorization: Bearer <HA 长期访问令牌>
 *   - 端点：GET /api/config、GET /api/states、GET /api/states/{id}、
 *     POST /api/services/{domain}/{service}、POST /api/template、
 *     GET /api/config/config_entries/entry（可选）
 *
 * 分派原则（与 bluetooth 模块同款）：
 *   1. action 白名单 + 同义别名归一（list/查询/states… → 规范 action），未知 action 报中文错误并给可选清单；
 *   2. 每个 action 显式读字段（entity/domain/area/keyword/scene/url/token…），options/args 合并进查找表；
 *   3. control：按实体 domain（climate/light/switch/cover/fan/lock/vacuum/media_player/humidifier/
 *      water_heater/scene/script/button/input_xxx/siren/number/select/text）把「字段/operation」
 *      翻译成 HA 服务调用计划 + 预期状态；先做范围/模式校验（报错带可用值），
 *      执行后轮询 /api/states/{id} 校验预期是否达成，回执带 before/after/verified；
 *   4. 任何失败返回 { ok:false, error, hint? }，提示下一步（先 entities / state / configure）。
 */

type Bag = Record<string, unknown>;
type Lk = Map<string, unknown>;

// ═══════════════════════════════════════════════════════════════════
// 常量
// ═══════════════════════════════════════════════════════════════════

const ACTIONS: ReadonlySet<string> = new Set(HOME_ACTIONS);

/** action 别名（高命中率：模型写 list/states/查询… 都归一） */
const ACTION_ALIASES: Readonly<Record<string, HomeAction>> = {
  status: "status",
  state: "status",
  state_of_connection: "status",
  health: "status",
  check: "status",
  info: "status",
  ping: "status",
  config: "status",
  connection: "status",
  状态: "status",
  连接状态: "status",
  检查: "status",
  检查连接: "status",
  连接检测: "status",

  configure: "configure",
  config_ha: "configure",
  setup: "configure",
  connect: "configure",
  login: "configure",
  save: "configure",
  setconfig: "configure",
  set_config: "configure",
  配置: "configure",
  连接: "configure",
  连接ha: "configure",
  连接家居: "configure",
  配置ha: "configure",
  保存配置: "configure",

  areas: "areas",
  area: "areas",
  rooms: "areas",
  room: "areas",
  listareas: "areas",
  list_areas: "areas",
  listrooms: "areas",
  房间: "areas",
  区域: "areas",
  房间列表: "areas",
  列出房间: "areas",
  列出区域: "areas",

  entities: "entities",
  entity: "entities",
  devices: "entities",
  device: "entities",
  list: "entities",
  listdevices: "entities",
  list_devices: "entities",
  listentities: "entities",
  list_entities: "entities",
  search: "entities",
  find: "entities",
  discover: "entities",
  query: "entities",
  lookup: "entities",
  设备: "entities",
  设备列表: "entities",
  列出设备: "entities",
  列出实体: "entities",
  实体: "entities",
  实体列表: "entities",
  查询设备: "entities",
  搜索设备: "entities",
  所有设备: "entities",
  家电列表: "entities",

  get_state: "state",
  getstate: "state",
  entitystate: "state",
  entity_state: "state",
  entityinfo: "state",
  entity_info: "state",
  detail: "state",
  describe: "state",
  查询状态: "state",
  设备状态: "state",
  实体状态: "state",
  状态查询: "state",
  查看设备: "state",
  查看状态: "state",

  control: "control",
  set: "control",
  setstate: "control",
  set_state: "control",
  actuator: "control",
  actuate: "control",
  operate: "control",
  exec: "control",
  execute: "control",
  run: "control",
  command: "control",
  turnon: "control",
  turn_on: "control",
  turnoff: "control",
  turn_off: "control",
  toggle: "control",
  控制: "control",
  控制设备: "control",
  打开: "control",
  关闭: "control",
  开: "control",
  关: "control",
  开关: "control",
  开启: "control",
  设置: "control",
  调节: "control",
  调温: "control",
  调亮度: "control",
  调光: "control",

  scenes: "scenes",
  scene: "scenes",
  listscenes: "scenes",
  list_scenes: "scenes",
  scenarios: "scenes",
  场景: "scenes",
  场景列表: "scenes",
  列出场景: "scenes",
  查询场景: "scenes",

  run_scene: "run_scene",
  runscene: "run_scene",
  executescene: "run_scene",
  execute_scene: "run_scene",
  trigger_scene: "run_scene",
  apply_scene: "run_scene",
  scene_run: "run_scene",
  执行场景: "run_scene",
  运行场景: "run_scene",
  触发场景: "run_scene",
  场景执行: "run_scene",
  回家模式: "run_scene",
  睡眠模式: "run_scene",
  离家模式: "run_scene",
};

/** 键名归一：小写 + 去下划线/连字符/空格 */
function normKey(k: string): string {
  return k.toLowerCase().replace(/[\s_\-]/g, "");
}

function isBag(v: unknown): v is Bag {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function resolveAction(raw: string): HomeAction | null {
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (ACTIONS.has(lower)) return lower as HomeAction;
  const compactKey = normKey(trimmed);
  return ACTION_ALIASES[lower] ?? ACTION_ALIASES[compactKey] ?? ACTION_ALIASES[trimmed] ?? null;
}

/** 顶层 + options/args 合并成归一化查找表，顶层字段优先 */
function buildLookup(input: Bag): Lk {
  const out: Lk = new Map();
  for (const containerKey of ["args", "options"]) {
    const nested = input[containerKey];
    if (!isBag(nested)) continue;
    for (const [k, v] of Object.entries(nested)) {
      if (v === undefined || v === null) continue;
      out.set(normKey(k), v);
    }
  }
  for (const [k, v] of Object.entries(input)) {
    if (k === "options" || k === "args" || k === "action" || v === undefined || v === null) continue;
    out.set(normKey(k), v);
  }
  return out;
}

function rawGet(lk: Lk, names: string[]): unknown {
  for (const name of names) {
    const v = lk.get(normKey(name));
    if (v === undefined || v === null) continue;
    if (typeof v === "string" && v.trim() === "") continue;
    return v;
  }
  return undefined;
}

function getStr(lk: Lk, names: string[]): string | undefined {
  const v = rawGet(lk, names);
  if (v === undefined) return undefined;
  if (typeof v === "string") return v.trim() || undefined;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (Array.isArray(v)) {
    const first = v.map((x) => String(x).trim()).filter(Boolean)[0];
    return first;
  }
  return undefined;
}

function getNum(lk: Lk, names: string[]): number | undefined {
  const v = rawGet(lk, names);
  if (v === undefined) return undefined;
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (typeof v === "string") {
    const m = /-?\d+(?:\.\d+)?/.exec(v.replace(",", "."));
    if (m) {
      const n = Number.parseFloat(m[0]);
      if (Number.isFinite(n)) return n;
    }
  }
  return undefined;
}

function getBool(lk: Lk, names: string[]): boolean | undefined {
  const v = rawGet(lk, names);
  if (v === undefined) return undefined;
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") {
    const s = v.trim().toLowerCase();
    if (["true", "1", "yes", "y", "on", "是"].includes(s)) return true;
    if (["false", "0", "no", "n", "off", "否"].includes(s)) return false;
  }
  return undefined;
}

function compact(s: string): string {
  return s.toLowerCase().replace(/[\s_\-]/g, "");
}

// ═══════════════════════════════════════════════════════════════════
// 配置解析（<数据根>/home-assistant.json + 环境变量）
// ═══════════════════════════════════════════════════════════════════

export { HOME_CONFIG_FILENAME, homeConfigFilePath };

export type HomeAssistantConfig = {
  url: string;
  token: string;
  source: "env" | "file";
  /** oauth = 手机端 OAuth 授权拿到并自动续期的令牌；缺省/其他 = 长期访问令牌 */
  auth?: "oauth";
  refresh_token?: string;
  expires_at?: number;
  client_id?: string;
  redirect_uri?: string;
};

function firstEnv(names: string[]): string | undefined {
  for (const n of names) {
    const v = process.env[n]?.trim();
    if (v) return v;
  }
  return undefined;
}

/** 把用户填的地址归一为 `http://host:port` 形式（无协议补 http://，http 且没端口没路径补 :8123） */
export function normalizeHomeAssistantUrl(raw: string): { ok: true; url: string } | { ok: false; error: string } {
  let s = raw.trim();
  if (!s) return { ok: false, error: "url 为空" };
  if (!/^[a-z][a-z0-9+.\-]*:\/\//i.test(s)) s = `http://${s}`;
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return { ok: false, error: `url 格式不正确：「${raw}」` };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { ok: false, error: `url 只支持 http:// 或 https://（收到「${raw}」）` };
  }
  if (!u.hostname) return { ok: false, error: `url 缺少主机名：「${raw}」` };
  const barePath = u.pathname === "" || u.pathname === "/";
  if (!u.port && u.protocol === "http:" && barePath) u.port = "8123";
  const path = barePath ? "" : u.pathname.replace(/\/+$/, "");
  return { ok: true, url: `${u.protocol}//${u.host}${path}` };
}

export function resolveHomeAssistantConfig():
  | { ok: true; config: HomeAssistantConfig; overriddenByEnv: boolean }
  | { ok: false; error: string; hint: string } {
  const filePath = homeConfigFilePath();
  let fileUrl: string | undefined;
  let fileToken: string | undefined;
  let fileAuth: "oauth" | undefined;
  let fileRefreshToken: string | undefined;
  let fileExpiresAt: number | undefined;
  let fileClientId: string | undefined;
  let fileRedirectUri: string | undefined;
  if (existsSync(filePath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
      if (isBag(parsed)) {
        if (typeof parsed.url === "string" && parsed.url.trim()) fileUrl = parsed.url.trim();
        if (typeof parsed.token === "string" && parsed.token.trim()) fileToken = parsed.token.trim();
        if (parsed.auth === "oauth") {
          fileAuth = "oauth";
          if (typeof parsed.refresh_token === "string" && parsed.refresh_token.trim()) fileRefreshToken = parsed.refresh_token.trim();
          if (typeof parsed.expires_at === "number" && Number.isFinite(parsed.expires_at)) fileExpiresAt = parsed.expires_at;
          if (typeof parsed.client_id === "string" && parsed.client_id.trim()) fileClientId = parsed.client_id.trim();
          if (typeof parsed.redirect_uri === "string" && parsed.redirect_uri.trim()) fileRedirectUri = parsed.redirect_uri.trim();
        }
      }
    } catch {
      // 配置文件坏了按未配置处理，hint 里说明路径
    }
  }
  const envUrl = firstEnv(["NEXTBOT_HOME_ASSISTANT_URL", "HOME_ASSISTANT_URL", "HASS_URL"]);
  const envToken = firstEnv(["NEXTBOT_HOME_ASSISTANT_TOKEN", "HOME_ASSISTANT_TOKEN", "HASS_TOKEN"]);
  const url = envUrl ?? fileUrl;
  const token = envToken ?? fileToken;
  const oauthMode = !envToken && !envUrl && fileAuth === "oauth";
  const overriddenByEnv = Boolean(envUrl || envToken);
  const hasFileToken = Boolean(token) || (oauthMode && Boolean(fileRefreshToken));
  const hasCredential = Boolean(envToken) || hasFileToken;
  if (!url || !hasCredential) {
    const missing = !url && !hasCredential ? "url 和 token" : !url ? "url" : "token";
    return {
      ok: false,
      error: `还没有配置 Home Assistant（缺少 ${missing}）`,
      hint:
        `手机端最简路线：打开 NextBot App「能力连接」→「智能家居」卡片点「连接」，自动发现/填入 HA 地址后点一次「允许」即可（OAuth，免手贴令牌）；` +
        `也可以调用 action="configure" 传 url（如 http://192.168.1.10:8123）和 token（HA 长期访问令牌）校验并保存；` +
        `或手动写入 ${filePath}：{"url":"http://<HA地址>:8123","token":"<长期访问令牌>"}；` +
        "也可设置环境变量 NEXTBOT_HOME_ASSISTANT_URL / NEXTBOT_HOME_ASSISTANT_TOKEN。",
    };
  }
  const normalized = normalizeHomeAssistantUrl(url);
  if (!normalized.ok) return { ok: false, error: `配置的 Home Assistant 地址无效：${normalized.error}`, hint: "用 action=\"configure\" 重新传入正确的 url 和 token" };
  const config: HomeAssistantConfig = {
    url: normalized.url,
    token: token ?? "",
    source: overriddenByEnv ? "env" : "file",
  };
  if (oauthMode) {
    config.auth = "oauth";
    if (fileRefreshToken) config.refresh_token = fileRefreshToken;
    if (fileExpiresAt !== undefined) config.expires_at = fileExpiresAt;
    if (fileClientId) config.client_id = fileClientId;
    if (fileRedirectUri) config.redirect_uri = fileRedirectUri;
  }
  return { ok: true, config, overriddenByEnv };
}

// ═══════════════════════════════════════════════════════════════════
// Home Assistant REST 客户端
// ═══════════════════════════════════════════════════════════════════

export type HaState = {
  entity_id: string;
  state: string;
  attributes: Record<string, unknown>;
  last_changed?: string;
  last_updated?: string;
};

export type HaConfig = {
  location_name?: string;
  version?: string;
  time_zone?: string;
  state?: string;
  components?: string[];
};

export type HaConfigEntry = { domain?: string; title?: string; state?: string; entry_id?: string };

export type HaResult<T> = { ok: true; data: T } | { ok: false; status?: number; error: string; hint?: string };

export interface HomeAssistantClient {
  baseUrl: string;
  getConfig(): Promise<HaResult<HaConfig>>;
  getStates(): Promise<HaResult<HaState[]>>;
  getState(entityId: string): Promise<HaResult<HaState | null>>;
  callService(domain: string, service: string, data: Record<string, unknown>): Promise<HaResult<unknown>>;
  renderTemplate(template: string): Promise<HaResult<string>>;
  getConfigEntries(): Promise<HaResult<HaConfigEntry[]>>;
  /** 已安装/可配置的集成域名列表（GET /api/config/config_entries/flow_handlers） */
  getFlowHandlers(): Promise<HaResult<string[]>>;
}

function defaultTimeoutMs(): number {
  const n = Number.parseInt(process.env.NEXTBOT_HOME_ASSISTANT_TIMEOUT_MS ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : 12_000;
}

function errorMessageOf(e: unknown): string {
  if (e instanceof Error) {
    const cause = (e as Error & { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message) return `${e.message}（${cause.message}）`;
    return e.message;
  }
  return String(e);
}

function isTimeoutError(e: unknown): boolean {
  const name = (e as { name?: string } | null)?.name;
  return name === "TimeoutError" || name === "AbortError";
}

type RawResponse = { ok: true; status: number; text: string } | { ok: false; status?: number; error: string; hint?: string };

export function createHomeAssistantClient(
  config: { url: string; token: string },
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): HomeAssistantClient {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? defaultTimeoutMs();
  const baseUrl = config.url.replace(/\/+$/, "");

  async function request(path: string, init: { method?: "GET" | "POST"; body?: unknown } = {}): Promise<RawResponse> {
    const url = `${baseUrl}${path}`;
    const headers: Record<string, string> = {
      Authorization: `Bearer ${config.token}`,
      Accept: "application/json",
    };
    let body: string | undefined;
    if (init.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(init.body);
    }
    let resp: Response;
    try {
      resp = await fetchImpl(url, {
        method: init.method ?? "GET",
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      if (isTimeoutError(e)) {
        return {
          ok: false,
          error: `请求 Home Assistant 超时（${timeoutMs}ms）：${baseUrl}${path}`,
          hint: "确认 Home Assistant 正在运行、地址和端口正确、与本机在同一网络（或可从本机访问）；可稍后重试",
        };
      }
      return {
        ok: false,
        error: `连不上 Home Assistant（${baseUrl}）：${errorMessageOf(e)}`,
        hint:
          "确认 HA 已启动、url 的地址和端口正确（默认 8123）、防火墙放行；如果 HA 地址变了，用 action=\"configure\" 重新保存",
      };
    }
    let text = "";
    try {
      text = await resp.text();
    } catch (e) {
      return { ok: false, status: resp.status, error: `读取 Home Assistant 响应失败：${errorMessageOf(e)}` };
    }
    if (resp.ok) return { ok: true, status: resp.status, text };
    const detail = extractHaErrorDetail(text);
    const status = resp.status;
    if (status === 401) {
      return {
        ok: false,
        status,
        error: "Home Assistant 拒绝认证（401）：访问令牌无效或已过期",
        hint: "在 HA 网页 → 左下角头像 → 安全 → 长期访问令牌 重新创建令牌，再用 action=\"configure\" 更新 token",
      };
    }
    if (status === 403) {
      return {
        ok: false,
        status,
        error: `Home Assistant 拒绝访问（403）${detail ? `：${detail}` : ""}`,
        hint: "该令牌所属用户可能不是管理员或 IP 被 HA 的 trusted_proxies / ip_ban 拦截，检查 HA 配置",
      };
    }
    if (status === 404) {
      return {
        ok: false,
        status,
        error: `Home Assistant 接口不存在（404）：${path}${detail ? `（${detail}）` : ""}`,
        hint: "确认 url 指向的是 Home Assistant（不是路由器/其它服务）且版本受支持",
      };
    }
    if (status === 400) {
      return {
        ok: false,
        status,
        error: `Home Assistant 拒绝了请求（400）${detail ? `：${detail}` : ""}`,
        hint: "参数/服务数据不符合该实体的能力（可用 action=\"state\" 查看它的属性与可用模式）",
      };
    }
    return {
      ok: false,
      status,
      error: `Home Assistant 服务出错（${status}）${detail ? `：${detail}` : ""}`,
      hint: "查看 HA 容器/终端日志确认具体报错；稍后可重试",
    };
  }

  function requestJson<T>(path: string, init: { method?: "GET" | "POST"; body?: unknown } = {}): Promise<HaResult<T>> {
    return request(path, init).then((raw) => {
      if (!raw.ok) return raw;
      if (raw.text.trim() === "") return { ok: true, data: null as T };
      try {
        return { ok: true, data: JSON.parse(raw.text) as T };
      } catch {
        return {
          ok: false,
          status: raw.status,
          error: `Home Assistant 返回的不是合法 JSON（${path}）`,
          hint: "确认 url 指向的是 Home Assistant 的 API 端口，而不是其它网页服务",
        };
      }
    });
  }

  return {
    baseUrl,

    async getConfig() {
      const r = await requestJson<HaConfig>("/api/config");
      if (!r.ok) return r;
      const d = isBag(r.data) ? (r.data as HaConfig) : ({} as HaConfig);
      return { ok: true, data: d };
    },

    async getStates() {
      const r = await requestJson<unknown>("/api/states");
      if (!r.ok) return r;
      if (!Array.isArray(r.data)) {
        return { ok: false, error: "Home Assistant /api/states 返回格式异常（不是数组）" };
      }
      const states: HaState[] = [];
      for (const item of r.data) {
        if (!isBag(item) || typeof item.entity_id !== "string" || typeof item.state !== "string") continue;
        states.push({
          entity_id: item.entity_id,
          state: item.state,
          attributes: isBag(item.attributes) ? item.attributes : {},
          ...(typeof item.last_changed === "string" ? { last_changed: item.last_changed } : {}),
          ...(typeof item.last_updated === "string" ? { last_updated: item.last_updated } : {}),
        });
      }
      return { ok: true, data: states };
    },

    async getState(entityId: string) {
      const path = `/api/states/${encodeURIComponent(entityId)}`;
      const raw = await request(path);
      if (!raw.ok) {
        if (raw.status === 404) {
          return { ok: false, status: 404, error: `Home Assistant 里没有实体 ${entityId}（404）`, hint: "用 action=\"entities\" 查看现有实体" };
        }
        return raw;
      }
      if (raw.text.trim() === "") return { ok: true, data: null };
      try {
        const parsed: unknown = JSON.parse(raw.text);
        if (!isBag(parsed) || typeof parsed.entity_id !== "string" || typeof parsed.state !== "string") {
          return { ok: false, error: "Home Assistant 实体返回格式异常" };
        }
        return {
          ok: true,
          data: {
            entity_id: parsed.entity_id,
            state: parsed.state,
            attributes: isBag(parsed.attributes) ? parsed.attributes : {},
            ...(typeof parsed.last_changed === "string" ? { last_changed: parsed.last_changed } : {}),
            ...(typeof parsed.last_updated === "string" ? { last_updated: parsed.last_updated } : {}),
          },
        };
      } catch {
        return { ok: false, error: "Home Assistant 实体返回的不是合法 JSON" };
      }
    },

    async callService(domain: string, service: string, data: Record<string, unknown>) {
      const path = `/api/services/${encodeURIComponent(domain)}/${encodeURIComponent(service)}`;
      const r = await requestJson<unknown>(path, { method: "POST", body: data });
      if (!r.ok) return r;
      return { ok: true, data: r.data };
    },

    async renderTemplate(template: string) {
      const raw = await request("/api/template", { method: "POST", body: { template } });
      if (!raw.ok) return raw;
      return { ok: true, data: raw.text };
    },

    async getConfigEntries() {
      const r = await requestJson<unknown>("/api/config/config_entries/entry");
      if (!r.ok) return r;
      if (!Array.isArray(r.data)) return { ok: true, data: [] };
      const entries: HaConfigEntry[] = [];
      for (const item of r.data) {
        if (!isBag(item)) continue;
        entries.push({
          ...(typeof item.domain === "string" ? { domain: item.domain } : {}),
          ...(typeof item.title === "string" ? { title: item.title } : {}),
          ...(typeof item.state === "string" ? { state: item.state } : {}),
          ...(typeof item.entry_id === "string" ? { entry_id: item.entry_id } : {}),
        });
      }
      return { ok: true, data: entries };
    },

    async getFlowHandlers() {
      const r = await requestJson<unknown>("/api/config/config_entries/flow_handlers");
      if (!r.ok) return r;
      if (!Array.isArray(r.data)) return { ok: true, data: [] };
      return { ok: true, data: r.data.filter((x): x is string => typeof x === "string") };
    },
  };
}

function extractHaErrorDetail(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isBag(parsed)) {
      const msg = parsed.message;
      const code = parsed.code;
      if (typeof msg === "string" && msg) return typeof code === "string" && code ? `${msg}（${code}）` : msg;
    }
  } catch {
    // 非 JSON 错误体：取截断的原文
  }
  return trimmed.length > 200 ? `${trimmed.slice(0, 200)}…` : trimmed;
}

// ═══════════════════════════════════════════════════════════════════
// 实体 / 状态描述
// ═══════════════════════════════════════════════════════════════════

/** 可被 home.control 控制的 domain 集合（也是 entities 默认列出的范围） */
const CONTROLLABLE_DOMAINS: ReadonlySet<string> = new Set([
  "light",
  "switch",
  "climate",
  "cover",
  "fan",
  "lock",
  "vacuum",
  "media_player",
  "humidifier",
  "water_heater",
  "scene",
  "script",
  "button",
  "input_boolean",
  "input_number",
  "input_select",
  "input_text",
  "siren",
  "number",
  "select",
  "text",
  "automation",
  "remote",
  "lawn_mower",
]);

function entityDomain(entityId: string): string {
  const idx = entityId.indexOf(".");
  return idx > 0 ? entityId.slice(0, idx) : entityId;
}

function entityName(state: { entity_id: string; attributes: Record<string, unknown> }): string {
  const fn = state.attributes.friendly_name;
  if (typeof fn === "string" && fn.trim()) return fn.trim();
  const dot = state.entity_id.indexOf(".");
  return dot >= 0 ? state.entity_id.slice(dot + 1) : state.entity_id;
}

function numAttr(attrs: Record<string, unknown>, key: string): number | undefined {
  const v = attrs[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function strAttr(attrs: Record<string, unknown>, key: string): string | undefined {
  const v = attrs[key];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function fmtNum(n: number): string {
  const rounded = Math.round(n * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

const HVAC_LABELS: Readonly<Record<string, string>> = {
  cool: "制冷",
  heat: "制热",
  dry: "除湿",
  fan_only: "送风",
  auto: "自动",
  heat_cool: "自动冷暖",
  off: "关闭",
};

const COVER_STATE_LABELS: Readonly<Record<string, string>> = {
  open: "已打开",
  opening: "正在打开",
  closed: "已关闭",
  closing: "正在关闭",
  stopped: "已停止",
  partially_open: "部分打开",
};

const LOCK_STATE_LABELS: Readonly<Record<string, string>> = {
  locked: "已上锁",
  unlocked: "已解锁",
  locking: "正在上锁",
  unlocking: "正在解锁",
  jammed: "卡住",
  open: "已打开",
};

function roundTo(n: number, digits = 1): number {
  const f = 10 ** digits;
  return Math.round(n * f) / f;
}

/** 把 HA 实体状态翻译成一句中文，让模型直接复述；也能用于列表摘要 */
function summarizeState(state: HaState): string {
  const a = state.attributes ?? {};
  const s = state.state;
  const domain = entityDomain(state.entity_id);
  const parts: string[] = [];

  switch (domain) {
    case "climate": {
      parts.push(HVAC_LABELS[s] ?? s);
      const temp = numAttr(a, "temperature");
      if (temp !== undefined) parts.push(`设定 ${fmtNum(temp)}℃`);
      const low = numAttr(a, "target_temp_low");
      const high = numAttr(a, "target_temp_high");
      if (temp === undefined && low !== undefined && high !== undefined) parts.push(`目标 ${fmtNum(low)}~${fmtNum(high)}℃`);
      const cur = numAttr(a, "current_temperature");
      if (cur !== undefined) parts.push(`室温 ${fmtNum(cur)}℃`);
      const action = strAttr(a, "hvac_action");
      if (action) parts.push(`运行 ${action}`);
      const fan = strAttr(a, "fan_mode");
      if (fan) parts.push(`风速 ${fan}`);
      const swing = strAttr(a, "swing_mode");
      if (swing) parts.push(`扫风 ${swing}`);
      return parts.join(" · ");
    }
    case "light": {
      if (s !== "on") return "关";
      parts.push("开");
      const b = numAttr(a, "brightness");
      if (b !== undefined) parts.push(`亮度 ${Math.round((b / 255) * 100)}%`);
      const k = numAttr(a, "color_temp_kelvin");
      if (k !== undefined) parts.push(`色温 ${Math.round(k)}K`);
      const rgb = a.rgb_color;
      if (Array.isArray(rgb) && rgb.length >= 3) parts.push(`RGB(${rgb.map((x) => Math.round(Number(x))).join(",")})`);
      return parts.join(" · ");
    }
    case "switch":
    case "input_boolean":
    case "siren":
      return s === "on" ? "开" : s === "off" ? "关" : s;
    case "fan": {
      if (s !== "on") return s === "off" ? "关" : s;
      parts.push("开");
      const p = numAttr(a, "percentage");
      if (p !== undefined) parts.push(`风速 ${Math.round(p)}%`);
      const preset = strAttr(a, "preset_mode");
      if (preset) parts.push(`模式 ${preset}`);
      return parts.join(" · ");
    }
    case "cover": {
      parts.push(COVER_STATE_LABELS[s] ?? s);
      const pos = numAttr(a, "current_position");
      if (pos !== undefined) parts.push(`开合度 ${Math.round(pos)}%`);
      const tilt = numAttr(a, "current_tilt_position");
      if (tilt !== undefined) parts.push(`倾斜 ${Math.round(tilt)}%`);
      return parts.join(" · ");
    }
    case "lock":
      return LOCK_STATE_LABELS[s] ?? s;
    case "vacuum":
    case "lawn_mower": {
      parts.push(s);
      const battery = numAttr(a, "battery_level");
      if (battery !== undefined) parts.push(`电量 ${Math.round(battery)}%`);
      const speed = strAttr(a, "fan_speed");
      if (speed) parts.push(`吸力 ${speed}`);
      return parts.join(" · ");
    }
    case "media_player": {
      if (s === "playing") parts.push(`正在播放${strAttr(a, "media_title") ? `《${strAttr(a, "media_title")}》` : ""}`);
      else if (s === "paused") parts.push("已暂停");
      else if (s === "on") parts.push("开");
      else if (s === "off") parts.push("关");
      else parts.push(s);
      const vol = numAttr(a, "volume_level");
      if (vol !== undefined) parts.push(`音量 ${Math.round(vol * 100)}%`);
      const src = strAttr(a, "source");
      if (src) parts.push(`输入源 ${src}`);
      return parts.join(" · ");
    }
    case "humidifier": {
      if (s !== "on") return s === "off" ? "关" : s;
      parts.push("开");
      const target = numAttr(a, "humidity");
      if (target !== undefined) parts.push(`目标湿度 ${Math.round(target)}%`);
      const cur = numAttr(a, "current_humidity");
      if (cur !== undefined) parts.push(`当前湿度 ${Math.round(cur)}%`);
      const mode = strAttr(a, "mode");
      if (mode) parts.push(`模式 ${mode}`);
      return parts.join(" · ");
    }
    case "water_heater": {
      parts.push(s === "on" || s === "off" || s === "heat_pump" || s === "gas" || s === "electric" || s === "eco" ? s : s);
      const mode = strAttr(a, "operation_mode");
      if (mode) parts.push(`模式 ${mode}`);
      const temp = numAttr(a, "temperature");
      if (temp !== undefined) parts.push(`目标 ${fmtNum(temp)}℃`);
      const cur = numAttr(a, "current_temperature");
      if (cur !== undefined) parts.push(`当前 ${fmtNum(cur)}℃`);
      return parts.join(" · ");
    }
    case "scene":
      return "场景（可执行）";
    case "script": {
      const lt = strAttr(a, "last_triggered");
      return lt ? `脚本 · 上次运行 ${lt}` : "脚本（未运行过）";
    }
    case "button":
      return "按钮（可按下）";
    case "sensor": {
      const unit = strAttr(a, "unit_of_measurement");
      return unit ? `${s} ${unit}` : s;
    }
    case "input_number":
    case "number":
    case "input_text":
    case "text":
    case "input_select":
    case "select":
      return s;
    default:
      return s;
  }
}

/** 返回给模型的 entity 核心属性（白名单，避免把 supported_features 位掩码等噪音灌给模型） */
const CORE_ATTRIBUTES = [
  "friendly_name",
  "temperature",
  "current_temperature",
  "min_temp",
  "max_temp",
  "target_temp_step",
  "hvac_modes",
  "hvac_action",
  "fan_mode",
  "fan_modes",
  "swing_mode",
  "swing_modes",
  "preset_mode",
  "preset_modes",
  "brightness",
  "color_mode",
  "color_temp_kelvin",
  "min_color_temp_kelvin",
  "max_color_temp_kelvin",
  "rgb_color",
  "effect",
  "effect_list",
  "current_position",
  "current_tilt_position",
  "percentage",
  "speed_count",
  "volume_level",
  "is_volume_muted",
  "source",
  "source_list",
  "humidity",
  "current_humidity",
  "mode",
  "available_modes",
  "fan_speed",
  "fan_speed_list",
  "battery_level",
  "last_triggered",
  "operation_mode",
  "operation_list",
  "unit_of_measurement",
  "device_class",
  "state_class",
] as const;

function pickCoreAttributes(state: HaState): Bag {
  const out: Bag = {};
  const a = state.attributes ?? {};
  for (const key of CORE_ATTRIBUTES) {
    if (key in a && a[key] !== null && a[key] !== undefined) out[key] = a[key];
  }
  return out;
}

function listPreview(items: string[], max = 6): string {
  if (items.length === 0) return "无";
  const head = items.slice(0, max).join("、");
  return items.length > max ? `${head} 等 ${items.length} 个` : head;
}

function resolveEntityRef(
  states: HaState[],
  ref: string,
): { ok: true; entity: HaState } | { ok: false; error: string; hint?: string; candidates?: Array<{ entity_id: string; name: string; state: string }> } {
  const raw = ref.trim();
  const lower = raw.toLowerCase();
  if (raw.includes(".")) {
    const exact = states.find((s) => s.entity_id.toLowerCase() === lower);
    if (exact) return { ok: true, entity: exact };
  }
  const k = compact(raw);
  if (!k) {
    return { ok: false, error: "entity 为空", hint: "先 action=\"entities\" 查看设备名称和 entity_id" };
  }
  const exactName = states.filter((s) => compact(entityName(s)) === k);
  if (exactName.length === 1) return { ok: true, entity: exactName[0]! };
  const pool =
    exactName.length > 1
      ? exactName
      : states.filter((s) => compact(entityName(s)).includes(k) || compact(s.entity_id).includes(k));
  if (pool.length === 1) return { ok: true, entity: pool[0]! };
  if (pool.length === 0) {
    return {
      ok: false,
      error: `没有找到叫「${ref}」的实体`,
      hint: "先用 action=\"entities\"（可带 keyword/area）或 action=\"areas\" 查看现有设备名和 entity_id；如果 HA 里还没有这个设备，需要先在 HA 里装对应集成并登录厂商账号",
    };
  }
  const controllable = pool.filter((s) => CONTROLLABLE_DOMAINS.has(entityDomain(s.entity_id)));
  const shown = controllable.length > 0 ? controllable : pool;
  if (shown.length === 1) return { ok: true, entity: shown[0]! };
  const candidates = shown.slice(0, 8).map((s) => ({ entity_id: s.entity_id, name: entityName(s), state: s.state }));
  return {
    ok: false,
    error: `「${ref}」匹配到 ${shown.length} 个实体，不确定是哪一个`,
    candidates,
    hint: `把 entity 换成准确的 entity_id 再试（候选：${shown.slice(0, 5).map((s) => s.entity_id).join(" / ")}）`,
  };
}

// 模板辅助（L2：areas/area_name/area_entities，失败时降级，不阻塞主流程）
// 真实 HA：areas() 返回的是 area_id 字符串列表；名称用 area_name(id)，实体用 area_entities(id)
const AREAS_TEMPLATE =
  "{% set ns = namespace(out=[]) %}" +
  "{% for a in areas() %}" +
  "{% set ns.out = ns.out + [{'area_id': a, 'name': area_name(a), 'entities': area_entities(a) | list}] %}" +
  "{% endfor %}" +
  "{{ ns.out | to_json }}";

async function fetchAreas(client: HomeAssistantClient): Promise<HaResult<Array<{ area_id: string; name: string; entities: string[] }>>> {
  const res = await client.renderTemplate(AREAS_TEMPLATE);
  if (!res.ok) return res;
  try {
    const parsed: unknown = JSON.parse(res.data.trim() || "[]");
    if (!Array.isArray(parsed)) return { ok: true, data: [] };
    const areas: Array<{ area_id: string; name: string; entities: string[] }> = [];
    for (const item of parsed) {
      if (!isBag(item)) continue;
      const areaId = typeof item.area_id === "string" ? item.area_id : "";
      const name = typeof item.name === "string" && item.name.trim() ? item.name.trim() : areaId;
      const entities = Array.isArray(item.entities) ? item.entities.filter((x): x is string => typeof x === "string") : [];
      if (!areaId && !name) continue;
      areas.push({ area_id: areaId || name, name: name || areaId, entities });
    }
    return { ok: true, data: areas };
  } catch {
    return { ok: false, error: "HA 区域模板返回的不是合法 JSON" };
  }
}

async function fetchAreaEntityIds(client: HomeAssistantClient, area: string): Promise<HaResult<string[]>> {
  const res = await client.renderTemplate(`{{ area_entities(${JSON.stringify(area)}) | list | to_json }}`);
  if (!res.ok) return res;
  try {
    const parsed: unknown = JSON.parse(res.data.trim() || "[]");
    if (!Array.isArray(parsed)) return { ok: true, data: [] };
    return { ok: true, data: parsed.filter((x): x is string => typeof x === "string") };
  } catch {
    return { ok: false, error: "HA 区域实体模板返回的不是合法 JSON" };
  }
}

// ═══════════════════════════════════════════════════════════════════
// control：实体 + 入参 → 服务调用计划 + 预期状态
// ═══════════════════════════════════════════════════════════════════

type PlanCall = { domain: string; service: string; data: Bag };

type Expectation =
  | { kind: "state_in"; values: string[]; label: string; transitional?: string[] }
  | { kind: "state_not_in"; values: string[]; label: string }
  | { kind: "state_changed"; label: string }
  | { kind: "state_num"; value: number; tol: number; label: string }
  | { kind: "attr_eq"; attr: string; value: unknown; label: string }
  | { kind: "attr_num"; attr: string; value: number; tol: number; label: string }
  | { kind: "attr_rgb"; value: [number, number, number]; label: string };

type ControlPlan = { calls: PlanCall[]; expectations: Expectation[]; phrases: string[] };

class PlanError extends Error {
  hint?: string;
  constructor(message: string, hint?: string) {
    super(message);
    this.hint = hint;
  }
}

const ENTITY_KEYS = ["entity", "entityid", "entity_id", "id", "name", "device", "target", "deviceid", "设备", "实体"];
const OP_KEYS = ["operation", "op", "cmd", "actionname", "do", "操作", "动作", "指令"];
const STATE_KEYS = ["state", "onoff", "power", "switch", "status", "开关", "状态"];
const TEMP_KEYS = ["temperature", "temp", "targettemperature", "targettemp", "settemp", "setpoint", "温度", "设定温度", "目标温度"];
const HVAC_KEYS = ["hvacmode", "hvac_mode", "mode", "acmode", "climatemode", "空调模式", "模式"];
const FAN_KEYS = ["fanmode", "fan_mode", "fanspeed", "fan", "风速", "风扇模式"];
const SWING_KEYS = ["swingmode", "swing_mode", "swing", "扫风", "扫风模式"];
const PRESET_KEYS = ["presetmode", "preset_mode", "preset", "预设", "预设模式"];
const BRIGHTNESS_KEYS = ["brightness", "brightnesspct", "brightnesspercent", "brightness_pct", "亮度"];
const COLORTEMP_KEYS = ["colortemp", "color_temp", "colortempkelvin", "colortempk", "kelvin", "色温"];
const RGB_KEYS = ["rgb", "rgbcolor", "rgb_color", "color", "colorrgb", "colour", "颜色"];
const POSITION_KEYS = ["position", "coverposition", "openpercent", "openpercentage", "开合度", "开合", "窗帘开合", "位置"];
const TILT_KEYS = ["tiltposition", "tilt_position", "tilt", "slattilt", "倾斜"];
const VOLUME_KEYS = ["volume", "volumelevel", "volume_level", "音量"];
const SOURCE_KEYS = ["source", "input", "inputsource", "sourceinput", "输入源"];
const SPEED_KEYS = ["speed", "fanspeed", "vacuumspeed", "suctionspeed", "吸力", "吸力档位"];
const HUMIDITY_KEYS = ["humidity", "targethumidity", "target_humidity", "湿度", "目标湿度"];
const PERCENTAGE_KEYS = ["percentage", "fanpercentage", "fanpercent", "percent", "百分比"];
const DIRECTION_KEYS = ["direction", "fandirection", "fan_direction", "风向"];
const OSCILLATE_KEYS = ["oscillate", "oscillation", "摇头"];
const VALUE_KEYS = ["value", "setvalue", "targetvalue", "数值"];
const OPTION_KEYS = ["option", "selectoption", "select_option", "选项"];
const TEXT_KEYS = ["text", "inputtext", "input_text", "文本", "内容"];
const TRANSITION_KEYS = ["transition", "transitionsec", "transitionseconds", "fade", "过渡"];
const EFFECT_KEYS = ["effect", "lighteffect", "light_effect", "灯效"];
const AREA_KEYS = ["area", "room", "roomname", "zone", "区域", "房间"];
const KEYWORD_KEYS = ["keyword", "keywords", "query", "q", "search", "match", "关键词", "搜索"];
const SCENE_KEYS = ["scene", "scenename", "sceneid", "routines", "场景", "场景名"];
const URL_KEYS = ["url", "baseurl", "base_url", "host", "address", "haurl", "server", "endpoint", "地址"];
const TOKEN_KEYS = ["token", "accesstoken", "access_token", "longlivedtoken", "long_lived_token", "longlivedaccesstoken", "key", "令牌"];

/** 这些键由 control 显式消费/元字段，不透传到服务数据 */
const RESERVED_OPTION_KEYS: ReadonlySet<string> = new Set(
  [
    "entity",
    "entityid",
    "id",
    "name",
    "device",
    "target",
    "deviceid",
    "domain",
    "area",
    "room",
    "keyword",
    "scene",
    "url",
    "token",
    "operation",
    "op",
    "cmd",
    "actionname",
    "do",
    "state",
    "onoff",
    "power",
    "switch",
    "status",
    "temperature",
    "temp",
    "targettemperature",
    "targettemp",
    "settemp",
    "setpoint",
    "hvacmode",
    "mode",
    "acmode",
    "climatemode",
    "fanmode",
    "fanspeed",
    "fan",
    "swingmode",
    "swing",
    "presetmode",
    "preset",
    "brightness",
    "brightnesspct",
    "brightnesspercent",
    "colortemp",
    "colortempkelvin",
    "colortempk",
    "kelvin",
    "rgb",
    "rgbcolor",
    "color",
    "colour",
    "position",
    "coverposition",
    "openpercent",
    "openpercentage",
    "tiltposition",
    "tilt",
    "volume",
    "volumelevel",
    "source",
    "input",
    "inputsource",
    "speed",
    "vacuumspeed",
    "suctionspeed",
    "humidity",
    "targethumidity",
    "percentage",
    "percent",
    "direction",
    "fandirection",
    "oscillate",
    "oscillation",
    "value",
    "setvalue",
    "targetvalue",
    "option",
    "selectoption",
    "text",
    "inputtext",
    "transition",
    "transitionsec",
    "transitionseconds",
    "fade",
    "effect",
    "lighteffect",
    "all",
    "includeall",
    "withsensors",
    "limit",
    "timeout",
    "request",
    "requested",
    "查询",
    "操作",
    "动作",
    "指令",
    "开关",
    "状态",
    "模式",
    "温度",
    "设定温度",
    "目标温度",
    "空调模式",
    "风速",
    "扫风",
    "预设",
    "亮度",
    "色温",
    "颜色",
    "开合度",
    "开合",
    "倾斜",
    "音量",
    "输入源",
    "吸力",
    "湿度",
    "百分比",
    "风向",
    "摇头",
    "数值",
    "选项",
    "文本",
    "过渡",
    "灯效",
    "区域",
    "房间",
    "关键词",
    "场景",
    "地址",
    "令牌",
  ].map(normKey),
);

function collectServiceExtras(input: Bag): Bag {
  const out: Bag = {};
  for (const containerKey of ["args", "options"]) {
    const nested = input[containerKey];
    if (!isBag(nested)) continue;
    for (const [k, v] of Object.entries(nested)) {
      if (v === undefined || v === null) continue;
      if (RESERVED_OPTION_KEYS.has(normKey(k))) continue;
      out[k] = v;
    }
  }
  return out;
}

/** 解析 on/off/toggle 语义（中英文） */
function parseOnOff(raw: string): "on" | "off" | "toggle" | null {
  const c = compact(raw);
  if (["on", "true", "1", "open", "opened", "开启", "打开", "开", "启动", "开始", "开灯", "enable", "turnon"].includes(c)) return "on";
  if (["off", "false", "0", "close", "closed", "关闭", "关掉", "关", "停止", "停止运行", "关灯", "disable", "turnoff"].includes(c)) return "off";
  if (["toggle", "切换", "翻转", "switch"].includes(c)) return "toggle";
  return null;
}

const HVAC_ALIASES: Readonly<Record<string, string>> = {
  cool: "cool",
  制冷: "cool",
  冷: "cool",
  冷风: "cool",
  制冷模式: "cool",
  heat: "heat",
  制热: "heat",
  热: "heat",
  暖风: "heat",
  制热模式: "heat",
  dry: "dry",
  除湿: "dry",
  干燥: "dry",
  除湿模式: "dry",
  fanonly: "fan_only",
  fan: "fan_only",
  送风: "fan_only",
  通风: "fan_only",
  吹风: "fan_only",
  送风模式: "fan_only",
  auto: "auto",
  自动: "auto",
  自动模式: "auto",
  heatcool: "heat_cool",
  自动冷暖: "heat_cool",
  off: "off",
  关闭: "off",
  关: "off",
  关空调: "off",
  停止: "off",
};

const FAN_CN: Readonly<Record<string, string>> = {
  自动: "auto",
  低: "low",
  低速: "low",
  低档: "low",
  小: "low",
  中: "medium",
  中速: "medium",
  中档: "medium",
  高: "high",
  高速: "high",
  高档: "high",
  大: "high",
  静音: "silent",
  安静: "quiet",
  强: "strong",
  强力: "strong",
  超强: "strong",
  最大: "max",
};

const SWING_CN: Readonly<Record<string, string>> = {
  关: "off",
  关闭: "off",
  竖直: "vertical",
  上下: "vertical",
  水平: "horizontal",
  左右: "horizontal",
  自动: "on",
};

const PRESET_CN: Readonly<Record<string, string>> = {
  自动: "auto",
  制冷: "cool",
  制热: "heat",
  除湿: "dry",
  送风: "fan_only",
  节能: "eco",
  睡眠: "sleep",
  舒适: "comfort",
  强力: "boost",
  安静: "quiet",
  无: "none",
};

function normalizeHvacMode(raw: string, attrs: Record<string, unknown>, name: string): string {
  const c = compact(raw);
  let mode = HVAC_ALIASES[c] ?? HVAC_ALIASES[raw.trim().toLowerCase()] ?? null;
  const modes = Array.isArray(attrs.hvac_modes) ? attrs.hvac_modes.map((x) => String(x)) : [];
  if (!mode) {
    const byCompact = modes.find((m) => compact(m) === c);
    if (byCompact) mode = byCompact;
  }
  if (!mode) {
    throw new PlanError(
      `模式「${raw}」无法识别（${name}）`,
      modes.length > 0 ? `可用模式：${modes.join(" / ")}（制冷=cool、制热=heat、除湿=dry、送风=fan_only、自动=auto、关=off）` : "常用模式：cool / heat / dry / fan_only / auto / off",
    );
  }
  if (modes.length > 0 && !modes.includes(mode)) {
    throw new PlanError(
      `「${name}」不支持模式 ${mode}，可用模式：${modes.join(" / ")}`,
      "按实体 hvac_modes 里的值传 hvacMode（也可传中文 制冷/制热/除湿/送风/自动/关闭）",
    );
  }
  return mode;
}

function matchOption(
  raw: string,
  available: unknown,
  cnMap: Readonly<Record<string, string>>,
  fieldLabel: string,
  entityNameForError = "实体",
): { value: string; exact: boolean } {
  const c = compact(raw);
  const mapped = cnMap[raw.trim()] ?? cnMap[c];
  const candidates = [raw.trim(), mapped].filter((x): x is string => Boolean(x));
  if (Array.isArray(available) && available.length > 0) {
    const list = available.map((x) => String(x));
    for (const cand of candidates) {
      const hit = list.find((x) => compact(x) === compact(cand));
      if (hit) return { value: hit, exact: true };
    }
    throw new PlanError(
      `${fieldLabel}「${raw}」不在「${entityNameForError}」支持的选项里，可用：${list.join(" / ")}`,
      `该字段只能是：${list.join(" / ")}（可用列表来自 HA 实体属性）`,
    );
  }
  // 实体没暴露可选列表：接受映射后的值，按原样（或中文映射）传
  return { value: mapped ?? raw.trim(), exact: false };
}

function normalizeBrightnessPct(raw: number, name: string): number {
  if (!Number.isFinite(raw) || raw < 0 || raw > 255) {
    throw new PlanError(`亮度 ${raw} 超出范围（${name}）：brightness 用 0-100 的百分比`, "brightness 只能是 0-100（百分比）；也可以直接给 0-255 的 HA 亮度值（>100 时自动换算）");
  }
  const pct = raw > 100 ? (raw / 255) * 100 : raw;
  return Math.round(Math.min(100, Math.max(0, pct)));
}

const NAMED_COLORS: Readonly<Record<string, [number, number, number]>> = {
  red: [255, 0, 0],
  红: [255, 0, 0],
  红色: [255, 0, 0],
  green: [0, 255, 0],
  绿: [0, 200, 0],
  绿色: [0, 200, 0],
  blue: [0, 0, 255],
  蓝: [0, 0, 255],
  蓝色: [0, 0, 255],
  white: [255, 255, 255],
  白: [255, 255, 255],
  白色: [255, 255, 255],
  warm: [255, 180, 107],
  暖光: [255, 180, 107],
  暖白: [255, 214, 170],
  暖黄: [255, 180, 107],
  cool: [201, 226, 255],
  冷白: [201, 226, 255],
  冷光: [201, 226, 255],
  yellow: [255, 255, 0],
  黄: [255, 255, 0],
  黄色: [255, 255, 0],
  orange: [255, 165, 0],
  橙: [255, 165, 0],
  橙色: [255, 165, 0],
  purple: [128, 0, 128],
  紫: [128, 0, 128],
  紫色: [128, 0, 128],
  pink: [255, 192, 203],
  粉: [255, 192, 203],
  粉色: [255, 192, 203],
  cyan: [0, 255, 255],
  青: [0, 255, 255],
  青色: [0, 255, 255],
};

function parseRgb(raw: unknown): [number, number, number] {
  const clampCh = (n: number): number => Math.min(255, Math.max(0, Math.round(n)));
  if (Array.isArray(raw) && raw.length >= 3) {
    const nums = raw.slice(0, 3).map((x) => Number(x));
    if (nums.every((n) => Number.isFinite(n))) return [clampCh(nums[0]!), clampCh(nums[1]!), clampCh(nums[2]!)];
  }
  if (typeof raw === "string") {
    const s = raw.trim();
    const hex = /^#?([0-9a-f]{6})$/i.exec(s);
    if (hex) {
      const h = hex[1]!;
      return [Number.parseInt(h.slice(0, 2), 16), Number.parseInt(h.slice(2, 4), 16), Number.parseInt(h.slice(4, 6), 16)];
    }
    const named = NAMED_COLORS[s] ?? NAMED_COLORS[s.toLowerCase()];
    if (named) return named;
    const m = /^\s*(\d{1,3})\s*[,，\s]\s*(\d{1,3})\s*[,，\s]\s*(\d{1,3})\s*$/.exec(s);
    if (m) return [clampCh(Number(m[1])), clampCh(Number(m[2])), clampCh(Number(m[3]))];
  }
  throw new PlanError(`颜色「${String(raw)}」无法解析`, "rgb 用 '255,200,100'、'#ffc864'、[255,200,100] 或颜色名（红/绿/蓝/白/暖光/冷白/黄/紫…）");
}

const DOMAIN_HELP: Readonly<Record<string, string>> = {
  climate: "temperature（×℃）/ hvacMode（cool|heat|dry|fan_only|auto|off 或 制冷/制热/除湿/送风/自动）/ fanMode（风速）/ swingMode（扫风）/ presetMode（预设）/ state=on|off",
  light: "state=on|off|toggle / brightness=0-100 / colorTemp=色温K / rgb='255,200,100' / effect",
  switch: "state=on|off|toggle（或 operation=turn_on/turn_off/toggle）",
  cover: "state=on（打开）|off（关闭）|toggle / position=0-100（开合度）/ operation=stop（停止）/ tiltPosition",
  fan: "state=on|off|toggle / percentage=0-100 / presetMode / direction / oscillate",
  lock: "state=on（解锁）|off（上锁） 或 operation=lock|unlock|open",
  vacuum: "operation=start|pause|stop|return_to_base|locate|clean_spot 或 state=on（开始）/off（停止）/ speed=吸力档位",
  media_player: "state=on|off|toggle / operation=play|pause|stop|next|previous|mute|volume_up|volume_down / volume=0-100 / source=输入源",
  humidifier: "state=on|off|toggle / humidity=0-100 / presetMode（模式）",
  water_heater: "state=on|off / temperature=℃ / hvacMode（operation_mode）",
  scene: "state=on（执行场景）",
  script: "state=on（运行脚本）|off",
  button: "state=on（按下）",
  siren: "state=on|off",
  input_boolean: "state=on|off|toggle",
  input_number: "value=数值",
  number: "value=数值",
  input_select: "option=选项",
  select: "option=选项",
  input_text: "text=文本",
  text: "text=文本",
  automation: "state=on（启用）|off（停用）/ operation=trigger（触发）",
  remote: "state=on|off",
};

function buildControlPlan(entity: HaState, lk: Lk, input: Bag): ControlPlan {
  const domain = entityDomain(entity.entity_id);
  const attrs = entity.attributes ?? {};
  const name = entityName(entity);
  const calls: PlanCall[] = [];
  const expectations: Expectation[] = [];
  const phrases: string[] = [];
  const add = (service: string, data: Bag = {}): void => {
    calls.push({ domain, service, data });
  };

  const rawOp = getStr(lk, OP_KEYS);
  const stateStr = getStr(lk, STATE_KEYS);
  let onOff: "on" | "off" | "toggle" | null = stateStr ? parseOnOff(stateStr) : null;
  if (!onOff && rawOp) onOff = parseOnOff(rawOp);
  const opCompact = rawOp ? compact(rawOp) : "";

  const transition = getNum(lk, TRANSITION_KEYS);
  const temp = getNum(lk, TEMP_KEYS);
  const hvacRaw = getStr(lk, HVAC_KEYS);
  const fanRaw = getStr(lk, FAN_KEYS);
  const swingRaw = getStr(lk, SWING_KEYS);
  const presetRaw = getStr(lk, PRESET_KEYS);
  const brightnessRaw = getNum(lk, BRIGHTNESS_KEYS);
  const colorTempRaw = getNum(lk, COLORTEMP_KEYS);
  const rgbRaw = rawGet(lk, RGB_KEYS);
  const positionRaw = getNum(lk, POSITION_KEYS);
  const tiltRaw = getNum(lk, TILT_KEYS);
  const volumeRaw = getNum(lk, VOLUME_KEYS);
  const sourceRaw = getStr(lk, SOURCE_KEYS);
  const speedRaw = getStr(lk, SPEED_KEYS);
  const humidityRaw = getNum(lk, HUMIDITY_KEYS);
  const percentageRaw = getNum(lk, PERCENTAGE_KEYS);
  const directionRaw = getStr(lk, DIRECTION_KEYS);
  const oscillateRaw = getBool(lk, OSCILLATE_KEYS);
  const valueRaw = getNum(lk, VALUE_KEYS);
  const optionRaw = getStr(lk, OPTION_KEYS);
  const textRaw = getStr(lk, TEXT_KEYS);
  const effectRaw = getStr(lk, EFFECT_KEYS);

  const missingAction = (): PlanError =>
    new PlanError(
      `缺少对「${name}」（${entity.entity_id}，类型 ${domain}）的控制动作`,
      DOMAIN_HELP[domain] ? `给这些字段之一：${DOMAIN_HELP[domain]}` : "先 action=\"state\" 看它是什么类型；支持 climate/light/switch/cover/fan/lock/vacuum/media_player/humidifier/water_heater/scene/script/button/input_* 等",
    );

  switch (domain) {
    // ─────────────────────────────── light ───────────────────────────────
    case "light": {
      const wantsAttrs =
        brightnessRaw !== undefined ||
        colorTempRaw !== undefined ||
        rgbRaw !== undefined ||
        effectRaw !== undefined ||
        (transition !== undefined && onOff !== "off");
      if (onOff === null && rawOp) {
        if (["setbrightness", "调亮度", "亮度", "setcolortemp", "setcolor", "调色"].includes(opCompact)) onOff = "on";
        else if (["brightnessup", "调亮", "亮一点", "brightnessdown", "调暗", "暗一点"].includes(opCompact)) onOff = "on";
      }
      if (onOff === null && !wantsAttrs) throw missingAction();
      if (onOff === "off") {
        add("turn_off", transition !== undefined ? { transition } : {});
        expectations.push({ kind: "state_in", values: ["off"], label: "灯关闭" });
        phrases.push("关闭");
        break;
      }
      if (onOff === "toggle" && !wantsAttrs) {
        add("toggle");
        expectations.push({ kind: "state_changed", label: "切换开关" });
        phrases.push("切换开关");
        break;
      }
      const data: Bag = {};
      if (brightnessRaw !== undefined) {
        const pct = normalizeBrightnessPct(brightnessRaw, name);
        const b = Math.round((pct * 255) / 100);
        data.brightness = b;
        expectations.push({ kind: "attr_num", attr: "brightness", value: b, tol: 6, label: `亮度 ${pct}%` });
        phrases.push(`亮度 ${pct}%`);
      }
      if (colorTempRaw !== undefined) {
        if (!Number.isFinite(colorTempRaw)) throw new PlanError(`色温 ${String(colorTempRaw)} 不是数字`, "colorTemp 用开尔文 K（如 2700 暖光、6500 冷光），或 100~1000 的 mired 值");
        const kelvinRaw = colorTempRaw < 1000 ? Math.round(1_000_000 / colorTempRaw) : Math.round(colorTempRaw);
        const minK = numAttr(attrs, "min_color_temp_kelvin");
        const maxK = numAttr(attrs, "max_color_temp_kelvin");
        if (kelvinRaw < 1000 || kelvinRaw > 12000 || (minK !== undefined && kelvinRaw < minK - 50) || (maxK !== undefined && kelvinRaw > maxK + 50)) {
          throw new PlanError(
            `色温 ${colorTempRaw}${colorTempRaw < 1000 ? `（按 mired 换算为 ${kelvinRaw}K）` : "K"} 超出「${name}」的范围${minK !== undefined && maxK !== undefined ? `（${minK}~${maxK}K）` : "（1000~12000K）"}`,
            `${minK !== undefined && maxK !== undefined ? `可用范围 ${minK}~${maxK}K；` : "可用范围 1000~12000K；"}colorTemp 用开尔文：2700 暖光 / 4000 中性 / 6500 冷光`,
          );
        }
        data.color_temp_kelvin = kelvinRaw;
        expectations.push({ kind: "attr_num", attr: "color_temp_kelvin", value: kelvinRaw, tol: 60, label: `色温 ${kelvinRaw}K` });
        phrases.push(`色温 ${kelvinRaw}K`);
      }
      if (rgbRaw !== undefined) {
        const rgb = parseRgb(rgbRaw);
        data.rgb_color = rgb;
        expectations.push({ kind: "attr_rgb", value: rgb, label: `颜色 RGB(${rgb.join(",")})` });
        phrases.push(`颜色 RGB(${rgb.join(",")})`);
      }
      if (effectRaw !== undefined) {
        data.effect = effectRaw;
        phrases.push(`灯效 ${effectRaw}`);
      }
      if (transition !== undefined) data.transition = transition;
      add("turn_on", data);
      expectations.push({ kind: "state_in", values: ["on"], label: "灯打开" });
      if (onOff !== "toggle") phrases.unshift("打开");
      break;
    }

    // ─────────────────────────────── switch / 简单开关类 ───────────────────────────────
    case "switch":
    case "input_boolean":
    case "siren":
    case "automation":
    case "remote":
    case "script": {
      if (domain === "automation" && opCompact === "trigger") {
        add("trigger");
        phrases.push("触发");
        break;
      }
      if (onOff === null) throw missingAction();
      if (onOff === "toggle") {
        add("toggle");
        phrases.push("切换开关");
      } else if (onOff === "on") {
        add("turn_on", transition !== undefined ? { transition } : {});
        phrases.push(domain === "automation" ? "启用" : "打开");
      } else {
        add("turn_off", transition !== undefined ? { transition } : {});
        phrases.push(domain === "automation" ? "停用" : "关闭");
      }
      if (domain === "switch" || domain === "input_boolean" || domain === "siren") {
        expectations.push(
          onOff === "toggle"
            ? { kind: "state_changed", label: "切换开关" }
            : { kind: "state_in", values: [onOff === "on" ? "on" : "off"], label: onOff === "on" ? "已打开" : "已关闭" },
        );
      }
      break;
    }

    // ─────────────────────────────── climate ───────────────────────────────
    case "climate": {
      const hvacMode = hvacRaw ? normalizeHvacMode(hvacRaw, attrs, name) : undefined;
      if (temp !== undefined) {
        if (!Number.isFinite(temp) || temp < -50 || temp > 100) {
          throw new PlanError(`温度 ${temp}℃ 不合理（${name}）`, "temperature 用摄氏度，例：26");
        }
        const min = numAttr(attrs, "min_temp");
        const max = numAttr(attrs, "max_temp");
        if (min !== undefined && temp < min - 0.01) {
          throw new PlanError(`温度 ${temp}℃ 低于「${name}」的下限 ${fmtNum(min)}℃`, `可用范围 ${fmtNum(min)}~${fmtNum(max ?? min)}℃`);
        }
        if (max !== undefined && temp > max + 0.01) {
          throw new PlanError(`温度 ${temp}℃ 高于「${name}」的上限 ${fmtNum(max)}℃`, `可用范围 ${fmtNum(min ?? max)}~${fmtNum(max)}℃`);
        }
      }
      if (onOff === "off") {
        add("turn_off");
        expectations.push({ kind: "state_in", values: ["off"], label: "空调关闭" });
        phrases.push("关闭");
        break;
      }
      if (onOff === "toggle") {
        add("toggle");
        expectations.push({ kind: "state_changed", label: "切换开关" });
        phrases.push("切换开关");
        break;
      }
      if (temp !== undefined) {
        const data: Bag = { temperature: temp };
        if (hvacMode) data.hvac_mode = hvacMode;
        add("set_temperature", data);
        expectations.push({ kind: "attr_num", attr: "temperature", value: temp, tol: 0.11, label: `设定温度 ${temp}℃` });
        phrases.push(`设定 ${temp}℃`);
        if (hvacMode) phrases.push(HVAC_LABELS[hvacMode] ?? hvacMode);
      } else if (hvacMode) {
        add("set_hvac_mode", { hvac_mode: hvacMode });
        expectations.push({ kind: "state_in", values: [hvacMode], label: `模式 ${HVAC_LABELS[hvacMode] ?? hvacMode}` });
        phrases.push(HVAC_LABELS[hvacMode] ?? hvacMode);
      }
      if (fanRaw) {
        const m = matchOption(fanRaw, attrs.fan_modes, FAN_CN, "风速", name);
        add("set_fan_mode", { fan_mode: m.value });
        expectations.push({ kind: "attr_eq", attr: "fan_mode", value: m.value, label: `风速 ${m.value}` });
        phrases.push(`风速 ${m.value}`);
      }
      if (swingRaw) {
        const m = matchOption(swingRaw, attrs.swing_modes, SWING_CN, "扫风", name);
        add("set_swing_mode", { swing_mode: m.value });
        expectations.push({ kind: "attr_eq", attr: "swing_mode", value: m.value, label: `扫风 ${m.value}` });
        phrases.push(`扫风 ${m.value}`);
      }
      if (presetRaw) {
        const m = matchOption(presetRaw, attrs.preset_modes, PRESET_CN, "预设模式", name);
        add("set_preset_mode", { preset_mode: m.value });
        expectations.push({ kind: "attr_eq", attr: "preset_mode", value: m.value, label: `预设 ${m.value}` });
        phrases.push(`预设 ${m.value}`);
      }
      if (onOff === "on" && calls.length === 0) {
        add("turn_on");
        expectations.push({ kind: "state_not_in", values: ["off"], label: "空调打开" });
        phrases.push("打开");
      }
      if (calls.length === 0) throw missingAction();
      break;
    }

    // ─────────────────────────────── cover ───────────────────────────────
    case "cover": {
      if (positionRaw !== undefined) {
        if (!Number.isFinite(positionRaw) || positionRaw < 0 || positionRaw > 100) {
          throw new PlanError(`开合度 ${positionRaw} 超出范围（0-100，${name}）`, "position 用 0-100：0 全关、100 全开、50 半开");
        }
        const pos = Math.round(positionRaw);
        add("set_cover_position", { position: pos });
        expectations.push({ kind: "attr_num", attr: "current_position", value: pos, tol: 3, label: `开合度 ${pos}%` });
        if (pos === 0) expectations.push({ kind: "state_in", values: ["closed"], transitional: ["closing"], label: "窗帘关闭" });
        if (pos === 100) expectations.push({ kind: "state_in", values: ["open"], transitional: ["opening"], label: "窗帘打开" });
        phrases.push(`开合度 ${pos}%`);
        break;
      }
      if (tiltRaw !== undefined) {
        const tilt = Math.round(Math.min(100, Math.max(0, tiltRaw)));
        add("set_cover_tilt_position", { tilt_position: tilt });
        expectations.push({ kind: "attr_num", attr: "current_tilt_position", value: tilt, tol: 3, label: `倾斜 ${tilt}%` });
        phrases.push(`倾斜 ${tilt}%`);
        break;
      }
      if (opCompact === "stop" || opCompact === "暂停" || opCompact === "停止") {
        add("stop_cover");
        phrases.push("停止");
        break;
      }
      if (onOff === "toggle") {
        add("toggle");
        expectations.push({ kind: "state_changed", label: "切换" });
        phrases.push("切换");
        break;
      }
      if (onOff === "on" || opCompact === "open" || opCompact === "打开") {
        add("open_cover");
        expectations.push({ kind: "state_in", values: ["open"], transitional: ["opening"], label: "窗帘打开" });
        phrases.push("打开");
        break;
      }
      if (onOff === "off" || opCompact === "close" || opCompact === "关闭") {
        add("close_cover");
        expectations.push({ kind: "state_in", values: ["closed"], transitional: ["closing"], label: "窗帘关闭" });
        phrases.push("关闭");
        break;
      }
      throw missingAction();
    }

    // ─────────────────────────────── fan ───────────────────────────────
    case "fan": {
      const data: Bag = {};
      if (percentageRaw !== undefined) {
        if (!Number.isFinite(percentageRaw) || percentageRaw < 0 || percentageRaw > 100) {
          throw new PlanError(`风速百分比 ${percentageRaw} 超出范围（0-100，${name}）`, "percentage=0-100；或用 presetMode=low|medium|high");
        }
        data.percentage = Math.round(percentageRaw);
      }
      if (presetRaw) data.preset_mode = matchOption(presetRaw, attrs.preset_modes, FAN_CN, "风速模式", name).value;
      if (directionRaw) data.direction = matchOption(directionRaw, attrs.direction_list ?? attrs.directions, {}, "风向", name).value;
      if (oscillateRaw !== undefined) data.oscillating = oscillateRaw;
      const hasFanAttrs = Object.keys(data).length > 0;
      if (onOff === "off" && !hasFanAttrs) {
        add("turn_off");
        expectations.push({ kind: "state_in", values: ["off"], label: "风扇关闭" });
        phrases.push("关闭");
        break;
      }
      if (onOff === "toggle" && !hasFanAttrs) {
        add("toggle");
        expectations.push({ kind: "state_changed", label: "切换开关" });
        phrases.push("切换开关");
        break;
      }
      if (!hasFanAttrs && onOff !== "on") throw missingAction();
      add("turn_on", data);
      expectations.push({ kind: "state_in", values: ["on"], label: "风扇打开" });
      if (data.percentage !== undefined) {
        expectations.push({ kind: "attr_num", attr: "percentage", value: data.percentage as number, tol: 3, label: `风速 ${String(data.percentage)}%` });
        phrases.push(`风速 ${String(data.percentage)}%`);
      }
      if (data.preset_mode !== undefined) phrases.push(`模式 ${String(data.preset_mode)}`);
      if (data.direction !== undefined) phrases.push(`风向 ${String(data.direction)}`);
      if (data.oscillating !== undefined) phrases.push(data.oscillating ? "开启摇头" : "关闭摇头");
      phrases.unshift("打开");
      break;
    }

    // ─────────────────────────────── lock ───────────────────────────────
    case "lock": {
      let actionName: "lock" | "unlock" | "open" | null = null;
      if (["lock", "locked", "上锁", "锁上", "锁门", "锁"].includes(opCompact)) actionName = "lock";
      else if (["unlock", "unlocked", "解锁", "开锁", "打开锁"].includes(opCompact)) actionName = "unlock";
      else if (["open", "打开"].includes(opCompact)) actionName = "open";
      if (!actionName && onOff) actionName = onOff === "on" ? "unlock" : onOff === "off" ? "lock" : null;
      if (actionName === "lock") {
        add("lock");
        expectations.push({ kind: "state_in", values: ["locked"], label: "已上锁" });
        phrases.push("上锁");
      } else if (actionName === "unlock") {
        add("unlock");
        expectations.push({ kind: "state_in", values: ["unlocked"], label: "已解锁" });
        phrases.push("解锁");
      } else if (actionName === "open") {
        add("open");
        expectations.push({ kind: "state_not_in", values: ["locked"], label: "已开门" });
        phrases.push("开门");
      } else {
        throw missingAction();
      }
      break;
    }

    // ─────────────────────────────── vacuum / lawn_mower ───────────────────────────────
    case "vacuum":
    case "lawn_mower": {
      const vacuumOps: Readonly<Record<string, { service: string; label: string; expect?: Expectation }>> = {
        start: { service: "start", label: "开始清扫", expect: { kind: "state_in", values: ["cleaning", "on", "mowing"], label: "开始清扫" } },
        clean: { service: "start", label: "开始清扫", expect: { kind: "state_in", values: ["cleaning", "on", "mowing"], label: "开始清扫" } },
        cleaning: { service: "start", label: "开始清扫", expect: { kind: "state_in", values: ["cleaning", "on", "mowing"], label: "开始清扫" } },
        开始: { service: "start", label: "开始清扫", expect: { kind: "state_in", values: ["cleaning", "on", "mowing"], label: "开始清扫" } },
        启动: { service: "start", label: "开始清扫", expect: { kind: "state_in", values: ["cleaning", "on", "mowing"], label: "开始清扫" } },
        清扫: { service: "start", label: "开始清扫", expect: { kind: "state_in", values: ["cleaning", "on", "mowing"], label: "开始清扫" } },
        扫地: { service: "start", label: "开始清扫", expect: { kind: "state_in", values: ["cleaning", "on", "mowing"], label: "开始清扫" } },
        打扫: { service: "start", label: "开始清扫", expect: { kind: "state_in", values: ["cleaning", "on", "mowing"], label: "开始清扫" } },
        开始扫地: { service: "start", label: "开始清扫", expect: { kind: "state_in", values: ["cleaning", "on", "mowing"], label: "开始清扫" } },
        吸尘: { service: "start", label: "开始清扫", expect: { kind: "state_in", values: ["cleaning", "on", "mowing"], label: "开始清扫" } },
        stop: { service: "stop", label: "停止", expect: { kind: "state_in", values: ["idle", "docked", "off", "paused"], label: "停止清扫" } },
        停止: { service: "stop", label: "停止", expect: { kind: "state_in", values: ["idle", "docked", "off", "paused"], label: "停止清扫" } },
        pause: { service: "pause", label: "暂停", expect: { kind: "state_in", values: ["paused", "idle"], label: "暂停清扫" } },
        暂停: { service: "pause", label: "暂停", expect: { kind: "state_in", values: ["paused", "idle"], label: "暂停清扫" } },
        return: { service: "return_to_base", label: "回充", expect: { kind: "state_in", values: ["returning", "docked"], label: "回充" } },
        returntobase: { service: "return_to_base", label: "回充", expect: { kind: "state_in", values: ["returning", "docked"], label: "回充" } },
        dock: { service: "return_to_base", label: "回充", expect: { kind: "state_in", values: ["returning", "docked"], label: "回充" } },
        charge: { service: "return_to_base", label: "回充", expect: { kind: "state_in", values: ["returning", "docked"], label: "回充" } },
        回充: { service: "return_to_base", label: "回充", expect: { kind: "state_in", values: ["returning", "docked"], label: "回充" } },
        回座: { service: "return_to_base", label: "回充", expect: { kind: "state_in", values: ["returning", "docked"], label: "回充" } },
        回基站: { service: "return_to_base", label: "回充", expect: { kind: "state_in", values: ["returning", "docked"], label: "回充" } },
        回充座: { service: "return_to_base", label: "回充", expect: { kind: "state_in", values: ["returning", "docked"], label: "回充" } },
        回去充电: { service: "return_to_base", label: "回充", expect: { kind: "state_in", values: ["returning", "docked"], label: "回充" } },
        回家充电: { service: "return_to_base", label: "回充", expect: { kind: "state_in", values: ["returning", "docked"], label: "回充" } },
        locate: { service: "locate", label: "定位寻找" },
        定位: { service: "locate", label: "定位寻找" },
        找到: { service: "locate", label: "定位寻找" },
        cleanspot: { service: "clean_spot", label: "局部清扫" },
        局部清扫: { service: "clean_spot", label: "局部清扫" },
        定点清扫: { service: "clean_spot", label: "局部清扫" },
        定点: { service: "clean_spot", label: "局部清扫" },
      };
      let opName = opCompact || null;
      if (!opName && onOff) opName = onOff === "on" ? "start" : onOff === "off" ? "stop" : null;
      const chosen = opName ? vacuumOps[opName] : undefined;
      if (chosen) {
        add(chosen.service);
        if (chosen.expect) expectations.push(chosen.expect);
        phrases.push(chosen.label);
      }
      if (speedRaw) {
        const list = attrs.fan_speed_list;
        const value = Array.isArray(list) && list.length > 0 ? matchOption(speedRaw, list, FAN_CN, "吸力档位", name).value : speedRaw;
        add("set_fan_speed", { fan_speed: value });
        expectations.push({ kind: "attr_eq", attr: "fan_speed", value, label: `吸力档位 ${value}` });
        phrases.push(`吸力 ${value}`);
      }
      if (calls.length === 0) {
        throw new PlanError(
          `没看懂要对「${name}」做什么（operation=${rawOp ?? ""}${stateStr ? `, state=${stateStr}` : ""}）`,
          "operation=start（开始清扫）/ pause / stop / return_to_base（回充）/ locate（定位）/ clean_spot（局部清扫），或 state=on（开始）/off（停止）；speed=吸力档位",
        );
      }
      break;
    }

    // ─────────────────────────────── media_player ───────────────────────────────
    case "media_player": {
      const mediaOps: Readonly<Record<string, { service: string; data?: Bag; label: string }>> = {
        play: { service: "media_play", label: "播放" },
        播放: { service: "media_play", label: "播放" },
        继续播放: { service: "media_play", label: "播放" },
        pause: { service: "media_pause", label: "暂停" },
        暂停: { service: "media_pause", label: "暂停" },
        stop: { service: "media_stop", label: "停止" },
        停止: { service: "media_stop", label: "停止" },
        next: { service: "media_next_track", label: "下一首" },
        nexttrack: { service: "media_next_track", label: "下一首" },
        下一首: { service: "media_next_track", label: "下一首" },
        下一曲: { service: "media_next_track", label: "下一首" },
        下一个: { service: "media_next_track", label: "下一首" },
        previous: { service: "media_previous_track", label: "上一首" },
        previoustrack: { service: "media_previous_track", label: "上一首" },
        上一首: { service: "media_previous_track", label: "上一首" },
        上一曲: { service: "media_previous_track", label: "上一首" },
        上一个: { service: "media_previous_track", label: "上一首" },
        mute: { service: "volume_mute", data: { is_volume_muted: true }, label: "静音" },
        静音: { service: "volume_mute", data: { is_volume_muted: true }, label: "静音" },
        unmute: { service: "volume_mute", data: { is_volume_muted: false }, label: "取消静音" },
        取消静音: { service: "volume_mute", data: { is_volume_muted: false }, label: "取消静音" },
        volumeup: { service: "volume_up", label: "音量加" },
        音量加: { service: "volume_up", label: "音量加" },
        大声一点: { service: "volume_up", label: "音量加" },
        volumedown: { service: "volume_down", label: "音量减" },
        音量减: { service: "volume_down", label: "音量减" },
        小声一点: { service: "volume_down", label: "音量减" },
      };
      if (onOff === "off" && volumeRaw === undefined && sourceRaw === undefined) {
        add("turn_off");
        expectations.push({ kind: "state_in", values: ["off", "standby"], label: "已关闭" });
        phrases.push("关闭");
      } else if (onOff === "toggle" && volumeRaw === undefined && sourceRaw === undefined) {
        add("toggle");
        expectations.push({ kind: "state_changed", label: "切换开关" });
        phrases.push("切换开关");
      } else {
        if (onOff === "on") {
          add("turn_on");
          expectations.push({ kind: "state_not_in", values: ["off", "standby"], label: "已打开" });
          phrases.push("打开");
        }
        if (volumeRaw !== undefined) {
          if (!Number.isFinite(volumeRaw) || volumeRaw < 0 || volumeRaw > 100) {
            throw new PlanError(`音量 ${volumeRaw} 超出范围（0-100，${name}）`, "volume=0-100；也可传 0-1 的小数（如 0.5）");
          }
          const level = volumeRaw > 1 ? roundTo(volumeRaw / 100, 2) : roundTo(volumeRaw, 2);
          add("volume_set", { volume_level: level });
          expectations.push({ kind: "attr_num", attr: "volume_level", value: level, tol: 0.02, label: `音量 ${Math.round(level * 100)}%` });
          phrases.push(`音量 ${Math.round(level * 100)}%`);
        }
        if (sourceRaw !== undefined) {
          const list = attrs.source_list;
          const value = Array.isArray(list) && list.length > 0 ? matchOption(sourceRaw, list, {}, "输入源", name).value : sourceRaw;
          add("select_source", { source: value });
          expectations.push({ kind: "attr_eq", attr: "source", value, label: `输入源 ${value}` });
          phrases.push(`输入源 ${value}`);
        }
        if (opCompact) {
          const m = mediaOps[opCompact];
          if (!m) {
            throw new PlanError(
              `media_player 不支持操作「${rawOp}」（${name}）`,
              "可用 operation：play / pause / stop / next / previous / mute / unmute / volume_up / volume_down；或 volume=0-100、source=输入源、state=on|off|toggle",
            );
          }
          add(m.service, m.data ?? {});
          phrases.push(m.label);
          if (m.service === "media_play") expectations.push({ kind: "state_in", values: ["playing", "buffering", "on"], label: "开始播放" });
          else if (m.service === "media_pause") expectations.push({ kind: "state_in", values: ["paused", "idle", "on"], label: "已暂停" });
        }
        if (calls.length === 0) {
          if (onOff === "on") {
            // 只给了 on 已处理
          } else {
            throw missingAction();
          }
        }
      }
      break;
    }

    // ─────────────────────────────── humidifier ───────────────────────────────
    case "humidifier": {
      if (onOff === "off") {
        add("turn_off");
        expectations.push({ kind: "state_in", values: ["off"], label: "已关闭" });
        phrases.push("关闭");
        break;
      }
      if (onOff === "toggle") {
        add("toggle");
        expectations.push({ kind: "state_changed", label: "切换开关" });
        phrases.push("切换开关");
        break;
      }
      if (humidityRaw !== undefined) {
        if (!Number.isFinite(humidityRaw) || humidityRaw < 0 || humidityRaw > 100) {
          throw new PlanError(`湿度 ${humidityRaw} 超出范围（0-100，${name}）`, "humidity=0-100 的目标湿度百分比，例：55");
        }
        const target = Math.round(humidityRaw);
        add("set_humidity", { humidity: target });
        expectations.push({ kind: "attr_num", attr: "humidity", value: target, tol: 1, label: `目标湿度 ${target}%` });
        phrases.push(`目标湿度 ${target}%`);
      }
      if (hvacRaw) {
        const mode = matchOption(hvacRaw, attrs.available_modes, { 自动: "auto", 低: "low", 中: "medium", 高: "high", 静音: "quiet", 强力: "strong" }, "模式", name);
        add("set_mode", { mode: mode.value });
        expectations.push({ kind: "attr_eq", attr: "mode", value: mode.value, label: `模式 ${mode.value}` });
        phrases.push(`模式 ${mode.value}`);
      }
      if (onOff === "on" || calls.length === 0) {
        add("turn_on");
        expectations.push({ kind: "state_in", values: ["on"], label: "已打开" });
        phrases.unshift("打开");
      }
      break;
    }

    // ─────────────────────────────── water_heater ───────────────────────────────
    case "water_heater": {
      if (onOff === "off") {
        add("turn_off");
        expectations.push({ kind: "state_in", values: ["off"], label: "已关闭" });
        phrases.push("关闭");
        break;
      }
      if (temp !== undefined) {
        const min = numAttr(attrs, "min_temp");
        const max = numAttr(attrs, "max_temp");
        if (min !== undefined && temp < min - 0.01) throw new PlanError(`温度 ${temp}℃ 低于「${name}」的下限 ${fmtNum(min)}℃`, `可用范围 ${fmtNum(min)}~${fmtNum(max ?? min)}℃`);
        if (max !== undefined && temp > max + 0.01) throw new PlanError(`温度 ${temp}℃ 高于「${name}」的上限 ${fmtNum(max)}℃`, `可用范围 ${fmtNum(min ?? max)}~${fmtNum(max)}℃`);
        add("set_temperature", { temperature: temp });
        expectations.push({ kind: "attr_num", attr: "temperature", value: temp, tol: 0.11, label: `设定温度 ${temp}℃` });
        phrases.push(`设定 ${temp}℃`);
      }
      if (hvacRaw) {
        const list = attrs.operation_list ?? attrs.available_modes;
        const mode = Array.isArray(list) && list.length > 0 ? matchOption(hvacRaw, list, { 电: "electric", 燃气: "gas", 节能: "eco", 热泵: "heat_pump", 高性能: "performance", 关闭: "off" }, "模式", name).value : hvacRaw;
        add("set_operation_mode", { operation_mode: mode });
        expectations.push({ kind: "state_in", values: [mode], label: `模式 ${mode}` });
        phrases.push(`模式 ${mode}`);
      }
      if (onOff === "on" || calls.length === 0) {
        add("turn_on");
        expectations.push({ kind: "state_not_in", values: ["off"], label: "已打开" });
        phrases.unshift("打开");
      }
      break;
    }

    // ─────────────────────────────── scene / button ───────────────────────────────
    case "scene": {
      add("turn_on", transition !== undefined ? { transition } : {});
      phrases.push("执行");
      break;
    }
    case "button": {
      add("press");
      phrases.push("按下");
      break;
    }

    // ─────────────────────────────── input_* / select / text / number ───────────────────────────────
    case "input_number":
    case "number": {
      if (valueRaw === undefined) throw missingAction();
      const min = numAttr(attrs, "min");
      const max = numAttr(attrs, "max");
      if (min !== undefined && valueRaw < min - 0.0001) throw new PlanError(`数值 ${valueRaw} 小于「${name}」的下限 ${fmtNum(min)}`, `可用范围 ${fmtNum(min)}~${fmtNum(max ?? min)}`);
      if (max !== undefined && valueRaw > max + 0.0001) throw new PlanError(`数值 ${valueRaw} 大于「${name}」的上限 ${fmtNum(max)}`, `可用范围 ${fmtNum(min ?? max)}~${fmtNum(max)}`);
      add("set_value", { value: valueRaw });
      expectations.push({ kind: "state_num", value: valueRaw, tol: 0.011, label: `设为 ${valueRaw}` });
      phrases.push(`设为 ${valueRaw}`);
      break;
    }
    case "input_select":
    case "select": {
      if (!optionRaw) throw missingAction();
      const list = attrs.options ?? attrs.input_select;
      const value = Array.isArray(list) && list.length > 0 ? matchOption(optionRaw, list, {}, "选项", name).value : optionRaw;
      add("select_option", { option: value });
      expectations.push({ kind: "state_in", values: [value], label: `选项 ${value}` });
      phrases.push(`选择 ${value}`);
      break;
    }
    case "input_text":
    case "text": {
      if (!textRaw) throw missingAction();
      add("set_value", { value: textRaw });
      expectations.push({ kind: "state_in", values: [textRaw], label: `文本 ${textRaw}` });
      phrases.push(`设为「${textRaw}」`);
      break;
    }

    default:
      throw new PlanError(
        `实体「${name}」（${entity.entity_id}）的类型 ${domain} 不支持控制`,
        "home.control 支持：climate/light/switch/cover/fan/lock/vacuum/media_player/humidifier/water_heater/scene/script/button/input_*/select/text/number/siren/automation/remote；" +
          "sensor 等只读实体用 action=\"state\" 查看",
      );
  }

  if (calls.length === 0) throw missingAction();

  const extras = collectServiceExtras(input);
  if (Object.keys(extras).length > 0) {
    const last = calls[calls.length - 1]!;
    for (const [k, v] of Object.entries(extras)) {
      if (!(k in last.data)) last.data[k] = v;
    }
  }

  return { calls, expectations, phrases };
}

function planControl(entity: HaState, lk: Lk, input: Bag): { ok: true; plan: ControlPlan } | { ok: false; error: string; hint?: string } {
  try {
    return { ok: true, plan: buildControlPlan(entity, lk, input) };
  } catch (e) {
    if (e instanceof PlanError) return { ok: false, error: e.message, ...(e.hint ? { hint: e.hint } : {}) };
    throw e;
  }
}

function checkExpectations(expectations: Expectation[], after: HaState, before: HaState): { verified: boolean; problems: string[]; notes: string[] } {
  const problems: string[] = [];
  const notes: string[] = [];
  const attrs = after.attributes ?? {};
  for (const ex of expectations) {
    switch (ex.kind) {
      case "state_in":
        if (!ex.values.includes(after.state)) {
          // 窗帘/车库门等运动类设备：HA 在动作途中会先报 opening / closing，命令已被受理并朝目标运动
          if (ex.transitional && ex.transitional.includes(after.state)) {
            const note = `${ex.label}：设备正在运动中（当前状态 ${after.state}），命令已被受理，到位后可用 action="state" 确认`;
            if (!notes.includes(note)) notes.push(note);
          } else {
            problems.push(`${ex.label}：期望状态 ${ex.values.join("/")}，当前 ${after.state}`);
          }
        }
        break;
      case "state_not_in":
        if (ex.values.includes(after.state)) {
          problems.push(`${ex.label}：当前状态仍是 ${after.state}`);
        }
        break;
      case "state_changed":
        if (after.state === before.state) {
          problems.push(`${ex.label}：状态没有变化（仍是 ${after.state}）`);
        }
        break;
      case "state_num": {
        const v = Number.parseFloat(after.state);
        if (!Number.isFinite(v)) problems.push(`${ex.label}：状态 ${after.state} 不是数值`);
        else if (Math.abs(v - ex.value) > ex.tol) problems.push(`${ex.label}：期望 ${ex.value}，当前 ${after.state}`);
        break;
      }
      case "attr_eq": {
        const v = attrs[ex.attr];
        if (v === undefined || v === null) break;
        if (String(v) !== String(ex.value)) problems.push(`${ex.label}：期望 ${String(ex.value)}，当前 ${String(v)}`);
        break;
      }
      case "attr_num": {
        const v = attrs[ex.attr];
        if (typeof v !== "number" || !Number.isFinite(v)) break;
        if (Math.abs(v - ex.value) > ex.tol) problems.push(`${ex.label}：期望 ${fmtNum(ex.value)}，当前 ${fmtNum(v)}`);
        break;
      }
      case "attr_rgb": {
        const v = attrs.rgb_color;
        if (!Array.isArray(v) || v.length < 3) break;
        const diff = v.slice(0, 3).some((ch, i) => Math.abs(Number(ch) - ex.value[i]!) > 8);
        if (diff) problems.push(`${ex.label}：当前 rgb_color=${JSON.stringify(v.slice(0, 3))}`);
        break;
      }
    }
  }
  return { verified: problems.length === 0, problems, notes };
}

// ═══════════════════════════════════════════════════════════════════
// handler / 各 action 实现
// ═══════════════════════════════════════════════════════════════════

export type HomeLinkHandoffInput = {
  actorId: string;
  sessionId: string;
  label: string;
  /** HA 集成 domain（探测时直接按 domain 复查绑定状态） */
  domain: string;
  /** 用户要打开的地址（已直达「添加集成 → 该集成」对话框） */
  url: string;
  /** 是否已由服务端推送到用户可见的内置浏览器 */
  openedInline: boolean;
};

export type HomeLinkHandoffResult = { ok: true; stepId: string } | { ok: false; error: string };

export type HomeOpenUrlResult = { ok: boolean; error?: string };

export type HomeHandlerDeps = {
  client?: HomeAssistantClient;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  /** 控制后轮询验证的等待上限（默认 NEXTBOT_HOME_ASSISTANT_VERIFY_MS 或 5000ms） */
  verifyMs?: number;
  /** 把 URL 推到用户当前的可见内置浏览器（由装配层接 SharedBrowserCoordinator；未打开则返回 ok:false） */
  openUrl?: (url: string, context: ToolContext) => Promise<HomeOpenUrlResult>;
  /** 登记“用户完成登录后自动续跑”的等待步（默认走 requestBrowserHumanHandoff + probe） */
  requestHandoff?: (input: HomeLinkHandoffInput) => HomeLinkHandoffResult;
};

type ResolvedDeps = {
  getClient: () => Promise<{ ok: true; client: HomeAssistantClient } | { ok: false; error: string; hint?: string; missingConfig?: boolean }>;
  sleep: (ms: number) => Promise<void>;
  verifyMs: number;
  fetchImpl?: typeof fetch;
  openUrl?: (url: string, context: ToolContext) => Promise<HomeOpenUrlResult>;
  requestHandoff?: (input: HomeLinkHandoffInput) => HomeLinkHandoffResult;
};

function fail(action: HomeAction, error: string, hint?: string, extra: Bag = {}): Bag {
  return {
    ok: false,
    action,
    skill: HOME_ACTION_SKILLS[action],
    error,
    ...(hint ? { hint } : {}),
    ...extra,
  };
}

function resolveVerifyMs(override?: number): number {
  if (override !== undefined) return Math.max(0, override);
  const n = Number.parseInt(process.env.NEXTBOT_HOME_ASSISTANT_VERIFY_MS ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : 5000;
}

const HINT_NEXT_STEP = "action=\"entities\"（可带 keyword/area）看设备 → action=\"state\" 看状态 → action=\"control\" 控制";

async function actionConfigure(action: HomeAction, lk: Lk, deps: ResolvedDeps): Promise<Bag> {
  const urlRaw = getStr(lk, URL_KEYS);
  const token = getStr(lk, TOKEN_KEYS);
  if (!urlRaw) {
    return fail(action, "缺少 url（Home Assistant 地址）", "url 格式：http://<Home Assistant 地址>:8123，例如 http://192.168.1.10:8123");
  }
  if (!token) {
    return fail(
      action,
      "缺少 token（Home Assistant 长期访问令牌）",
      "在 HA 网页 → 左下角头像 → 安全 → 长期访问令牌 → 创建令牌，把生成的令牌作为 token 传入（只需传一次，之后保存在本机）",
    );
  }
  const normalized = normalizeHomeAssistantUrl(urlRaw);
  if (!normalized.ok) return fail(action, normalized.error, "url 格式：http://<Home Assistant 地址>:8123，例如 http://192.168.1.10:8123");
  const url = normalized.url;

  // 先用候选凭据做一次真实校验（不改动现有配置）
  const probe = createHomeAssistantClient({ url, token }, { fetchImpl: deps.fetchImpl });
  const cfg = await probe.getConfig();
  if (!cfg.ok) {
    return fail(action, `连接 Home Assistant 失败：${cfg.error}`, cfg.hint ?? "确认 url 与 token 正确、HA 正在运行且本机能访问该地址（先用 status 看当前配置）");
  }
  const statesRes = await probe.getStates();
  const states = statesRes.ok ? statesRes.data : [];

  const filePath = homeConfigFilePath();
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, `${JSON.stringify({ url, token }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return fail(action, `已连接成功但写入配置文件失败：${msg}`, `请手动在 ${filePath} 写入 {"url":"${url}","token":"<长期访问令牌>"}`);
  }

  const envOverride = Boolean(
    firstEnv(["NEXTBOT_HOME_ASSISTANT_URL", "HOME_ASSISTANT_URL", "HASS_URL"]) ||
      firstEnv(["NEXTBOT_HOME_ASSISTANT_TOKEN", "HOME_ASSISTANT_TOKEN", "HASS_TOKEN"]),
  );
  const controllable = states.filter((s) => CONTROLLABLE_DOMAINS.has(entityDomain(s.entity_id))).length;
  const version = typeof cfg.data.version === "string" ? cfg.data.version : "未知版本";
  const location = typeof cfg.data.location_name === "string" && cfg.data.location_name ? cfg.data.location_name : "Home";

  return {
    ok: true,
    action,
    skill: HOME_ACTION_SKILLS[action],
    url,
    token_saved: true,
    config_file: filePath,
    version,
    location_name: location,
    entity_count: states.length,
    controllable_count: controllable,
    ...(envOverride
      ? { warning: "检测到环境变量 NEXTBOT_HOME_ASSISTANT_URL / NEXTBOT_HOME_ASSISTANT_TOKEN：环境变量优先于刚保存的配置，若想用新配置请移除环境变量" }
      : {}),
    summary: `已连接并保存 Home Assistant ${version}（${location}）：共 ${states.length} 个实体，可控 ${controllable} 个。`,
    next: "action=\"areas\" 看房间，或 action=\"entities\" 看可控设备列表；控制示例：{\"action\":\"control\",\"entity\":\"客厅空调\",\"temperature\":26,\"hvacMode\":\"cool\"}",
  };
}

async function actionStatus(action: HomeAction, deps: ResolvedDeps): Promise<Bag> {
  const got = await deps.getClient();
  if (!got.ok) {
    return fail(action, got.error, got.hint, { configured: false });
  }
  const client = got.client;
  const cfg = await client.getConfig();
  if (!cfg.ok) return fail(action, cfg.error, cfg.hint, { configured: true, url: client.baseUrl });
  const statesRes = await client.getStates();
  if (!statesRes.ok) return fail(action, statesRes.error, statesRes.hint, { configured: true, url: client.baseUrl });

  const states = statesRes.data;
  const byDomain = new Map<string, number>();
  let controllable = 0;
  for (const s of states) {
    const d = entityDomain(s.entity_id);
    byDomain.set(d, (byDomain.get(d) ?? 0) + 1);
    if (CONTROLLABLE_DOMAINS.has(d)) controllable += 1;
  }
  const domainSummary = [...byDomain.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([d, n]) => `${d}×${n}`);

  const entriesRes = await client.getConfigEntries();
  const INFRA_DOMAINS = new Set([
    "api", "auth", "http", "frontend", "config", "onboarding", "websocket_api", "webhook", "lovelace", "search",
    "backup", "system_log", "repairs", "file_upload", "web_rtc", "map_tiles", "device_automation", "diagnostics",
    "cloud", "recovery_mode", "assist_pipeline", "stt", "tts", "conversation", "person", "sun", "zone", "default_config",
    "hassio", "homeassistant", "logger", "mobile_app", "history", "energy", "blueprint", "trace", "zha", "analytics",
  ]);
  const integrations: Array<{ domain: string; title: string; state: string }> = [];
  if (entriesRes.ok) {
    for (const e of entriesRes.data) {
      const d = e.domain ?? "";
      if (!d || INFRA_DOMAINS.has(d)) continue;
      integrations.push({ domain: d, title: e.title ?? d, state: e.state ?? "" });
    }
  }
  const integrationDomains = [...new Set(integrations.map((i) => i.domain))];

  const version = typeof cfg.data.version === "string" ? cfg.data.version : "未知版本";
  const location = typeof cfg.data.location_name === "string" && cfg.data.location_name ? cfg.data.location_name : "Home";
  const resolvedCfg = resolveHomeAssistantConfig();
  const authMode = resolvedCfg.ok && isHaOAuthConfig(resolvedCfg.config) ? "oauth" : "long_lived";
  return {
    ok: true,
    action,
    skill: HOME_ACTION_SKILLS[action],
    configured: true,
    connected: true,
    url: client.baseUrl,
    auth_mode: authMode,
    version,
    location_name: location,
    time_zone: typeof cfg.data.time_zone === "string" ? cfg.data.time_zone : undefined,
    entity_count: states.length,
    controllable_count: controllable,
    domains: Object.fromEntries([...byDomain.entries()].sort((a, b) => b[1] - a[1])),
    integrations: integrations.slice(0, 30),
    summary:
      `已连接 Home Assistant ${version}（${location}）：${states.length} 个实体，可控 ${controllable} 个（${domainSummary.join("、") || "无"}）` +
      `${integrationDomains.length ? `；已接入集成：${listPreview(integrationDomains, 8)}` : ""}。`,
    next: "action=\"areas\" 看房间；action=\"entities\" 看可控设备；action=\"scenes\" 看场景",
  };
}

async function actionAreas(action: HomeAction, deps: ResolvedDeps): Promise<Bag> {
  const got = await deps.getClient();
  if (!got.ok) return fail(action, got.error, got.hint);
  const client = got.client;
  const statesRes = await client.getStates();
  if (!statesRes.ok) return fail(action, statesRes.error, statesRes.hint);
  const states = statesRes.data;
  const stateMap = new Map(states.map((s) => [s.entity_id, s] as const));

  const areasRes = await fetchAreas(client);
  if (!areasRes.ok) {
    return {
      ok: true,
      action,
      skill: HOME_ACTION_SKILLS[action],
      areas: [],
      count: 0,
      summary: "未能读取房间/区域信息（HA 的模板接口不可用，或还没有区域数据）。",
      note: areasRes.error,
      hint: "可先用 action=\"entities\" 列出全部可控设备（可带 keyword 搜）；房间信息可在 HA 设置 → 区域 里给设备分配后重试",
      next: "action=\"entities\" 查看全部可控设备",
    };
  }

  const assigned = new Set<string>();
  const areas = areasRes.data.map((a) => {
    const members = a.entities
      .map((id) => stateMap.get(id))
      .filter((s): s is HaState => Boolean(s))
      .map((s) => {
        assigned.add(s.entity_id);
        const domain = entityDomain(s.entity_id);
        return {
          entity_id: s.entity_id,
          name: entityName(s),
          domain,
          state: s.state,
          controllable: CONTROLLABLE_DOMAINS.has(domain),
          summary: summarizeState(s),
        };
      })
      .sort((x, y) => Number(y.controllable) - Number(x.controllable) || x.name.localeCompare(y.name, "zh"));
    return {
      area_id: a.area_id,
      name: a.name,
      entity_count: members.length,
      controllable_count: members.filter((m) => m.controllable).length,
      entities: members.slice(0, 25),
    };
  });
  const nonEmpty = areas.filter((a) => a.entity_count > 0);
  const unassignedControllable = states
    .filter((s) => !assigned.has(s.entity_id) && CONTROLLABLE_DOMAINS.has(entityDomain(s.entity_id)))
    .map((s) => ({ entity_id: s.entity_id, name: entityName(s), domain: entityDomain(s.entity_id), state: s.state }));

  const preview = nonEmpty.map((a) => {
    const ctrl = a.entities.filter((e) => e.controllable).slice(0, 3).map((e) => e.name);
    return `${a.name}（${a.controllable_count} 个可控${ctrl.length ? `：${ctrl.join("、")}` : ""}）`;
  });

  return {
    ok: true,
    action,
    skill: HOME_ACTION_SKILLS[action],
    count: nonEmpty.length,
    areas: areas.filter((a) => a.entity_count > 0 || areas.length <= 12),
    unassigned: { controllable_count: unassignedControllable.length, entities: unassignedControllable.slice(0, 12) },
    summary: nonEmpty.length > 0 ? `共 ${nonEmpty.length} 个房间：${preview.slice(0, 8).join("；")}。` : "HA 里还没有给设备分配房间/区域。",
    ...(unassignedControllable.length > 0 ? { note: `另有 ${unassignedControllable.length} 个可控设备未分配到房间（可用 action="entities" 查看全部）` } : {}),
    next: "action=\"entities\" area=\"房间名\" 看该房间设备；或 action=\"control\" entity=\"设备名\" 直接控制",
  };
}

function parseDomainFilter(lk: Lk): { domains: string[]; all: boolean } {
  const v = rawGet(lk, ["domain", "domains", "type", "devicetype", "device_type", "kind", "category", "实体类型", "类型"]);
  const all = getBool(lk, ["all", "includeall", "include_all", "withsensors", "with_sensors", "sensors"]) === true;
  const list: string[] = [];
  if (Array.isArray(v)) {
    for (const x of v) list.push(...String(x).split(/[,，\s/]+/));
  } else if (typeof v === "string") {
    list.push(...v.split(/[,，\s/]+/));
  }
  const domains = [...new Set(list.map((x) => x.trim().toLowerCase()).filter(Boolean))];
  const wantsAll = all || domains.includes("all") || domains.includes("*") || domains.includes("全部");
  return { domains: domains.filter((d) => d !== "all" && d !== "*" && d !== "全部"), all: wantsAll };
}

async function actionEntities(action: HomeAction, lk: Lk, deps: ResolvedDeps): Promise<Bag> {
  const got = await deps.getClient();
  if (!got.ok) return fail(action, got.error, got.hint);
  const client = got.client;
  const statesRes = await client.getStates();
  if (!statesRes.ok) return fail(action, statesRes.error, statesRes.hint);
  const states = statesRes.data;

  const { domains, all } = parseDomainFilter(lk);
  const area = getStr(lk, AREA_KEYS);
  const keyword = getStr(lk, KEYWORD_KEYS);
  const limitRaw = getNum(lk, ["limit", "max", "count", "top"]);
  const limit = limitRaw !== undefined && Number.isFinite(limitRaw) ? Math.min(100, Math.max(1, Math.round(limitRaw))) : 30;

  let areaIds: Set<string> | null = null;
  if (area) {
    const idsRes = await fetchAreaEntityIds(client, area);
    if (!idsRes.ok) {
      return fail(action, `读取房间「${area}」失败：${idsRes.error}`, "可先 action=\"areas\" 查看房间名；或去掉 area 改用 keyword 搜设备");
    }
    if (idsRes.data.length === 0) {
      const allAreas = await fetchAreas(client);
      const names = allAreas.ok ? allAreas.data.map((a) => a.name).filter(Boolean) : [];
      return fail(
        action,
        `没有找到房间「${area}」${names.length ? `（现有房间：${names.join(" / ")}）` : "（HA 里可能还没配置区域）"}`,
        names.length ? `把 area 改成上面列出的房间名之一；或去掉 area 用 keyword 搜设备` : "去掉 area 后再试；房间/区域可在 HA 设置 → 区域 里配置",
      );
    }
    areaIds = new Set(idsRes.data);
  }

  const allowedDomains = domains.length > 0 ? new Set(domains) : all ? null : CONTROLLABLE_DOMAINS;
  const kw = keyword ? compact(keyword) : "";
  const matched = states.filter((s) => {
    const domain = entityDomain(s.entity_id);
    if (allowedDomains && !allowedDomains.has(domain)) {
      if (domains.length > 0) return false; // 明确按 domain 过滤：严格匹配
      if (!all) {
        // 默认模式：可控 domain 才列出
        return false;
      }
    }
    if (areaIds && !areaIds.has(s.entity_id)) return false;
    if (kw) {
      const hay = `${compact(entityName(s))}|${compact(s.entity_id)}`;
      if (!hay.includes(kw)) return false;
    }
    return true;
  });

  matched.sort((a, b) => {
    const ca = CONTROLLABLE_DOMAINS.has(entityDomain(a.entity_id)) ? 0 : 1;
    const cb = CONTROLLABLE_DOMAINS.has(entityDomain(b.entity_id)) ? 0 : 1;
    if (ca !== cb) return ca - cb;
    return entityName(a).localeCompare(entityName(b), "zh") || a.entity_id.localeCompare(b.entity_id);
  });

  const shown = matched.slice(0, limit).map((s) => {
    const domain = entityDomain(s.entity_id);
    return {
      entity_id: s.entity_id,
      name: entityName(s),
      domain,
      state: s.state,
      controllable: CONTROLLABLE_DOMAINS.has(domain),
      summary: summarizeState(s),
    };
  });

  const filterDesc = [
    domains.length > 0 ? `类型 ${domains.join("/")}` : all ? "全部实体" : "可控设备",
    area ? `房间 ${area}` : "",
    keyword ? `关键词「${keyword}」` : "",
  ]
    .filter(Boolean)
    .join("，");

  if (matched.length === 0) {
    return {
      ok: true,
      action,
      skill: HOME_ACTION_SKILLS[action],
      total: 0,
      count: 0,
      entities: [],
      summary: `没有找到符合条件的实体（${filterDesc}）。`,
      hint:
        domains.length === 0 && !all
          ? "可去掉 area/keyword 再试，或加 options.all=true 看含传感器在内的全部实体；如果 HA 里本来就没有这个设备，需要先在 HA 安装对应厂商集成（如 Xiaomi Home 米家、Midea 美的、Gree 格力、Haier 海尔）并登录厂商账号"
          : "检查过滤条件：可先 action=\"areas\" 看房间名，或不带过滤 action=\"entities\" 看全部可控设备",
      next: "action=\"entities\"（不带过滤）列出全部可控设备",
    };
  }

  return {
    ok: true,
    action,
    skill: HOME_ACTION_SKILLS[action],
    total: matched.length,
    count: shown.length,
    entities: shown,
    ...(matched.length > shown.length ? { note: `只返回前 ${shown.length} 个（共 ${matched.length} 个匹配），可用 area/keyword/domain 缩小范围或 options.limit 调大` } : {}),
    summary:
      `找到 ${matched.length} 个实体（${filterDesc}，显示 ${shown.length} 个）：` +
      `${shown.slice(0, 6).map((e) => `${e.name}（${e.entity_id}，${e.summary}）`).join("；")}${shown.length > 6 ? " 等" : ""}。`,
    next: "action=\"state\" entity=\"实体名称或 entity_id\" 看详情；action=\"control\" entity=\"…\" 控制",
  };
}

async function actionState(action: HomeAction, lk: Lk, deps: ResolvedDeps): Promise<Bag> {
  const got = await deps.getClient();
  if (!got.ok) return fail(action, got.error, got.hint);
  const client = got.client;
  const ref = getStr(lk, ENTITY_KEYS);
  if (!ref) {
    return fail(action, "action=\"state\" 缺少 entity（实体名称或 entity_id）", HINT_NEXT_STEP);
  }
  const statesRes = await client.getStates();
  if (!statesRes.ok) return fail(action, statesRes.error, statesRes.hint);
  const resolved = resolveEntityRef(statesRes.data, ref);
  if (!resolved.ok) {
    return fail(action, resolved.error, resolved.hint, resolved.candidates ? { candidates: resolved.candidates } : {});
  }
  const st = resolved.entity;
  const domain = entityDomain(st.entity_id);
  const controllable = CONTROLLABLE_DOMAINS.has(domain);

  // 房间名：best-effort（HA 模板可用才有，失败不影响结果）
  let areaName: string | undefined;
  const areaRes = await client.renderTemplate(`{{ area_name(${JSON.stringify(st.entity_id)}) or '' }}`);
  if (areaRes.ok) {
    const t = areaRes.data.trim();
    if (t) areaName = t;
  }

  return {
    ok: true,
    action,
    skill: HOME_ACTION_SKILLS[action],
    entity_id: st.entity_id,
    name: entityName(st),
    domain,
    state: st.state,
    summary: `${entityName(st)}（${st.entity_id}）：${summarizeState(st)}`,
    attributes: pickCoreAttributes(st),
    ...(areaName ? { area: areaName } : {}),
    available: st.state !== "unavailable" && st.state !== "unknown",
    controllable,
    ...(st.last_changed ? { last_changed: st.last_changed } : {}),
    ...(st.last_updated ? { last_updated: st.last_updated } : {}),
    next: controllable
      ? `action="control" entity="${st.entity_id}" + 控制字段（${DOMAIN_HELP[domain] ?? "operation/turn_on/turn_off…"}）`
      : "这是只读实体（传感器等），只能查询；可控设备见 action=\"entities\"",
  };
}

async function actionControl(action: HomeAction, lk: Lk, input: Bag, deps: ResolvedDeps): Promise<Bag> {
  const got = await deps.getClient();
  if (!got.ok) return fail(action, got.error, got.hint);
  const client = got.client;
  const ref = getStr(lk, ENTITY_KEYS);
  if (!ref) {
    return fail(action, "action=\"control\" 缺少 entity（实体名称或 entity_id）", HINT_NEXT_STEP);
  }
  const statesRes = await client.getStates();
  if (!statesRes.ok) return fail(action, statesRes.error, statesRes.hint);
  const resolved = resolveEntityRef(statesRes.data, ref);
  if (!resolved.ok) {
    return fail(action, resolved.error, resolved.hint, resolved.candidates ? { candidates: resolved.candidates } : {});
  }
  const before = resolved.entity;
  const name = entityName(before);
  const domain = entityDomain(before.entity_id);

  const planRes = planControl(before, lk, input);
  if (!planRes.ok) {
    return fail(action, planRes.error, planRes.hint, { entity_id: before.entity_id, name, domain });
  }
  const plan = planRes.plan;

  const callsReport: Array<{ service: string; data: Bag }> = [];
  for (const call of plan.calls) {
    const serviceName = `${call.domain}.${call.service}`;
    const payload: Bag = { ...call.data, entity_id: before.entity_id };
    const res = await client.callService(call.domain, call.service, payload);
    callsReport.push({ service: serviceName, data: call.data });
    if (!res.ok) {
      return fail(action, `控制失败（${serviceName}）：${res.error}`, res.hint ?? "先用 action=\"state\" 确认设备在线且不是 unavailable；型号不支持的能力看实体属性里的可选列表", {
        entity_id: before.entity_id,
        name,
        domain,
        calls: callsReport,
        before: { state: before.state, summary: summarizeState(before) },
      });
    }
  }

  const verifyMs = deps.verifyMs;
  let after: HaState | null = null;
  let lastProblems: string[] = [];
  let lastNotes: string[] = [];
  let verified = false;
  const hasChecks = plan.expectations.length > 0;
  const pollMs = Math.min(400, Math.max(50, Math.floor(verifyMs / 2) || 50));

  if (hasChecks) {
    const deadline = Date.now() + verifyMs;
    for (;;) {
      const r = await client.getState(before.entity_id);
      if (r.ok && r.data) {
        after = r.data;
        const check = checkExpectations(plan.expectations, after, before);
        lastProblems = check.problems;
        lastNotes = check.notes;
        verified = check.verified;
        if (verified) break;
      }
      if (verifyMs <= 0 || Date.now() >= deadline) break;
      await deps.sleep(pollMs);
    }
  } else {
    const r = await client.getState(before.entity_id);
    if (r.ok && r.data) after = r.data;
    verified = true; // 服务已受理；该动作没有可校验的目标状态（如场景/脚本/按钮）
  }

  const finalAfter = after ?? before;
  const beforeSummary = summarizeState(before);
  const afterSummary = summarizeState(finalAfter);
  const changed =
    before.state !== finalAfter.state ||
    JSON.stringify(before.attributes ?? {}) !== JSON.stringify(finalAfter.attributes ?? {});

  const first = plan.phrases[0] ?? "执行";
  const rest = plan.phrases.slice(1);
  const verbLike = ["打开", "关闭", "切换开关"].includes(first);
  const summary = verbLike
    ? `已${first} ${name}${rest.length ? `（${rest.join("，")}）` : ""}，当前：${afterSummary}`
    : `已把 ${name} ${plan.phrases.join("，")}，当前：${afterSummary}`;

  const verifiedOut = hasChecks ? verified : true;
  const moving = finalAfter.state === "opening" || finalAfter.state === "closing";
  const stillMoving = hasChecks && !verifiedOut && moving;
  return {
    ok: true,
    action,
    skill: HOME_ACTION_SKILLS[action],
    entity_id: before.entity_id,
    name,
    domain,
    calls: callsReport,
    before: { state: before.state, summary: beforeSummary },
    after: { state: finalAfter.state, summary: afterSummary, attributes: pickCoreAttributes(finalAfter) },
    changed,
    verified: verifiedOut,
    verify_method: hasChecks ? "state_check" : "service_ok",
    ...(stillMoving ? { in_progress: true } : {}),
    summary,
    ...(stillMoving
      ? {
          warning: `HA 已接受命令，设备仍在运动中（${afterSummary}），未在 ${verifyMs}ms 内到位；到位后可用 action="state" 确认`,
          hint: "窗帘/车库门等运动类设备耗时较长，稍后用 action=\"state\" 复看最终状态",
        }
      : {}),
    ...(hasChecks && !verified && !stillMoving
      ? {
          warning:
            `HA 已接受命令，但 ${verifyMs}ms 内状态未达到预期` +
            `${lastProblems.length ? `（${lastProblems.join("；")}）` : "（读不到实体状态或设备未响应）"}` +
            "；设备可能离线、响应慢，或被实体遥控器/定时任务覆盖，可再用 action=\"state\" 确认",
          hint: "用 action=\"state\" 复看当前值；若一直是 unavailable，先在 HA 里确认设备在线",
        }
      : {}),
    ...(hasChecks && verified && !changed ? { note: "设备原本就处于目标状态（状态没有变化）" } : {}),
    ...(hasChecks && verified && lastNotes.length > 0 ? { note: lastNotes.join("；") } : {}),
    next: "可用 action=\"state\" 复看状态；继续控制用 action=\"control\"，或 action=\"scenes\" 看场景",
  };
}

async function actionScenes(action: HomeAction, lk: Lk, deps: ResolvedDeps): Promise<Bag> {
  const got = await deps.getClient();
  if (!got.ok) return fail(action, got.error, got.hint);
  const client = got.client;
  const statesRes = await client.getStates();
  if (!statesRes.ok) return fail(action, statesRes.error, statesRes.hint);
  const keyword = getStr(lk, KEYWORD_KEYS);
  const kw = keyword ? compact(keyword) : "";

  const matched = statesRes.data.filter((s) => {
    const d = entityDomain(s.entity_id);
    if (d !== "scene" && d !== "script") return false;
    if (!kw) return true;
    return `${compact(entityName(s))}|${compact(s.entity_id)}`.includes(kw);
  });

  const scenes = matched.slice(0, 50).map((s) => ({
    entity_id: s.entity_id,
    name: entityName(s),
    domain: entityDomain(s.entity_id),
    state: s.state,
    ...(entityDomain(s.entity_id) === "scene" ? { summary: "场景" } : { summary: summarizeState(s) }),
  }));

  if (scenes.length === 0) {
    return {
      ok: true,
      action,
      skill: HOME_ACTION_SKILLS[action],
      count: 0,
      scenes: [],
      summary: keyword ? `没有找到匹配「${keyword}」的场景/脚本。` : "Home Assistant 里还没有场景或脚本实体。",
      hint: "在 HA 网页 → 设置 → 自动化与场景 里创建场景（或让厂商集成把自带场景同步进 HA），之后这里就能看到",
      next: "若已知道场景名可直接 action=\"run_scene\" scene=\"场景名\"",
    };
  }

  return {
    ok: true,
    action,
    skill: HOME_ACTION_SKILLS[action],
    count: scenes.length,
    scenes,
    summary: `共 ${scenes.length} 个场景/脚本：${scenes.slice(0, 8).map((s) => `${s.name}（${s.entity_id}）`).join("、")}${scenes.length > 8 ? " 等" : ""}。`,
    next: "action=\"run_scene\" scene=\"场景名称或 entity_id\" 执行场景",
  };
}

async function actionRunScene(action: HomeAction, lk: Lk, input: Bag, deps: ResolvedDeps): Promise<Bag> {
  const got = await deps.getClient();
  if (!got.ok) return fail(action, got.error, got.hint);
  const client = got.client;
  const ref = getStr(lk, SCENE_KEYS) ?? getStr(lk, ENTITY_KEYS) ?? getStr(lk, ["name"]);
  if (!ref) {
    return fail(action, "action=\"run_scene\" 缺少 scene（场景/脚本名称或 entity_id）", "先 action=\"scenes\" 列出可用场景，再把 scene 填成场景名或 entity_id（如 scene.home）");
  }
  const statesRes = await client.getStates();
  if (!statesRes.ok) return fail(action, statesRes.error, statesRes.hint);
  const pool = statesRes.data.filter((s) => entityDomain(s.entity_id) === "scene" || entityDomain(s.entity_id) === "script");
  const lower = ref.trim().toLowerCase();
  const k = compact(ref);
  let target: HaState | undefined;
  if (ref.includes(".")) target = pool.find((s) => s.entity_id.toLowerCase() === lower);
  if (!target) {
    const exact = pool.filter((s) => compact(entityName(s)) === k);
    if (exact.length === 1) target = exact[0];
    else if (exact.length > 1) {
      const candidates = exact.slice(0, 8).map((s) => ({ entity_id: s.entity_id, name: entityName(s), state: s.state }));
      return fail(action, `场景名「${ref}」对应 ${exact.length} 个实体，不确定是哪一个`, `把 scene 换成准确的 entity_id：${exact.slice(0, 5).map((s) => s.entity_id).join(" / ")}`, { candidates });
    }
  }
  if (!target) {
    const fuzzy = pool.filter((s) => compact(entityName(s)).includes(k) || compact(s.entity_id).includes(k));
    if (fuzzy.length === 1) target = fuzzy[0];
    else if (fuzzy.length > 1) {
      const candidates = fuzzy.slice(0, 8).map((s) => ({ entity_id: s.entity_id, name: entityName(s), state: s.state }));
      return fail(action, `「${ref}」匹配到 ${fuzzy.length} 个场景/脚本，不确定是哪一个`, `把 scene 换成准确的 entity_id：${fuzzy.slice(0, 5).map((s) => s.entity_id).join(" / ")}`, { candidates });
    }
  }
  if (!target) {
    const available = pool.slice(0, 10).map((s) => `${entityName(s)}（${s.entity_id}）`);
    return fail(
      action,
      `没有找到场景「${ref}」`,
      available.length ? `当前可用场景/脚本：${available.join("、")}；先 action="scenes" 看完整列表` : "HA 里还没有场景/脚本：在 HA 网页 → 设置 → 自动化与场景 创建场景后再试",
    );
  }

  const domain = entityDomain(target.entity_id);
  const service = "turn_on";
  const transition = getNum(lk, TRANSITION_KEYS);
  const payload: Bag = { entity_id: target.entity_id };
  if (transition !== undefined && domain === "scene") payload.transition = transition;
  const extras = collectServiceExtras(input);
  for (const [key, value] of Object.entries(extras)) {
    if (key === "transition" || key === "entity_id") continue;
    payload[key] = value;
  }

  const before = target;
  const res = await client.callService(domain, service, payload);
  if (!res.ok) {
    return fail(action, `执行场景失败（${domain}.${service}）：${res.error}`, res.hint, { entity_id: target.entity_id, name: entityName(target) });
  }

  // 校验：场景 state 变成新的时间戳 / 脚本 last_triggered 更新
  const verifyMs = Math.min(deps.verifyMs, 3000);
  let after: HaState | null = null;
  let verified = false;
  const deadline = Date.now() + verifyMs;
  for (;;) {
    const r = await client.getState(target.entity_id);
    if (r.ok && r.data) {
      after = r.data;
      const triggered =
        domain === "scene"
          ? after.state !== before.state && after.state !== "unknown"
          : strAttr(after.attributes ?? {}, "last_triggered") !== undefined &&
            strAttr(after.attributes ?? {}, "last_triggered") !== strAttr(before.attributes ?? {}, "last_triggered");
      if (triggered) {
        verified = true;
        break;
      }
    }
    if (verifyMs <= 0 || Date.now() >= deadline) break;
    await deps.sleep(Math.min(300, Math.max(50, Math.floor(verifyMs / 2) || 50)));
  }

  const afterState = (after ?? before).state;
  return {
    ok: true,
    action,
    skill: HOME_ACTION_SKILLS[action],
    entity_id: target.entity_id,
    name: entityName(target),
    domain,
    service: `${domain}.${service}`,
    before: { state: before.state },
    after: { state: afterState },
    verified,
    verify_method: verified ? "state_check" : "service_ok",
    summary: `已执行${domain === "script" ? "脚本" : "场景"}「${entityName(target)}」（${target.entity_id}）${verified ? "，HA 已确认触发" : "，HA 已受理"}。`,
    ...(verified ? {} : { note: "服务已受理，但场景/脚本实体状态没在等待窗口内变化（部分场景执行很快或脚本不暴露 last_triggered）；可用 action=\"state\" 检查受影响的设备" }),
    next: "可用 action=\"entities\" 或 action=\"state\" 查看设备是否按场景变化",
  };
}

// ═══════════════════════════════════════════════════════════════════
// link：厂商账号绑定状态 + 用户自登录（OAuth）引导
//
// 主流设计（HA / HACS / 语音助手账号链接一致）：厂商账号的 OAuth 登录由用户本人在
// 中心（HA 前端）完成，令牌只保存在 HA 的 config entry 里；Agent 不接触账号密码，
// 只负责「探测是否已绑定 → 没绑定就把深链和步骤交给用户 → 用户回来后再复查」。
// ═══════════════════════════════════════════════════════════════════

type BrandSpec = {
  key: string;
  label: string;
  /** HA 集成 domain，按优先级：官方/内置在前，社区 HACS 在后 */
  domains: string[];
  aliases: string[];
  /** 未安装时的安装指引（带来源） */
  install: string;
  source: { kind: "builtin" | "hacs" | "repo"; label: string; repo?: string; note?: string };
  /** 集成已装好后的登录步骤（不含“回来后复查”那句） */
  steps: string[];
};

const LINK_BRANDS: readonly BrandSpec[] = [
  {
    key: "xiaomi",
    label: "小米 / 米家",
    domains: ["xiaomi_home", "xiaomi_miot", "xiaomi_miio"],
    aliases: ["米家", "小米", "小米账号", "小米智能家居", "xiaomi", "mi", "miot", "xiaomi_home", "xiaomihome", "米家集成", "小爱"],
    install:
      "安装 Xiaomi Home 集成（小米官方）：HACS → 搜索 “Xiaomi Home” → 下载并重启 HA；没有 HACS 时，按官方仓库 README 把 custom_components/xiaomi_home 放进 HA 配置目录后重启",
    source: { kind: "hacs", label: "Xiaomi Home（小米官方 HA 集成，HACS 可一键安装）", repo: "https://github.com/XiaoMi/ha_xiaomi_home" },
    steps: [
      "打开链接进入 HA 的「添加集成」页（或 设置 → 设备与服务 → 添加集成），搜索 “Xiaomi Home” → 下一步",
      "点击「请点击此处进行登录」，在弹出的小米官方登录页用你自己的小米账号完成 OAuth 授权（密码只在小米页面输入，不经过 NextBot，也不保存在 NextBot）",
      "登录成功后，在「选择家庭与设备」弹窗里勾选要导入的米家家庭与设备 → 完成",
    ],
  },
  {
    key: "haier",
    label: "海尔智家",
    domains: ["haier_hon", "haier_home", "haier"],
    aliases: ["海尔", "海尔智家", "haier", "haierhome", "hon", "智家"],
    install:
      "在 HACS 安装海尔集成（搜索 “hOn” 或 “Haier”）并重启 HA；海尔在 HA 没有类似小米的官方 OAuth 集成，社区插件若要求 refreshToken/账号信息，需要你按该插件 README 自己在浏览器里获取",
    source: {
      kind: "hacs",
      label: "hOn / Haier（社区 HACS 集成）",
      repo: "https://github.com/Andre0512/hon",
      note: "海尔没有官方 OAuth 集成；不同型号/地区支持情况不同，安装前先看集成 README",
    },
    steps: [
      "打开链接进入 HA 的「添加集成」页（或 设置 → 设备与服务 → 添加集成），搜索 hOn / Haier",
      "按集成提示用你自己的海尔智家（hOn）账号登录授权；若该集成要求 token，请按它的 README 自己获取并填入（不经过 NextBot）",
      "完成设备发现后，确认设备出现在设备列表里",
    ],
  },
  {
    key: "midea",
    label: "美的",
    domains: ["midea_ac_lan"],
    aliases: ["美的", "美居", "midea", "mideaaclan", "midea_ac_lan"],
    install: "在 HACS 搜索 “Midea AC LAN” 安装并重启 HA（美的美居账号/局域网发现）",
    source: { kind: "hacs", label: "Midea AC LAN（社区 HACS 集成）", repo: "https://github.com/wuwentao/midea_ac_lan" },
    steps: [
      "打开链接进入 HA 的「添加集成」页，搜索 “Midea AC LAN”",
      "按提示用你自己的美的美居账号登录或填写局域网设备信息（凭据只保存在你的 HA 里）",
      "选择要接入的美的空调/家电 → 完成",
    ],
  },
  {
    key: "gree",
    label: "格力",
    domains: ["gree"],
    aliases: ["格力", "gree"],
    install: "HA 内置格力（Gree）集成，无需安装：设置 → 设备与服务 → 添加集成 → 搜索 “Gree”",
    source: { kind: "builtin", label: "HA 内置 Gree 集成" },
    steps: [
      "打开链接进入 HA 的「添加集成」页，搜索 “Gree”",
      "按提示填写格力设备的 IP / MAC（局域网直连，部分型号需先在格力+ App 里配网）",
      "保存后设备会出现在实体列表里",
    ],
  },
  {
    key: "tuya",
    label: "涂鸦 / 智能生活",
    domains: ["tuya"],
    aliases: ["涂鸦", "tuya", "智能生活", "smartlife", "smart life"],
    install: "HA 内置涂鸦（Tuya）集成，无需安装：设置 → 设备与服务 → 添加集成 → 搜索 “Tuya”",
    source: { kind: "builtin", label: "HA 内置 Tuya 集成（涂鸦/智能生活账号云端登录）" },
    steps: [
      "打开链接进入 HA 的「添加集成」页，搜索 “Tuya”",
      "按提示选择地区并打开授权页，用你自己的涂鸦/智能生活账号登录授权（OAuth，凭据只保存在你的 HA 里）",
      "授权完成后选择要导入的设备 → 完成",
    ],
  },
];

const BRAND_KEYS = ["brand", "vendor", "manufacturer", "platform", "厂商", "品牌", "keyword"];
const INTEGRATION_DOMAIN_KEYS = ["domain", "integration", "integrationdomain", "集成", "集成域名"];

type LinkStatus = "linked" | "needs_reauth" | "needs_login" | "not_installed";

function resolveBrandSpec(raw: string): BrandSpec | null {
  const c = compact(raw);
  if (!c) return null;
  for (const b of LINK_BRANDS) {
    const pool = [b.key, b.label, ...b.aliases, ...b.domains].map((x) => compact(x));
    if (pool.includes(c) || pool.some((p) => p.length >= 2 && (p.includes(c) || c.includes(p)) && Math.min(p.length, c.length) >= 2)) {
      return b;
    }
  }
  return null;
}

async function actionLink(action: HomeAction, lk: Lk, deps: ResolvedDeps, context?: ToolContext): Promise<Bag> {
  const got = await deps.getClient();
  if (!got.ok) return fail(action, got.error, got.hint, { configured: false });
  const client = got.client;
  const cfgRes = await client.getConfig();
  if (!cfgRes.ok) return fail(action, cfgRes.error, cfgRes.hint, { configured: true, url: client.baseUrl });
  const components = Array.isArray(cfgRes.data.components) ? cfgRes.data.components : [];
  const entriesRes = await client.getConfigEntries();
  const entries = entriesRes.ok ? entriesRes.data : [];
  // 已安装但还没配置的集成（尤其 HACS/custom_components）不会出现在 /api/config 的 components 里，
  // 必须看 flow_handlers（可配置集成清单）才能判断“已装未登录”。
  const flowRes = await client.getFlowHandlers();
  const flowHandlers = flowRes.ok ? flowRes.data : [];
  const isInstalledDomain = (d: string): boolean => components.includes(d) || flowHandlers.includes(d);

  const brandRaw = getStr(lk, BRAND_KEYS);
  const domainRaw = getStr(lk, INTEGRATION_DOMAIN_KEYS);
  const base = client.baseUrl.replace(/\/+$/, "");
  const dashboardUrl = `${base}/config/integrations/dashboard`;

  // ── 总览：不带 brand/domain 时列出各支持品牌的状态 ──
  if (!brandRaw && !domainRaw) {
    const overview = LINK_BRANDS.map((b) => {
      const matched = entries.filter((e) => b.domains.includes(String(e.domain ?? "")));
      const loaded = matched.some((e) => e.state === "loaded");
      const installed = b.domains.some(isInstalledDomain);
      const status: LinkStatus = loaded ? "linked" : matched.length > 0 ? "needs_reauth" : installed ? "needs_login" : "not_installed";
      return { brand: b.key, label: b.label, domains: b.domains, status, linked: loaded, installed };
    });
    const linkedLabels = overview.filter((o) => o.linked).map((o) => o.label);
    const pendingLabels = overview.filter((o) => !o.linked).map((o) => o.label);
    const configured = entries
      .filter((e) => e.domain && !["http", "websocket_api", "frontend", "config", "backup", "sun", "marketplace", "hassio", "cloud", "onboarding"].includes(e.domain))
      .slice(0, 20)
      .map((e) => ({ domain: e.domain, title: e.title ?? "", state: e.state ?? "" }));
    return {
      ok: true,
      action,
      skill: HOME_ACTION_SKILLS[action],
      brands: overview,
      config_entries: configured,
      summary:
        `支持引导绑定的品牌：${overview.map((o) => `${o.label}（${o.linked ? "已绑定" : o.status === "not_installed" ? "未安装集成" : "待登录"}）`).join("、")}。` +
        (linkedLabels.length ? `已绑定：${linkedLabels.join("、")}。` : "目前还没有已绑定厂商账号的品牌。") +
        (pendingLabels.length ? `未绑定：${pendingLabels.join("、")}。` : ""),
      hint: "要查看某个品牌怎么绑定/登录，带 brand 再调一次：{\"action\":\"link\",\"brand\":\"米家\"}；用户自己去 HA 完成 OAuth 登录后，再调 link 复查即可",
      next: "action=\"link\" brand=\"米家\" 获取给用户的授权链接和步骤；已绑定后用 action=\"entities\" 看设备",
    };
  }

  // ── 单个品牌 / 单个集成 domain ──
  let label: string;
  let domains: string[];
  let brand: BrandSpec | null = null;
  if (brandRaw) {
    brand = resolveBrandSpec(brandRaw);
    if (!brand) {
      return fail(
        action,
        `暂不支持自动引导品牌「${brandRaw}」的账号绑定`,
        `支持的品牌：${LINK_BRANDS.map((b) => `${b.label}（${b.key}）`).join("、")}；也可以直接传 domain=HA 集成域名（如 xiaomi_home）查询任意集成是否已配置`,
      );
    }
    label = brand.label;
    domains = brand.domains;
    if (domainRaw && !domains.includes(domainRaw)) domains = [domainRaw, ...domains];
  } else {
    const d = String(domainRaw).trim();
    label = d;
    domains = [d];
  }

  const matchedEntries = entries.filter((e) => domains.includes(String(e.domain ?? "")));
  const loadedEntries = matchedEntries.filter((e) => e.state === "loaded");
  const installedDomain = domains.find(isInstalledDomain);
  const installed = Boolean(installedDomain) || matchedEntries.length > 0;
  const status: LinkStatus = loadedEntries.length > 0 ? "linked" : matchedEntries.length > 0 ? "needs_reauth" : installed ? "needs_login" : "not_installed";
  const integrationDomain = installedDomain ?? domainRaw ?? (brand ? brand.domains[0]! : domains[0]!);
  const myLink = `https://my.home-assistant.io/redirect/config_flow_start/?domain=${encodeURIComponent(integrationDomain)}`;
  const entryStates = matchedEntries.map((e) => ({ title: e.title ?? "", state: e.state ?? "" }));

  if (status === "linked") {
    return {
      ok: true,
      action,
      skill: HOME_ACTION_SKILLS[action],
      brand: brand?.key ?? integrationDomain,
      label,
      domain: integrationDomain,
      domains,
      status,
      linked: true,
      installed: true,
      entries: entryStates,
      account_owner: "user",
      summary: `「${label}」已绑定：HA 里 ${loadedEntries.length} 个 ${integrationDomain} 集成条目处于已加载状态，账号登录由用户本人在 HA 完成，NextBot 不保存厂商账号密码。`,
      next: `用 action="entities" 查看该品牌的设备；如果用户说刚登录完但还看不到设备，稍等几秒再调一次 link 或 status`,
    };
  }

  // 一步直达：HA 前端路由表里 config_flow_start 对应 /config/integrations/dashboard/add?domain=<domain>
  // （已验证：打开即弹出该集成的配置向导，用户不用再找「添加集成」、不用手搜集成名）。
  // 只在集成已装好、只差登录（needs_login）时用直达链接；未安装 / 需重配仍回集成面板。
  const addFlowUrl = `${base}/config/integrations/dashboard/add?domain=${encodeURIComponent(integrationDomain)}`;
  const userUrl = status === "needs_login" ? addFlowUrl : dashboardUrl;

  // 最简绑定：能推内置浏览器就直接把向导推到用户眼前；同时登记自动检测等待步
  // （probe 每 12s 调一次 home link，linked=true 即自动续跑），用户只需要在页面里完成登录。
  const actorId = context ? resolveActorId(context) : "";
  const sessionId = context?.sessionId?.trim() ?? "";
  let openedInline = false;
  let browserNote: string | undefined;
  let handoff: Bag | undefined;
  if (status === "needs_login" && sessionId) {
    const store = getTaskPlanStore();
    const blocking = store ? store.blockingStep(taskPlanKey({ sessionId, actorId })) : null;
    if (blocking) {
      handoff = { armed: false, reason: `已有等待中的步骤：${blocking.title}` };
    } else {
      if (deps.openUrl) {
        try {
          const opened = await deps.openUrl(userUrl, context as ToolContext);
          openedInline = opened.ok;
          if (!opened.ok && opened.error) browserNote = opened.error;
        } catch (e) {
          openedInline = false;
          browserNote = e instanceof Error ? e.message : String(e);
        }
      } else {
        browserNote = "未接入内置浏览器";
      }
      const res: HomeLinkHandoffResult = deps.requestHandoff
        ? deps.requestHandoff({
            actorId,
            sessionId,
            label,
            domain: integrationDomain,
            url: userUrl,
            openedInline,
          })
        : { ok: false, error: "未配置自动检测" };
      handoff = res.ok
        ? { armed: true, step_id: res.stepId, auto_detect: "每 12s 复查一次 home link，检测到 linked=true 自动续跑" }
        : { armed: false, reason: res.error };
    }
  }

  const steps: string[] = [];
  if (status === "not_installed") {
    if (brand) steps.push(brand.install);
    else steps.push(`HA 里还没有装集成「${integrationDomain}」：先在 HACS 或 HA 集成商店安装它并重启 HA（设置 → 设备与服务 → 添加集成 里搜不到就说明没装）`);
    steps.push("重启 HA 后再打开下面的链接，继续在 HA 里添加集成并登录厂商账号");
  }
  if (status === "needs_reauth") {
    steps.push(`打开下面的链接进入 HA 的「集成」页面，找到「${label}」条目（当前状态：${entryStates.map((e) => e.state || "unknown").join("/")}）→ 点击「重新配置 / 修复」重新登录厂商账号`);
  }
  if (brand) {
    if (status === "needs_login") {
      // 直达链接已经替用户完成了「添加集成 → 搜品牌 → 下一步」这三步，步骤文案跟着简化
      steps.push(`点下面的链接会直接弹出「${brand.label}」的配置向导（不用再手动找「添加集成」和搜索）：在 HA 的确认框点「确定」，若该集成先显示风险告知/用户协议就按提示勾选同意 → 下一步`);
      steps.push(...brand.steps.slice(1));
    } else {
      steps.push(...brand.steps);
    }
  } else {
    steps.push(
      `在 HA 的「添加集成」页搜索并选择「${label}」→ 按提示用你自己的厂商账号登录授权（OAuth）`,
      "完成设备发现并确认设备出现在列表里",
    );
  }
  const autoArmed = handoff?.armed === true;
  if (autoArmed) {
    steps.push("在页面里完成登录授权就行，不用回来点按钮：NextBot 会自动检测绑定成功并继续；等久了也可以点「我已完成」");
  } else {
    steps.push("完成后回到对话说「登录好了」——我会再调一次 link 复查，确认后就能用 entities / control 控制你的设备");
  }

  const warnings: string[] = [];
  if (!entriesRes.ok) warnings.push("读取 HA 集成配置条目失败（不影响链接，但绑定状态可能判得不准）：" + entriesRes.error);
  if (!flowRes.ok) warnings.push("读取 HA 可配置集成清单失败（按已加载组件判断安装状态）：" + flowRes.error);

  return {
    ok: true,
    action,
    skill: HOME_ACTION_SKILLS[action],
    brand: brand?.key ?? integrationDomain,
    label,
    domain: integrationDomain,
    domains,
    status,
    linked: false,
    installed,
    entries: entryStates,
    source: brand?.source,
    user_action: {
      needed: true,
      mode: "user_oauth",
      title: `请在 Home Assistant 里用你自己的「${label}」账号完成登录授权`,
      url: userUrl,
      deep_link: addFlowUrl,
      my_link: myLink,
      opened_in_browser: openedInline,
      ...(browserNote ? { browser_note: browserNote } : {}),
      ...(handoff ? { auto_continue: handoff } : {}),
      steps,
      note:
        "账号登录必须由用户本人在浏览器里完成：NextBot 不会索要厂商账号密码或验证码，令牌只保存在你自己的 Home Assistant 里" +
        (autoArmed
          ? "；已登记自动检测，用户登录完成后会自动继续（也可点「我已完成」兜底）"
          : "；用户说登录好了之后再调一次 action=\"link\" 复查"),
    },
    ...(warnings.length ? { warnings } : {}),
    summary:
      `「${label}」${status === "not_installed" ? "在 HA 里还没有安装对应集成" : status === "needs_login" ? "集成已安装但还没有用你的账号登录" : "集成条目存在但状态异常，需要重新登录/修复"}；` +
      `已返回给用户的授权链接（${userUrl}）和 ${steps.length} 步操作` +
      (status === "needs_login" ? `；${openedInline ? "已直接推送到内置浏览器" : "未检测到已打开的内置浏览器，请把链接交给用户点击"}；自动检测${autoArmed ? "已登记" : "未登记"}` : ""),
    hint: "不要向用户索要账号密码；直接把 user_action.url 以可点击链接给用户（needs_login 时该链接会直达厂商集成的配置向导），不要自己改写链接；用户回复登录完成或收到自动续跑后再调 action=\"link\" 复查",
    next: "用户完成登录后（或自动续跑触发后）：再调 action=\"link\"（同样带 brand）看 linked=true → 然后 action=\"entities\" 查看新设备",
  };
}

async function executeHomeAction(action: HomeAction, lk: Lk, input: Bag, deps: ResolvedDeps, context?: ToolContext): Promise<Bag> {
  switch (action) {
    case "status":
      return actionStatus(action, deps);
    case "configure":
      return actionConfigure(action, lk, deps);
    case "link":
      return actionLink(action, lk, deps, context);
    case "areas":
      return actionAreas(action, deps);
    case "entities":
      return actionEntities(action, lk, deps);
    case "state":
      return actionState(action, lk, deps);
    case "control":
      return actionControl(action, lk, input, deps);
    case "scenes":
      return actionScenes(action, lk, deps);
    case "run_scene":
      return actionRunScene(action, lk, input, deps);
    default:
      return fail(action, `未知 action「${String(action)}」。可选：${HOME_ACTIONS.join(" / ")}`);
  }
}

export function createHomeHandler(deps: HomeHandlerDeps = {}): ToolHandler {
  const sleep = deps.sleep ?? ((ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)));
  const verifyMs = resolveVerifyMs(deps.verifyMs);
  const getClient = async (): Promise<{ ok: true; client: HomeAssistantClient } | { ok: false; error: string; hint?: string; missingConfig?: boolean }> => {
    if (deps.client) return { ok: true, client: deps.client };
    const resolved = resolveHomeAssistantConfig();
    if (!resolved.ok) return { ok: false, error: resolved.error, hint: resolved.hint, missingConfig: true };
    // OAuth 模式：access_token 30 分钟过期，调用前到期 60s 内自动用 refresh_token 续期并落盘；
    // 长期令牌模式原样返回，不受影响。
    const fresh = await ensureFreshHaConfig(resolved.config, deps.fetchImpl);
    if (!fresh.ok) {
      return {
        ok: false,
        error: `Home Assistant 授权已失效：${fresh.error}`,
        hint: "在手机 App「能力连接」→「智能家居」卡片点「重新连接」（重新走一次 HA 授权），或重新执行 action=\"configure\" 传 url 和 token",
      };
    }
    return { ok: true, client: createHomeAssistantClient(fresh.config, { fetchImpl: deps.fetchImpl }) };
  };
  // 默认交接：写 task-plan 等待步 + probe（每 12s 调 home link，见到 "linked":true 自动续跑）。
  // 用户只需要在打开的 HA 页面里完成厂商 OAuth，不用回聊天里点任何按钮。
  const defaultRequestHandoff = (input: HomeLinkHandoffInput): HomeLinkHandoffResult => {
    const instruction = input.openedInline
      ? `已在内置浏览器里直接打开 Home Assistant 的「添加集成」页（${input.url}），弹出的就是「${input.label}」的配置向导：请用你自己的账号完成登录授权（密码只在厂商页面输入，我不会接触）。我会自动检测绑定状态——检测到登录成功就自动继续，你不需要回来点任何按钮；等久了也可以点「我已完成」。`
      : `请点击链接打开 Home Assistant 的「添加集成」页（${input.url}），弹出的就是「${input.label}」的配置向导：用你自己的账号完成登录授权（密码只在厂商页面输入，我不会接触）。我会自动检测绑定状态——检测到登录成功就自动继续，不需要回来点按钮；等久了也可以点「我已完成」。`;
    return requestBrowserHumanHandoff({
      actorId: input.actorId,
      sessionId: input.sessionId,
      siteLabels: [input.label],
      reason: "login",
      goal: `绑定${input.label}账号并继续查看可用设备`,
      continueStep: `确认「${input.label}」已绑定，并用 action="entities" 列出该品牌的设备`,
      instruction,
      probe: {
        tool: HOME_TOOL_NAME,
        args: { action: "link", domain: input.domain },
        expect: "\"linked\":true",
        gapMs: 12_000,
      },
    });
  };
  const resolvedDeps: ResolvedDeps = {
    getClient,
    sleep,
    verifyMs,
    fetchImpl: deps.fetchImpl,
    openUrl: deps.openUrl,
    requestHandoff: deps.requestHandoff ?? defaultRequestHandoff,
  };

  return async (input, context): Promise<Record<string, unknown>> => {
    const rawAction = typeof input.action === "string" ? input.action.trim() : "";
    if (!rawAction) {
      return { ok: false, error: `缺少 action。可选：${HOME_ACTIONS.join(" / ")}（见工具说明）` };
    }
    const action = resolveAction(rawAction);
    if (!action) {
      return {
        ok: false,
        error: `未知 action「${rawAction}」。可选：${HOME_ACTIONS.join(" / ")}`,
        hint: "常用：entities（找设备）→ state（看状态）→ control（控制）；scenes → run_scene；status / configure（连接 HA）",
      };
    }
    const lk = buildLookup(input);
    // 模型有时把动作直接写进 action（如 action="turn_on" / "打开"）：归一为 control 后，把原词当作 operation 传给控制计划。
    if (action === "control" && rawGet(lk, OP_KEYS) === undefined && rawGet(lk, STATE_KEYS) === undefined && !(HOME_ACTIONS as readonly string[]).includes(rawAction)) {
      lk.set("operation", rawAction);
    }
    try {
      return await executeHomeAction(action, lk, input, resolvedDeps, context);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return fail(action, `home 工具执行出错：${msg}`);
    }
  };
}

export type RegisterHomeToolsDeps = {
  /** 用户可见的内置浏览器（shared_browser）：home.link 在 needs_login 时尝试直接把配置向导推到用户眼前 */
  sharedBrowserCoordinator?: SharedBrowserCoordinator;
};

/** 注册智能家居复合工具到 ToolRegistry。 */
export function registerHomeTools(registry: ToolRegistry, regDeps: RegisterHomeToolsDeps = {}): void {
  const coordinator = regDeps.sharedBrowserCoordinator;
  const openUrl = coordinator
    ? async (url: string, context: ToolContext): Promise<HomeOpenUrlResult> => {
        const actorId = resolveActorId(context);
        if (!coordinator.hasExecutor(actorId)) {
          return { ok: false, error: "客户端内置浏览器未打开（用户没有打开内置浏览器面板）" };
        }
        const res = await coordinator.invoke(actorId, "navigate", { url }, { timeoutMs: 15_000 });
        if (res.ok) return { ok: true };
        const err = typeof res.error === "string" && res.error ? res.error : "内置浏览器导航失败";
        return { ok: false, error: err };
      }
    : undefined;
  registry.register(HOME_TOOL_NAME, createHomeHandler({ openUrl }));
}