/**
 * Home Assistant OAuth 绑定链路单测（2026-12-22，手机端两次点击）。
 *
 * 锁这些事：
 *   1. PKCE：challenge = base64url(sha256(verifier))，verifier 符合 RFC 7636 字符集与长度；
 *   2. authorize URL 带齐 response_type/client_id/redirect_uri/state/code_challenge(S256)；
 *   3. 一次性 state：消费一次即失效；超时作废；actor 不匹配拿不到；
 *   4. code→token 换票请求体正确（grant_type=authorization_code + code_verifier + client_id），
 *      refresh 请求必须带同一个 client_id（HA 源码要求）；invalid_grant → reauthRequired；
 *   5. ensureFreshHaConfig：未过期不刷新；到期前 60s 内自动刷新并落盘；长期令牌配置原样返回；
 *   6. OAuth 配置落盘/读取往返 + resolveHomeAssistantConfig 能识别 auth=oauth（含只有 refresh_token 的情况）；
 *   7. client_id 落地页包含 `<link rel="redirect_uri" href="nextbot://home-auth">`（HA 抓前 10KB）。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  HA_OAUTH_REDIRECT_URI,
  buildHaAuthorizeUrl,
  consumeHaOAuthPending,
  createHaOAuthStart,
  createHaPkce,
  deleteHaStoredConfig,
  ensureFreshHaConfig,
  exchangeHaOAuthCode,
  homeConfigFilePath,
  peekHaOAuthPending,
  readHaStoredConfig,
  refreshHaOAuthConfig,
  renderHaOAuthClientPage,
  resolveHaOAuthClientId,
  saveHaStoredConfig,
  type HaStoredConfig,
} from "../src/tools/capability-modules/home/ha-oauth.js";
import { resolveHomeAssistantConfig } from "../src/tools/capability-modules/home/handlers.js";

const dir = mkdtempSync(join(tmpdir(), "nextbot-ha-oauth-"));
const savedEnv = {
  cfg: process.env.NEXTBOT_HOME_ASSISTANT_CONFIG,
  url: process.env.NEXTBOT_HOME_ASSISTANT_URL,
  token: process.env.NEXTBOT_HOME_ASSISTANT_TOKEN,
  haUrl: process.env.HOME_ASSISTANT_URL,
  haToken: process.env.HOME_ASSISTANT_TOKEN,
  hassUrl: process.env.HASS_URL,
  hassToken: process.env.HASS_TOKEN,
  clientId: process.env.NEXTBOT_HA_OAUTH_CLIENT_ID,
  pub: process.env.NEXTBOT_PUBLIC_BASE_URL,
};
const useConfigFile = (name: string): string => {
  const p = join(dir, name);
  process.env.NEXTBOT_HOME_ASSISTANT_CONFIG = p;
  return p;
};
delete process.env.NEXTBOT_HOME_ASSISTANT_URL;
delete process.env.NEXTBOT_HOME_ASSISTANT_TOKEN;
delete process.env.HOME_ASSISTANT_URL;
delete process.env.HOME_ASSISTANT_TOKEN;
delete process.env.HASS_URL;
delete process.env.HASS_TOKEN;
delete process.env.NEXTBOT_HA_OAUTH_CLIENT_ID;
delete process.env.NEXTBOT_PUBLIC_BASE_URL;

test.after(() => {
  if (savedEnv.cfg === undefined) delete process.env.NEXTBOT_HOME_ASSISTANT_CONFIG;
  else process.env.NEXTBOT_HOME_ASSISTANT_CONFIG = savedEnv.cfg;
  if (savedEnv.clientId !== undefined) process.env.NEXTBOT_HA_OAUTH_CLIENT_ID = savedEnv.clientId;
  if (savedEnv.pub !== undefined) process.env.NEXTBOT_PUBLIC_BASE_URL = savedEnv.pub;
});

test("PKCE：challenge = base64url(sha256(verifier))，verifier 符合 RFC 7636", () => {
  const { verifier, challenge } = createHaPkce();
  assert.match(verifier, /^[A-Za-z0-9._~-]{43,128}$/);
  const expected = createHash("sha256").update(verifier, "ascii").digest("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  assert.equal(challenge, expected);
});

test("authorize URL 参数齐全（response_type/code_challenge S256/redirect_uri）", () => {
  const url = new URL(
    buildHaAuthorizeUrl({
      haUrl: "http://192.168.1.10:8123/",
      clientId: "https://nextbot.example.com/api/home/oauth/client",
      redirectUri: HA_OAUTH_REDIRECT_URI,
      state: "st123",
      codeChallenge: "ch123",
    }),
  );
  assert.equal(`${url.origin}${url.pathname}`, "http://192.168.1.10:8123/auth/authorize");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("client_id"), "https://nextbot.example.com/api/home/oauth/client");
  assert.equal(url.searchParams.get("redirect_uri"), "nextbot://home-auth");
  assert.equal(url.searchParams.get("state"), "st123");
  assert.equal(url.searchParams.get("code_challenge"), "ch123");
  assert.equal(url.searchParams.get("code_challenge_method"), "S256");
});

test("client_id：优先环境变量，否则由公网地址推导", () => {
  assert.equal(resolveHaOAuthClientId("https://nb.example.com/"), "https://nb.example.com/api/home/oauth/client");
  process.env.NEXTBOT_HA_OAUTH_CLIENT_ID = "https://fixed.example.com/ha-client";
  assert.equal(resolveHaOAuthClientId("https://nb.example.com"), "https://fixed.example.com/ha-client");
  delete process.env.NEXTBOT_HA_OAUTH_CLIENT_ID;
});

test("一次性 state：消费即失效；按人绑定；过期作废", () => {
  useConfigFile("ha1.json");
  const s1 = createHaOAuthStart({
    haUrl: "http://127.0.0.1:8123",
    actorId: "inst_a",
    clientId: "http://127.0.0.1:3000/api/home/oauth/client",
  });
  assert.ok(s1.authorizeUrl.includes("code_challenge_method=S256"));
  // 别的 actor 拿不到，也不能把当前用户的 state 消费掉
  assert.equal(consumeHaOAuthPending(s1.state, "inst_b"), null);
  assert.ok(consumeHaOAuthPending(s1.state, "inst_a"));
  assert.equal(consumeHaOAuthPending(s1.state, "inst_a"), null, "state 只能消费一次");

  const s2 = createHaOAuthStart({
    haUrl: "http://127.0.0.1:8123",
    actorId: "inst_a",
    clientId: "http://127.0.0.1:3000/api/home/oauth/client",
  });
  const hit = consumeHaOAuthPending(s2.state, "inst_a");
  assert.ok(hit);
  assert.equal(hit.url, "http://127.0.0.1:8123");
  assert.equal(hit.redirect_uri, "nextbot://home-auth");

  // 过期 state：手工把 created_at 改老再消费
  const s3 = createHaOAuthStart({
    haUrl: "http://127.0.0.1:8123",
    actorId: "inst_a",
    clientId: "http://127.0.0.1:3000/api/home/oauth/client",
  });
  const pendingPath = join(dir, "home-oauth-pending.json");
  const items = JSON.parse(readFileSync(pendingPath, "utf8")) as Array<Record<string, unknown>>;
  for (const it of items) it.created_at = Date.now() - 20 * 60 * 1000;
  writeFileSync(pendingPath, JSON.stringify(items));
  assert.equal(consumeHaOAuthPending(s3.state, "inst_a"), null);
});

test("code→token 换票：请求体带 code_verifier，返回可落盘的 OAuth 配置", async () => {
  useConfigFile("ha2.json");
  const calls: Array<{ url: string; body: string }> = [];
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), body: String(init?.body ?? "") });
    return new Response(
      JSON.stringify({ access_token: "AT-1", token_type: "Bearer", refresh_token: "RT-1", expires_in: 1800 }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;

  const pending = {
    state: "s",
    url: "http://127.0.0.1:8123",
    code_verifier: "V".repeat(64),
    client_id: "http://127.0.0.1:3000/api/home/oauth/client",
    redirect_uri: "nextbot://home-auth",
    actor_id: "inst_a",
    created_at: Date.now(),
  };
  const res = await exchangeHaOAuthCode({ pending, code: "CODE-1", fetchImpl: fakeFetch });
  assert.equal(res.ok, true);
  if (!res.ok) return;
  assert.equal(calls[0]!.url, "http://127.0.0.1:8123/auth/token");
  const params = new URLSearchParams(calls[0]!.body);
  assert.equal(params.get("grant_type"), "authorization_code");
  assert.equal(params.get("code"), "CODE-1");
  assert.equal(params.get("code_verifier"), "V".repeat(64));
  assert.equal(params.get("client_id"), pending.client_id);
  assert.equal(params.get("redirect_uri"), "nextbot://home-auth");
  assert.equal(res.config.auth, "oauth");
  assert.equal(res.config.token, "AT-1");
  assert.equal(res.config.refresh_token, "RT-1");
  assert.ok((res.config.expires_at ?? 0) > Date.now() + 1700 * 1000);

  // 落盘 → 读取往返
  saveHaStoredConfig(res.config);
  const back = readHaStoredConfig();
  assert.ok(back);
  assert.equal(back.auth, "oauth");
  assert.equal(back.token, "AT-1");
  assert.equal(back.refresh_token, "RT-1");
  assert.equal(back.client_id, pending.client_id);
});

test("refresh：必须带同一个 client_id；invalid_grant → reauthRequired", async () => {
  const calls: string[] = [];
  const okFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    calls.push(String(init?.body ?? ""));
    return new Response(JSON.stringify({ access_token: "AT-2", token_type: "Bearer", expires_in: 1800 }), { status: 200 });
  }) as typeof fetch;
  const cfg: HaStoredConfig = {
    url: "http://127.0.0.1:8123",
    auth: "oauth",
    token: "AT-1",
    refresh_token: "RT-1",
    expires_at: Date.now() - 10,
    client_id: "http://127.0.0.1:3000/api/home/oauth/client",
    redirect_uri: "nextbot://home-auth",
  };
  const refreshed = await refreshHaOAuthConfig(cfg, okFetch);
  assert.equal(refreshed.ok, true);
  if (!refreshed.ok) return;
  const params = new URLSearchParams(calls[0]!);
  assert.equal(params.get("grant_type"), "refresh_token");
  assert.equal(params.get("refresh_token"), "RT-1");
  assert.equal(params.get("client_id"), cfg.client_id);
  assert.equal(refreshed.config.token, "AT-2");
  assert.ok((refreshed.config.expires_at ?? 0) > Date.now() + 1700 * 1000);

  const badFetch = (async () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 })) as typeof fetch;
  const failed = await refreshHaOAuthConfig(cfg, badFetch);
  assert.equal(failed.ok, false);
  if (!failed.ok) assert.equal(failed.reauthRequired, true);
});

test("ensureFreshHaConfig：未过期不刷新 / 60s 内到期自动刷新 / 长期令牌原样返回", async () => {
  useConfigFile("ha-fresh.json");
  let fetchCount = 0;
  const countingFetch = (async () => {
    fetchCount += 1;
    return new Response(JSON.stringify({ access_token: "AT-NEW", expires_in: 1800 }), { status: 200 });
  }) as typeof fetch;

  const freshCfg: HaStoredConfig = {
    url: "http://127.0.0.1:8123",
    auth: "oauth",
    token: "AT-OK",
    refresh_token: "RT",
    expires_at: Date.now() + 600_000,
    client_id: "cid",
  };
  const r1 = await ensureFreshHaConfig(freshCfg, countingFetch);
  assert.equal(r1.ok, true);
  assert.equal(fetchCount, 0, "未过期不应发刷新请求");

  const soonCfg: HaStoredConfig = { ...freshCfg, expires_at: Date.now() + 10_000 };
  const r2 = await ensureFreshHaConfig(soonCfg, countingFetch);
  assert.equal(r2.ok, true);
  assert.equal(fetchCount, 1, "60s 内到期应自动刷新");
  if (r2.ok) assert.equal(r2.config.token, "AT-NEW");

  const longLived: HaStoredConfig = { url: "http://127.0.0.1:8123", token: "LLT" };
  const r3 = await ensureFreshHaConfig(longLived, countingFetch);
  assert.equal(r3.ok, true);
  assert.equal(fetchCount, 1, "长期令牌不走刷新");
  if (r3.ok) assert.equal(r3.config.token, "LLT");
});

test("resolveHomeAssistantConfig 识别 oauth 配置（含只有 refresh_token、token 已清空的情况）", () => {
  const p = useConfigFile("ha3.json");
  writeFileSync(
    p,
    JSON.stringify({
      url: "http://192.168.1.10:8123",
      auth: "oauth",
      token: "",
      refresh_token: "RT-X",
      expires_at: Date.now() - 1000,
      client_id: "cid",
      redirect_uri: "nextbot://home-auth",
    }),
  );
  const r = resolveHomeAssistantConfig();
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.config.url, "http://192.168.1.10:8123");
  assert.equal(r.config.auth, "oauth");
  assert.equal(r.config.refresh_token, "RT-X");
  assert.equal(r.config.client_id, "cid");
  assert.equal(r.config.token, "");

  // 长期令牌老格式不受影响
  writeFileSync(p, JSON.stringify({ url: "http://192.168.1.10:8123", token: "LLT" }));
  const r2 = resolveHomeAssistantConfig();
  assert.equal(r2.ok, true);
  if (r2.ok) {
    assert.equal(r2.config.token, "LLT");
    assert.equal(r2.config.auth, undefined);
  }
});

test("client_id 落地页：前 10KB 内有 <link rel=\"redirect_uri\" href=\"nextbot://home-auth\">", () => {
  const html = renderHaOAuthClientPage();
  assert.ok(html.length < 10240);
  assert.ok(html.includes('<link rel="redirect_uri" href="nextbot://home-auth">'));
});

test("actor 配置隔离：路径不同、读写不串、文件无明文令牌且无临时文件残留", () => {
  const previous = process.env.NEXTBOT_HOME_ASSISTANT_CONFIG;
  delete process.env.NEXTBOT_HOME_ASSISTANT_CONFIG;
  delete process.env.NEXTBOT_HOME_ASSISTANT_CONFIG_FILE;
  const actorA = `test-a-${Date.now()}`;
  const actorB = `test-b-${Date.now()}`;
  try {
    const pathA = homeConfigFilePath(actorA);
    const pathB = homeConfigFilePath(actorB);
    assert.notEqual(pathA, pathB);
    saveHaStoredConfig({ url: "http://192.168.1.10:8123", token: "TOKEN-A", auth: "long_lived", actor_id: actorA });
    saveHaStoredConfig({ url: "http://192.168.1.20:8123", token: "TOKEN-B", auth: "long_lived", actor_id: actorB });
    assert.equal(readHaStoredConfig(actorA)?.token, "TOKEN-A");
    assert.equal(readHaStoredConfig(actorB)?.token, "TOKEN-B");
    assert.equal(readHaStoredConfig(actorA)?.url, "http://192.168.1.10:8123");
    assert.ok(!readFileSync(pathA, "utf8").includes("TOKEN-A"));
    assert.ok(!readFileSync(pathB, "utf8").includes("TOKEN-B"));
    assert.equal(readdirSync(dirname(pathA)).filter((x) => x.endsWith(".tmp")).length, 0);
  } finally {
    deleteHaStoredConfig(actorA);
    deleteHaStoredConfig(actorB);
    if (previous === undefined) delete process.env.NEXTBOT_HOME_ASSISTANT_CONFIG;
    else process.env.NEXTBOT_HOME_ASSISTANT_CONFIG = previous;
  }
});

test("state：peek 不消费，网络失败后可重试；成功消费后重放被拒绝", () => {
  useConfigFile("ha-state-retry.json");
  const started = createHaOAuthStart({ haUrl: "http://127.0.0.1:8123", actorId: "inst_retry", clientId: "cid" });
  assert.ok(peekHaOAuthPending(started.state, "inst_retry"));
  assert.ok(peekHaOAuthPending(started.state, "inst_retry"), "peek 不得消费 state");
  assert.ok(consumeHaOAuthPending(started.state, "inst_retry"));
  assert.equal(peekHaOAuthPending(started.state, "inst_retry"), null);
});

test("refresh singleflight：同一配置并发刷新只发一次请求", async () => {
  useConfigFile("ha-singleflight.json");
  let calls = 0;
  const slowFetch = (async () => {
    calls += 1;
    await new Promise((resolve) => setTimeout(resolve, 30));
    return new Response(JSON.stringify({ access_token: "AT-SHARED", expires_in: 1800 }), { status: 200 });
  }) as typeof fetch;
  const cfg: HaStoredConfig = {
    url: "http://127.0.0.1:8123",
    auth: "oauth",
    token: "OLD",
    refresh_token: "RT-SHARED",
    expires_at: Date.now() - 1000,
    client_id: "cid",
  };
  const results = await Promise.all(Array.from({ length: 8 }, () => refreshHaOAuthConfig(cfg, slowFetch)));
  assert.equal(calls, 1);
  assert.ok(results.every((r) => r.ok && r.config.token === "AT-SHARED"));
});

test("生产环境缺少显式密钥时拒绝写入家居令牌", () => {
  useConfigFile("ha-production-secret.json");
  const keys = ["NODE_ENV", "NEXTBOT_HOME_DATA_SECRET", "BROWSER_SESSION_SECRET", "SESSION_SECRET"] as const;
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    process.env.NODE_ENV = "production";
    delete process.env.NEXTBOT_HOME_DATA_SECRET;
    delete process.env.BROWSER_SESSION_SECRET;
    delete process.env.SESSION_SECRET;
    assert.throws(
      () => saveHaStoredConfig({ url: "http://127.0.0.1:8123", token: "SECRET", auth: "long_lived" }),
      /NEXTBOT_HOME_DATA_SECRET/,
    );
  } finally {
    for (const key of keys) {
      const value = previous[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});