/**
 * Home Assistant OAuth 2.0 —— 每个用户自己的 HA 实例，各自授权、加密保存、自动续期。
 *
 * 手机端标准 OAuth Authorization Code + PKCE(S256) 流程：
 *   1. NextBot 服务端生成 state/verifier，打开 HA `/auth/authorize`；
 *   2. 用户在自己的 HA 登录并授权，HA 回调 `nextbot://home-auth?code&state`；
 *   3. App 把 code+state 交给本机 NextBot，服务端用 PKCE 换 access/refresh token；
 *   4. access_token 到期前自动刷新；401 时也可强制刷新一次；
 *   5. refresh token 支持撤销，断开连接后删除本用户的配置。
 *
 * 存储安全：
 *   - 默认按 actorId 哈希分文件，互不信任的用户不会读到同一个 HA 配置；
 *   - access/refresh token 使用 AES-256-GCM 加密，URL/到期时间等元数据保持明文便于诊断；
 *   - 旧版单文件、明文配置在第一次按 actor 读取时自动迁移；
 *   - 显式 NEXTBOT_HOME_ASSISTANT_CONFIG_FILE 仍用于单用户兼容和自动化测试。
 */

import {
  existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync,
} from "node:crypto";
import { getDataDir } from "../../../config/data-dir.js";
import type { HomeAssistantConfig } from "./handlers.js";

export const HOME_CONFIG_FILENAME = "home-assistant.json";
export const HA_OAUTH_PENDING_FILENAME = "home-oauth-pending.json";
export const HA_OAUTH_CALLBACK_SCHEME = "nextbot://home-auth";
export const HA_OAUTH_REDIRECT_URI = HA_OAUTH_CALLBACK_SCHEME;
export const HA_OAUTH_PENDING_TTL_MS = 15 * 60 * 1000;
export const HA_OAUTH_PENDING_MAX = 20;
export const HA_REFRESH_LEEWAY_MS = 60_000;
export const HA_TOKEN_REQUEST_TIMEOUT_MS = 10_000;
export const HA_OAUTH_CLIENT_ROUTE = "/api/home/oauth/client";
export const HA_OAUTH_API_EXCHANGE_ROUTE = "/api/home/oauth/exchange";

const HOME_SCOPED_DIR = "home-assistant";
const SECRET_ENV = "NEXTBOT_HOME_DATA_SECRET";

export type HaStoredConfig = {
  url: string;
  auth?: "oauth" | "long_lived";
  token: string;
  refresh_token?: string;
  expires_at?: number;
  client_id?: string;
  redirect_uri?: string;
  /** 运行期归属，不写入配置文件 */
  actor_id?: string;
};

export type HaOAuthPending = {
  state: string;
  code_verifier: string;
  ha_url?: string;
  /** 兼容早期调用方；写入时同时保存 ha_url。 */
  url?: string;
  client_id: string;
  redirect_uri: string;
  created_at: number;
  expires_at: number;
  actor_id?: string;
};

type HaStoredConfigFile = {
  version: 2;
  url: string;
  auth: "oauth" | "long_lived";
  expires_at?: number;
  client_id?: string;
  redirect_uri?: string;
  credentials_encrypted: string;
};

type HaOAuthResult = { ok: true; config: HaStoredConfig } | { ok: false; error: string; retryable?: boolean };
type HaRefreshResult = { ok: true; config: HaStoredConfig; refreshed: boolean } | { ok: false; error: string; reauthRequired?: boolean };

// ─────────────────────────── 路径 / 用户隔离 ───────────────────────────

function actorKey(actorId?: string): string | null {
  const id = actorId?.trim();
  return id ? createHash("sha256").update(`nextbot-home-v1:${id}`).digest("hex").slice(0, 24) : null;
}

function configFileOverride(): string | undefined {
  return process.env.NEXTBOT_HOME_ASSISTANT_CONFIG_FILE?.trim() || process.env.NEXTBOT_HOME_ASSISTANT_CONFIG?.trim() || undefined;
}

export function homeConfigFilePath(actorId?: string): string {
  const override = configFileOverride();
  if (override) return override;
  const key = actorKey(actorId);
  if (key) return join(getDataDir(), HOME_SCOPED_DIR, `${key}.json`);
  return join(getDataDir(), HOME_CONFIG_FILENAME);
}

function legacyHomeConfigFilePath(): string {
  return join(getDataDir(), HOME_CONFIG_FILENAME);
}

export function haOAuthPendingFilePath(actorId?: string): string {
  const override = configFileOverride();
  if (override) return join(dirname(override), HA_OAUTH_PENDING_FILENAME);
  const key = actorKey(actorId);
  if (key) return join(getDataDir(), HOME_SCOPED_DIR, `${key}.pending.json`);
  return join(getDataDir(), HA_OAUTH_PENDING_FILENAME);
}

// ─────────────────────────── 加密 / 原子写入 ───────────────────────────

function deriveHomeKey(): Buffer {
  const secret =
    process.env[SECRET_ENV]?.trim() ||
    process.env.BROWSER_SESSION_SECRET?.trim() ||
    process.env.SESSION_SECRET?.trim();
  if (!secret && process.env.NODE_ENV === "production") {
    throw new Error(`生产环境必须配置 ${SECRET_ENV}（或复用 BROWSER_SESSION_SECRET / SESSION_SECRET），不能用内建开发密钥保护家居令牌`);
  }
  return scryptSync(secret || "dev-insecure-nextbot-home-key-change-me", "nextbot-home-oauth-v1", 32);
}

function encryptCredentials(value: { token: string; refresh_token?: string }): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", deriveHomeKey(), iv);
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify(value), "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString("base64");
}

function decryptCredentials(payload: string): { token: string; refresh_token?: string } {
  const buf = Buffer.from(payload, "base64");
  if (buf.length < 28) throw new Error("无效的 HA 加密令牌载荷");
  const decipher = createDecipheriv("aes-256-gcm", deriveHomeKey(), buf.subarray(0, 12));
  decipher.setAuthTag(buf.subarray(12, 28));
  const plain = Buffer.concat([
    decipher.update(buf.subarray(28)),
    decipher.final(),
  ]);
  return JSON.parse(plain.toString("utf8")) as { token: string; refresh_token?: string };
}

function atomicWriteJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(value, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(temp, file);
  } finally {
    if (existsSync(temp)) rmSync(temp, { force: true });
  }
}

function readPendingFile(actorId?: string): HaOAuthPending[] {
  const file = haOAuthPendingFilePath(actorId);
  if (!existsSync(file)) return [];
  try {
    const arr = JSON.parse(readFileSync(file, "utf8")) as HaOAuthPending[];
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function writePendingFile(list: HaOAuthPending[], actorId?: string): void {
  atomicWriteJson(haOAuthPendingFilePath(actorId), list);
}

export function createHaOAuthPending(input: Omit<HaOAuthPending, "state" | "code_verifier" | "created_at" | "expires_at">): HaOAuthPending {
  const now = Date.now();
  const list = readPendingFile(input.actor_id).filter((p) => p.expires_at > now);
  const pending: HaOAuthPending = {
    ...input,
    url: input.ha_url,
    ha_url: input.ha_url,
    state: randomBytes(24).toString("base64url"),
    code_verifier: randomBytes(48).toString("base64url"),
    created_at: now,
    expires_at: now + HA_OAUTH_PENDING_TTL_MS,
  };
  list.push(pending);
  while (list.length > HA_OAUTH_PENDING_MAX) list.shift();
  writePendingFile(list, input.actor_id);
  return pending;
}

/** 只读取并校验，不消费 state；actor 不匹配也绝不删除别人的授权。 */
export function peekHaOAuthPending(state: string, actorId?: string): HaOAuthPending | null {
  const now = Date.now();
  const list = readPendingFile(actorId);
  const hit = list.find((p) => p.state === state && p.expires_at > now && p.created_at + HA_OAUTH_PENDING_TTL_MS > now && (p.actor_id ?? "") === (actorId ?? ""));
  return hit ? { ...hit } : null;
}

/** 仅在换票成功后调用；重复回调会得到 null。 */
export function consumeHaOAuthPending(state: string, actorId?: string): HaOAuthPending | null {
  const hit = peekHaOAuthPending(state, actorId);
  if (!hit) return null;
  writePendingFile(readPendingFile(actorId).filter((p) => p.state !== state), actorId);
  return hit;
}

export function pkceChallengeS256(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

export function createHaPkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString("base64url");
  return { verifier, challenge: pkceChallengeS256(verifier) };
}

export function buildHaAuthorizeUrl(input: {
  haUrl: string;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const params = new URLSearchParams({
    response_type: "code",
    client_id: input.clientId,
    redirect_uri: input.redirectUri,
    state: input.state,
    code_challenge: input.codeChallenge,
    code_challenge_method: "S256",
  });
  return `${input.haUrl.replace(/\/+$/, "")}/auth/authorize?${params.toString()}`;
}

export function resolveHaOAuthClientId(baseUrl: string): string {
  return process.env.NEXTBOT_HA_OAUTH_CLIENT_ID?.trim() || `${baseUrl.replace(/\/+$/, "")}${HA_OAUTH_CLIENT_ROUTE}`;
}

/** 兼容服务装配层与既有测试：一次生成 pending、PKCE 和完整 authorize URL。 */
export function createHaOAuthStart(input: { haUrl: string; actorId?: string; clientId: string }) {
  const pending = createHaOAuthPending({
    ha_url: input.haUrl.replace(/\/+$/, ""),
    client_id: input.clientId,
    redirect_uri: HA_OAUTH_CALLBACK_SCHEME,
    actor_id: input.actorId,
  });
  return {
    pending,
    authorizeUrl: buildHaAuthorizeUrl({
      haUrl: pending.ha_url ?? pending.url ?? input.haUrl,
      clientId: pending.client_id,
      redirectUri: pending.redirect_uri,
      state: pending.state,
      codeChallenge: pkceChallengeS256(pending.code_verifier),
    }),
    state: pending.state,
    redirectUri: pending.redirect_uri,
    clientId: pending.client_id,
    expiresInMs: pending.expires_at - Date.now(),
  };
}

export function renderHaOAuthClientPage(clientId = resolveHaOAuthClientId("http://127.0.0.1:3000")): string {
  return buildHaOAuthClientPage(clientId, HA_OAUTH_CALLBACK_SCHEME);
}

// ─────────────────────────── 配置读取 / 旧版迁移 ───────────────────────────

function decodeStoredConfig(raw: unknown, actorId?: string): HaStoredConfig | null {
  if (typeof raw !== "object" || raw === null) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.url !== "string" || !obj.url) return null;
  try {
    if (typeof obj.credentials_encrypted === "string") {
      const credentials = decryptCredentials(obj.credentials_encrypted);
      return {
        url: obj.url,
        auth: obj.auth === "oauth" ? "oauth" : "long_lived",
        token: credentials.token,
        refresh_token: credentials.refresh_token,
        expires_at: typeof obj.expires_at === "number" ? obj.expires_at : undefined,
        client_id: typeof obj.client_id === "string" ? obj.client_id : undefined,
        redirect_uri: typeof obj.redirect_uri === "string" ? obj.redirect_uri : undefined,
        actor_id: actorId,
      };
    }
    // v1 明文：读取仍兼容；下一次保存自动升级为 v2 加密格式。
    if (typeof obj.token !== "string" || (!obj.token && typeof obj.refresh_token !== "string")) return null;
    return {
      url: obj.url,
      auth: obj.auth === "oauth" ? "oauth" : "long_lived",
      token: obj.token,
      refresh_token: typeof obj.refresh_token === "string" ? obj.refresh_token : undefined,
      expires_at: typeof obj.expires_at === "number" ? obj.expires_at : undefined,
      client_id: typeof obj.client_id === "string" ? obj.client_id : undefined,
      redirect_uri: typeof obj.redirect_uri === "string" ? obj.redirect_uri : undefined,
      actor_id: actorId,
    };
  } catch {
    return null;
  }
}

function readConfigFile(file: string, actorId?: string): HaStoredConfig | null {
  if (!existsSync(file)) return null;
  try {
    return decodeStoredConfig(JSON.parse(readFileSync(file, "utf8")), actorId);
  } catch {
    return null;
  }
}

export function readHaStoredConfig(actorId?: string): HaStoredConfig | null {
  const scoped = homeConfigFilePath(actorId);
  const direct = readConfigFile(scoped, actorId);
  if (direct) return direct;

  // 未显式指定配置文件的旧版单用户安装：第一个实际 actor 读取时独占迁移。
  if (actorId && !configFileOverride()) {
    const legacyFile = legacyHomeConfigFilePath();
    const legacy = readConfigFile(legacyFile, actorId);
    if (legacy) {
      saveHaStoredConfig(legacy);
      try {
        renameSync(legacyFile, `${legacyFile}.migrated`);
      } catch {
        // 配置已安全复制到 actor 文件；旧文件若无法改名，后续仍以 actor 文件优先。
      }
      return legacy;
    }
  }
  return null;
}

export function saveHaStoredConfig(cfg: HaStoredConfig): void {
  const file = homeConfigFilePath(cfg.actor_id);
  const payload: HaStoredConfigFile = {
    version: 2,
    url: cfg.url,
    auth: cfg.auth ?? "long_lived",
    ...(cfg.expires_at !== undefined ? { expires_at: cfg.expires_at } : {}),
    ...(cfg.client_id ? { client_id: cfg.client_id } : {}),
    ...(cfg.redirect_uri ? { redirect_uri: cfg.redirect_uri } : {}),
    credentials_encrypted: encryptCredentials({ token: cfg.token, ...(cfg.refresh_token ? { refresh_token: cfg.refresh_token } : {}) }),
  };
  atomicWriteJson(file, payload);
}

export function deleteHaStoredConfig(actorId?: string): void {
  rmSync(homeConfigFilePath(actorId), { force: true });
  rmSync(haOAuthPendingFilePath(actorId), { force: true });
}

export function isHaOAuthConfig(cfg: { auth?: string }): boolean {
  return cfg.auth === "oauth";
}

// ─────────────────────────── OAuth 换票 / 刷新 / 撤销 ───────────────────────────

function safeTokenError(text: string, status: number): string {
  const trimmed = text.replace(/\s+/g, " ").slice(0, 160);
  return `Home Assistant 令牌接口返回 ${status}${trimmed ? `：${trimmed}` : ""}`;
}

export async function exchangeHaOAuthCode(
  pendingOrInput: HaOAuthPending | { pending: HaOAuthPending; code: string; fetchImpl?: typeof fetch },
  codeOrFetch?: string | typeof fetch,
  fetchImpl?: typeof fetch,
): Promise<HaOAuthResult> {
  const wrapped = "pending" in pendingOrInput;
  const pending = wrapped ? pendingOrInput.pending : pendingOrInput;
  const code = wrapped ? pendingOrInput.code : typeof codeOrFetch === "string" ? codeOrFetch : "";
  const fetcher = (wrapped ? pendingOrInput.fetchImpl : typeof codeOrFetch === "function" ? codeOrFetch : fetchImpl) ?? fetch;
  const haUrl = pending.ha_url ?? pending.url;
  if (!haUrl || !code) return { ok: false, error: "换票缺少 HA 地址或授权 code" };
  let resp: Response;
  try {
    resp = await fetcher(`${haUrl}/auth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: pending.client_id,
        redirect_uri: pending.redirect_uri,
        code_verifier: pending.code_verifier,
      }),
      signal: AbortSignal.timeout(HA_TOKEN_REQUEST_TIMEOUT_MS),
    });
  } catch (e) {
    return { ok: false, error: `换票请求失败（网络不可达或超时）：${e instanceof Error ? e.message : String(e)}`, retryable: true };
  }
  const text = await resp.text();
  if (!resp.ok) return { ok: false, error: safeTokenError(text, resp.status), retryable: resp.status >= 500 };
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { ok: false, error: "Home Assistant 令牌接口返回的不是合法 JSON", retryable: true };
  }
  if (typeof data.access_token !== "string" || !data.access_token) {
    return { ok: false, error: "Home Assistant 令牌响应缺少 access_token" };
  }
  const expiresIn = typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 1800;
  return {
    ok: true,
    config: {
      url: haUrl,
      auth: "oauth",
      token: data.access_token,
      refresh_token: typeof data.refresh_token === "string" ? data.refresh_token : undefined,
      expires_at: Date.now() + expiresIn * 1000,
      client_id: pending.client_id,
      redirect_uri: pending.redirect_uri,
      actor_id: pending.actor_id,
    },
  };
}

const refreshFlights = new Map<string, Promise<HaRefreshResult>>();

async function doRefreshHaOAuthConfig(cfg: HaStoredConfig, fetchImpl: typeof fetch): Promise<HaRefreshResult> {
  if (!cfg.refresh_token) return { ok: false, error: "配置里没有 refresh_token，请重新授权" };
  let resp: Response;
  try {
    resp = await fetchImpl(`${cfg.url}/auth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: cfg.refresh_token,
        client_id: cfg.client_id ?? "",
      }),
      signal: AbortSignal.timeout(HA_TOKEN_REQUEST_TIMEOUT_MS),
    });
  } catch (e) {
    return { ok: false, error: `刷新令牌请求失败：${e instanceof Error ? e.message : String(e)}` };
  }
  const text = await resp.text();
  if (!resp.ok) return { ok: false, error: `刷新令牌被拒绝（${resp.status}），请重新授权：${text.replace(/\s+/g, " ").slice(0, 160)}`, reauthRequired: resp.status === 400 || resp.status === 401 };
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { ok: false, error: "刷新令牌响应不是合法 JSON" };
  }
  if (typeof data.access_token !== "string" || !data.access_token) {
    return { ok: false, error: "刷新令牌响应缺少 access_token" };
  }
  const expiresIn = typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 1800;
  const next: HaStoredConfig = {
    ...cfg,
    token: data.access_token,
    refresh_token: typeof data.refresh_token === "string" && data.refresh_token ? data.refresh_token : cfg.refresh_token,
    expires_at: Date.now() + expiresIn * 1000,
  };
  saveHaStoredConfig(next);
  return { ok: true, config: next, refreshed: true };
}

export function refreshHaOAuthConfig(cfg: HaStoredConfig, fetchImpl: typeof fetch = fetch): Promise<HaRefreshResult> {
  const key = homeConfigFilePath(cfg.actor_id);
  const running = refreshFlights.get(key);
  if (running) return running;
  const flight = doRefreshHaOAuthConfig(cfg, fetchImpl).finally(() => refreshFlights.delete(key));
  refreshFlights.set(key, flight);
  return flight;
}

export type HaRuntimeConfig = Omit<HomeAssistantConfig, "source" | "auth"> & {
  source?: "env" | "file";
  auth?: "oauth" | "long_lived";
};

export async function ensureFreshHaConfig(
  cfg: HaRuntimeConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; config: HaRuntimeConfig } | { ok: false; error: string; reauthRequired?: boolean }> {
  if (cfg.auth !== "oauth") return { ok: true, config: cfg };
  const stored = readHaStoredConfig(cfg.actor_id);
  const storedIsNewer = stored && stored.url === cfg.url && (stored.expires_at ?? 0) > (cfg.expires_at ?? 0);
  const effective: HaStoredConfig = storedIsNewer && stored
    ? { ...stored, auth: "oauth", actor_id: cfg.actor_id }
    : {
        url: cfg.url,
        auth: "oauth",
        token: cfg.token,
        refresh_token: cfg.refresh_token,
        expires_at: cfg.expires_at,
        client_id: cfg.client_id,
        redirect_uri: cfg.redirect_uri,
        actor_id: cfg.actor_id,
      };
  if (typeof effective.expires_at === "number" && Date.now() < effective.expires_at - HA_REFRESH_LEEWAY_MS) {
    return { ok: true, config: { ...effective, auth: "oauth", source: cfg.source ?? "file" } };
  }
  const r = await refreshHaOAuthConfig(effective, fetchImpl);
  if (!r.ok) return r;
  return { ok: true, config: { ...r.config, auth: "oauth", source: cfg.source ?? "file" } };
}

export async function revokeHaOAuthConfig(cfg: HaStoredConfig, fetchImpl: typeof fetch = fetch): Promise<{ ok: boolean; error?: string }> {
  if (cfg.auth !== "oauth" || !cfg.refresh_token) return { ok: true };
  try {
    const resp = await fetchImpl(`${cfg.url}/auth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({ action: "revoke", token: cfg.refresh_token }),
      signal: AbortSignal.timeout(HA_TOKEN_REQUEST_TIMEOUT_MS),
    });
    if (!resp.ok) return { ok: false, error: `HA 撤销令牌返回 ${resp.status}` };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: `HA 撤销令牌请求失败：${e instanceof Error ? e.message : String(e)}` };
  }
}

export function buildHaOAuthClientPage(clientId: string, redirectUri: string): string {
  const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="redirect_uri" href="${esc(redirectUri)}">
<title>NextBot · Home Assistant 授权</title>
<style>body{font:16px/1.7 system-ui,-apple-system,"Segoe UI",sans-serif;max-width:680px;margin:12vh auto;padding:0 24px;color:#1f2328;background:#f6f7f9}
.card{background:#fff;border:1px solid #e2e5ea;border-radius:18px;padding:28px 32px;box-shadow:0 8px 30px #1f23280a}
h1{font-size:24px;margin:0 0 12px}code{background:#f0f2f5;border-radius:6px;padding:2px 8px;word-break:break-all;font-size:13px}p{margin:12px 0;color:#4b5563}.ok{color:#15803d}</style></head>
<body><div class="card"><h1>NextBot · 智能家居授权</h1>
<p class="ok">✓ 这是 NextBot 智能家居能力的 OAuth client_id 身份页。</p>
<p>此页面供你的 Home Assistant 校验授权应用身份，不需要在这里登录或输入任何密码。</p>
<p><b>client_id</b><br><code>${esc(clientId)}</code></p>
<p><b>redirect_uri</b><br><code>${esc(redirectUri)}</code></p>
<p>授权只在你自己的 Home Assistant 页面里完成；NextBot 不会获取你的厂商账号密码。</p>
</div></body></html>`;
}
