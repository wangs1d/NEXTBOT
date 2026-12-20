/**
 * 消息链路结构性契约（2026-12-19 重构，替代逐个补丁）：
 *
 * 契约一：写入 WAL 的任何内容都保留——正文、图片、卡片、语音条以及**以后新增、
 * 读取侧还不认识的任意载荷字段**（payload → extra 原样透传），不再依赖白名单。
 * 契约二：WAL 只追加、不重写——收尾/定稿只追加 patch 事件，折叠规则统一：
 *   到达序号 seq 取最小（先到），版本号 updatedSeq 取最大（增量重拉），
 *   载荷按行序后写覆盖，空值不覆盖已有内容。
 * 契约三：拉回顺序只认服务端到达序号 seq，与定稿/补写时刻无关。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const dataDir = mkdtempSync(join(tmpdir(), "nextbot-wal-contract-"));
process.env.NEXTBOT_DATA_DIR = dataDir;
process.env.AGENT_TURN_WAL_ENABLED = "1";
process.env.AGENT_TURN_WAL_DIR = "turn-wal";

const { getTurnWalService, walActorDirOf } = await import("../src/services/turn-wal-service.js");
const { readActorTranscriptFromWal } = await import("../src/services/wal-transcript.js");
const { resolveDataPath } = await import("../src/config/data-dir.js");
const { getShortTermMemoryConfig, getCalendarDay } = await import(
  "../src/services/short-term-memory-config.js"
);
const { registerChatDataRoutes } = await import("../src/routes/http/chat-data.js");
const { HistoryLanding } = await import("../src/proactivity/history-landing.js");
const { installTestIdentity } = await import("./support/test-identity.js");
const { default: Fastify } = await import("fastify");

const walDir = () => resolveDataPath(getShortTermMemoryConfig().walDir);
const ISO = (offsetMs = 0) => new Date(Date.now() - 60_000 + offsetMs).toISOString();

test("追加式事件日志：收尾/定稿只追加 patch，不重写日期文件；折叠成同一轮", async () => {
  const actor = "contract-append@example.com";
  const wal = getTurnWalService();
  await wal.append({
    ts: ISO(0),
    actorId: actor,
    threadId: actor,
    userText: "帮我看看这个",
    assistantText: "",
    messageId: "msg-contract-1",
    userImageUrls: ["/agent/images/u/1.png"],
    context: "main",
  });
  const before = await readActorTranscriptFromWal(walDir(), actor);
  assert.equal(before.length, 1);
  const seq0 = before[0]!.seq!;
  const order0 = before[0]!.order!;

  // 两次补写（分泡中间态 → 最终定稿）：每次只追加一行 patch
  await wal.replaceAssistantText({
    actorId: actor,
    threadId: actor,
    messageId: "msg-contract-1",
    assistantText: "第一块",
    replyOrder: order0 + 5,
  });
  const finalReplyTs = Date.now() - 1000;
  await wal.replaceAssistantText({
    actorId: actor,
    threadId: actor,
    messageId: "msg-contract-1",
    assistantText: "最终回复",
    mediaCards: [{ type: "image", url: "/agent/images/a/1.png" }],
    replyTs: finalReplyTs,
    replyOrder: order0 + 5,
  });

  const after = await readActorTranscriptFromWal(walDir(), actor);
  assert.equal(after.length, 1, "三次写入折叠为同一轮，不会出现重复泡");
  assert.equal(after[0]!.seq, seq0, "到达序号取首次落账值，不随补写变化");
  assert.ok((after[0]!.updatedSeq ?? 0) > seq0, "版本号推进，游标已越过入口行的客户端能重拉");
  assert.equal(after[0]!.order, order0, "时间线排序键保持首次分配值");
  assert.equal(after[0]!.userText, "帮我看看这个", "patch 行不覆盖用户原文");
  assert.equal(after[0]!.assistantText, "最终回复", "助手正文取最新版本");
  assert.deepEqual(after[0]!.userImageUrls, ["/agent/images/u/1.png"], "入口行的图片不被后续 patch 冲掉");
  assert.deepEqual(after[0]!.mediaCards, [{ type: "image", url: "/agent/images/a/1.png" }]);
  assert.equal(after[0]!.replyTs, finalReplyTs);

  // 日志只增不改：入口 1 行 + patch 2 行
  const dir = walActorDirOf(walDir(), actor);
  const raw = await readFile(join(dir, `${getCalendarDay(new Date())}.jsonl`), "utf8");
  const lines = raw.split("\n").filter((l) => l.trim());
  assert.equal(lines.length, 3, "追加式：1 行入口 + 2 行 patch，没有整文件重写");
  assert.ok(
    lines.slice(1).every((l) => JSON.parse(l).walOp === "patch"),
    "后续行都是 patch 事件",
  );
});

test("入口行缺失/跨天：patch 事件自己就能折成一轮完整记录", async () => {
  const actor = "contract-orphan@example.com";
  const wal = getTurnWalService();
  // 40 天前的入口行（让入口跨到别的日期文件），再在当天下定稿 patch
  const oldTs = new Date(Date.now() - 40 * 86_400_000).toISOString();
  await wal.append({
    ts: oldTs,
    actorId: actor,
    threadId: actor,
    userText: "很久以前的问题",
    assistantText: "",
    messageId: "msg-orphan-old",
    context: "main",
  });
  await wal.replaceAssistantText({
    actorId: actor,
    threadId: actor,
    messageId: "msg-orphan-old",
    assistantText: "很久以前的回答",
  });
  const turns = await readActorTranscriptFromWal(walDir(), actor);
  assert.equal(turns.length, 1);
  assert.equal(turns[0]!.userText, "很久以前的问题");
  assert.equal(turns[0]!.assistantText, "很久以前的回答");
  assert.ok((turns[0]!.seq ?? 0) > 0, "序号仍从首次落账行继承");

  // 连入口行都没有（例如入口写盘丢失）：定稿 patch 独立成轮，不丢回复
  await wal.replaceAssistantText({
    actorId: actor,
    threadId: actor,
    messageId: "msg-orphan-only",
    assistantText: "只有定稿也要留住",
  });
  const turns2 = await readActorTranscriptFromWal(walDir(), actor);
  const orphan = turns2.find((t) => t.clientMessageId === "msg-orphan-only");
  assert.ok(orphan, "无入口行的定稿仍然出现在历史里");
  assert.equal(orphan!.assistantText, "只有定稿也要留住");
});

test("契约：未知新消息类型（payload）全链路保留——WAL、读取、历史接口、落账守门", async () => {
  const actor = "contract-unknown@example.com";
  const app = Fastify({ logger: false });
  registerChatDataRoutes(app, { agentMemorySyncService: {} as never });
  installTestIdentity(app, actor, "token");
  const wal = getTurnWalService();
  try {
    // 未来消息类型：只有结构化载荷，没有任何正文
    await wal.append({
      ts: ISO(1_000),
      actorId: actor,
      threadId: actor,
      userText: "",
      assistantText: "",
      messageId: "msg-file-1",
      context: "main",
      payload: { fileAttachment: { name: "report.pdf", url: "/agent/files/report.pdf", size: 1024 } },
    });
    const turns = await readActorTranscriptFromWal(walDir(), actor);
    assert.equal(turns.length, 1, "只有未知载荷的轮次不被当空行丢弃");
    assert.deepEqual(turns[0]!.extra?.fileAttachment, {
      name: "report.pdf",
      url: "/agent/files/report.pdf",
      size: 1024,
    });

    const res = await app.inject({ method: "GET", url: "/api/chat-data/history?full=1&limit=200" });
    assert.equal(res.statusCode, 200, res.body);
    const body = JSON.parse(res.body) as {
      messages: Array<{ role: string; text: string; messageId?: string; extra?: Record<string, unknown> }>;
    };
    const item = body.messages.find((m) => m.role === "assistant");
    assert.ok(item, "历史接口下发未知载荷消息，不因无正文被吞");
    assert.deepEqual(item!.extra?.fileAttachment, {
      name: "report.pdf",
      url: "/agent/files/report.pdf",
      size: 1024,
    });

    // 落账守门：同样不依赖类型白名单
    const recorded: unknown[] = [];
    const landing = new HistoryLanding({
      appendWal: (entry) => {
        recorded.push(entry);
      },
      log: () => {},
    });
    const result = landing.land({
      actorId: actor,
      messageId: "msg-sticker-1",
      text: "",
      source: "spoken",
      walExtra: { payload: { sticker: { packId: "p1", stickerId: "s1" } } },
    });
    assert.equal(result, "landed", "未知类型载荷不被 skipped_empty");
    assert.equal(recorded.length, 1);
  } finally {
    await app.close();
  }
});

test("契约：拉回顺序只认到达序号——补写不改变排位，旧版双行 + 新 patch 混合仍折叠正确", async () => {
  const actor = "contract-order@example.com";
  const wal = getTurnWalService();
  // 旧版双行数据：入口行 + 复写定稿行（同 messageId）
  await wal.append({
    ts: ISO(0),
    actorId: actor,
    threadId: actor,
    userText: "第一问",
    assistantText: "",
    messageId: "msg-order-1",
    context: "main",
  });
  await wal.append({
    ts: ISO(500),
    actorId: actor,
    threadId: actor,
    userText: "第一问",
    assistantText: "第一答（旧定稿行）",
    messageId: "msg-order-1",
    context: "main",
  });
  await wal.append({
    ts: ISO(1_000),
    actorId: actor,
    threadId: actor,
    userText: "第二问",
    assistantText: "第二答",
    messageId: "msg-order-2",
    context: "main",
  });
  // 再对第一轮追加 patch（定稿覆盖）
  await wal.replaceAssistantText({
    actorId: actor,
    threadId: actor,
    messageId: "msg-order-1",
    assistantText: "第一答（最终）",
  });

  const turns = await readActorTranscriptFromWal(walDir(), actor);
  assert.deepEqual(
    turns.map((t) => t.userText),
    ["第一问", "第二问"],
    "补写/后到行不会把轮次挪到队尾",
  );
  assert.equal(turns[0]!.assistantText, "第一答（最终）");
  assert.ok((turns[0]!.seq ?? 0) < (turns[1]!.seq ?? 0), "序号保持首次到达顺序");
});