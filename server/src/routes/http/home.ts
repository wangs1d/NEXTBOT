// HTTP 路由：手机端 Home Assistant OAuth、厂商账号绑定、状态与断开连接。
// 所有受保护接口按 actor 隔离配置；公开面只有 OAuth client_id 身份页。
import type { FastifyInstance, FastifyRequest } from "fastify";

import { requireActor } from "../../http/request-actor.js";
import {
  createHomeHandler,
  createHomeAssistantClient,
  normalizeHomeAssistantUrl,
} from "../../tools/capability-modules/home/handlers.js";
import {
  HA_OAUTH_CALLBACK_SCHEME,
  HA_OAUTH_CLIENT_ROUTE,
  buildHaOAuthClientPage,
  consumeHaOAuthPending,
  createHaOAuthPending,
  deleteHaStoredConfig,
  ensureFreshHaConfig,
  exchangeHaOAuthCode,
  isHaOAuthConfig,
  peekHaOAuthPending,
  pkceChallengeS256,
  readHaStoredConfig,
  refreshHaOAuthConfig,
  revokeHaOAuthConfig,
  saveHaStoredConfig,
  type HaStoredConfig,
} from "../../tools/capability-modules/home/ha-oauth.js";

const STATUS_CACHE_TTL_MS = 45_000;
const OAUTH_START_WINDOW_MS = 5 * 60_000;
const OAUTH_START_LIMIT = 12;

type HomeStatus = Record<string, unknown>;
const statusCache = new Map<string, { expiresAt: number; value: HomeStatus }>();
const oauthStartHits = new Map<string, number[]>();

function bodyOf(request: FastifyRequest): Record<string, unknown> {
  const b = request.body;
  return b !== null && typeof b === "object" && !Buffer.isBuffer(b) ? (b as Record<string, unknown>) : {};
}

function hostnameOf(raw: string): string {
  try {
    return new URL(raw).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return "";
  }
}

function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "::1" || host.startsWith("127.");
}

function isPrivateOrLocalHost(host: string): boolean {
  if (isLoopbackHost(host) || host.endsWith(".local")) return true;
  if (/^10\./.test(host) || /^192\.168\./.test(host)) return true;
  const m = /^172\.(\d+)\./.exec(host);
  if (m && Number(m[1]) >= 16 && Number(m[1]) <= 31) return true;
  return host.startsWith("fe80:") || host.startsWith("fc") || host.startsWith("fd");
}

function isLoopbackHaUrl(haUrl: string): boolean {
  return isLoopbackHost(hostnameOf(haUrl));
}

function publicBaseUrl(request: FastifyRequest): { ok: true; url: string } | { ok: false; error: string } {
  const envBase = process.env.NEXTBOT_PUBLIC_BASE_URL?.trim();
  if (envBase) {
    try {
      const u = new URL(envBase);
      if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("只支持 HTTP/HTTPS");
      return { ok: true, url: envBase.replace(/\/+$/, "") };
    } catch {
      return { ok: false, error: "NEXTBOT_PUBLIC_BASE_URL 配置无效，应为完整 HTTP/HTTPS 地址" };
    }
  }
  const host = request.headers.host ?? "127.0.0.1:3000";
  const hostname = host.split(":")[0] ?? "";
  if (!isPrivateOrLocalHost(hostname)) {
    return { ok: false, error: "公网部署必须配置 NEXTBOT_PUBLIC_BASE_URL，不能使用请求 Host 动态生成 OAuth client_id" };
  }
  return { ok: true, url: `${request.protocol || "http"}://${host}`.replace(/\/+$/, "") };
}

function validateOAuthTarget(url: string): string | null {
  const u = new URL(url);
  const host = hostnameOf(url);
  if (u.protocol === "http:" && !isPrivateOrLocalHost(host)) return "远程 Home Assistant 必须使用 HTTPS；只有局域网地址允许 HTTP";
  if (/^169\.254\./.test(host) || host === "0.0.0.0" || host === "::") return "该地址属于链路本地/未指定地址，不能作为 HA OAuth 目标";
  return null;
}

function allowOAuthStart(actorId: string): boolean {
  const now = Date.now();
  const hits = (oauthStartHits.get(actorId) ?? []).filter((t) => now - t < OAUTH_START_WINDOW_MS);
  if (hits.length >= OAUTH_START_LIMIT) {
    oauthStartHits.set(actorId, hits);
    return false;
  }
  hits.push(now);
  oauthStartHits.set(actorId, hits);
  return true;
}

/** 严格探活：任意网页的 200/401 都不能被误认为 HA。 */
async function probeHa(haUrl: string, fetchImpl: typeof fetch = fetch): Promise<{ ok: true } | { ok: false; error: string }> {
  const base = haUrl.replace(/\/+$/, "");
  try {
    const res = await fetchImpl(`${base}/api/`, { signal: AbortSignal.timeout(5000), redirect: "follow" });
    const text = await res.text().catch(() => "");
    if ((res.status === 401 || res.ok) && /API running/i.test(text)) return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  try {
    const res = await fetchImpl(`${base}/manifest.json`, { signal: AbortSignal.timeout(5000), redirect: "follow" });
    if (res.ok) {
      const j = (await res.json().catch(() => null)) as { name?: string } | null;
      if (j && typeof j.name === "string" && /home\s*assistant/i.test(j.name)) return { ok: true };
    }
    return { ok: false, error: `该地址未返回 Home Assistant 的 API 标识（/api/ 状态 ${res.status}）` };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

function createStoredClient(initial: HaStoredConfig) {
  let active = { ...initial };
  return createHomeAssistantClient(active, {
    onUnauthorized: isHaOAuthConfig(active)
      ? async (): Promise<string | null> => {
          const refreshed = await refreshHaOAuthConfig(active);
          if (!refreshed.ok) return null;
          active = refreshed.config;
          return refreshed.config.token;
        }
      : undefined,
  });
}

function statusFromConfig(cfg: HomeStatus, stored: HaStoredConfig): HomeStatus {
  return {
    ok: true,
    configured: true,
    connected: true,
    url: stored.url,
    auth_mode: isHaOAuthConfig(stored) ? "oauth" : "long_lived",
    location_name: typeof cfg.location_name === "string" ? cfg.location_name : "Home",
    version: typeof cfg.version === "string" ? cfg.version : "",
  };
}

export function registerHomeRoutes(app: FastifyInstance): void {
  // 公开 client_id 落地页。公网部署由 NEXTBOT_PUBLIC_BASE_URL 固定身份，不信任 Host 注入。
  app.get(HA_OAUTH_CLIENT_ROUTE, async (request, reply) => {
    const base = publicBaseUrl(request);
    if (!base.ok) return reply.code(503).type("text/plain; charset=utf-8").send(base.error);
    const clientId = `${base.url}${HA_OAUTH_CLIENT_ROUTE}`;
    return reply
      .type("text/html; charset=utf-8")
      .header("Cache-Control", "no-store")
      .send(buildHaOAuthClientPage(clientId, HA_OAUTH_CALLBACK_SCHEME));
  });

  // 能力页卡片状态：45 秒短缓存，避免每次进入页面都拉完整 states。
  app.get("/api/home/status", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const query = (request.query ?? {}) as Record<string, unknown>;
    const force = query.refresh === "1" || query.refresh === "true";
    const cached = statusCache.get(actorId);
    if (!force && cached && cached.expiresAt > Date.now()) return { ...cached.value, cached: true };

    const stored = readHaStoredConfig(actorId);
    if (!stored) {
      statusCache.delete(actorId);
      return { ok: true, configured: false };
    }
    const fresh = await ensureFreshHaConfig(stored);
    if (!fresh.ok) {
      return {
        ok: true, configured: true, connected: false, needs_reauth: true,
        url: stored.url, auth_mode: isHaOAuthConfig(stored) ? "oauth" : "long_lived", error: fresh.error,
      };
    }
    const client = createStoredClient(fresh.config);
    const cfgRes = await client.getConfig();
    if (!cfgRes.ok) {
      return {
        ok: true, configured: true, connected: false, url: fresh.config.url,
        auth_mode: isHaOAuthConfig(fresh.config) ? "oauth" : "long_lived", error: cfgRes.error,
      };
    }
    const statesRes = await client.getStates();
    const base = statusFromConfig(cfgRes.data, fresh.config);
    const result: HomeStatus = statesRes.ok
      ? { ...base, entity_count: statesRes.data.length }
      : {
          ...base,
          degraded: true,
          warning: `HA 已连接，但设备列表暂未更新：${statesRes.error}`,
          ...(typeof cached?.value.entity_count === "number" ? { entity_count: cached.value.entity_count, stale_entity_count: true } : {}),
        };
    if (statesRes.ok) statusCache.set(actorId, { expiresAt: Date.now() + STATUS_CACHE_TTL_MS, value: result });
    return result;
  });

  app.post("/api/home/oauth/start", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    if (!allowOAuthStart(actorId)) {
      return reply.code(429).send({ ok: false, code: "RATE_LIMITED", error: "授权请求过于频繁，请 5 分钟后再试" });
    }
    const body = bodyOf(request);
    const urlRaw = typeof body.url === "string" ? body.url.trim() : "";
    if (!urlRaw) return reply.code(400).send({ ok: false, code: "URL_REQUIRED", error: "缺少 Home Assistant 地址（url）" });
    const normalized = normalizeHomeAssistantUrl(urlRaw);
    if (!normalized.ok) return reply.code(400).send({ ok: false, code: "URL_INVALID", error: normalized.error });
    const targetError = validateOAuthTarget(normalized.url);
    if (targetError) return reply.code(400).send({ ok: false, code: "URL_POLICY", error: targetError });
    const base = publicBaseUrl(request);
    if (!base.ok) return reply.code(503).send({ ok: false, code: "PUBLIC_BASE_URL_REQUIRED", error: base.error });
    const probe = await probeHa(normalized.url);
    if (!probe.ok) {
      return reply.code(502).send({
        ok: false,
        code: "HA_UNREACHABLE",
        error: `NextBot 服务器无法确认这个地址是可用的 Home Assistant：${probe.error}`,
        hint: "请确认 HA 已启动、端口正确，且 NextBot 服务端能够访问；手机也需要能打开同一个地址",
      });
    }
    const clientId = `${base.url}${HA_OAUTH_CLIENT_ROUTE}`;
    const pending = createHaOAuthPending({
      ha_url: normalized.url,
      client_id: clientId,
      redirect_uri: HA_OAUTH_CALLBACK_SCHEME,
      actor_id: actorId,
    });
    const params = new URLSearchParams({
      client_id: clientId,
      redirect_uri: HA_OAUTH_CALLBACK_SCHEME,
      state: pending.state,
      code_challenge: pkceChallengeS256(pending.code_verifier),
      code_challenge_method: "S256",
    });
    const warnings: string[] = [];
    if (isLoopbackHaUrl(normalized.url)) {
      warnings.push("127.0.0.1/localhost 只适合本机联调；真机请使用 HA 的局域网 IP 或 HTTPS 外网地址");
    }
    return {
      ok: true,
      ha_url: normalized.url,
      authorize_url: `${normalized.url}/auth/authorize?${params.toString()}`,
      state: pending.state,
      redirect_uri: HA_OAUTH_CALLBACK_SCHEME,
      client_id: clientId,
      expires_in_sec: Math.round((pending.expires_at - Date.now()) / 1000),
      ...(warnings.length ? { warnings } : {}),
    };
  });

  app.post("/api/home/oauth/exchange", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const body = bodyOf(request);
    const code = typeof body.code === "string" ? body.code.trim() : "";
    const state = typeof body.state === "string" ? body.state.trim() : "";
    if (!code || !state) return reply.code(400).send({ ok: false, code: "CODE_REQUIRED", error: "缺少 code 或 state" });
    // 网络失败不消费 state；actor 不匹配不会删除别人的 pending。
    const pending = peekHaOAuthPending(state, actorId);
    if (!pending) return reply.code(400).send({ ok: false, code: "STATE_INVALID", error: "授权请求已过期或与当前用户不匹配，请重新点「连接」" });
    const exchanged = await exchangeHaOAuthCode(pending, code);
    if (!exchanged.ok) {
      return reply.code(exchanged.retryable ? 502 : 400).send({
        ok: false, code: "EXCHANGE_FAILED", error: exchanged.error,
        retryable: exchanged.retryable === true,
      });
    }
    const config = { ...exchanged.config, actor_id: actorId };
    const client = createHomeAssistantClient(config);
    const cfgRes = await client.getConfig();
    if (!cfgRes.ok) return reply.code(502).send({ ok: false, code: "HA_VERIFY_FAILED", error: `已拿到令牌但调用 HA 失败：${cfgRes.error}` });
    const statesRes = await client.getStates();
    try {
      saveHaStoredConfig(config);
    } catch (e) {
      return reply.code(500).send({ ok: false, code: "CONFIG_SAVE_FAILED", error: `授权成功但保存配置失败：${e instanceof Error ? e.message : String(e)}` });
    }
    consumeHaOAuthPending(state, actorId);
    statusCache.delete(actorId);
    return {
      ok: true,
      configured: true,
      connected: true,
      url: config.url,
      auth_mode: "oauth",
      location_name: typeof cfgRes.data.location_name === "string" ? cfgRes.data.location_name : "Home",
      version: typeof cfgRes.data.version === "string" ? cfgRes.data.version : "",
      ...(statesRes.ok
        ? { entity_count: statesRes.data.length }
        : { degraded: true, warning: `授权成功，但设备列表暂未读取：${statesRes.error}` }),
    };
  });

  app.post("/api/home/disconnect", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const stored = readHaStoredConfig(actorId);
    if (!stored) return { ok: true, configured: false, disconnected: true };
    const revoked = await revokeHaOAuthConfig(stored);
    deleteHaStoredConfig(actorId);
    statusCache.delete(actorId);
    return {
      ok: true,
      disconnected: true,
      configured: false,
      revoked: revoked.ok,
      ...(revoked.ok ? {} : { warning: `本机配置已删除，但 HA 侧令牌撤销未确认：${revoked.error ?? "未知错误"}。可在 HA 的刷新令牌列表手动撤销。` }),
    };
  });

  app.get("/api/home/brand", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const query = (request.query ?? {}) as Record<string, unknown>;
    const brand = typeof query.brand === "string" ? query.brand.trim() : "";
    const domain = typeof query.domain === "string" ? query.domain.trim() : "";
    if (!brand && !domain) return reply.code(400).send({ ok: false, error: "缺少 brand 或 domain，例如 ?brand=米家" });
    const handler = createHomeHandler();
    const run = handler as unknown as (input: Record<string, unknown>, context?: unknown) => Promise<Record<string, unknown>>;
    const res = await run({ action: "link", brand, domain }, { userId: actorId });
    if (res.ok !== true) return { ok: false, error: String(res.error ?? "查询绑定状态失败"), hint: res.hint };
    const ua = (res.user_action ?? {}) as Record<string, unknown>;
    return {
      ok: true,
      brand: res.brand,
      label: res.label,
      domain: res.domain,
      status: res.status,
      linked: res.linked === true,
      installed: res.installed === true,
      ...(typeof ua.url === "string" && ua.url ? { url: ua.url } : {}),
      ...(typeof ua.deep_link === "string" && ua.deep_link ? { deep_link: ua.deep_link } : {}),
      ...(Array.isArray(ua.steps) ? { steps: ua.steps } : {}),
      ...(typeof res.summary === "string" ? { summary: res.summary } : {}),
    };
  });
}
