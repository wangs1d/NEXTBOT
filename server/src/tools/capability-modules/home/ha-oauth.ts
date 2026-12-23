import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { getDataDir } from "../../../config/data-dir.js";

/**
 * Home Assistant OAuth2（OAuth 2 + IndieAuth 扩展）授权链路（2026-12-22，手机端最简绑定）。
 *
 * 为什么走 OAuth 而不是手贴长期令牌：
 *   - 主流手机 App（HA Companion 自身）就是 `/auth/authorize` → 登录/允许 → 回调带 code →
 *     `POST /auth/token` 换 access_token(30min) + refresh_token（90 天未用才过期）；
 *   - 用户只点一次「允许」，不需要去 HA 个人资料页找「长期访问令牌」复制粘贴 183 字符。
 *
 * HA 的 IndieAuth 规则（已对照 HA 2026.12.3 源码 `components/auth/indieauth.py` 核实）：
 *   - 没有 client 注册接口；client_id 必须是一个 http(s) URL（不能带 fragment），
 *     且 HA 服务端会 GET 该 URL 的前 10KB，找 `<link rel="redirect_uri" href="...">`
 *     或 OAuth Client ID Metadata Document（JSON）；原生 App 回调用自定义 scheme
 *     （`nextbot://home-auth`）正是靠这行 link 标签被放行；
 *   - refresh_token 绑定了授权时用的 client_id，刷新时必须带同一个 client_id。
 *
 * 因此本模块提供：
 *   1. `homeConfigFilePath()`：与 handlers 共用的配置文件路径；
 *   2. PKCE（S256）+ 一次性 state 的授权 URL 生成；
 *   3. code → token 兑换、refresh_token 续期、配置持久化；
 *   4. `client_id` 落地页 HTML（`/api/home/oauth/client` 路由直接返回它）。
 */

export const HOME_CONFIG_FILENAME = "home-assistant.json";
export const HA_OAUTH_PENDING_FILENAME = "home-oauth-pending.json";
export const HA_OAUTH_REDIRECT_URI = "nextbot://home-auth";

/** 授权链接有效期（state 超过 15 分钟即作废，需重新点「连接」） */
export const HA_OAUTH_PENDING_TTL_MS = 15 * 60 * 1000;

export function homeConfigFilePath(): string {
  const override = process.env.NEXTBOT_HOME_ASSISTANT_CONFIG?.trim();
  if (override) return resolve(override);
  return join(getDataDir(), HOME_CONFIG_FILENAME);
}

export function haOAuthPendingFilePath(): string {
  return join(dirname(homeConfigFilePath()), HA_OAUTH_PENDING_FILENAME);
}

/** 落盘的 HA 配置（长期令牌形态只有 url+token；OAuth 形态多 refresh_token / 过期时间 / client_id） */
export type HaStoredConfig = {
  url: string;
  token: string;
  auth?: "oauth";
  refresh_token?: string;
  /** access_token 过期时间（epoch ms） */
  expires_at?: number;
  client_id?: string;
  redirect_uri?: string;
};

export type HaOAuthPending = {
  state: string;
  url: string;
  code_verifier: string;
  client_id: string;
  redirect_uri: string;
  actor_id: string;
  created_at: number;
};

export function isHaOAuthConfig(cfg: { auth?: string }): boolean {
  return cfg.auth === "oauth";
}

function base64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** PKCE：verifier 64 字符（RFC 7636 允许 43–128 的 unreserved 字符），challenge = base64url(sha256(verifier)) */
export function createHaPkce(): { verifier: string; challenge: string } {
  const verifier = base64url(randomBytes(48));
  const challenge = base64url(createHash("sha256").update(verifier, "ascii").digest());
  return { verifier, challenge };
}

/** client_id 落地页 / client 标识：优先环境变量，其次由本次请求的公网地址推导 */
export function resolveHaOAuthClientId(publicBase: string): string {
  const override = process.env.NEXTBOT_HA_OAUTH_CLIENT_ID?.trim();
  if (override) return override;
  const base = publicBase.trim().replace(/\/+$/, "");
  return `${base}/api/home/oauth/client`;
}

export function buildHaAuthorizeUrl(input: {
  haUrl: string;
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
}): string {
  const u = new URL(`${input.haUrl.replace(/\/+$/, "")}/auth/authorize`);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("client_id", input.clientId);
  u.searchParams.set("redirect_uri", input.redirectUri);
  u.searchParams.set("state", input.state);
  u.searchParams.set("code_challenge", input.codeChallenge);
  u.searchParams.set("code_challenge_method", "S256");
  return u.toString();
}

// ── pending state（一次性，落盘保证 dev 重启/多进程也能消费） ──

function readPendingFile(): HaOAuthPending[] {
  const file = haOAuthPendingFilePath();
  if (!existsSync(file)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (x): x is HaOAuthPending =>
        Boolean(x) && typeof x === "object" && typeof (x as HaOAuthPending).state === "string",
    );
  } catch {
    return [];
  }
}

function writePendingFile(items: HaOAuthPending[]): void {
  const file = haOAuthPendingFilePath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(items, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

function prunePending(items: HaOAuthPending[], now = Date.now()): HaOAuthPending[] {
  return items.filter((x) => typeof x.created_at === "number" && now - x.created_at < HA_OAUTH_PENDING_TTL_MS);
}

/** 生成一次授权：写 pending state，返回 authorize URL */
export function createHaOAuthStart(input: {
  haUrl: string;
  actorId: string;
  clientId: string;
  redirectUri?: string;
}): { authorizeUrl: string; state: string; redirectUri: string; clientId: string; expiresInMs: number } {
  const pkce = createHaPkce();
  const state = randomBytes(16).toString("hex");
  const redirectUri = input.redirectUri ?? HA_OAUTH_REDIRECT_URI;
  const pending: HaOAuthPending = {
    state,
    url: input.haUrl,
    code_verifier: pkce.verifier,
    client_id: input.clientId,
    redirect_uri: redirectUri,
    actor_id: input.actorId,
    created_at: Date.now(),
  };
  const items = prunePending(readPendingFile());
  items.push(pending);
  writePendingFile(items.slice(-20));
  const authorizeUrl = buildHaAuthorizeUrl({
    haUrl: input.haUrl,
    clientId: input.clientId,
    redirectUri,
    state,
    codeChallenge: pkce.challenge,
  });
  return { authorizeUrl, state, redirectUri, clientId: input.clientId, expiresInMs: HA_OAUTH_PENDING_TTL_MS };
}

/** 消费 pending state（一次性：命中即从盘里删掉）。过期/不存在/actor 不符都返回 null */
export function consumeHaOAuthPending(state: string, actorId?: string): HaOAuthPending | null {
  const items = prunePending(readPendingFile());
  const idx = items.findIndex((x) => x.state === state);
  if (idx < 0) {
    writePendingFile(items);
    return null;
  }
  const [hit] = items.splice(idx, 1);
  writePendingFile(items);
  if (!hit) return null;
  if (actorId && hit.actor_id && hit.actor_id !== actorId) return null;
  return hit;
}

// ── 配置读写 ──

export function readHaStoredConfig(): HaStoredConfig | null {
  const file = homeConfigFilePath();
  if (!existsSync(file)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const bag = parsed as Record<string, unknown>;
    const url = typeof bag.url === "string" ? bag.url.trim() : "";
    const token = typeof bag.token === "string" ? bag.token.trim() : "";
    if (!url) return null;
    const out: HaStoredConfig = { url, token };
    if (bag.auth === "oauth") {
      out.auth = "oauth";
      if (typeof bag.refresh_token === "string" && bag.refresh_token.trim()) out.refresh_token = bag.refresh_token.trim();
      if (typeof bag.expires_at === "number" && Number.isFinite(bag.expires_at)) out.expires_at = bag.expires_at;
      if (typeof bag.client_id === "string" && bag.client_id.trim()) out.client_id = bag.client_id.trim();
      if (typeof bag.redirect_uri === "string" && bag.redirect_uri.trim()) out.redirect_uri = bag.redirect_uri.trim();
    }
    if (!out.token && !(out.auth === "oauth" && out.refresh_token)) return null;
    return out;
  } catch {
    return null;
  }
}

export function saveHaStoredConfig(cfg: HaStoredConfig): void {
  const file = homeConfigFilePath();
  mkdirSync(dirname(file), { recursive: true });
  const ordered: HaStoredConfig = cfg.auth === "oauth"
    ? {
        url: cfg.url,
        auth: "oauth",
        token: cfg.token,
        refresh_token: cfg.refresh_token,
        expires_at: cfg.expires_at,
        client_id: cfg.client_id,
        redirect_uri: cfg.redirect_uri,
      }
    : { url: cfg.url, token: cfg.token };
  writeFileSync(file, `${JSON.stringify(ordered, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

// ── token 兑换与续期 ──

type HaTokenResponse = {
  access_token?: string;
  token_type?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
};

async function postHaToken(
  haUrl: string,
  params: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; data: HaTokenResponse } | { ok: false; status?: number; error: string }> {
  const body = new URLSearchParams(params);
  let res: Response;
  try {
    res = await fetchImpl(`${haUrl.replace(/\/+$/, "")}/auth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: body.toString(),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, error: `请求 HA token 端点失败：${msg}` };
  }
  const text = await res.text();
  let data: HaTokenResponse = {};
  try {
    data = JSON.parse(text) as HaTokenResponse;
  } catch {
    // 非 JSON 响应按错误处理
  }
  if (!res.ok || !data.access_token) {
    const detail = data.error_description || data.error || text.slice(0, 200) || `HTTP ${res.status}`;
    return { ok: false, status: res.status, error: `HA token 端点拒绝：${detail}` };
  }
  return { ok: true, data };
}

/** 用授权码 + PKCE verifier 换 access_token / refresh_token，得到可落盘的 OAuth 配置 */
export async function exchangeHaOAuthCode(input: {
  pending: HaOAuthPending;
  code: string;
  fetchImpl?: typeof fetch;
}): Promise<{ ok: true; config: HaStoredConfig } | { ok: false; error: string }> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const res = await postHaToken(
    input.pending.url,
    {
      grant_type: "authorization_code",
      code: input.code,
      client_id: input.pending.client_id,
      redirect_uri: input.pending.redirect_uri,
      code_verifier: input.pending.code_verifier,
    },
    fetchImpl,
  );
  if (!res.ok) return res;
  const d = res.data;
  const expiresIn = typeof d.expires_in === "number" && d.expires_in > 0 ? d.expires_in : 1800;
  return {
    ok: true,
    config: {
      url: input.pending.url,
      auth: "oauth",
      token: d.access_token ?? "",
      refresh_token: d.refresh_token,
      expires_at: Date.now() + expiresIn * 1000,
      client_id: input.pending.client_id,
      redirect_uri: input.pending.redirect_uri,
    },
  };
}

/** 用 refresh_token 续期（HA 要求带与授权时相同的 client_id），成功后落盘 */
export async function refreshHaOAuthConfig(
  cfg: HaStoredConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; config: HaStoredConfig } | { ok: false; reauthRequired: boolean; error: string }> {
  if (!cfg.refresh_token) {
    return { ok: false, reauthRequired: true, error: "缺少 refresh_token，需要重新授权" };
  }
  const params: Record<string, string> = {
    grant_type: "refresh_token",
    refresh_token: cfg.refresh_token,
  };
  if (cfg.client_id) params.client_id = cfg.client_id;
  const res = await postHaToken(cfg.url, params, fetchImpl);
  if (!res.ok) {
    const reauth = res.status === 400 || res.status === 401 || res.status === 403;
    return { ok: false, reauthRequired: reauth, error: res.error };
  }
  const expiresIn = typeof res.data.expires_in === "number" && res.data.expires_in > 0 ? res.data.expires_in : 1800;
  const next: HaStoredConfig = {
    ...cfg,
    token: res.data.access_token ?? "",
    expires_at: Date.now() + expiresIn * 1000,
  };
  try {
    saveHaStoredConfig(next);
  } catch {
    // 落盘失败不影响本次调用使用新 token
  }
  return { ok: true, config: next };
}

/** access_token 到期前 60s 主动续期；非 OAuth 配置（长期令牌）原样返回 */
export async function ensureFreshHaConfig(
  cfg: HaStoredConfig,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; config: HaStoredConfig } | { ok: false; reauthRequired: boolean; error: string }> {
  if (!isHaOAuthConfig(cfg)) return { ok: true, config: cfg };
  const skewMs = 60_000;
  const fresh = cfg.token && (!cfg.expires_at || cfg.expires_at - skewMs > Date.now());
  if (fresh) return { ok: true, config: cfg };
  return refreshHaOAuthConfig(cfg, fetchImpl);
}

/**
 * client_id 落地页：HA 服务端会抓这个页面前 10KB 找 `<link rel="redirect_uri">`。
 * 原生 App 的自定义 scheme 回调就是靠这一行被 HA 放行（IndieAuth 4.2.2）。
 */
export function renderHaOAuthClientPage(redirectUri: string = HA_OAUTH_REDIRECT_URI): string {
  const safe = redirectUri.replace(/"/g, "&quot;");
  return (
    "<!doctype html>\n" +
    '<html lang="zh-CN"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    "<title>NextBot · Home Assistant OAuth Client</title>\n" +
    `<link rel="redirect_uri" href="${safe}">\n` +
    "</head><body><p>NextBot Home Assistant OAuth client. Redirect URI: " +
    `<code>${safe.replace(/</g, "&lt;")}</code></p></body></html>\n`
  );
}