// HTTP 路由：智能家居（Home Assistant）手机端最简绑定（2026-12-22）
//
// 手机端完整链路（用户只点两次「同意/允许」）：
//   1. GET  /api/home/discover 不需要服务端 —— 手机在局域网用 mDNS 发现 _home-assistant._tcp；
//   2. POST /api/home/oauth/start   {url}      → 服务端探活 HA + 生成 PKCE/state，返回 authorize_url
//   3. 手机 App 内 WebView 打开 authorize_url  → 用户输 HA 账号密码 → 点「允许」
//      → HA 302 到 nextbot://home-auth?code=...&state=...（WebView 拦截，不真跳系统）
//   4. POST /api/home/oauth/exchange {code,state} → 服务端 POST HA /auth/token 换 access+refresh token，
//      实测 /api/config + /api/states 后落盘（此后 home 工具调用前到期自动 refresh）
//   5. GET  /api/home/brand?brand=米家 → 复用 home.link 返回门厂商「一步直达配置向导」深链，
//      手机在同一个已登录 HA 的 WebView 里打开完成厂商 OAuth
//   6. GET  /api/home/status → 能力页卡片状态（未连接 / 已连接 · N 个实体 / 需重新授权）
//
// 公开面：仅 GET /api/home/oauth/client（client_id 落地页，HA 服务端抓取前 10KB 找
// `<link rel="redirect_uri" href="nextbot://home-auth">`；不含任何用户数据）。
import type { FastifyInstance, FastifyRequest } from "fastify";

import { requireActor } from "../../http/request-actor.js";
import { createHomeHandler, createHomeAssistantClient, normalizeHomeAssistantUrl } from "../../tools/capability-modules/home/handlers.js";
import {
  HA_OAUTH_REDIRECT_URI,
  consumeHaOAuthPending,
  createHaOAuthStart,
  ensureFreshHaConfig,
  exchangeHaOAuthCode,
  isHaOAuthConfig,
  readHaStoredConfig,
  renderHaOAuthClientPage,
  resolveHaOAuthClientId,
  saveHaStoredConfig,
} from "../../tools/capability-modules/home/ha-oauth.js";

function bodyOf(request: FastifyRequest): Record<string, unknown> {
  const b = request.body;
  return b !== null && typeof b === "object" && !Buffer.isBuffer(b) ? (b as Record<string, unknown>) : {};
}

function isLoopbackHaUrl(haUrl: string): boolean {
  try {
    const h = new URL(haUrl).hostname.toLowerCase();
    return h === "localhost" || h === "::1" || h === "[::1]" || h.startsWith("127.");
  } catch {
    return false;
  }
}

function publicBaseUrl(request: FastifyRequest): string {
  const envBase = process.env.NEXTBOT_PUBLIC_BASE_URL?.trim();
  if (envBase) return envBase.replace(/\/+$/, "");
  const host = request.headers.host ?? "127.0.0.1:3000";
  return `${request.protocol || "http"}://${host}`;
}

/** 探活 HA：GET /api/ 未带 token 返回 401 {"message":"API running."}；兼容 /manifest.json 名称检测 */
async function probeHa(haUrl: string, fetchImpl: typeof fetch = fetch): Promise<{ ok: true; version?: string } | { ok: false; error: string }> {
  const base = haUrl.replace(/\/+$/, "");
  try {
    const res = await fetchImpl(`${base}/api/`, { signal: AbortSignal.timeout(5000) });
    if (res.status === 401) {
      const text = await res.text().catch(() => "");
      if (/API running/i.test(text) || res.status === 401) return { ok: true };
    }
    if (res.ok) return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
  // 兜底再看 manifest.json（HA 前端 PWA 清单，无鉴权）
  try {
    const res = await fetchImpl(`${base}/manifest.json`, { signal: AbortSignal.timeout(5000) });
    if (res.ok) {
      const j = (await res.json().catch(() => null)) as { name?: string } | null;
      if (j && typeof j.name === "string" && /home\s*assistant/i.test(j.name)) return { ok: true };
    }
    return { ok: false, error: `该地址不像 Home Assistant（/api/ 返回 ${res.status}）` };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

export function registerHomeRoutes(app: FastifyInstance): void {
  // client_id 落地页（公开）：HA 抓前 10KB 找 <link rel="redirect_uri">
  app.get("/api/home/oauth/client", async (_request, reply) => {
    return reply
      .type("text/html; charset=utf-8")
      .header("Cache-Control", "no-store")
      .send(renderHaOAuthClientPage(HA_OAUTH_REDIRECT_URI));
  });

  // 能力页卡片状态
  app.get("/api/home/status", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const stored = readHaStoredConfig();
    if (!stored) return { ok: true, configured: false };
    const fresh = await ensureFreshHaConfig(stored);
    if (!fresh.ok) {
      return {
        ok: true,
        configured: true,
        connected: false,
        needs_reauth: fresh.reauthRequired,
        url: stored.url,
        auth_mode: isHaOAuthConfig(stored) ? "oauth" : "long_lived",
        error: fresh.error,
      };
    }
    const client = createHomeAssistantClient(fresh.config);
    const cfgRes = await client.getConfig();
    if (!cfgRes.ok) {
      return {
        ok: true,
        configured: true,
        connected: false,
        url: fresh.config.url,
        auth_mode: isHaOAuthConfig(fresh.config) ? "oauth" : "long_lived",
        error: cfgRes.error,
      };
    }
    const statesRes = await client.getStates();
    const states = statesRes.ok ? statesRes.data : [];
    return {
      ok: true,
      configured: true,
      connected: true,
      url: fresh.config.url,
      auth_mode: isHaOAuthConfig(fresh.config) ? "oauth" : "long_lived",
      location_name: typeof cfgRes.data.location_name === "string" ? cfgRes.data.location_name : "Home",
      version: typeof cfgRes.data.version === "string" ? cfgRes.data.version : "",
      entity_count: states.length,
    };
  });

  // 第 1 步：校验 HA 地址并生成 OAuth 授权链接（PKCE + 一次性 state）
  app.post("/api/home/oauth/start", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const body = bodyOf(request);
    const urlRaw = typeof body.url === "string" ? body.url.trim() : "";
    if (!urlRaw) return reply.code(400).send({ ok: false, code: "URL_REQUIRED", error: "缺少 Home Assistant 地址（url）" });
    const normalized = normalizeHomeAssistantUrl(urlRaw);
    if (!normalized.ok) return reply.code(400).send({ ok: false, code: "URL_INVALID", error: normalized.error });
    const probe = await probeHa(normalized.url);
    if (!probe.ok) {
      return reply.code(502).send({
        ok: false,
        code: "HA_UNREACHABLE",
        error: `NextBot 服务器连不上这个 Home Assistant 地址：${probe.error}`,
        hint: "HA 地址必须是服务器能访问的地址：外网/远程请填 HA 的外网 URL 或 Nabu Casa Cloud 地址；同机联调可填局域网 IP 或 127.0.0.1",
      });
    }
    const clientId = resolveHaOAuthClientId(publicBaseUrl(request));
    const started = createHaOAuthStart({ haUrl: normalized.url, actorId, clientId });
    const warnings: string[] = [];
    if (isLoopbackHaUrl(normalized.url)) {
      warnings.push("这个地址是本机回环地址（127.0.0.1/localhost）：手机上打不开，仅适合本机联调；真机请填 HA 的局域网 IP（如 http://192.168.x.x:8123）或外网地址");
    }
    return {
      ok: true,
      ha_url: normalized.url,
      authorize_url: started.authorizeUrl,
      state: started.state,
      redirect_uri: started.redirectUri,
      client_id: started.clientId,
      expires_in_sec: Math.round(started.expiresInMs / 1000),
      ...(warnings.length ? { warnings } : {}),
    };
  });

  // 第 2 步：WebView 拦截到 nextbot://home-auth?code&state 后回传 code，换 token 并落盘
  app.post("/api/home/oauth/exchange", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const body = bodyOf(request);
    const code = typeof body.code === "string" ? body.code.trim() : "";
    const state = typeof body.state === "string" ? body.state.trim() : "";
    if (!code || !state) return reply.code(400).send({ ok: false, code: "CODE_REQUIRED", error: "缺少 code 或 state" });
    const pending = consumeHaOAuthPending(state, actorId);
    if (!pending) {
      return reply.code(400).send({ ok: false, code: "STATE_INVALID", error: "授权请求已过期或与当前用户不匹配，请重新点「连接」" });
    }
    const exchanged = await exchangeHaOAuthCode({ pending, code });
    if (!exchanged.ok) return reply.code(502).send({ ok: false, code: "EXCHANGE_FAILED", error: exchanged.error });
    // 落盘前先实测一次 HA API，拿不到数据就不覆盖旧配置
    const client = createHomeAssistantClient(exchanged.config);
    const cfgRes = await client.getConfig();
    if (!cfgRes.ok) {
      return reply.code(502).send({ ok: false, code: "HA_VERIFY_FAILED", error: `已拿到令牌但调用 HA 失败：${cfgRes.error}` });
    }
    const statesRes = await client.getStates();
    const states = statesRes.ok ? statesRes.data : [];
    saveHaStoredConfig(exchanged.config);
    return {
      ok: true,
      configured: true,
      connected: true,
      url: exchanged.config.url,
      auth_mode: "oauth",
      location_name: typeof cfgRes.data.location_name === "string" ? cfgRes.data.location_name : "Home",
      version: typeof cfgRes.data.version === "string" ? cfgRes.data.version : "",
      entity_count: states.length,
    };
  });

  // 第 3 步：厂商账号绑定（米家 / 美的 / 海尔 / 格力 / 涂鸦）——复用 home.link，返回一步直达配置向导深链
  app.get("/api/home/brand", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const query = (request.query ?? {}) as Record<string, unknown>;
    const brand = typeof query.brand === "string" ? query.brand.trim() : "";
    const domain = typeof query.domain === "string" ? query.domain.trim() : "";
    if (!brand && !domain) {
      return reply.code(400).send({ ok: false, error: "缺少 brand 或 domain，例如 ?brand=米家" });
    }
    const handler = createHomeHandler();
    const run = handler as unknown as (
      input: Record<string, unknown>,
      context?: unknown,
    ) => Promise<Record<string, unknown>>;
    const res = await run({ action: "link", brand, domain }, undefined);
    if (res.ok !== true) {
      return { ok: false, error: String(res.error ?? "查询绑定状态失败"), hint: res.hint };
    }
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