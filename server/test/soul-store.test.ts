/**
 * 唯一人格出口契约测试：
 *   - buildPersonaPrompt = 冻结层（agent/SOUL.md）正文 + 称呼行 + 演化层几条默契；
 *   - 演化层每条一句（超量在标点处截断，截不出整句就整条丢）；
 *   - 文件一改（mtime）即重算；
 *   - 周级门禁：changelog 最近一条不足 7 天 → 反思跳过（不调 LLM）。
 * 数据根与 soul 文档都指到临时目录，绝不碰真实 profile。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// getDataDir() 进程内缓存，必须在任何 persona 调用之前定好临时根
const ROOT = join(tmpdir(), `soul-store-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
mkdirSync(ROOT, { recursive: true });
process.env.NEXTBOT_DATA_DIR = ROOT;
const SOUL_DOC = join(ROOT, "SOUL.md");
process.env.AGENT_SOUL_PATH = SOUL_DOC;

const { buildPersonaPrompt, maybeRunSoulReflection, readSoulDocForUi, updateSoulDocLine } = await import(
  "../src/agent/soul-store.js"
);

const soulDir = join(ROOT, "profile", "soul");
const ACTOR = "tester@example.com";
const actorDir = join(soulDir, "actors", ACTOR);
mkdirSync(actorDir, { recursive: true });
const dispositionPath = join(actorDir, "disposition.md");

function writeSoulDoc(text: string): void {
  writeFileSync(SOUL_DOC, text, "utf8");
  // 与上一秒内连续写入时 mtime 可能相同，显式推后确保缓存失效
  const stamp = new Date(Date.now() + 5000);
  utimesSync(SOUL_DOC, stamp, stamp);
}

function writeDisposition(body: string): void {
  writeFileSync(dispositionPath, body, "utf8");
  const stamp = new Date(Date.now() + 10_000);
  utimesSync(dispositionPath, stamp, stamp);
}

test("buildPersonaPrompt：冻结层正文（剥掉 markdown 标题）+ 称呼 + 默契条目", () => {
  writeSoulDoc("# SOUL\n\n我是 NEXTBOT，球形小机器人。\n\n## 说话\n\n有什么说什么。\n");
  writeDisposition("# 处事层\n\n- 默契度: 处熟了，接得住梗\n- 玩笑尺度: 正常\n");
  const prompt = buildPersonaPrompt({ actorId: ACTOR, userAlias: "王哥" });
  assert.ok(prompt.startsWith("【人格】"));
  assert.ok(prompt.includes("我是 NEXTBOT，球形小机器人。"));
  assert.ok(prompt.includes("有什么说什么。"));
  assert.equal(prompt.includes("# SOUL"), false, "markdown 标题不进 prompt");
  assert.ok(prompt.includes("对方是你的用户，称呼「王哥」。"));
  assert.ok(prompt.includes("- 默契度: 处熟了，接得住梗"));
  assert.ok(prompt.includes("处出来的默契（自然内化，别复述这几行）"));
});

test("buildPersonaPrompt：名字自我认知行排最前（覆盖冻结层里的默认名）", () => {
  writeSoulDoc("我是 NEXTBOT，一个球形小机器人。\n");
  const prompt = buildPersonaPrompt({ actorId: ACTOR, identityLine: "你现在的名字是「小来包」。" });
  const body = prompt.replace(/^【人格】\n/, "");
  assert.ok(body.startsWith("你现在的名字是「小来包」。"), prompt);
});

test("buildPersonaPrompt：用户起的名字替换正文 {{AGENT_NAME}}，未起名时占位句不显示", () => {
  writeSoulDoc("# SOUL\n\n我是 {{AGENT_NAME}}。\n\n你不是聊天机器人。\n");
  const named = buildPersonaPrompt({ actorId: ACTOR, selfName: "小来包" });
  assert.ok(named.includes("我是 小来包。"), named);
  assert.equal(named.includes("{{AGENT_NAME}}"), false, "占位符不得漏进 prompt");
  const unnamed = buildPersonaPrompt({ actorId: ACTOR });
  assert.equal(unnamed.includes("{{AGENT_NAME}}"), false, "没名字时占位符不得漏进 prompt");
  assert.equal(unnamed.includes("我是 "), false, "没名字时占位句直接不显示");
  assert.equal(unnamed.includes("NEXTBOT"), false, "不得回落产品名");
  assert.ok(unnamed.includes("你不是聊天机器人。"), unnamed);
});

test("buildPersonaPrompt：演化层条目在标点处截成一句，残句整条丢掉", () => {
  writeSoulDoc("我是 NEXTBOT。\n");
  writeDisposition(
    [
      "# 处事层",
      "",
      "- 默契度: 处熟了，接得住梗",
      // 生产里真出现过的形态：一条值堆成清单，末尾被硬截在半截括号里
      "- 所在城市: 用户所在城市为兴义（天气按这个城市取数，出差另有目的地时先问一句再切换，别拿默认城市硬套",
      // 40 字内没有任何标点 → 截不出分句，整条丢
      "- 共同梗: 我们俩都管楼下那只橘猫叫肥波而且这个称呼已经从线上蔓延到了线下每次提到都忍不住笑出声",
    ].join("\n"),
  );
  const prompt = buildPersonaPrompt({ actorId: ACTOR });
  assert.ok(prompt.includes("- 默契度: 处熟了，接得住梗"));
  const cityLine = prompt.split("\n").find((l) => l.startsWith("- 所在城市:"));
  assert.ok(cityLine, "所在城市条目应保留截断后的整句");
  const value = cityLine!.slice("- 所在城市:".length + 1);
  assert.ok(value.length <= 40, `截断超量：${value.length}`);
  assert.ok(!value.includes("（"), `不得留半截括号：${value}`);
  assert.equal(prompt.includes("- 共同梗:"), false, "截不出分句的条目应被丢弃");
});

test("buildPersonaPrompt：disposition 手工编辑后跟随更新（mtime 为缓存键）", () => {
  writeSoulDoc("我是 NEXTBOT。\n");
  writeDisposition("# 处事层\n\n- 默契度: 3/5，接得住黑话\n");
  assert.ok(buildPersonaPrompt({ actorId: ACTOR }).includes("- 默契度: 3/5，接得住黑话"));
});

test("未设 AGENT_SOUL_PATH 时回落仓库 agent/SOUL.md（开发态与随包布局）", () => {
  delete process.env.AGENT_SOUL_PATH;
  writeDisposition("# 处事层\n\n- 默契度: 处熟了\n");
  try {
    const prompt = buildPersonaPrompt({ actorId: ACTOR });
    assert.ok(prompt.startsWith("【人格】"));
    assert.ok(prompt.includes("你不是聊天机器人"), `冻结层应来自仓库 SOUL.md：${prompt.slice(0, 80)}`);
    assert.equal(prompt.includes("{{AGENT_NAME}}"), false, "未起名时占位符不得漏进 prompt");
    assert.equal(prompt.includes("你是 NEXTBOT"), false, "未起名时不得回落产品名");
    assert.ok(prompt.includes("能内涵，能话里有话"));
  } finally {
    process.env.AGENT_SOUL_PATH = SOUL_DOC;
  }
});

test("buildPersonaPrompt：处事层按 actor 隔离（A 账号的默契不进 B 的 prompt）", () => {
  writeSoulDoc("我是 {{AGENT_NAME}}。\n");
  const actorA = join(soulDir, "actors", "a@example.com");
  const actorB = join(soulDir, "actors", "b@example.com");
  mkdirSync(actorA, { recursive: true });
  mkdirSync(actorB, { recursive: true });
  writeFileSync(join(actorA, "disposition.md"), "# 处事层\n\n- 称呼习惯: 固定喊他大哥\n", "utf8");
  writeFileSync(join(actorB, "disposition.md"), "# 处事层\n\n- 默契度: 刚认识\n", "utf8");
  const a = buildPersonaPrompt({ actorId: "a@example.com" });
  const b = buildPersonaPrompt({ actorId: "b@example.com" });
  assert.ok(a.includes("固定喊他大哥"), a);
  assert.equal(b.includes("固定喊他大哥"), false, "B 账号不得读到 A 账号的处事层");
  assert.ok(b.includes("刚认识"));
  // 全局旧桶不再参与任何带 actorId 的渲染
  assert.equal(b.includes("王哥"), false);
});

test("冻结层 SOUL.md 也按账号隔离：改 A 的句子不落进 B，模板本身不被改写", () => {
  writeSoulDoc("# SOUL\n\n## 说话\n\n有什么说什么。\n");
  const a = "doc-a@example.com";
  const b = "doc-b@example.com";
  assert.ok(buildPersonaPrompt({ actorId: a }).includes("有什么说什么。"));
  assert.ok(updateSoulDocLine(0, 0, "A 账号专属的一句。", a));
  const aText = buildPersonaPrompt({ actorId: a });
  const bText = buildPersonaPrompt({ actorId: b });
  assert.ok(aText.includes("A 账号专属的一句。"), aText);
  assert.equal(bText.includes("A 账号专属的一句。"), false, "B 不得读到 A 改写后的人格");
  assert.ok(bText.includes("有什么说什么。"), "B 仍读随包模板");
  assert.ok(readFileSync(SOUL_DOC, "utf8").includes("有什么说什么。"), "模板本身不得被账号改写");
});

test("readSoulDocForUi：前端人设隐藏样子(few-shot)，系统提示词仍保留", () => {
  writeSoulDoc(
    "# SOUL\n\n我是 {{AGENT_NAME}}。\n\n## 说话\n\n像打字。\n\n## 分寸\n\n正事认真。\n\n## 样子\n\n对方：在吗\n我：在\n",
  );
  writeDisposition("# 处事层\n\n- 默契度: 正常\n");
  const ui = readSoulDocForUi("ui-view@example.com");
  assert.ok(ui);
  assert.equal(ui.sections.some((s) => s.heading === "样子"), false, "样子段不得下发前端");
  assert.deepEqual(
    ui.sections.map((s) => s.heading),
    ["", "说话", "分寸"],
  );
  const prompt = buildPersonaPrompt({ actorId: "ui-view@example.com", selfName: "小来包" });
  assert.ok(prompt.includes("我是 小来包。"));
  assert.ok(prompt.includes("对方：在吗"), "few-shot 仍必须进系统提示词");
  assert.ok(prompt.includes("我：在"));
});

test("maybeRunSoulReflection：changelog 最近一条不足 7 天 → 冷却跳过", async () => {  writeSoulDoc("我是 NEXTBOT。\n");
  writeDisposition("# 处事层\n\n- 默契度: 刚认识，还不知道你的雷区在哪\n");
  writeFileSync(
    join(actorDir, "changelog.md"),
    "# 演化日志\n- 2026-10-13 更新:默契度 | 证据:「测试」\n",
    "utf8",
  );
  // now 显式传入：冷却判定必须相对日志日期，否则日历一走测试就烂
  const outcome = await maybeRunSoulReflection({
    transcript: "用户: 测试\nAgent: 好的",
    actorId: ACTOR,
    now: new Date("2026-10-16T00:00:00Z"),
  });
  assert.equal(outcome.applied, false);
  assert.equal(outcome.reason, "cooldown");
  // 冷却路径绝不改写 disposition
  assert.match(readFileSync(dispositionPath, "utf8"), /刚认识/);
  assert.ok(existsSync(dispositionPath));
});
