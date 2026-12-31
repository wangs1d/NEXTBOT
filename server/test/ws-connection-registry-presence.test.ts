import assert from "node:assert/strict";
import { test } from "node:test";

import { WsConnectionRegistry } from "../src/services/ws-connection-registry.js";
import { PresenceService } from "../src/proactivity/presence-service.js";

function fakeSocket() {
  return { send(): void {}, readyState: 1 };
}

test("同一 socket 重复 session.init 不重复登记；断开后在线计数归零、回调触发离线", () => {
  const registry = new WsConnectionRegistry();
  const presence = new PresenceService();
  const changes: Array<[string, boolean]> = [];
  registry.onConnectionChange = (actorId, connected) => {
    changes.push([actorId, connected]);
    if (connected) presence.markConnected(actorId);
    else presence.markDisconnected(actorId);
  };

  const socket = fakeSocket();
  registry.register("actor-a", socket, { deviceClass: "mobile" });
  // BYOK 保存/身份重发：同连接再次 init
  registry.register("actor-a", socket, { deviceClass: "mobile" });
  registry.register("actor-a", socket, { deviceClass: "desktop" });

  assert.equal(presence.isOnline("actor-a"), true);
  assert.deepEqual(changes, [["actor-a", true]], "重复 init 不应触发第二次上线回调");
  assert.deepEqual(registry.getOnlineDeviceClasses("actor-a"), ["desktop"], "以最后一次 init 的设备类别为准");

  registry.unregister("actor-a", socket);
  assert.equal(registry.isOnline("actor-a"), false, "关闭唯一连接后必须离线");
  assert.equal(presence.isOnline("actor-a"), false, "onConnectionChange(false) 必须送达，presence 不能残留幽灵在线");
  assert.deepEqual(changes, [
    ["actor-a", true],
    ["actor-a", false],
  ]);
});

test("多端在线：一端断开仍在线，两端都断开才离线", () => {
  const registry = new WsConnectionRegistry();
  const presence = new PresenceService();
  registry.onConnectionChange = (actorId, connected) => {
    if (connected) presence.markConnected(actorId);
    else presence.markDisconnected(actorId);
  };

  const phone = fakeSocket();
  const desktop = fakeSocket();
  registry.register("actor-b", phone, { deviceClass: "mobile" });
  registry.register("actor-b", desktop, { deviceClass: "desktop" });
  registry.unregister("actor-b", phone);
  assert.equal(presence.isOnline("actor-b"), true, "桌面端仍在线");
  registry.unregister("actor-b", desktop);
  assert.equal(presence.isOnline("actor-b"), false, "两端都断开后才离线");
});