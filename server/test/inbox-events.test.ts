/**
 * 站内信 WS 事件回归闸（2026-12-19）：事件驱动角标的数据面。
 *
 * - inbox.message 随事件携带服务端权威 unreadCount（客户端不再本地 +1 盲加）；
 * - markRead 后广播 inbox.read（ids + unreadCount），多端即时清角标；
 * - 同 messageId 幂等重推仍带当前未读数。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { InboxService } from "../src/services/inbox-service.js";
import type { WsConnectionRegistry } from "../src/services/ws-connection-registry.js";

const TMP = mkdtempSync(join(tmpdir(), "inbox-events-"));
after(() => {
  try {
    rmSync(TMP, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
});

type Pushed = { actorId: string; frame: { type: string; payload: Record<string, unknown> } };

function makeService(): { svc: InboxService; pushed: Pushed[] } {
  const pushed: Pushed[] = [];
  const wsRegistry = {
    trySend(actorId: string, data: string): boolean {
      pushed.push({ actorId, frame: JSON.parse(data) as Pushed["frame"] });
      return true;
    },
  } as unknown as WsConnectionRegistry;
  const svc = new InboxService({ rootDir: TMP, wsRegistry });
  return { svc, pushed };
}

test("inbox.message 携带服务端权威 unreadCount，递增准确", async () => {
  const { svc, pushed } = makeService();
  const actor = "unread-push@example.com";
  const a = await svc.send({ actorId: actor, title: "第一条", body: "a", messageId: "m1" });
  const b = await svc.send({ actorId: actor, title: "第二条", body: "b", messageId: "m2" });
  assert.equal(a.deliveredLive, true);
  assert.equal(pushed.length, 2);
  assert.equal(pushed[0].frame.type, "inbox.message");
  assert.equal(pushed[0].frame.payload.unreadCount, 1);
  assert.equal(pushed[1].frame.payload.unreadCount, 2);
  assert.equal(pushed[1].frame.payload.messageId, b.message.messageId);

  // 同 messageId 幂等重推：不新增消息，未读数不变
  const again = await svc.send({ actorId: actor, title: "第一条", body: "a", messageId: "m1" });
  assert.equal(again.message.messageId, a.message.messageId);
  assert.equal(pushed.length, 3);
  assert.equal(pushed[2].frame.payload.unreadCount, 2);
});

test("markRead 广播 inbox.read：带已读 ids 与剩余未读数；全读后为 0", async () => {
  const { svc, pushed } = makeService();
  const actor = "mark-read@example.com";
  await svc.send({ actorId: actor, title: "一", body: "1", messageId: "r1" });
  await svc.send({ actorId: actor, title: "二", body: "2", messageId: "r2" });
  pushed.length = 0;

  const marked = await svc.markRead(actor, ["r1"]);
  assert.equal(marked, 1);
  assert.equal(pushed.length, 1);
  assert.equal(pushed[0].frame.type, "inbox.read");
  assert.deepEqual(pushed[0].frame.payload.ids, ["r1"]);
  assert.equal(pushed[0].frame.payload.unreadCount, 1);

  // 全部置已读（ids 缺省）
  const rest = await svc.markRead(actor);
  assert.equal(rest, 1);
  assert.equal(pushed.length, 2);
  assert.equal(pushed[1].frame.type, "inbox.read");
  assert.deepEqual(pushed[1].frame.payload.ids, ["r2"]);
  assert.equal(pushed[1].frame.payload.unreadCount, 0);
});

test("无可标记消息时不广播 inbox.read", async () => {
  const { svc, pushed } = makeService();
  const actor = "noop-read@example.com";
  await svc.send({ actorId: actor, title: "一", body: "1", messageId: "n1" });
  await svc.markRead(actor, ["n1"]);
  pushed.length = 0;
  const again = await svc.markRead(actor, ["n1"]);
  assert.equal(again, 0);
  assert.equal(pushed.length, 0);
});
