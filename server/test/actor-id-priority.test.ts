/**
 * resolveActorId 优先级回归（2026-12-31 旁聊事故）：
 *   旁聊与主会话是同一个账号；旁聊的 sessionId 是线程键 `side:<账号>:<id>`，
 *   不是身份。工具上下文里的连接权威 actorId 必须优先于 userId / sessionId。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { ANONYMOUS_ACTOR_ID, resolveActorId } from "../src/agent/actor-id.js";

const ACCOUNT = "someone@example.com";
const SIDE = `side:${ACCOUNT}:b6e5416d2e44`;

test("resolveActorId：actorId（连接权威身份）永远优先于旁聊线程键", () => {
  // 旁聊里客户端可能把线程键填进 userId / sessionId
  assert.equal(resolveActorId({ actorId: ACCOUNT, userId: SIDE, sessionId: SIDE }), ACCOUNT);
  // 子 Agent 委派上下文：只有 actorId + sessionId，没有 userId
  assert.equal(resolveActorId({ actorId: ACCOUNT, sessionId: SIDE }), ACCOUNT);
  // 主会话本来就一致
  assert.equal(resolveActorId({ actorId: ACCOUNT, userId: ACCOUNT, sessionId: ACCOUNT }), ACCOUNT);
});

test("resolveActorId：没有 actorId 时退回 userId，再退回 sessionId，再退回 anonymous", () => {
  assert.equal(resolveActorId({ userId: ACCOUNT, sessionId: SIDE }), ACCOUNT);
  assert.equal(resolveActorId({ sessionId: ACCOUNT }), ACCOUNT);
  assert.equal(resolveActorId({}), ANONYMOUS_ACTOR_ID);
  assert.equal(resolveActorId({ actorId: "  ", userId: "  ", sessionId: "  " }), ANONYMOUS_ACTOR_ID);
});
