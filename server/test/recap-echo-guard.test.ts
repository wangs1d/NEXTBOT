import test from "node:test";
import assert from "node:assert/strict";

import {
  ChatThreadStore,
  buildTimestampFreeLlmView,
} from "../src/external-model/chat-thread-store.js";

/**
 * 存量摘要残留净化契约（增量摘要机制 2026-12-30 下线）。
 *
 * 历史线程里可能遗留 [session-recap] 摘要消息与「本块为历史摘要」回显消息：
 * 它们是 2026-10-12 摘要直出事故的产物，模型看到后会复读、手机端会显示成聊天气泡。
 * 机制已下线、不再产生新残留；本组用例锁住三条存量净化路径：
 * LLM 视图过滤、afterTurnCompleted 收口剔除、恢复路径自愈。
 */

const ECHO_UNTAGGED =
  "Earlier conversation recap:\n" +
  "（本块为历史摘要：行首是该事件发生的绝对时刻，紧随的括号是它距现在的时长；" +
  "叙述时必须按括号判断「多久前」——距今超过 1 小时不得说「刚才/刚刚/现在」。）\n" +
  "- [2026/10/12 周一 18:37] agent 交付贵阳两天行程初稿";

const REAL_RECAP =
  "[session-recap]\n" +
  "Earlier conversation recap:\n" +
  "- [2026/10/12 周一 18:37] agent 交付贵阳两天行程初稿";

test("buildTimestampFreeLlmView：遗留 recap 与回显消息不进模型视图，正常回复保留", () => {
  const view = buildTimestampFreeLlmView([
    { role: "system", content: "主提示" },
    { role: "assistant", content: REAL_RECAP },
    { role: "user", content: "？" },
    { role: "assistant", content: ECHO_UNTAGGED },
    { role: "assistant", content: "正常回复" },
  ]);
  const serialized = JSON.stringify(view);
  assert.equal(serialized.includes("[session-recap]"), false, "遗留 recap 不进视图");
  assert.equal(serialized.includes("本块为历史摘要"), false, "回显残体不进视图");
  assert.ok(serialized.includes("正常回复"), "正常回复不受影响");
});

test("afterTurnCompleted：剔除遗留 recap/回显消息", () => {
  const store = new ChatThreadStore(null);
  const sid = "echo-afterturn-test";
  const msgs = store.thread(sid, "sys");
  msgs.push({ role: "assistant", content: REAL_RECAP });
  msgs.push({ role: "user", content: "？" });
  msgs.push({ role: "assistant", content: ECHO_UNTAGGED });
  msgs.push({ role: "assistant", content: "正常回复" });
  store.afterTurnCompleted(sid, msgs);
  const serialized = JSON.stringify(store.thread(sid, "sys"));
  assert.equal(serialized.includes("[session-recap]"), false, "遗留 recap 被剔除");
  assert.equal(serialized.includes("本块为历史摘要"), false, "回显正文被剔除");
  assert.ok(serialized.includes("正常回复"), "正常回复保留");
});

test("恢复路径存量自愈：落库已污染的线程在 restore 时剔除残留", () => {
  const persisted = [
    { role: "user", content: "？" },
    { role: "assistant", content: ECHO_UNTAGGED },
    { role: "assistant", content: REAL_RECAP },
    { role: "user", content: "还在吗" },
  ];
  const fake = {
    loadRestoredMessages: (id: string) =>
      id === "restore-echo-test" ? persisted : null,
    hasPersistedMessages: () => true,
    scheduleSave: () => {},
  };
  const store = new ChatThreadStore(
    fake as unknown as ConstructorParameters<typeof ChatThreadStore>[0],
  );
  const t = store.peekThread("restore-echo-test");
  assert.ok(t, "线程应能从持久层恢复");
  assert.equal(
    t.some((m) => m.role === "assistant" && String(m.content).includes("本块为历史摘要")),
    false,
    "存量回显消息在恢复时被剔除",
  );
  assert.equal(
    t.some((m) => String(m.content).includes("[session-recap]")),
    false,
    "存量摘要消息在恢复时被剔除",
  );
  assert.ok(
    t.some((m) => m.role === "user" && m.content === "还在吗"),
    "其余消息原样保留",
  );
});
