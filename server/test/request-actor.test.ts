/**
 * 「actorId 从身份解析，不信任请求参数」单元测试（2026-12-12）。
 *
 * 覆盖 `http/request-actor.ts` 的裁决矩阵：
 *  - 身份只来自周界 hook 的 `request.accessIdentity`，query/body 自报值一律不参与归属；
 *  - 自报账号（邮箱）即使没有 token 也永远不认——与鉴权开关无关；
 *  - 分级：account（仅 token）/ device（token 或 inst_ 设备）/ any；
 *  - 占位值与无凭据 compat id 默认拒绝（只有显式逃生开关才放行）；
 *  - 结构性会话键归属校验（side:<actor>:<id>）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { FastifyRequest } from "fastify";

import {
  ActorResolutionError,
  actorOf,
  isAccountRequest,
  isSafeActorId,
  requireActor,
  resolveRequestActor,
  sessionIdBelongsTo,
} from "../src/http/request-actor.js";

const OWNER = "me@example.com";
const VICTIM = "victim@other.com";

function req(opts: {
  query?: Record<string, unknown>;
  body?: unknown;
  identity?: { actorId: string; source: string; placeholder?: boolean };
}): FastifyRequest {
  return {
    query: opts.query ?? {},
    body: opts.body ?? null,
    ...(opts.identity
      ? {
          accessIdentity: {
            actorId: opts.identity.actorId,
            source: opts.identity.source,
            placeholder: opts.identity.placeholder ?? false,
          },
        }
      : {}),
  } as unknown as FastifyRequest;
}

test("token 身份：query 自报别人邮箱被忽略，归属恒为 token 主体", () => {
  const r = resolveRequestActor(
    req({
      query: { actorId: VICTIM, userId: VICTIM },
      identity: { actorId: OWNER, source: "token" },
    }),
  );
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.actorId, OWNER);
  assert.equal(r.source, "token");
  assert.equal(r.claimedActorId, VICTIM, "自报值只作审计留痕");
});

test("同一账号：自报值等于裁决结果时不产生 claimedActorId", () => {
  const r = resolveRequestActor(
    req({ query: { actorId: OWNER }, identity: { actorId: OWNER, source: "token" } }),
  );
  assert.equal(r.ok, true);
  if (!r.ok) return;
  assert.equal(r.claimedActorId, undefined);
});

test("没有周界裁决结果：即使传了 actorId 也拒绝（绝不回退去读 query）", () => {
  const r = resolveRequestActor(req({ query: { actorId: VICTIM } }));
  assert.equal(r.ok, false);
  if (r.ok) return;
  assert.equal(r.status, 401);
  assert.equal(r.code, "IDENTITY_REQUIRED");
  assert.equal(r.claimedActorId, VICTIM);
});

test("body 里的 actorId 同样不被当作身份", () => {
  const r = resolveRequestActor(req({ body: { actorId: VICTIM } }));
  assert.equal(r.ok, false, "无裁决结果 → 拒绝");
  const withIdentity = resolveRequestActor(
    req({ body: { actorId: VICTIM }, identity: { actorId: OWNER, source: "token" } }),
  );
  assert.equal(withIdentity.ok, true);
  if (!withIdentity.ok) return;
  assert.equal(withIdentity.actorId, OWNER);
});

test("设备匿名身份（inst_）在 device 档放行，在 account 档拒绝", () => {
  const device = { actorId: "inst_9f8e7d6c5b4a3210", source: "guest" as const };
  const asDevice = resolveRequestActor(req({ identity: device }), { mode: "device" });
  assert.equal(asDevice.ok, true);
  if (asDevice.ok) assert.equal(asDevice.actorId, device.actorId);

  const asAccount = resolveRequestActor(req({ identity: device }), { mode: "account" });
  assert.equal(asAccount.ok, false);
  if (!asAccount.ok) assert.equal(asAccount.code, "ACCOUNT_REQUIRED");

  assert.equal(isAccountRequest(req({ identity: device })), false);
  assert.equal(isAccountRequest(req({ identity: { actorId: OWNER, source: "token" } })), true);
});

test("占位身份（session-mvp-001 / default_user）默认拒绝，不挂到共享桶", () => {
  for (const placeholder of ["session-mvp-001", "default", "default_user", "anonymous"]) {
    const r = resolveRequestActor(
      req({ identity: { actorId: placeholder, source: "guest", placeholder: true } }),
    );
    assert.equal(r.ok, false, `${placeholder} 不该被当成身份`);
  }
});

test("无凭据 compat id（探针/联调）默认拒绝，显式逃生开关才放行", () => {
  const probe = req({ identity: { actorId: "probe-abc123", source: "compat" } });
  assert.equal(resolveRequestActor(probe).ok, false);
  assert.equal(
    resolveRequestActor(probe, { allowInsecureIdentity: true }).ok,
    true,
    "本地单用户部署的存量脚本靠开关兼容",
  );
  // 但 compat 档连逃生开关都不接受账号形态
  const forged = req({ identity: { actorId: VICTIM, source: "compat" } });
  assert.equal(resolveRequestActor(forged, { allowInsecureIdentity: true }).ok, false);
});

test("明文 anonymous 无凭据身份：默认拒绝", () => {
  const r = resolveRequestActor(req({ identity: { actorId: "anonymous", source: "anonymous" } }));
  assert.equal(r.ok, false);
});

test("非法身份（含空白/控制字符/路径分隔符）一律拒绝", () => {
  for (const bad of ["", "  ", "a b", "a/b", "a\\b", "a\nb"]) {
    assert.equal(isSafeActorId(bad), false, JSON.stringify(bad));
  }
  const r = resolveRequestActor(req({ identity: { actorId: "a/b", source: "token" } }));
  assert.equal(r.ok, false);
});

test("actorOf：身份不足抛 ActorResolutionError（全局错误处理器转 401/403）", () => {
  assert.throws(
    () => actorOf(req({ query: { actorId: VICTIM } })),
    (err: unknown) => {
      assert.ok(err instanceof ActorResolutionError);
      assert.equal((err as ActorResolutionError).status, 401);
      assert.equal((err as ActorResolutionError).code, "IDENTITY_REQUIRED");
      return true;
    },
  );
  assert.equal(actorOf(req({ identity: { actorId: OWNER, source: "token" } })), OWNER);
});

test("requireActor：不合格时写好响应并返回 null", () => {
  const sent: Array<{ code: number; payload: unknown }> = [];
  const reply = {
    code(c: number) {
      sent.push({ code: c, payload: null });
      return this;
    },
    send(p: unknown) {
      sent[sent.length - 1].payload = p;
      return this;
    },
  } as unknown as Parameters<typeof requireActor>[1];

  assert.equal(requireActor(req({ query: { actorId: VICTIM } }), reply), null);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].code, 401);
  assert.deepEqual(sent[0].payload, {
    ok: false,
    code: "IDENTITY_REQUIRED",
    error: "需要访问凭证：请登录后重试",
  });

  // 合格时不发响应，直接回 actorId
  const before = sent.length;
  const okReply = { code() { throw new Error("不该写响应"); }, send() { throw new Error("不该写响应"); } };
  assert.equal(
    requireActor(req({ identity: { actorId: OWNER, source: "token" } }), okReply as never),
    OWNER,
  );
  assert.equal(sent.length, before);
});

test("结构性会话键归属：side:<actor>:<id> 只能属于本人", () => {
  assert.equal(sessionIdBelongsTo("", OWNER), true, "没带会话键 = 主会话");
  assert.equal(sessionIdBelongsTo(OWNER, OWNER), true);
  assert.equal(sessionIdBelongsTo(`side:${OWNER}:abc`, OWNER), true);
  assert.equal(sessionIdBelongsTo(`side:${VICTIM}:abc`, OWNER), false, "别人的旁聊键不认");
  assert.equal(sessionIdBelongsTo(`notes:${VICTIM}`, OWNER), false);
  assert.equal(sessionIdBelongsTo(VICTIM, OWNER), false, "直接塞别人邮箱的会话键不认");
});

test("渠道隔离键 <actorId>@<channel> 归本人，别人的不认", () => {
  // 登录态 3 段：user@x.com@wechat
  assert.equal(sessionIdBelongsTo(`${OWNER}@wechat`, OWNER), true);
  assert.equal(sessionIdBelongsTo(`${VICTIM}@wechat`, OWNER), false);
  // 未登录 2 段：inst_xxx@wechat
  assert.equal(sessionIdBelongsTo("inst_9f8e7d6c5b4a@wechat", "inst_9f8e7d6c5b4a"), true);
  assert.equal(sessionIdBelongsTo("inst_other@wechat", "inst_9f8e7d6c5b4a"), false);
  // 旁聊键套渠道：side:<actor>:<id> 仍按 actor 段判
  assert.equal(sessionIdBelongsTo(`side:${OWNER}:abc`, OWNER), true);
});
