// 安全面 HTTP 路由（2026-12-11）：让用户看见并控制 Agent 的出口权限与凭证。
//
// 只暴露「授权 / 审计 / 凭证元数据」，**任何端点都不返回明文凭证**。
// 出口策略在工具执行边界同步生效（见 tools/tool-registry.ts）。

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

import { requireActor } from "../../http/request-actor.js";
import type { EgressPolicyService, CapabilityScope } from "../../security/egress-policy.js";
import type { CredentialBroker } from "../../security/credential-broker.js";

export type SecurityRouteDeps = {
  egressPolicy: EgressPolicyService;
  credentialBroker: CredentialBroker | null;
};

const SCOPES = new Set<CapabilityScope>(["once", "session", "timed", "permanent"]);

/**
 * 安全域（能力授权 / 凭证托管）的身份入口。
 *
 * 身份（2026-12-12）：原来是 `body.actorId ?? query.actorId`——裸传别人邮箱就能
 * 读别人的授权、给别人的账号签发工具能力、读/写/删别人的托管凭证。
 * 这是本服务权限最高的一个域，现在只认请求凭据的裁决结果，且要求**账号级**
 * 身份（凭证与授权都挂在账号上，未登录设备不该有）。
 */
function requireSecurityActor(request: FastifyRequest, reply: FastifyReply): string | null {
  return requireActor(request, reply, { mode: "account" });
}

export function registerSecurityRoutes(app: FastifyInstance, deps: SecurityRouteDeps): void {
  app.get("/api/security/status", async () => ({
    ok: true,
    mode: deps.egressPolicy.getMode(),
    credentialsAvailable: deps.credentialBroker !== null,
  }));

  app.get<{ Querystring: { actorId?: string } }>("/api/security/capabilities", async (request, reply) => {
    const actorId = requireSecurityActor(request, reply);
    if (!actorId) return;
    return { ok: true, grants: deps.egressPolicy.list(actorId) };
  });

  app.post<{
    Body: {
      actorId?: string;
      tool?: string;
      action?: string;
      scope?: string;
      ttlMs?: number;
      uses?: number;
      sessionId?: string;
      reason?: string;
    };
  }>("/api/security/capabilities", async (request, reply) => {
    const body = request.body ?? {};
    const actorId = requireSecurityActor(request, reply);
    if (!actorId) return;
    const tool = String(body.tool ?? "").trim();
    if (!tool) return reply.code(400).send({ ok: false, error: "tool required" });
    const scopeRaw = String(body.scope ?? "once").trim() as CapabilityScope;
    const scope = SCOPES.has(scopeRaw) ? scopeRaw : "once";
    const grant = deps.egressPolicy.grant({
      actorId,
      tool,
      action: body.action,
      scope,
      ...(Number(body.ttlMs) > 0 ? { ttlMs: Number(body.ttlMs) } : {}),
      ...(Number(body.uses) > 0 ? { uses: Number(body.uses) } : {}),
      ...(body.sessionId ? { sessionId: String(body.sessionId) } : {}),
      ...(body.reason ? { reason: String(body.reason) } : {}),
    });
    return { ok: true, grant };
  });

  app.delete<{ Params: { grantId: string }; Querystring: { actorId?: string } }>(
    "/api/security/capabilities/:grantId",
    async (request) => ({
      ok: deps.egressPolicy.revoke(request.params.grantId),
    }),
  );

  app.get<{ Querystring: { actorId?: string; limit?: string } }>("/api/security/audit", async (request, reply) => {
    const actorId = requireSecurityActor(request, reply);
    if (!actorId) return;
    const limit = Math.max(1, Math.min(200, Number(request.query.limit) || 50));
    const rows = deps.egressPolicy.recentAudit(limit * 3);
    return {
      ok: true,
      // 只回本人的审计行（此前不传 actorId 会回整台机器的全部审计）
      audit: rows.filter((r) => String(r.actorId ?? "") === actorId).slice(0, limit),
    };
  });

  app.get<{ Querystring: { actorId?: string } }>("/api/security/credentials", async (request, reply) => {
    const actorId = requireSecurityActor(request, reply);
    if (!actorId) return;
    if (!deps.credentialBroker) return { ok: true, credentials: [], available: false };
    return {
      ok: true,
      available: true,
      credentials: deps.credentialBroker.list(actorId),
    };
  });

  app.put<{
    Body: { actorId?: string; connector?: string; name?: string; value?: string };
  }>("/api/security/credentials", async (request, reply) => {
    if (!deps.credentialBroker) return reply.code(503).send({ ok: false, error: "credential_broker_unavailable" });
    const body = request.body ?? {};
    const actorId = requireSecurityActor(request, reply);
    if (!actorId) return;
    const connector = String(body.connector ?? "").trim();
    const name = String(body.name ?? "").trim();
    const value = String(body.value ?? "");
    if (!connector || !name || !value) {
      return reply.code(400).send({ ok: false, error: "connector/name/value required" });
    }
    const meta = deps.credentialBroker.put(actorId, connector, name, value);
    // 只回元数据，绝不回明文
    return { ok: true, credential: meta };
  });

  app.delete<{
    Querystring: { actorId?: string; connector?: string; name?: string };
  }>("/api/security/credentials", async (request, reply) => {
    if (!deps.credentialBroker) return reply.code(503).send({ ok: false, error: "credential_broker_unavailable" });
    const actorId = requireSecurityActor(request, reply);
    if (!actorId) return;
    const connector = String(request.query.connector ?? "").trim();
    const name = String(request.query.name ?? "").trim();
    if (!connector || !name) {
      return reply.code(400).send({ ok: false, error: "connector/name required" });
    }
    return { ok: deps.credentialBroker.delete(actorId, connector, name) };
  });
}
