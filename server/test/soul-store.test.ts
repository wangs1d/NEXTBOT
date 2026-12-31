/**
 * 唯一人格出口契约测试：
 *   - buildPersonaPrompt = 冻结层（agent/SOUL.md）正文 + 称呼行；不再包含任何处事/记忆设定；
 *   - 文件一改（mtime）即重算；
 * 数据根与 soul 文档都指到临时目录，绝不碰真实 profile。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// getDataDir() 进程内缓存，必须在任何 persona 调用之前定好临时根
const ROOT = join(tmpdir(), `soul-store-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
mkdirSync(ROOT, { recursive: true });
process.env.NEXTBOT_DATA_DIR = ROOT;
const SOUL_DOC = join(ROOT, "SOUL.md");
process.env.AGENT_SOUL_PATH = SOUL_DOC;

const { buildPersonaPrompt, readSoulDocForUi, updateSoulDocLine } = await import(
  "../src/agent/soul-store.js"
);

const soulDir = join(ROOT, "profile", "soul");
const ACTOR = "tester@example.com";

function writeSoulDoc(text: string): void {
  writeFileSync(SOUL_DOC, text, "utf8");
  const stamp = new Date(Date.now() + 5000);
  utimesSync(SOUL_DOC, stamp, stamp);
}

test("buildPersonaPrompt：冻结层正文（剥掉 markdown 标题）+ 称呼，不读任何处事/MEMORY 文件", () => {
  writeSoulDoc("# SOUL\n\n我是 NEXTBOT，球形小机器人。\n\n## 说话\n\n有什么说什么。\n");
  // 即便旧的 disposition.md 还留在账号目录，也绝不能进人格块
  const actorDir = join(soulDir, "actors", ACTOR);
  mkdirSync(actorDir, { recursive: true });
  writeFileSync(join(actorDir, "disposition.md"), "# 处事\n\n- 新雷区: 不该出现\n- 称呼习惯: 固定喊他大哥\n", "utf8");
  const prompt = buildPersonaPrompt({ actorId: ACTOR, userAlias: "王哥" });
  assert.ok(prompt.startsWith("【人格】"));
  assert.ok(prompt.includes("我是 NEXTBOT，球形小机器人。"));
  assert.ok(prompt.includes("有什么说什么。"));
  assert.equal(prompt.includes("# SOUL"), false, "markdown 标题不进 prompt");
  assert.ok(prompt.includes("对方是你的用户，称呼「王哥」。"));
  assert.equal(prompt.includes("不该出现"), false, "disposition 不再进人格");
  assert.equal(prompt.includes("称呼习惯"), false, "disposition 不再进人格");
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

test("buildPersonaPrompt：冻结层文件改动后跟随更新（mtime 为缓存键）", () => {
  writeSoulDoc("我是 NEXTBOT。\n");
  assert.ok(buildPersonaPrompt({ actorId: ACTOR }).includes("我是 NEXTBOT。"));
  writeSoulDoc("我是 NEXTBOT。\n\n新的句子。\n");
  assert.ok(buildPersonaPrompt({ actorId: ACTOR }).includes("新的句子。"));
});

test("未设 AGENT_SOUL_PATH 时回落仓库 agent/SOUL.md（开发态与随包布局）", () => {
  delete process.env.AGENT_SOUL_PATH;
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

test("冻结层 SOUL.md 按账号隔离：改 A 的句子不落进 B，模板本身不被改写", () => {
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
