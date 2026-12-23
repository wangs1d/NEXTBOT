/**
 * 对话历史完整性契约（2026-12-21）：**写进对话线程的任何内容都必须能拉回**。
 *
 * 背景：线上主账号 722 个折叠轮次里有 572 轮（79%）是「无到达序号」的存量行
 * （序号机制 2026-12-13 才上线）。早期实现按 `seq > afterSeq` 过滤、又只回
 * 「最近 200 条窗口」，导致存量轮次只有恰好落在窗口里的少数能回来。
 *
 * 现在的模型对齐主流 IM（2026-12-21 定稿）：
 *   - 首屏只回最近一页（固定条数），不把整段历史一次性拉回；
 *   - 用户上滑 → 按 `beforeOrder/beforeSeq/beforeIndex` 键值游标向前翻页，
 *     服务端用 `hasMoreOlder` 告知还有没有；
 *   - 前进增量仍按 `afterSeq` 只回新轮次。
 *
 * 本文件用真实路由 + 真实 WAL 目录验证四条契约：
 *   契约一：首屏只回一页（不超 limit），并如实告知还有更早历史与下一页游标；
 *   契约二：按游标连续翻页必然收敛，且**存量无序号轮次一条不漏**；
 *   契约三：翻页不重不漏（按 messageId/原文去重后与总轮数一致）；
 *   契约四：语音条 / 图片 / 卡片等结构化载荷随页一起被拉回；语音轮有正文不吞。
 */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const dataDir = mkdtempSync(join(tmpdir(), "nextbot-history-completeness-"));
process.env.NEXTBOT_DATA_DIR = dataDir;
process.env.AGENT_TURN_WAL_ENABLED = "1";
process.env.AGENT_TURN_WAL_DIR = "turn-wal";

const { getTurnWalService, walActorDirOf } = await import("../src/services/turn-wal-service.js");
const { getShortTermMemoryConfig } = await import("../src/services/short-term-memory-config.js");
const { resolveDataPath } = await import("../src/config/data-dir.js");
const { registerChatDataRoutes } = await import("../src/routes/http/chat-data.js");
const { installTestIdentity } = await import("./support/test-identity.js");
const { default: Fastify } = await import("fastify");

const walDir = () => resolveDataPath(getShortTermMemoryConfig().walDir);

/** 相对今天的 ISO 时间（避免固定日期撞上 WAL 90 天窗口）。 */
const daysAgo = (days: number, minutes = 0) =>
  new Date(Date.now() - days * 86_400_000 + minutes * 60_000).toISOString();

/** 直接向某账号某天的 WAL 追加原始行（模拟序号机制上线前落盘的存量数据）。 */
async function appendRawRows(
  actor: string,
  day: string,
  rows: Array<Record<string, unknown>>,
): Promise<void> {
  const dir = walActorDirOf(walDir(), actor);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, `${day}.jsonl`),
    rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
    "utf8",
  );
}

type OlderCursor = { order: number; seq: number; index: number };

type HistoryBody = {
  ok: boolean;
  messages: Array<Record<string, unknown>>;
  hasMore?: boolean;
  hasMoreOlder?: boolean;
  oldestCursor?: OlderCursor | null;
  nextAfterSeq?: number | null;
  resync?: boolean;
};

function historyUrl(opts: {
  full?: boolean;
  limit?: number;
  afterSeq?: number | null;
  sessionId?: string;
  before?: OlderCursor | null;
}): string {
  const params = new URLSearchParams();
  params.set("limit", String(opts.limit ?? 30));
  if (opts.full) params.set("full", "1");
  if (opts.sessionId) params.set("sessionId", opts.sessionId);
  if (opts.afterSeq != null) params.set("afterSeq", String(opts.afterSeq));
  if (opts.before) {
    params.set("beforeOrder", String(opts.before.order));
    params.set("beforeSeq", String(opts.before.seq));
    params.set("beforeIndex", String(opts.before.index));
  }
  return `/api/chat-data/history?${params.toString()}`;
}

/**
 * 模拟客户端「首屏 + 上滑翻页」：先取最近一页，再按 oldestCursor 一页页
 * 往更早翻，直到服务端说没有更早。返回累计消息与页数。
 */
async function walkHistoryBackwards(
  app: ReturnType<typeof Fastify>,
  opts: { limit?: number; sessionId?: string; maxPages?: number } = {},
): Promise<{
  messages: Array<Record<string, unknown>>;
  pages: number;
  firstPage: HistoryBody;
  lastCursor: OlderCursor | null;
}> {
  const limit = opts.limit ?? 30;
  const maxPages = opts.maxPages ?? 100;
  const all: Array<Record<string, unknown>> = [];
  let cursor: OlderCursor | null = null;
  let firstPage: HistoryBody | null = null;
  for (let page = 0; page < maxPages; page++) {
    const res = await app.inject({
      method: "GET",
      url: historyUrl({
        full: true,
        limit,
        sessionId: opts.sessionId,
        before: cursor,
      }),
    });
    assert.equal(res.statusCode, 200);
    const body = res.json() as HistoryBody;
    assert.equal(body.ok, true);
    if (firstPage === null) firstPage = body;
    all.push(...(body.messages ?? []));
    if (!body.hasMoreOlder) {
      return { messages: all, pages: page + 1, firstPage, lastCursor: body.oldestCursor ?? null };
    }
    const next = body.oldestCursor;
    assert.ok(
      next && typeof next.order === "number" && typeof next.index === "number",
      "hasMoreOlder=true 时必须回传下一页游标，否则客户端无法继续翻页",
    );
    // 游标必须真的往前挪：同一游标重拉会死循环（键值 + 下标任一位变化都算前进）
    if (cursor) {
      assert.ok(
        next!.order < cursor.order ||
          (next!.order === cursor.order &&
            (next!.seq !== cursor.seq || next!.index < cursor.index)),
        `游标必须前进：${JSON.stringify(cursor)} → ${JSON.stringify(next)}`,
      );
    }
    cursor = next!;
  }
  assert.fail(`翻页 ${maxPages} 次仍未收敛`);
}

test("契约：首屏只回一页，上滑按游标翻完 100% 拉回（含无序号存量）", async () => {
  const actor = "completeness-legacy@example.com";
  const app = Fastify({ logger: false });
  registerChatDataRoutes(app, { agentMemorySyncService: {} as never });
  installTestIdentity(app, actor, "token");

  // 存量数据：3 天 × 40 轮 = 120 轮，全部没有 seq——序号机制上线前的形态。
  const legacyTurns = 120;
  const perDay = 40;
  for (let day = 0; day < 3; day++) {
    const rows: Array<Record<string, unknown>> = [];
    for (let i = 0; i < perDay; i++) {
      const n = day * perDay + i;
      rows.push({
        ts: daysAgo(40 - day, i),
        actorId: actor,
        userText: `存量问题 ${n}`,
        assistantText: `存量回答 ${n}`,
        // 存量行没有 messageId / seq / order —— 与线上 11 月数据同形态
        ...(n === 5 ? { userImageUrls: ["/agent/images/legacy/5.png"] } : {}),
        ...(n === 7 ? { mediaCards: [{ type: "image", url: "/agent/images/legacy/7.png" }] } : {}),
      });
    }
    await appendRawRows(actor, daysAgo(40 - day).slice(0, 10), rows);
  }

  // 新数据：正常走写入链路（有 seq / order）
  const wal = getTurnWalService();
  for (let i = 0; i < 3; i++) {
    await wal.append({
      ts: daysAgo(1, i),
      actorId: actor,
      threadId: actor,
      userText: `新问题 ${i}`,
      assistantText: "",
      messageId: `new-msg-${i}`,
      context: "main",
    });
    await wal.replaceAssistantText({
      actorId: actor,
      threadId: actor,
      messageId: `new-msg-${i}`,
      assistantText: `新回答 ${i}`,
    });
  }
  // 旧版语音条（无 seq）：12-16 之前只推 WS/未走统一链路时的形态
  await appendRawRows(actor, daysAgo(2).slice(0, 10), [
    {
      ts: daysAgo(2, 30),
      actorId: actor,
      userText: "",
      assistantText: "",
      messageId: "legacy-voice-1",
      voiceMessage: {
        messageId: "legacy-voice-1",
        mediaUrl: "/agent/voice/messages/x/legacy-1.mp3",
        durationMs: 3200,
      },
    },
  ]);

  const expectedTurns = legacyTurns + 3;
  // 语音条是独立成行的助手消息：不产生用户气泡，只多一条助手气泡。
  const expectedUserItems = expectedTurns;
  const expectedAssistantItems = expectedTurns + 1;
  const limit = 30;

  // 契约一：首屏只回一页，不能把整段历史一次性拉回。
  const firstRes = await app.inject({
    method: "GET",
    url: historyUrl({ full: true, limit }),
  });
  const firstBody = firstRes.json() as HistoryBody;
  assert.ok(
    firstBody.messages.length <= limit,
    `首屏最多 ${limit} 条（实际 ${firstBody.messages.length}）`,
  );
  assert.equal(firstBody.hasMoreOlder, true, "历史还很长，首屏必须告知还有更早");
  assert.ok(firstBody.oldestCursor, "首屏必须回传下一页游标");
  assert.equal(
    firstBody.oldestCursor!.index >= 0,
    true,
    "游标下标用于精确续翻，不能缺",
  );
  // 首屏是最新的那一页：最新几条必须在内
  const firstTexts = firstBody.messages.map((m) => String(m.text ?? ""));
  assert.ok(firstTexts.includes("新回答 2"), "首屏必须包含最新消息");

  // 契约二/三：按游标翻完，存量 + 新数据一条不漏、不重复。
  const { messages, pages } = await walkHistoryBackwards(app, { limit });
  assert.ok(pages >= 5, `120+ 轮按 ${limit} 条一页应当翻多页（实际 ${pages} 页）`);
  const userTurns = messages.filter((m) => m.role === "user");
  const assistantTurns = messages.filter((m) => m.role === "assistant");
  assert.equal(userTurns.length, expectedUserItems, "每轮用户消息都必须能翻到（含存量）");
  assert.equal(
    assistantTurns.length,
    expectedAssistantItems,
    "每轮助手回复都必须能翻到（含存量与独立语音条）",
  );

  // 去重：同一条用户问题不能出现两次（翻页边界不重不漏）
  const userTexts = userTurns.map((m) => String(m.text ?? ""));
  assert.equal(new Set(userTexts).size, userTexts.length, "翻页不允许重复回传同一条消息");

  // 存量里的结构化载荷随页回来
  const withImage = messages.find((m) =>
    Array.isArray(m.userImageUrls) && (m.userImageUrls as string[]).includes("/agent/images/legacy/5.png"),
  );
  assert.ok(withImage, "存量用户随行图片必须拉回");
  const withCards = messages.find(
    (m) => Array.isArray(m.mediaCards) && (m.mediaCards as unknown[]).length > 0,
  );
  assert.ok(withCards, "存量媒体卡必须拉回");

  // 语音条（无 seq 的存量形态）必须随页拉回，且时长随条目下发
  const voice = messages.filter((m) => m.voiceMessage);
  const legacyVoice = voice.find(
    (m) => (m.voiceMessage as Record<string, unknown>).mediaUrl === "/agent/voice/messages/x/legacy-1.mp3",
  );
  assert.ok(legacyVoice, "无序号的存量语音条必须能翻到");
  assert.equal(
    (legacyVoice!.voiceMessage as Record<string, unknown>).durationMs,
    3200,
    "语音条时长随条目一起下发",
  );

  // 前进增量：游标到最新后不应再吐任何东西，且不能顺手把整段历史再回一遍。
  const tailRes = await app.inject({
    method: "GET",
    url: historyUrl({ full: true, limit: 200, afterSeq: 10_000 }),
  });
  const tailBody = tailRes.json() as HistoryBody;
  assert.equal(tailBody.messages.length, 0, "游标已到最新时增量应为空");
  assert.equal(tailBody.hasMore, false);
  assert.equal(tailBody.hasMoreOlder, false, "增量页不带「更早」语义");
});

test("契约：语音轮同时带正文时不吞文字（先语音、后文字的真实形态）", async () => {
  const actor = "completeness-voice-text@example.com";
  const app = Fastify({ logger: false });
  registerChatDataRoutes(app, { agentMemorySyncService: {} as never });
  installTestIdentity(app, actor, "token");

  const ts = daysAgo(1, 10);
  // 同一 messageId 两行：语音条行 + 正文定稿行（折叠成同一轮）
  await appendRawRows(actor, ts.slice(0, 10), [
    {
      ts,
      actorId: actor,
      userText: "用语音说，再打字补充",
      assistantText: "",
      messageId: "voice-with-text",
      seq: 1,
      voiceMessage: {
        messageId: "voice-with-text-voice",
        mediaUrl: "/agent/voice/messages/x/voice-with-text.mp3",
        durationMs: 2100,
        transcript: "语音转写内容",
      },
    },
    {
      ts: daysAgo(1, 11),
      actorId: actor,
      userText: "",
      assistantText: "语音之后补的文字说明",
      messageId: "voice-with-text",
      seq: 2,
      updatedSeq: 2,
      walOp: "patch",
    },
  ]);

  const res = await app.inject({
    method: "GET",
    url: historyUrl({ full: true, limit: 50 }),
  });
  const body = res.json() as HistoryBody;
  const assistantItem = body.messages.find((m) => m.role === "assistant");
  assert.ok(assistantItem, "语音轮必须有助手气泡");
  assert.ok(assistantItem!.voiceMessage, "语音条载荷必须在");
  assert.equal(
    assistantItem!.text,
    "语音之后补的文字说明",
    "同轮正文不能被 hasVoiceMedia 抹成空——那是用户能感知的内容丢失",
  );
});

test("契约：旁聊线程的存量旧行在翻页时同样能拉回", async () => {
  const actor = "completeness-side@example.com";
  const sessionId = `side:${actor}:legacy`;
  const app = Fastify({ logger: false });
  registerChatDataRoutes(app, { agentMemorySyncService: {} as never });
  installTestIdentity(app, actor, "token");

  await appendRawRows(actor, daysAgo(30).slice(0, 10), [
    {
      ts: daysAgo(30),
      actorId: actor,
      threadId: sessionId,
      userText: "旁聊里的旧问题",
      assistantText: "旁聊里的旧回答",
    },
  ]);

  const { messages } = await walkHistoryBackwards(app, { limit: 30, sessionId });
  const texts = messages.map((m) => String(m.text ?? ""));
  assert.ok(texts.includes("旁聊里的旧问题"), "旁聊存量用户消息必须拉回");
  assert.ok(texts.includes("旁聊里的旧回答"), "旁聊存量助手回复必须拉回");
});
