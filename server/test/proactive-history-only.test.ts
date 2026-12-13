/**
 * 无推送通道的离线主动消息 → 对话历史（2026-12-13，对齐主流 IM「消息与通知分离」）。
 *
 * 场景：非华为手机（没有接入 HMS，服务端 push-tokens 里没有这个账号的 token），
 * 手机和电脑的 WS 都不在线时 Agent 主动说了一句话。
 *  - 通知外壳发不出去（没有系统弹窗）；
 *  - 消息本身必须留在对话历史里：用户打开 App 拉历史时能看到这一条。
 *
 * 这条用例走真实的 turn WAL 落盘 + 真实的历史读取函数（`/api/chat-data/history?full=1`
 * 路由内部调用的就是 readActorTranscript），不是桩。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const NOON = new Date(2026, 11, 13, 12, 0, 0).getTime();
const ACTOR = "no-hms-user@example.com";

const dataDir = mkdtempSync(join(tmpdir(), "nextbot-history-only-"));
// 必须在首次解析数据目录之前设置（getDataDir 进程内缓存）
process.env.NEXTBOT_DATA_DIR = dataDir;
process.env.AGENT_TURN_WAL_ENABLED = "1";
process.env.AGENT_TURN_WAL_DIR = "turn-wal";

const [{ ProactivePipeline }, { ProactiveDeliveryService }, { FrequencyGovernor }, { OutcomeStore }, { PresenceService }, { readActorTranscript }] =
  await Promise.all([
    import("../src/proactivity/proactive-pipeline.js"),
    import("../src/proactivity/delivery-service.js"),
    import("../src/proactivity/frequency-governor.js"),
    import("../src/proactivity/outcome-store.js"),
    import("../src/proactivity/presence-service.js"),
    import("../src/services/wal-transcript.js"),
  ]);

test("真实链路：两端离线 + 无推送通道 → 没有弹窗，打开 App 拉历史能看到这条消息", async () => {
  const pipelineDir = mkdtempSync(join(tmpdir(), "nextbot-history-only-pipeline-"));
  let wsSends = 0;
  const pipeline = new ProactivePipeline({
    dataPath: pipelineDir,
    governor: new FrequencyGovernor({ ignoreEnv: true }),
    suppression: { isSuppressed: () => ({ suppressed: false, reason: "" }) },
    presence: new PresenceService(), // 没有任何设备连接 = 两端离线
    delivery: new ProactiveDeliveryService({
      trySend: () => {
        wsSends += 1;
        return false;
      },
    }),
    // 不注入 mobilePush = 服务端没有这台手机的推送 token（非华为设备未接入 HMS）
    outcomes: new OutcomeStore(join(pipelineDir, "outcomes.json")),
    nowFn: () => NOON,
  });

  try {
    const decision = pipeline.submitProposal({
      proposalId: "p_history_only",
      actorId: ACTOR,
      kind: "agent_pulse",
      tier: "social",
      importance: "medium",
      dedupKey: "history-only-1",
      title: "备案进展",
      summary: "阿里云备案已经交到管局审核了，接下来等着就行。",
      evidence: ["test"],
      directText: "阿里云备案已经交到管局审核了，接下来等着就行。",
      createdAt: NOON,
      source: "initiative",
    });
    assert.equal(decision.verdict, "deferred", "离线不直投");
    assert.equal(wsSends, 0, "没有任何在线设备，WS 不投递");
    assert.equal(pipeline.diagnostics().offlinePush.enabled, false, "没有推送通道");
    assert.equal(pipeline.diagnostics().pending.length, 0, "出队，不挂起等重连补投");

    // WAL 落盘是异步的，等它写完
    await new Promise((r) => setTimeout(r, 100));

    // 用户打开 App：客户端拉历史用的就是这条读取路径
    const turns = await readActorTranscript(ACTOR);
    assert.equal(turns.length, 1, "聊天记录里有这一条主动消息");
    assert.equal(turns[0]!.assistantText, "阿里云备案已经交到管局审核了，接下来等着就行。");
    assert.equal(turns[0]!.userText, "", "没有用户发言");
    assert.equal(turns[0]!.ts, NOON);
    assert.ok(typeof turns[0]!.seq === "number" && turns[0]!.seq! > 0, "落库时已分配服务端序号");

    // 客户端按序号增量同步（历史路由内部调用的就是 selectHistoryGroups）：
    // 第一次打开（无游标）能拉到这一条；之后回前台只拉序号更大的 → 不再重复回传。
    const { selectHistoryGroups } = await import("../src/routes/http/chat-data.js");
    const groups = turns.map((turn) => ({ seq: turn.seq ?? null, items: [turn] }));
    const first = selectHistoryGroups(groups, { afterSeq: null, sinceMs: null, limit: 200 });
    assert.equal(first.selected.length, 1, "首次同步拿到这条消息");
    const syncedSeq = first.selected[0]!.seq!;
    const inc = selectHistoryGroups(groups, { afterSeq: syncedSeq, sinceMs: null, limit: 200 });
    assert.equal(inc.selected.length, 0, "已同步过的序号不再回传");
    assert.equal(inc.hasMore, false, "没有更多未同步轮次");


    // 用户打开 App（WS 重连）后同一件事再次被扫描到：不会补投，历史也不重复
    const again = pipeline.submitProposal({
      proposalId: "p_history_only",
      actorId: ACTOR,
      kind: "agent_pulse",
      tier: "social",
      importance: "medium",
      dedupKey: "history-only-1",
      title: "备案进展",
      summary: "阿里云备案已经交到管局审核了，接下来等着就行。",
      evidence: ["test"],
      directText: "阿里云备案已经交到管局审核了，接下来等着就行。",
      createdAt: NOON + 60_000,
      source: "initiative",
    });
    assert.ok(["merged", "deferred"].includes(again.verdict), `同一句话不说第二遍（${again.verdict}）`);
    await new Promise((r) => setTimeout(r, 100));
    const after = await readActorTranscript(ACTOR);
    assert.equal(after.length, 1, "历史里仍然只有这一条");
    assert.equal(wsSends, 0, "没有补投");

    // 消息身份统一（2026-12-13）：这条主动消息只有一个 id —— WAL 历史里的
    // messageId 就是客户端气泡的 id。在任一设备删除它（delete-turn 按这个 id
    // 记墓碑）之后：历史不再回传它，删除标记随增量下发给其他设备。
    const walMessageId = after[0]!.clientMessageId!;
    assert.ok(walMessageId.length > 0, "WAL 行带 messageId（客户端气泡同 id）");
    const { deleteActorTranscriptTurns, readActorTranscriptMarks } =
      await import("../src/services/wal-transcript.js");
    await deleteActorTranscriptTurns(ACTOR, [walMessageId]);
    const marks = await readActorTranscriptMarks(ACTOR);
    assert.deepEqual(marks.deletedMessageIds, [walMessageId], "删除标记按同一 id 下发");
    const afterDelete = await readActorTranscript(ACTOR);
    assert.equal(afterDelete.length, 0, "删掉之后历史不再回传这条主动消息");
  } finally {
    rmSync(pipelineDir, { recursive: true, force: true });
    rmSync(dataDir, { recursive: true, force: true });
  }
});
