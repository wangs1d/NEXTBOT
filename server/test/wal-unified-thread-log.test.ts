/**
 * 统一消息日志（2026-12-14，对齐主流 IM）：所有线程（主会话 / 旁聊 / 笔记）
 * 共用同一份 per-actor WAL —— 入口即写一行（含照片 URL 与序号），收尾只回填，
 * 历史按线程键隔离回放，任何写入了的轮次都能拉出。
 *
 * 覆盖：
 * - 入口行 + 收尾回填 = 同一行（不重复追加、序号不变、正文补齐）；
 * - 主会话读取排除旁聊 / 笔记 / 隐身线程的行；
 * - 旁聊 / 笔记按线程键精确读取（笔记兼容升级前的 context=notes 旧行）；
 * - 入口行即使收尾没来得及回填（进程被杀 / 断流），用户消息与照片 URL 仍在；
 * - 回填推进 updatedSeq：游标已经越过入口行的客户端也能重新拉到补全的回复；
 * - 升级前「入口行 + 定稿行」的双行旧数据合并不吞回复。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const dataDir = mkdtempSync(join(tmpdir(), "nextbot-wal-unified-"));
process.env.NEXTBOT_DATA_DIR = dataDir;
process.env.AGENT_TURN_WAL_ENABLED = "1";
process.env.AGENT_TURN_WAL_DIR = "turn-wal";

const { getTurnWalService, walActorDirOf } = await import("../src/services/turn-wal-service.js");
const { readActorTranscriptFromWal } = await import("../src/services/wal-transcript.js");
const { resolveDataPath } = await import("../src/config/data-dir.js");
const { getShortTermMemoryConfig, getCalendarDay } = await import("../src/services/short-term-memory-config.js");
const { selectHistoryGroups, registerChatDataRoutes } = await import("../src/routes/http/chat-data.js");
const { installTestIdentity } = await import("./support/test-identity.js");
const { default: Fastify } = await import("fastify");

const ACTOR = "unified@example.com";
const walDir = () => resolveDataPath(getShortTermMemoryConfig().walDir);
const ISO = (offsetMs = 0) => new Date(Date.now() - 60_000 + offsetMs).toISOString();

test("入口即写 + 收尾只回填：同一行、序号不变、正文补齐", async () => {
  const wal = getTurnWalService();
  await wal.append({
    ts: ISO(0),
    actorId: ACTOR,
    threadId: ACTOR,
    userText: "这张照片里是什么",
    assistantText: "",
    messageId: "msg-photo-1",
    userImageUrls: ["/agent/images/unified/photo-1.png"],
    context: "main",
  });
  const before = await readActorTranscriptFromWal(walDir(), ACTOR);
  assert.equal(before.length, 1);
  assert.deepEqual(before[0]!.userImageUrls, ["/agent/images/unified/photo-1.png"]);
  assert.equal(before[0]!.assistantText, "", "收尾前正文为空但用户消息与照片已在");
  const seqBefore = before[0]!.seq;

  await wal.appendOrUpdateAssistant({
    ts: ISO(1_000),
    actorId: ACTOR,
    threadId: ACTOR,
    userText: "这张照片里是什么",
    assistantText: "是一只橘猫。",
    messageId: "msg-photo-1",
    context: "main",
  });
  const after = await readActorTranscriptFromWal(walDir(), ACTOR);
  assert.equal(after.length, 1, "收尾不追加第二行（重复行会被去重吞掉正文）");
  assert.equal(after[0]!.assistantText, "是一只橘猫。");
  assert.equal(after[0]!.seq, seqBefore, "回填不改变到达序号");
  assert.deepEqual(after[0]!.userImageUrls, ["/agent/images/unified/photo-1.png"], "回填不丢照片");
});

test("线程隔离：主会话不含旁聊/笔记/隐身行，旁聊与笔记各自精确读取", async () => {
  const wal = getTurnWalService();
  const sideKey = `side:${ACTOR}:s1`;
  const notesKey = `notes:${ACTOR}`;
  await wal.append({
    ts: ISO(2_000),
    actorId: ACTOR,
    threadId: sideKey,
    userText: "旁聊里问一句",
    assistantText: "旁聊回答",
    messageId: "msg-side-1",
    context: "main",
  });
  await wal.append({
    ts: ISO(3_000),
    actorId: ACTOR,
    threadId: notesKey,
    userText: "笔记里记一句",
    assistantText: "笔记回答",
    messageId: "msg-notes-1",
    context: "notes",
  });
  await wal.append({
    ts: ISO(4_000),
    actorId: ACTOR,
    threadId: `incognito:${ACTOR}:x`,
    userText: "隐身会话",
    assistantText: "隐身回答",
    messageId: "msg-incognito-1",
    context: "main",
  });

  const main = await readActorTranscriptFromWal(walDir(), ACTOR);
  const mainTexts = main.map((t) => t.userText);
  assert.ok(mainTexts.includes("这张照片里是什么"), "主会话轮在");
  assert.ok(!mainTexts.includes("旁聊里问一句"), "主会话不含旁聊轮");
  assert.ok(!mainTexts.includes("笔记里记一句"), "主会话不含笔记轮");
  assert.ok(!mainTexts.includes("隐身会话"), "主会话不含隐身轮");

  const side = await readActorTranscriptFromWal(walDir(), ACTOR, undefined, sideKey);
  assert.deepEqual(side.map((t) => t.userText), ["旁聊里问一句"]);

  const notes = await readActorTranscriptFromWal(walDir(), ACTOR, undefined, notesKey);
  assert.deepEqual(notes.map((t) => t.userText), ["笔记里记一句"]);

  // 序号在账号内全局严格递增（线程间共享计数器，到达顺序可信）
  const seqs = [...main, ...side, ...notes].map((t) => t.seq ?? 0).filter((n) => n > 0);
  assert.equal(new Set(seqs).size, seqs.length, "不同线程的序号互不重复");
});

test("笔记线程兼容升级前的旧行（无 threadId、context=notes）", async () => {
  const wal = getTurnWalService();
  // 模拟升级前落盘的老笔记行：没有 threadId 字段
  const legacyTs = ISO(5_000);
  await wal.append({
    ts: legacyTs,
    actorId: ACTOR,
    userText: "旧笔记内容",
    assistantText: "旧笔记回答",
    messageId: "msg-legacy-notes",
    context: "notes",
  });
  const notesKey = `notes:${ACTOR}`;
  const notes = await readActorTranscriptFromWal(walDir(), ACTOR, undefined, notesKey);
  assert.ok(notes.some((t) => t.userText === "旧笔记内容"), "旧笔记行按线程回放");
  const main = await readActorTranscriptFromWal(walDir(), ACTOR);
  assert.ok(!main.some((t) => t.userText === "旧笔记内容"), "旧笔记行不进主会话");
});

test("回填推进 updatedSeq：游标已越过入口行，补全的回复仍能重拉下来", async () => {
  const actor = "unified-updated@example.com";
  const wal = getTurnWalService();
  await wal.append({
    ts: ISO(6_000),
    actorId: actor,
    threadId: actor,
    userText: "在吗",
    assistantText: "",
    messageId: "msg-upd-1",
    context: "main",
  });
  const ingressOnly = await readActorTranscriptFromWal(walDir(), actor);
  assert.equal(ingressOnly.length, 1);
  const arrivalSeq = ingressOnly[0]!.seq!;
  assert.ok(arrivalSeq > 0);
  // 客户端此刻已用 arrivalSeq 作游标拉过一次（只拿到入口行）
  const syncSeqOf = (t: { seq?: number; updatedSeq?: number }) =>
    Math.max(t.seq ?? 0, t.updatedSeq ?? 0);
  const groupsOf = (turns: typeof ingressOnly) =>
    turns
      .map((t) => ({ seq: syncSeqOf(t) || null, items: [t] }))
      .sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
  const pulledBefore = selectHistoryGroups(groupsOf(ingressOnly), {
    afterSeq: arrivalSeq,
    sinceMs: null,
    limit: 200,
  });
  assert.equal(pulledBefore.selected.length, 0, "入口行已同步，游标推过去");

  await wal.appendOrUpdateAssistant({
    ts: ISO(7_000),
    actorId: actor,
    threadId: actor,
    userText: "在吗",
    assistantText: "在的，你说。",
    messageId: "msg-upd-1",
    context: "main",
  });
  const finalized = await readActorTranscriptFromWal(walDir(), actor);
  assert.equal(finalized.length, 1);
  assert.equal(finalized[0]!.assistantText, "在的，你说。");
  assert.equal(finalized[0]!.seq, arrivalSeq, "到达序号不因回填改变");
  assert.ok(
    (finalized[0]!.updatedSeq ?? 0) > arrivalSeq,
    "回填写入更大的版本序号",
  );
  const pulledAfter = selectHistoryGroups(groupsOf(finalized), {
    afterSeq: arrivalSeq,
    sinceMs: null,
    limit: 200,
  });
  assert.equal(pulledAfter.selected.length, 1, "游标未动也能重拉到补全的回复");
  const pulledAgain = selectHistoryGroups(groupsOf(finalized), {
    afterSeq: finalized[0]!.updatedSeq!,
    sinceMs: null,
    limit: 200,
  });
  assert.equal(pulledAgain.selected.length, 0, "按版本序号推进后不再重复下发");
});

test("历史接口真实链路：游标越过入口行后，收尾回填的回复仍会增量下发", async () => {
  const actor = "unified-route@example.com";
  const app = Fastify({ logger: false });
  registerChatDataRoutes(app, { agentMemorySyncService: {} as never });
  installTestIdentity(app, actor, "token");
  const wal = getTurnWalService();
  try {
    await wal.append({
      ts: ISO(9_000),
      actorId: actor,
      threadId: actor,
      userText: "在吗",
      assistantText: "",
      messageId: "msg-route-1",
      context: "main",
    });
    const pull = async (afterSeq?: number) => {
      const suffix = afterSeq == null ? "" : `&afterSeq=${afterSeq}`;
      const res = await app.inject({
        method: "GET",
        url: `/api/chat-data/history?full=1&limit=200${suffix}`,
      });
      assert.equal(res.statusCode, 200, res.body);
      return JSON.parse(res.body) as {
        source?: string;
        messages: Array<{ role: string; text: string; messageId?: string }>;
        nextAfterSeq: number | null;
        hasMore: boolean;
      };
    };
    const first = await pull();
    assert.equal(first.source, "wal");
    assert.ok(first.messages.some((m) => m.text === "在吗"));
    assert.ok(!first.messages.some((m) => m.role === "assistant"));
    const cursor = first.nextAfterSeq!;
    assert.ok(cursor > 0);
    const idle = await pull(cursor);
    assert.equal(idle.messages.length, 0, "入口行已同步，游标推过");

    // Agent 回复在游标推进后才定稿（真机上很常见：断流/后台/杀进程）
    await wal.appendOrUpdateAssistant({
      ts: ISO(10_000),
      actorId: actor,
      threadId: actor,
      userText: "在吗",
      assistantText: "在的，你说。",
      messageId: "msg-route-1",
      context: "main",
    });
    const resumed = await pull(cursor);
    assert.deepEqual(
      resumed.messages.filter((m) => m.role === "assistant").map((m) => m.text),
      ["在的，你说。"],
      "游标不动也能重新拉到补全的回复",
    );
    assert.equal(
      resumed.messages.find((m) => m.role === "assistant")?.messageId,
      "assistant-msg-route-1",
      "助手回复下发与直播流同口径的稳定 id（客户端按 id 去重/升级）",
    );
    assert.ok((resumed.nextAfterSeq ?? 0) > cursor);
    const settled = await pull(resumed.nextAfterSeq!);
    assert.equal(settled.messages.length, 0, "按新版本号推进后不再重复下发");
  } finally {
    await app.close();
  }
});

test("旧版双行（入口行 + 定稿行）合并：到达序号取先到，正文取定稿行", async () => {
  const actor = "unified-dup@example.com";
  const dir = join(walActorDirOf(walDir(), actor));
  await mkdir(dir, { recursive: true });
  const day = `${getCalendarDay(new Date())}.jsonl`;
  const ts = ISO(8_000);
  const first = JSON.stringify({
    ts,
    actorId: actor,
    threadId: actor,
    userText: "这轮的回复呢",
    assistantText: "",
    messageId: "msg-dup-1",
    seq: 990_001,
  });
  const second = JSON.stringify({
    ts,
    actorId: actor,
    threadId: actor,
    userText: "这轮的回复呢",
    assistantText: "在的，刚才被吞了。",
    messageId: "msg-dup-1",
    seq: 990_002,
  });
  await writeFile(join(dir, day), `${first}\n${second}\n`, "utf8");
  const turns = await readActorTranscriptFromWal(walDir(), actor);
  assert.equal(turns.length, 1, "同 messageId 双行合并为一轮");
  assert.equal(turns[0]!.seq, 990_001, "到达序号保留先到行");
  assert.equal(turns[0]!.assistantText, "在的，刚才被吞了。", "正文取定稿行");
});

test.after(() => {
  rmSync(dataDir, { recursive: true, force: true });
});
