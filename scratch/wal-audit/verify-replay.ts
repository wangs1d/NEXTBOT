/**
 * 线上 WAL 数据回放验收（2026-12-21，分页模型）：
 * 用生产数据的副本跑真实历史接口，按**客户端的上滑翻页**方式验证
 * 「写进对话线程的内容一定能翻到」。
 *
 * 模拟的真实客户端行为（对齐主流 IM）：
 *   1. 进入会话只取首屏（limit=30）；
 *   2. 用户上滑 → 用服务端回传的 oldestCursor 一页页往更早翻；
 *   3. 翻到 hasMoreOlder=false 为止。
 *
 * 用法：cd server && node --import tsx ../scratch/wal-audit/verify-replay.ts
 * 数据目录由 NEXTBOT_DATA_DIR 指向 scratch/wal-audit/data-plan（turn-wal 副本）。
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const DATA_ROOT = "E:/ws-project/NextBot/scratch/wal-audit/data-plan";
if (!existsSync(join(DATA_ROOT, "turn-wal"))) {
  throw new Error(`缺少数据副本：${DATA_ROOT}`);
}
process.env.NEXTBOT_DATA_DIR = DATA_ROOT;
process.env.AGENT_TURN_WAL_ENABLED = "1";
process.env.AGENT_TURN_WAL_DIR = "turn-wal";

const { registerChatDataRoutes } = await import("../../server/src/routes/http/chat-data.js");
const { readActorTranscriptFromWal } = await import("../../server/src/services/wal-transcript.js");
const { getShortTermMemoryConfig } = await import("../../server/src/services/short-term-memory-config.js");
const { resolveDataPath } = await import("../../server/src/config/data-dir.js");
const { default: Fastify } = await import("fastify");

const walDir = resolveDataPath(getShortTermMemoryConfig().walDir);
const actorsRoot = join(walDir, "actors");
const actors = readdirSync(actorsRoot).filter((n) => !n.startsWith("_"));

type Item = Record<string, unknown>;
type Cursor = { order: number; seq: number; index: number };

const PAGE = 30;

async function replay(actor: string): Promise<{
  items: Item[];
  pages: number;
  firstPageSize: number;
  firstPageHasMoreOlder: boolean;
  error?: string;
}> {
  const app = Fastify({ logger: false });
  registerChatDataRoutes(app, { agentMemorySyncService: {} as never });
  app.addHook("onRequest", async (request) => {
    request.accessIdentity = { actorId: actor, source: "token", placeholder: false };
  });
  await app.ready();
  const items: Item[] = [];
  let cursor: Cursor | null = null;
  let pages = 0;
  let firstPageSize = 0;
  let firstPageHasMoreOlder = false;
  try {
    for (; pages < 200; pages++) {
      const params = new URLSearchParams({
        full: "1",
        limit: String(PAGE),
      });
      if (cursor) {
        params.set("beforeOrder", String(cursor.order));
        params.set("beforeSeq", String(cursor.seq));
        params.set("beforeIndex", String(cursor.index));
      }
      const res = await app.inject({
        method: "GET",
        url: `/api/chat-data/history?${params.toString()}`,
      });
      if (res.statusCode !== 200) {
        return { items, pages, firstPageSize, firstPageHasMoreOlder, error: `HTTP ${res.statusCode}` };
      }
      const body = res.json() as {
        messages?: Item[];
        hasMoreOlder?: boolean;
        oldestCursor?: Cursor | null;
      };
      const page = body.messages ?? [];
      if (pages === 0) {
        firstPageSize = page.length;
        firstPageHasMoreOlder = body.hasMoreOlder === true;
        if (!firstPageHasMoreOlder && page.length > PAGE) {
          return {
            items: page,
            pages: 1,
            firstPageSize,
            firstPageHasMoreOlder,
            error: `首屏超限：${page.length} > ${PAGE}`,
          };
        }
      }
      items.push(...page);
      if (!body.hasMoreOlder) {
        return { items, pages: pages + 1, firstPageSize, firstPageHasMoreOlder };
      }
      const next = body.oldestCursor;
      if (!next || typeof next.order !== "number") {
        return {
          items,
          pages: pages + 1,
          firstPageSize,
          firstPageHasMoreOlder,
          error: "hasMoreOlder=true 但没有游标",
        };
      }
      if (cursor && !(next.order < cursor.order || (next.order === cursor.order && next.index < cursor.index))) {
        return {
          items,
          pages: pages + 1,
          firstPageSize,
          firstPageHasMoreOlder,
          error: `游标未前进：${JSON.stringify(cursor)} -> ${JSON.stringify(next)}`,
        };
      }
      cursor = next;
    }
    return { items, pages, firstPageSize, firstPageHasMoreOlder, error: "超过 200 页仍未收敛" };
  } finally {
    await app.close();
  }
}

for (const actor of actors) {
  const turns = await readActorTranscriptFromWal(walDir, actor, 90, undefined);
  if (turns.length === 0) continue;
  const { items, pages, firstPageSize, firstPageHasMoreOlder, error } = await replay(actor);
  const userTexts = new Set(
    items.filter((m) => m.role === "user").map((m) => String(m.text ?? "").slice(0, 60)),
  );
  const assistantTexts = new Set(
    items.filter((m) => m.role === "assistant").map((m) => String(m.text ?? "").slice(0, 60)),
  );
  const voiceIds = new Set(
    items
      .filter((m) => m.voiceMessage)
      .map((m) => String((m.voiceMessage as Record<string, unknown>).messageId ?? "")),
  );

  const missing: string[] = [];
  for (const turn of turns) {
    const u = (turn.userText ?? "").trim();
    if (u && !userTexts.has(u.slice(0, 60))) missing.push(`user:${u.slice(0, 20)}`);
    const a = (turn.assistantText ?? "").trim();
    if (a && !assistantTexts.has(a.slice(0, 60))) missing.push(`assistant:${a.slice(0, 20)}`);
    const vm = turn.voiceMessage;
    if (vm?.mediaUrl && vm.messageId && !voiceIds.has(vm.messageId)) {
      missing.push(`voice:${vm.messageId.slice(0, 12)}`);
    }
  }
  const noSeq = turns.filter((t) => typeof t.seq !== "number" || (t.seq ?? 0) <= 0).length;
  const withVoice = turns.filter((t) => t.voiceMessage?.mediaUrl).length;
  const dedupeKeys = new Set(
    items.map((m) => `${m.role}|${String(m.messageId ?? "")}|${String(m.text ?? "").slice(0, 40)}`),
  );

  console.log(
    `\n${actor}\n  折叠轮次=${turns.length}（无序号 ${noSeq}，语音轮 ${withVoice}）` +
      `\n  首屏=${firstPageSize} 条（hasMoreOlder=${firstPageHasMoreOlder}）` +
      `\n  翻页结果=${items.length} 条 / ${pages} 页` +
      `  去重后=${dedupeKeys.size}` +
      (error ? `\n  ✗ ${error}` : "") +
      `\n  缺失=${missing.length}${missing.length ? `\n   ${missing.slice(0, 12).join("\n   ")}` : " ✓ 全部可翻到"}`,
  );
}
