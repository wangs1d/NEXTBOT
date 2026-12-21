/**
 * 旁聊复用（2026-11-24）：侧边栏「新建旁聊」在已有零内容旁聊时不再重复新建，
 * 再次点击路由回之前那条没用过的会话。
 *
 * 覆盖：
 *  1. 新建后零内容，再次 POST 复用同一条（reused:true），注册表仍只有一条；
 *  2. 旁聊已有消息（视为已使用）后 POST，正常开出新会话；
 *  3. 显式传 title = 明确要新开，即使存在零内容旁聊也不复用。
 *
 * 注册表与线程落盘都钉到临时目录，绝不碰真实数据根。
 *
 * 身份（2026-12-12）：路由不再读 body 里的 actorId，改为从请求裁决结果取名；
 * 这里用 `installTestIdentity` 显式声明「本请求身份 = ACTOR」。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import test from "node:test";
import assert from "node:assert/strict";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "side-chat-reuse-test-"));
process.env.NEXTBOT_DATA_DIR = tmpDir;
process.env.SIDE_CHAT_DIR = path.join(tmpDir, "side-chats");
process.env.AGENT_CHAT_THREAD_PERSIST_FILE = path.join(tmpDir, "chat-threads.json");
process.env.AGENT_CHAT_THREAD_PERSIST_NOTES_FILE = path.join(tmpDir, "chat-threads-notes.json");

const { registerSideChatRoutes } = await import("../src/routes/http/side-chats.js");
const { getChatThreadStore } = await import("../src/external-model/chat-thread-store.js");
const { sideChatSessionId } = await import("../src/agent/master-chat-session.js");
const { getSideChatRegistry } = await import("../src/services/side-chat-registry.js");
const { getTurnWalService } = await import("../src/services/turn-wal-service.js");
const { installTestIdentity } = await import("./support/test-identity.js");
const { default: Fastify } = await import("fastify");

const ACTOR = "reuse-actor-1";

const app = Fastify({ logger: false });
registerSideChatRoutes(app);
installTestIdentity(app, ACTOR);

interface CreatedChat {
  reused?: boolean;
  chat: { id: string; sessionId: string; title: string };
}

async function postCreate(title?: string): Promise<CreatedChat> {
  const res = await app.inject({
    method: "POST",
    url: "/api/side-chats",
    payload: { ...(title ? { title } : {}) },
  });
  assert.equal(res.statusCode, 200);
  return JSON.parse(res.body) as CreatedChat;
}

async function registryCount(): Promise<number> {
  return (await getSideChatRegistry().list(ACTOR)).length;
}

test("零内容旁聊复用：再次新建路由回同一条，不重复创建", async () => {
  const first = await postCreate();
  assert.notEqual(first.reused, true);

  const second = await postCreate();
  assert.equal(second.reused, true);
  assert.equal(second.chat.id, first.chat.id);
  assert.equal(second.chat.sessionId, sideChatSessionId(ACTOR, first.chat.id));
  assert.equal(await registryCount(), 1);
});

let emptyChatId = "";

test("旁聊已有消息（已使用）后新建：正常开出新会话", async () => {
  const entries = await getSideChatRegistry().list(ACTOR);
  const store = getChatThreadStore();
  for (const entry of entries) {
    store.appendTurn(sideChatSessionId(ACTOR, entry.id), "sys", { text: "你好" }, "回复");
  }

  const created = await postCreate();
  assert.notEqual(created.reused, true);
  assert.notEqual(created.chat.id, entries[0]?.id);
  emptyChatId = created.chat.id;
  assert.equal(await registryCount(), entries.length + 1);
});

test("零内容旁聊复用：显式传 title 新建不复用", async () => {
  const before = await registryCount();

  const created = await postCreate("开会备忘");
  assert.notEqual(created.reused, true);
  assert.equal(created.chat.title, "开会备忘");
  assert.equal(await registryCount(), before + 1);
  // 这条也聊过（避免后面用例里它作为唯一空旁聊被复用）
  getChatThreadStore().appendTurn(
    sideChatSessionId(ACTOR, created.chat.id),
    "sys",
    { text: "记一下" },
    "好的",
  );
});

test("线程为空但 WAL 有纯语音轮次：视为有内容，不复用旧旁聊", async () => {
  assert.ok(emptyChatId, "前置用例应已创建一条空旁聊");
  const sessionId = sideChatSessionId(ACTOR, emptyChatId);
  await getTurnWalService().append({
    ts: new Date().toISOString(),
    actorId: ACTOR,
    threadId: sessionId,
    userText: "用语音把这段话读给我听",
    assistantText: "",
    messageId: "msg-voice-only-wal",
    voiceMessage: {
      messageId: "voice-1",
      mediaUrl: "/agent/voice/messages/test.wav",
      durationMs: 1200,
    },
  });

  // 列表里这条旁聊不再是 0 条 / 空预览
  const listRes = await app.inject({
    method: "GET",
    url: "/api/side-chats",
  });
  assert.equal(listRes.statusCode, 200);
  const listBody = JSON.parse(listRes.body) as {
    chats: Array<{ id: string; messageCount: number; preview: string }>;
  };
  const listed = listBody.chats.find((c) => c.id === emptyChatId);
  assert.ok(listed);
  assert.ok((listed?.messageCount ?? 0) > 0);
  assert.ok((listed?.preview ?? "").length > 0);

  // 再点新建：不能再复用到这条有语音内容的旁聊
  const created = await postCreate();
  assert.notEqual(created.reused, true);
  assert.notEqual(created.chat.id, emptyChatId);
  emptyChatId = created.chat.id;
});

test("appendTurn 空正文仍保留 user 轮：旁聊不再被判为空会话", async () => {
  assert.ok(emptyChatId, "前置用例应已创建一条空旁聊");
  const sessionId = sideChatSessionId(ACTOR, emptyChatId);
  const store = getChatThreadStore();
  store.appendTurn(sessionId, "sys", { text: "用语音读一下" }, "");

  const msgs = store.peekThread(sessionId) ?? [];
  const userMsgs = msgs.filter((m) => m.role === "user");
  const assistantMsgs = msgs.filter((m) => m.role === "assistant");
  assert.equal(userMsgs.length, 1);
  assert.equal(assistantMsgs.length, 0);

  const created = await postCreate();
  assert.notEqual(created.reused, true);
  assert.notEqual(created.chat.id, emptyChatId);
});
