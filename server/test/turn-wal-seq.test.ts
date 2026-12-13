/**
 * 消息序号 + 按序号增量同步（2026-12-13，对齐主流 IM）：
 *   - 序号在消息落库时由服务端分配，每个账号内严格递增，并发追加也不重复；
 *   - 计数器持久化在 WAL 目录；进程在「追加消息行」与「写回计数器」之间被杀，
 *     重启后用已落盘的消息行兜底恢复，序号不会回退或重复；
 *   - 出口定稿（replaceAssistantText）改写同一行时序号不变；
 *   - 历史读取按序号排序；没有序号的旧行视为早于所有带序号的新行；
 *   - 增量截断按整轮取，不漏轮次、不把半截轮次标成已同步。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const dataDir = mkdtempSync(join(tmpdir(), "nextbot-wal-seq-"));
process.env.NEXTBOT_DATA_DIR = dataDir;
process.env.AGENT_TURN_WAL_ENABLED = "1";
process.env.AGENT_TURN_WAL_DIR = "turn-wal";

const { TurnWalService } = await import("../src/services/turn-wal-service.js");
const { readActorTranscriptFromWal } = await import("../src/services/wal-transcript.js");
const { selectHistoryGroups } = await import("../src/routes/http/chat-data.js");

const DAY = new Date(2026, 11, 13, 12, 0, 0);
const ts = (minute: number) => new Date(DAY.getTime() + minute * 60_000).toISOString();
const walDir = join(dataDir, "turn-wal");

/** 每条用例一个独立账号：计数器按账号隔离，用例之间互不影响 */
function actorOf(name: string): string {
  return `${name}@example.com`;
}
function entry(actorId: string, id: string, minute: number, userText = "", assistantText = "内容") {
  return { ts: ts(minute), actorId, userText, assistantText, messageId: id, context: "main" as const };
}

test("序号在落库时分配，同一账号内严格递增，并发追加也不重复", async () => {
  const actor = actorOf("concurrent");
  const wal = new TurnWalService();
  await Promise.all([
    wal.append(entry(actor, "m-1", 0)),
    wal.append(entry(actor, "m-2", 1)),
    wal.append(entry(actor, "m-3", 2)),
  ]);
  const turns = await readActorTranscriptFromWal(walDir, actor);
  assert.deepEqual(turns.map((t) => t.seq), [1, 2, 3]);
  assert.equal(wal.lastSeqOf(actor), 3);
  // 计数器落盘，重启后可恢复
  const counters = JSON.parse(readFileSync(join(walDir, "seq-counter.json"), "utf8")) as Record<string, number>;
  assert.equal(counters[actor], 3);
});

test("崩溃恢复：计数器落后于已落盘的消息行时，新序号接着最大值走", async () => {
  const actor = actorOf("crash");
  const wal = new TurnWalService();
  await wal.append(entry(actor, "m-1", 0));
  await wal.append(entry(actor, "m-2", 1));
  // 模拟进程在追加消息行之后、写回计数器之前被杀
  const counterFile = join(walDir, "seq-counter.json");
  const counters = JSON.parse(readFileSync(counterFile, "utf8")) as Record<string, number>;
  counters[actor] = 1;
  writeFileSync(counterFile, JSON.stringify(counters), "utf8");
  // 重启后的新实例
  const restarted = new TurnWalService();
  await restarted.append(entry(actor, "m-3", 2));
  const turns = await readActorTranscriptFromWal(walDir, actor);
  assert.deepEqual(turns.map((t) => t.seq), [1, 2, 3], "新行拿到 3 而不是 2");
});

test("出口定稿改写同一行时序号不变；不同账号各自计数", async () => {
  const actor = actorOf("replace");
  const other = actorOf("replace-other");
  const wal = new TurnWalService();
  await wal.append(entry(actor, "m-a", 0, "提问", "原始回复"));
  await wal.append(entry(other, "m-b", 1));
  const replaced = await wal.replaceAssistantText({
    actorId: actor,
    messageId: "m-a",
    assistantText: "出口定稿文本",
    now: DAY,
  });
  assert.equal(replaced, true);
  const turns = await readActorTranscriptFromWal(walDir, actor);
  assert.equal(turns[0]!.assistantText, "出口定稿文本");
  assert.equal(turns[0]!.seq, 1, "改写不换序号");
  assert.equal(wal.lastSeqOf(other), 1, "账号之间互不影响");
});

test("按序号排序：内容时间早但晚落库的消息排在后面（到达顺序）", async () => {
  const actor = actorOf("order");
  const wal = new TurnWalService();
  await wal.append({ ...entry(actor, "late", 30), ts: ts(0) }); // 回填的旧时间戳，先落库
  await wal.append(entry(actor, "early", 0)); // 时间更早，但后落库
  const turns = await readActorTranscriptFromWal(walDir, actor);
  assert.deepEqual(turns.map((t) => t.clientMessageId), ["late", "early"], "按落库顺序而非时间戳");
});

test("增量截断按整轮取：装不下就停，游标只推进到整轮回传的序号", () => {
  const groups = [
    { seq: 4, items: ["u4", "a4"] },
    { seq: 5, items: ["a5"] },
    { seq: 6, items: ["u6", "a6"] },
  ];
  // limit=3：第 1、2 轮共 3 条装得下；第 3 轮 2 条装不下 → 留给下次
  const first = selectHistoryGroups(groups, { afterSeq: 3, sinceMs: null, limit: 3 });
  assert.deepEqual(first.selected.map((g) => g.seq), [4, 5]);
  assert.equal(first.hasMore, true);
  const second = selectHistoryGroups(groups, { afterSeq: 5, sinceMs: null, limit: 3 });
  assert.deepEqual(second.selected.map((g) => g.seq), [6]);
  assert.equal(second.hasMore, false);
  // 全量：取最近的一段，同样按整轮
  const full = selectHistoryGroups(groups, { afterSeq: null, sinceMs: null, limit: 3 });
  assert.deepEqual(full.selected.map((g) => g.seq), [5, 6]);
});

test.after(() => {
  rmSync(dataDir, { recursive: true, force: true });
});
