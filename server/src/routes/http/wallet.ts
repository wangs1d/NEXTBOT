import type { FastifyInstance } from "fastify";

import type { HttpRouteDeps } from "./types.js";
import { requireActor } from "../../http/request-actor.js";

/**
 * 真实资金钱包子域（法币等；对接支付前仍为内存模拟）。
 * Agent World 内点数见 `/world/*` 的 `agentWorldCredits`，勿与本域混用。
 *
 * 账号隔离（2026-12-17）：账本以 sessionId 为键，此前直接取 body.sessionId，
 * 缺省还落 `"default-session"` 共享桶。现在账本一律挂在周界裁决出的本人身份上，
 * 载荷里的 sessionId 不再参与归属。
 */
export function registerWalletRoutes(app: FastifyInstance, deps: HttpRouteDeps): void {
  const { realFundsWallet } = deps;

  app.post("/wallet/bootstrap", async (request, reply) => {
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    const ledger = realFundsWallet.bootstrap(actorId);
    return { ok: true, ledgerKind: "real_funds", ledger };
  });
}
