/**
 * 手机端对话式首启引导回归（2026-12-24 定稿）：
 *  1. 开场白为确定性单条：管家问候 → 空一行 → 三问（起名 / 称呼 / 性格）
 *     → 空一行 → 同字号行动邀约收尾；取名卡已删除。
 *  2. 答案接线：名字走统一改名管道、称呼落结构化事实库「称呼」、性格落人设
 *     演化层「性格」条目；支持口语、分点编号、同句回答与跳过/拒绝。
 *  3. 端到端状态机：三问各自记进度，全部答到才 done；桌面端不触发。
 *
 * 全部用内存假件 / 临时目录，不碰真实数据。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";

const testTmp = join(
  tmpdir(),
  `mobile-onboarding-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
);
process.env.AGENT_ACCOUNTS_FILE = join(testTmp, "accounts.json");
process.env.USER_PREFERENCES_FILE = join(testTmp, "prefs.json");
process.env.NEXTBOT_DATA_DIR = join(testTmp, "data");

const {
  buildIntroText,
  extractUserAlias,
  extractAgentName,
  extractPersonality,
  extractNumberedOnboardingReplies,
  explicitUserAlias,
  isOnboardingSkip,
  readOnboardingState,
  readOnboardingStage,
  ONBOARDING_STATE_KV_KEY,
} = await import("../src/services/onboarding-state.js");
const { OnboardingIntroService } = await import("../src/services/onboarding-intro-service.js");
const { registerMemoryComponents } = await import("../src/agentic-memory/index.js");

test("intro: 单条合并开场白，首句不带名字，空行后列出三问与同字号收尾语", () => {
  const text = buildIntroText();
  const lines = text.split("\n");
  assert.equal(lines[0], "嗨，我在呢 😊 以后生活里的大小事都可以交给我");
  assert.equal(lines[1], "", "第一句与三问之间空一行");
  assert.deepEqual(lines.slice(2, 5), [
    "1. 要不要给我起个新名字？",
    "2. 我该怎么称呼你？",
    "3. 你希望我是什么样的性格？",
  ]);
  assert.equal(lines[5], "", "三问与收尾语之间空一行");
  assert.equal(
    lines[6],
    "先从哪句说起都行；或者直接告诉我，今天想让我帮你做点什么？",
  );
  assert.equal(text.includes("之后能改"), false, "改名提示已删除");
  assert.equal(text.includes("不用一次答完"), false, "旧答题说明已删除");
});

test("extract: 称呼与名字的口语句式、尾缀、引号、标签与编号", () => {
  assert.equal(extractUserAlias("叫我阿哲就行"), "阿哲");
  assert.equal(extractUserAlias("叫我「王哥」吧"), "王哥");
  assert.equal(extractUserAlias("称呼：阿哲"), "阿哲");
  assert.equal(extractUserAlias("阿哲"), null, "2026-12-28 起普通消息不做裸短句兜底");
  assert.equal(extractUserAlias("2. 阿哲"), null, "编号答复要走 fromSlot 显式语境");
  assert.equal(extractUserAlias("2. 阿哲", { fromSlot: true }), "阿哲");
  assert.equal(extractUserAlias("明天早上提醒我开会"), null);
  assert.equal(explicitUserAlias("叫我阿哲就行"), "阿哲", "明确句式才算自我称呼");
  assert.equal(explicitUserAlias("阿哲"), null, "短名兜底不算明确自我称呼");
  assert.equal(extractAgentName("叫你小来包吧"), "小来包");
  assert.equal(extractAgentName("你就叫晚潮好了"), "晚潮");
  assert.equal(extractAgentName("小来包"), null, "2026-12-28 起普通消息不做裸短句兜底");
  assert.equal(extractAgentName("1. 小来包"), null, "编号答复要走 fromSlot 显式语境");
  assert.equal(extractAgentName("1. 小来包", { fromSlot: true }), "小来包");
  assert.equal(extractAgentName("叫我阿哲就行"), null, "「叫我X」是自我称呼，不是给 agent 取名");
  assert.equal(extractAgentName("帮我查一下明天天气"), null);
  assert.equal(extractAgentName("我的名字叫王哥"), null, "自我介绍不是给 Agent 取名");
});

test("extract: 确认/应答词永远不是名字或称呼（2026-12-28「嗯嗯」事故）", () => {
  for (const ack of ["嗯", "嗯嗯", "嗯嗯嗯", "哦", "哦哦", "好的", "好", "行", "可以", "ok", "收到", "知道了", "哈哈", "谢谢"]) {
    assert.equal(extractAgentName(ack), null, `「${ack}」不得被当成 Agent 名`);
    assert.equal(extractUserAlias(ack), null, `「${ack}」不得被当成用户称呼`);
    assert.equal(extractAgentName(ack, { fromSlot: true }), null, `槽位里「${ack}」也不得被当成 Agent 名`);
    assert.equal(extractUserAlias(ack, { fromSlot: true }), null, `槽位里「${ack}」也不得被当成称呼`);
  }
  assert.equal(extractAgentName("叫你嗯嗯吧"), null, "显式句式里的确认词也不收");
  assert.equal(extractUserAlias("叫我嗯嗯"), null, "显式句式里的确认词也不收");
});

test("extract: 性格答复（口语 / 标签 / 诉求句 / 问句不误收）", () => {
  assert.equal(extractPersonality("希望你温柔幽默一点"), "温柔幽默一点");
  assert.equal(extractPersonality("性格：温柔体贴"), "温柔体贴");
  assert.equal(extractPersonality("高冷毒舌"), "高冷毒舌");
  assert.equal(extractPersonality("像朋友一样，随意点"), "像朋友一样，随意点");
  assert.equal(extractPersonality("你希望我是什么样的性格？"), null, "复读问句不算答案");
  assert.equal(extractPersonality("明天早上提醒我开会"), null);
  assert.equal(
    extractPersonality("像大姐姐一样", { fromSlot: true }),
    "像大姐姐一样",
    "编号回答整段当性格",
  );
});

test("extract: 分点编号答复 + 跳过识别", () => {
  const numbered = extractNumberedOnboardingReplies(
    "1. 小来包\n2. 阿哲\n3. 温柔幽默一点",
  );
  assert.deepEqual(numbered, { 1: "小来包", 2: "阿哲", 3: "温柔幽默一点" });
  const inline = extractNumberedOnboardingReplies("1. 小满 2. 阿哲 3. 温柔一点");
  assert.deepEqual(inline, { 1: "小满", 2: "阿哲", 3: "温柔一点" });
  assert.equal(extractNumberedOnboardingReplies("叫你小来包吧"), null);
  assert.equal(isOnboardingSkip("随便"), true);
  assert.equal(isOnboardingSkip("都行吧"), true);
  assert.equal(isOnboardingSkip("叫你小来包吧"), false);
});

type FakeDeps = ReturnType<typeof makeDeps>;

function makeDeps(accountDisplayName?: string, opts: { modelBound?: boolean } = {}) {
  const kv = new Map<string, string>();
  const pushes: string[] = [];
  const broadcasts: string[] = [];
  const facts: { field: string; value: string }[] = [];
  const renames: string[] = [];
  const model = { bound: opts.modelBound !== false };
  const now = () => 1_762_000_000_000;
  const state = { deliver: true };
  const memorySync = {
    getSnapshot(_actorId: string, keys?: string[]) {
      const entries: Record<string, string> = {};
      for (const key of keys ?? []) {
        if (kv.has(`${_actorId}:${key}`)) entries[key] = kv.get(`${_actorId}:${key}`)!;
      }
      return { revision: 1, entries };
    },
    async setEntryAndWait(actorId: string, key: string, value: string) {
      kv.set(`${actorId}:${key}`, String(value));
      return true;
    },
    async seedIfAbsent(actorId: string, key: string, value: string) {
      const k = `${actorId}:${key}`;
      if (kv.has(k)) return false;
      kv.set(k, String(value));
      return true;
    },
    appendMemorySummaryLine() {},
  };
  const wsRegistry = {
    trySend(_actorId: string, data: string) {
      broadcasts.push(data);
      return true;
    },
    trySendToDeviceClasses(_actorId: string, data: string, classes: string[]) {
      assert.deepEqual(classes, ["mobile"]);
      if (!state.deliver) return false;
      pushes.push(data);
      return true;
    },
  };
  const accounts = {
    getByActorId() {
      // 2026-12-13：注册名 = 用户称呼（userAlias），不再是 Agent 的 displayName
      return accountDisplayName ? { userAlias: accountDisplayName } : undefined;
    },
    async register(_actorId: string, displayName: string) {
      renames.push(displayName);
      return { accountId: "acc-1" };
    },
    async markSetupComplete() {},
    async updateDisplayName(_actorId: string, displayName: string) {
      renames.push(displayName);
      return { accountId: "acc-1" };
    },
  };
  const factStore = {
    applyFact(input: { field: string; value: string }) {
      facts.push({ field: input.field, value: input.value });
      return { changed: true };
    },
    getFact(_actorId: string, field: string) {
      const hit = facts.find((f) => f.field === field);
      return hit ? { value: hit.value } : null;
    },
  };
  registerMemoryComponents({ factStore: factStore as never });

  const service = new OnboardingIntroService({
    accounts: accounts as never,
    memorySync: memorySync as never,
    wsRegistry: wsRegistry as never,
    now,
    hasModelBinding: () => model.bound,
  });
  return { service, kv, pushes, broadcasts, facts, renames, memorySync, state, model, now };
}

test("flow: 单条开场白下发，不发取名卡；注册称呼不再写入事实库", async () => {
  const d: FakeDeps = makeDeps("小明");
  await d.service.maybeStart("u1", "mobile");
  // 只有一条开场白，没有第二泡、没有 onboarding.name_choices 取名卡
  assert.equal(d.pushes.length, 1, "只有一条合并后的开场白");
  assert.equal(d.pushes.some((p) => p.includes("onboarding.name_choices")), false, "取名卡已删除");
  const frame = JSON.parse(d.pushes[0]!).payload;
  assert.ok(d.pushes[0]!.includes("first_meeting_intro"));
  assert.equal(frame.finalText, buildIntroText());
  assert.ok(frame.finalText.includes("嗨，我在呢 😊"));
  assert.ok(frame.finalText.includes("\n\n1. 要不要给我起个新名字"));
  assert.ok(frame.messageId, "开场白带 messageId");
  assert.deepEqual(d.facts, [], "注册称呼不再自动落事实库");
  // 状态机直接进「等取名」阶段
  assert.equal(readOnboardingStage(d.memorySync as never, "u1"), "awaiting_agent_name");
  assert.match(d.service.hintForTurn("u1") ?? "", /三件事/);

  await d.service.onUserText("u1", "叫你小来包吧");
  assert.deepEqual(d.renames, ["小来包"], "走统一改名管道");
  assert.ok(d.broadcasts.some((b) => b.includes("identity_renamed")), "广播给两端刷新顶栏");
  assert.equal(readOnboardingStage(d.memorySync as never, "u1"), "awaiting_agent_name", "名字已答，继续收称呼/性格");
  assert.match(d.service.hintForTurn("u1") ?? "", /该怎么称呼用户/);
  assert.match(d.service.hintForTurn("u1") ?? "", /希望你的性格怎么样/);

  await d.service.onUserText("u1", "叫我阿哲就行");
  assert.deepEqual(d.facts, [{ field: "称呼", value: "阿哲" }], "称呼落结构化事实库");
  assert.equal(readOnboardingStage(d.memorySync as never, "u1"), "awaiting_agent_name");
  assert.match(d.service.hintForTurn("u1") ?? "", /希望你的性格怎么样/);

  await d.service.onUserText("u1", "希望你温柔幽默一点");
  assert.deepEqual(
    d.facts[d.facts.length - 1],
    { field: "沟通偏好", value: "性格偏好：温柔幽默一点" },
    "性格偏好写进用户画像沟通偏好",
  );
  assert.equal(readOnboardingStage(d.memorySync as never, "u1"), "done");
  assert.equal(d.service.hintForTurn("u1"), undefined);

  // 重连/再登录不得重复发开场白
  const before = d.pushes.length;
  await d.service.maybeStart("u1", "mobile");
  assert.equal(d.pushes.length, before);
  assert.ok(d.kv.has(`u1:${ONBOARDING_STATE_KV_KEY}`));
});

test("flow: 三问同句回答，名字/称呼/性格都落库并完成引导", async () => {
  const d: FakeDeps = makeDeps();
  await d.service.maybeStart("u2", "mobile");
  assert.equal(d.pushes.length, 1, "单条开场白");
  await d.service.onUserText("u2", "叫你小来包吧，叫我阿哲就行，希望你温柔幽默一点");
  assert.deepEqual(d.renames, ["小来包"], "抽到 agent 名");
  assert.deepEqual(d.facts, [
    { field: "称呼", value: "阿哲" },
    { field: "沟通偏好", value: "性格偏好：温柔幽默一点" },
  ], "同句里的「叫我X」和性格偏好都落库");
  assert.equal(readOnboardingStage(d.memorySync as never, "u2"), "done");

  const d2: FakeDeps = makeDeps();
  await d2.service.maybeStart("u2b", "mobile");
  await d2.service.onUserText("u2b", "先不用了，就这样吧");
  assert.deepEqual(d2.renames, [], "拒绝起名不改名");
  assert.equal(readOnboardingStage(d2.memorySync as never, "u2b"), "done", "整句婉拒后不再追问");
  assert.deepEqual(d2.facts, [], "跳过错乱不瞎写");
});

test("flow: 分点编号答复一次答完三问", async () => {
  const d: FakeDeps = makeDeps();
  await d.service.maybeStart("u2n", "mobile");
  await d.service.onUserText("u2n", "1. 小来包\n2. 阿哲\n3. 温柔一点");
  assert.deepEqual(d.renames, ["小来包"]);
  assert.deepEqual(d.facts, [
    { field: "称呼", value: "阿哲" },
    { field: "沟通偏好", value: "性格偏好：温柔一点" },
  ]);
  assert.equal(readOnboardingStage(d.memorySync as never, "u2n"), "done");
});

test("flow: 等取名阶段「叫我X」只补称呼事实，不推进阶段不改 agent 名；后续补答取名与性格", async () => {
  const d: FakeDeps = makeDeps();
  await d.service.maybeStart("u2c", "mobile");
  d.facts.length = 0;
  await d.service.onUserText("u2c", "叫我阿哲就行");
  assert.deepEqual(d.facts, [{ field: "称呼", value: "阿哲" }]);
  assert.equal(readOnboardingStage(d.memorySync as never, "u2c"), "awaiting_agent_name");
  assert.deepEqual(d.renames, [], "没有把自我称呼当成 agent 名");

  await d.service.onUserText("u2c", "明天早上七点叫我起床");
  assert.equal(d.facts.length, 1, "任务句不误收");
  assert.deepEqual(d.renames, []);

  await d.service.onUserText("u2c", "叫你小来包吧");
  assert.deepEqual(d.renames, ["小来包"]);
  assert.equal(readOnboardingStage(d.memorySync as never, "u2c"), "awaiting_agent_name", "还差性格");

  await d.service.onUserText("u2c", "你可以更温和一点");
  // 「更温和」不命中现有性格词表 → 保持未答，不瞎写
  assert.equal(d.facts.length, 1);

  await d.service.onUserText("u2c", "温柔一点");
  assert.deepEqual(d.facts[d.facts.length - 1], { field: "沟通偏好", value: "性格偏好：温柔一点" });
  assert.equal(readOnboardingStage(d.memorySync as never, "u2c"), "done");
});

test("flow: 未绑定模型 API Key → 三问开场白照发；用户发话不抽取，直到绑定后才收（2026-12-28）", async () => {
  const d: FakeDeps = makeDeps(undefined, { modelBound: false });
  await d.service.maybeStart("u-bind", "mobile");
  assert.equal(d.pushes.length, 1, "三问开场白照常发");
  assert.equal(JSON.parse(d.pushes[0]!).payload.finalText, buildIntroText());
  assert.equal(readOnboardingStage(d.memorySync as never, "u-bind"), "awaiting_agent_name");

  // 未绑定阶段用户发话（哪怕是一句「嗯嗯」）：一句都不抽，不改名、不写称呼、不推进
  await d.service.onUserText("u-bind", "嗯嗯", "mobile");
  assert.deepEqual(d.renames, [], "「嗯嗯」不得被改成 Agent 名");
  assert.deepEqual(d.facts, [], "「嗯嗯」不得被写成称呼");
  const st = JSON.parse(d.kv.get("u-bind:onboarding.intro_state")!);
  assert.equal(st.nameDone, undefined, "未绑定不推进引导进度");
  assert.equal(st.aliasDone, undefined);
  assert.equal(st.personaDone, undefined);

  // 重连不重复发开场白
  await d.service.maybeStart("u-bind", "mobile");
  assert.equal(d.pushes.length, 1);

  // 绑定模型后：正常抽取显式命名；普通应答词依旧不兜底
  d.model.bound = true;
  await d.service.onUserText("u-bind", "嗯嗯", "mobile");
  assert.deepEqual(d.renames, [], "绑定后「嗯嗯」依旧不是名字");
  await d.service.onUserText("u-bind", "叫你小来包吧", "mobile");
  assert.deepEqual(d.renames, ["小来包"], "显式命名句式正常改名");
  assert.equal(readOnboardingStage(d.memorySync as never, "u-bind"), "awaiting_agent_name");
});

test("flow: 桌面端不触发", async () => {
  const d: FakeDeps = makeDeps();
  await d.service.maybeStart("u3", "desktop");
  assert.equal(d.pushes.length, 0);
  assert.equal(readOnboardingStage(d.memorySync as never, "u3"), null);
});

test("extract: 问候语永远不是名字（2026-12-13 「你好」事故）", () => {
  for (const greeting of ["你好", "您好", "嗨", "hi", "Hello", "在吗", "在不在", "晚上好", "早上好", "哈喽"]) {
    assert.equal(extractAgentName(greeting), null, `「${greeting}」不得被当成 Agent 名`);
    assert.equal(extractUserAlias(greeting), null, `「${greeting}」不得被当成用户称呼`);
  }
  // 明确命名句式仍然生效
  assert.equal(extractAgentName("叫你小来包吧"), "小来包");
});

test("flow: 开场白没送达就不记已发送，下次连接补发", async () => {
  const d: FakeDeps = makeDeps();
  d.state.deliver = false;
  await d.service.maybeStart("u4", "mobile");
  assert.equal(d.pushes.length, 0, "没送达就不该有帧");
  assert.equal(readOnboardingStage(d.memorySync as never, "u4"), "awaiting_agent_name");
  const stateRaw = JSON.parse(d.kv.get(`u4:${ONBOARDING_STATE_KV_KEY}`)!);
  assert.equal(stateRaw.introSentAt, undefined, "未送达不得写 introSentAt");

  // 设备连上后重连：补发单条开场白，并记 introSentAt
  d.state.deliver = true;
  await d.service.maybeStart("u4", "mobile");
  assert.equal(d.pushes.length, 1, "补发一条合并后的开场白");
  const after = JSON.parse(d.kv.get(`u4:${ONBOARDING_STATE_KV_KEY}`)!);
  assert.ok(after.introSentAt, "送达后记 introSentAt");

  // 已送达过就不再重复
  const before = d.pushes.length;
  await d.service.maybeStart("u4", "mobile");
  assert.equal(d.pushes.length, before);
});

test("flow: 已经聊过天、只缺名字 → 补发单条开场白（询问三问）一次", async () => {
  const d: FakeDeps = makeDeps();
  d.kv.set(`u6:${ONBOARDING_STATE_KV_KEY}`, JSON.stringify({ stage: "awaiting_agent_name", at: "2026-12-13T00:00:00.000Z" }));
  await d.service.maybeStart("u6", "mobile");
  const bubbleFrames = d.pushes.filter((p) => p.includes("first_meeting_intro"));
  assert.equal(bubbleFrames.length, 1, "只有一条开场白");
  const ask = JSON.parse(bubbleFrames[0]!).payload;
  assert.equal(ask.finalText, buildIntroText());
  assert.equal(d.pushes.some((p) => p.includes("onboarding.name_choices")), false, "不再下发取名卡");
  const state = JSON.parse(d.kv.get(`u6:${ONBOARDING_STATE_KV_KEY}`)!);
  assert.equal(state.stage, "awaiting_agent_name", "仍在等取名");
  assert.ok(state.introSentAt, "提示送达后不再重复");

  const before = d.pushes.length;
  await d.service.maybeStart("u6", "mobile");
  assert.equal(d.pushes.length, before, "已提示过不重复");
});

test("flow: 状态 done 但名字缺失 → 校正回等取名并补发一条开场白", async () => {
  const d: FakeDeps = makeDeps();
  d.kv.set(`u7:${ONBOARDING_STATE_KV_KEY}`, JSON.stringify({ stage: "done", at: "2026-12-13T00:00:00.000Z" }));
  await d.service.maybeStart("u7", "mobile");
  assert.equal(d.pushes.filter((p) => p.includes("first_meeting_intro")).length, 1, "补发一条开场白");
  assert.equal(readOnboardingStage(d.memorySync as never, "u7"), "awaiting_agent_name");
});

test("flow: 首句「你好」不再被兜底成 Agent 名，仍在等取名", async () => {
  const d: FakeDeps = makeDeps();
  await d.service.maybeStart("u5", "mobile");
  await d.service.onUserText("u5", "你好");
  assert.deepEqual(d.renames, [], "问候语不是名字");
  assert.equal(readOnboardingStage(d.memorySync as never, "u5"), "awaiting_agent_name");
});

/**
 * 端到端（全真实件）：新用户首次在手机端登录是否触发引导。
 * 唯一假件是 WS socket（收帧探针）；KV / 账号 / prefs / sqlite 事实库 /
 * 连接注册表全部是生产实现，文件与库都落在临时目录。
 */
test("e2e: 真实 KV+账号+prefs+事实库下，新用户手机端首连触发引导并两端共享落库", async () => {
  const {
    AgentMemorySyncService,
  } = await import("../src/services/agent-memory-sync-service.js");
  const { AgentAccountService } = await import("../src/services/agent-account-service.js");
  const { WsConnectionRegistry } = await import("../src/services/ws-connection-registry.js");
  const { StructuredFactStore } = await import("../src/agentic-memory/structured-fact-store.js");
  const { openAgenticSqlite } = await import("../src/agentic-memory/sqlite-store.js");
  const { getUserPreferences, patchAgentProfile } = await import(
    "../src/routes/http/user-preferences.js"
  );
  const { AGENT_NAME_KV_KEY, parseAgentIdentityKv } = await import(
    "../src/services/agent-identity.js"
  );

  const actor = "fresh-user@example.com";
  const kvFile = join(testTmp, "kv-e2e.json");
  const memorySync = new AgentMemorySyncService(kvFile);
  const accounts = new AgentAccountService();
  const factStore = new StructuredFactStore(openAgenticSqlite(join(testTmp, "facts-e2e.db")));
  registerMemoryComponents({ factStore: factStore as never });

  // 注册（新流程：手机注册页不再填称呼，账号昵称留空等首启引导取名）
  await accounts.register(actor, "", actor, undefined);

  // 真实连接注册表 + 假手机 socket（只当收帧探针）
  const phoneFrames: string[] = [];
  const registry = new WsConnectionRegistry();
  registry.register(
    actor,
    { readyState: 1, send: (data: string) => phoneFrames.push(data) } as never,
    { deviceClass: "mobile" },
  );

  const service = new OnboardingIntroService({
    accounts,
    memorySync: memorySync as never,
    wsRegistry: registry,
    now: () => 1_762_000_000_000,
  });

  // 1) 新用户手机端首次 session.init → 触发：一条合并开场白推到手机 socket
  await service.maybeStart(actor, "mobile");
  const introFrames = phoneFrames.filter((f) => f.includes("first_meeting_intro"));
  assert.equal(introFrames.length, 1, "合并后的开场白送达手机端");
  const firstBubble = JSON.parse(introFrames[0]!).payload;
  assert.equal(firstBubble.finalText, buildIntroText(), "管家问候 + 三问 + 行动邀约收尾");
  assert.ok(
    !phoneFrames.some((f) => f.includes("onboarding.name_choices")),
    "取名卡不再推送",
  );
  assert.equal(readOnboardingStage(memorySync as never, actor), "awaiting_agent_name");

  // 2) 重连（真实注册表再登记一次）不重复打扰
  await service.maybeStart(actor, "mobile");
  assert.equal(
    phoneFrames.filter((f) => f.includes("first_meeting_intro")).length,
    1,
    "重连后不再发开场白",
  );

  // 3) 答名字 → 走真实统一改名管道：KV + 账号 + prefs + identity_renamed 广播
  await service.onUserText(actor, "叫你小来包吧");
  const identity = parseAgentIdentityKv(
    memorySync.getSnapshot(actor, [AGENT_NAME_KV_KEY]).entries[AGENT_NAME_KV_KEY],
  );
  assert.equal(identity?.displayName, "小来包", "prompt 自我认知 KV 已更新");
  assert.equal(
    getUserPreferences(actor).agentProfile?.displayName,
    "小来包",
    "prefs 显示名已更新（手机顶栏/桌面端同源）",
  );
  assert.ok(
    phoneFrames.some((f) => f.includes("identity_renamed")),
    "改名广播已发到手机端",
  );
  assert.equal(readOnboardingStage(memorySync as never, actor), "awaiting_agent_name", "还差称呼与性格");

  // 4) 答称呼 → 结构化事实库「称呼」；答性格 → 用户画像「沟通偏好」（性格偏好归画像不归人设）
  await service.onUserText(actor, "叫我阿哲就行");
  assert.equal(factStore.getFact(actor, "称呼")?.value, "阿哲", "称呼已进用户事实库");
  assert.equal(readOnboardingStage(memorySync as never, actor), "awaiting_agent_name", "还差性格");
  await service.onUserText(actor, "希望你温柔幽默一点");
  const commPrefs = (factStore.getActiveFacts(actor) ?? [])
    .filter((f) => f.field === "沟通偏好")
    .map((f) => f.value);
  assert.ok(commPrefs.includes("性格偏好：温柔幽默一点"), "性格偏好已进用户画像沟通偏好");
  assert.equal(readOnboardingStage(memorySync as never, actor), "done", "三问答完收尾");

  // 人设出口唯一：buildPersonaPrompt 只含 SOUL 正文 + 名字 + 称呼，不含任何处事/记忆设定
  const { buildPersonaPrompt } = await import("../src/agent/soul-store.js");
  const persona = buildPersonaPrompt({
    actorId: actor,
    userAlias: factStore.getFact(actor, "称呼")?.value,
    identityLine: "你叫小来包。",
    selfName: "小来包",
  });
  assert.ok(persona.includes("称呼「阿哲」"), "称呼进入人格 prompt");
  assert.equal(persona.includes("性格偏好"), false, "性格偏好属于画像，不进人格 prompt");
  assert.ok(persona.includes("你叫小来包。"), "名字进入人格 prompt");

  // 5) 重启级持久化：用同一 KV 文件新开实例（生产启动由 bootstrap 显式 load）
  const reloaded = new AgentMemorySyncService(kvFile);
  await reloaded.load();
  assert.equal(readOnboardingStage(reloaded as never, actor), "done", "重启后不重复引导");

  // 6) 桌面端老账号（已有名字）手机端登录只标完成、不打扰
  const veteran = "veteran@example.com";
  patchAgentProfile(veteran, { displayName: "老伙计" }, { allowIdentity: true });
  await service.maybeStart(veteran, "mobile");
  assert.equal(readOnboardingStage(memorySync as never, veteran), "done");
  assert.ok(
    !phoneFrames.some((f) => f.includes(veteran)),
    "老账号没有收到任何引导帧",
  );
});

// 2027-01-01 用户拍板：引导只在初始对话窗口内生效——开场白送达超过 48h 后，
// 即使三问没答全也不再每轮注入【初次见面·引导中】，此后一律正常聊天。
// （否则老账号永远顶着「初次见面」框架，管家式自我介绍在闲聊里复发。）
test("hint TTL：开场白送达超 48h 后 hintForTurn 停止注入；窗口内仍正常", async () => {
  const d: FakeDeps = makeDeps("小明");
  const staleState = {
    stage: "awaiting_agent_name",
    at: new Date(d.now() - 49 * 60 * 60 * 1000).toISOString(),
    introSentAt: new Date(d.now() - 49 * 60 * 60 * 1000).toISOString(),
  };
  await d.memorySync.setEntryAndWait("u-ttl", ONBOARDING_STATE_KV_KEY, JSON.stringify(staleState));
  assert.equal(d.service.hintForTurn("u-ttl"), undefined, "超窗后引导 hint 不再注入");

  const freshState = { ...staleState, introSentAt: new Date(d.now() - 1 * 60 * 60 * 1000).toISOString() };
  await d.memorySync.setEntryAndWait("u-ttl", ONBOARDING_STATE_KV_KEY, JSON.stringify(freshState));
  assert.match(d.service.hintForTurn("u-ttl") ?? "", /三件事/, "窗口内引导照常");
});
