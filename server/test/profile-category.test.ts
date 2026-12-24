import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assignProfileSlots,
  classifyProfileCategories,
  configureProfileCategoryCache,
  fallbackProfileCategory,
  type ProfileCategoryLlmClient,
  type ProfileSlotInput,
} from "../src/agentic-memory/profile-category.js";

const baseSlot: Omit<ProfileSlotInput, "id" | "text"> = {
  sourceType: "user_text",
  sensitivity: "normal",
  pinned: false,
  suppressed: false,
  isNew: false,
  freshness: "hot",
};

test("画像落位：称呼/暂不使用/新学到/较早记录/档案格，一条只落一个位置", () => {
  const items: ProfileSlotInput[] = [
    { ...baseSlot, id: "alias", text: "称呼：王哥", field: "称呼" },
    { ...baseSlot, id: "sup", text: "喜欢喝茶", suppressed: true },
    { ...baseSlot, id: "sprout", text: "关注刘浩存近照", isNew: true, lastConfirmedAt: "2026-12-20T00:00:00Z" },
    { ...baseSlot, id: "pinned-new", text: "喜欢跑步", isNew: true, pinned: true, lastConfirmedAt: "2026-12-21T00:00:00Z" },
    { ...baseSlot, id: "old", text: "喜欢摄影", freshness: "archive" },
    { ...baseSlot, id: "profile", text: "居住地：杭州" },
    // 新但不属于 user_text（例如导入）不进新学到，直接进档案格
    { ...baseSlot, id: "imported", text: "用户住在贵州兴义", isNew: true, sourceType: "import" },
  ];
  const slots = assignProfileSlots(items);
  assert.equal(slots.get("alias"), "alias");
  assert.equal(slots.get("sup"), "suppressed");
  assert.equal(slots.get("sprout"), "sprout");
  assert.equal(slots.get("pinned-new"), "profile");
  assert.equal(slots.get("old"), "archived");
  assert.equal(slots.get("profile"), "profile");
  assert.equal(slots.get("imported"), "profile");
  // 新学到与档案格互斥：一条只出现一次
  assert.equal(slots.get("sprout") === "profile", false);
});

test("画像落位：新学到最多 12 条，其余回落到档案格（不丢也不重复）", () => {
  const items: ProfileSlotInput[] = Array.from({ length: 14 }, (_, i) => ({
    ...baseSlot,
    id: `new-${i}`,
    text: `新习惯 ${i}`,
    isNew: true,
    lastConfirmedAt: `2026-12-${String(28 - i).padStart(2, "0")}T00:00:00.000Z`,
  }));
  const slots = assignProfileSlots(items);
  const sprouts = [...slots.values()].filter((s) => s === "sprout").length;
  const profiles = [...slots.values()].filter((s) => s === "profile").length;
  assert.equal(sprouts, 12);
  assert.equal(profiles, 2);
  // 最近确认的优先留在新学到
  assert.equal(slots.get("new-0"), "sprout");
  assert.equal(slots.get("new-13"), "profile");
});

test("画像落位：切换来源数据里本来就带 suppressed/freshness，不依赖前端判断", () => {
  const slots = assignProfileSlots([
    { ...baseSlot, id: "a", text: "很久没健身了", freshness: "cold" },
    { ...baseSlot, id: "b", text: "喜欢看电影", freshness: "warm" },
  ]);
  assert.equal(slots.get("a"), "archived");
  assert.equal(slots.get("b"), "profile");
});

function fakeClient(categories: string[], counter: { calls: number }): ProfileCategoryLlmClient {
  return {
    chat: {
      completions: {
        create: async () => {
          counter.calls += 1;
          return {
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    items: categories.map((c, i) => ({ i, c })),
                  }),
                },
              },
            ],
          };
        },
      },
    },
  };
}

test("画像语义分格：交给 Agent 归类（含抽象说法）并写缓存，二次读取不再调模型", async () => {
  const dir = await mkdtemp(join(tmpdir(), "profile-category-"));
  process.env.AGENT_USER_PROFILE_DIR = dir;
  const cachePath = join(dir, "profile-categories.json");
  configureProfileCategoryCache({ filePath: cachePath });
  try {
    const counter = { calls: 0 };
    const client = fakeClient(["备注与边界", "备注与边界", "兴趣与习惯"], counter);
    const inputs = [
      { key: "k1", text: "钱要花在刀刃上", section: "备注" },
      { key: "k2", text: "别人借的钱一定写清楚", section: "备注" },
      { key: "k3", text: "刘浩存、鞠婧祎、成龙", field: "兴趣" },
    ];
    const first = await classifyProfileCategories("actor-cat", inputs, { client, model: "fake-model" });
    assert.equal(counter.calls, 1);
    assert.equal(first.get("k1"), "备注与边界");
    assert.equal(first.get("k2"), "备注与边界");
    assert.equal(first.get("k3"), "兴趣与习惯");

    const cached = JSON.parse(await readFile(cachePath, "utf8"));
    assert.ok(Object.keys(cached).length >= 3, "分类结果应写入缓存");

    // 第二次（新会话）同样内容：命中缓存，不再调用模型
    const counter2 = { calls: 0 };
    const second = await classifyProfileCategories("actor-cat", inputs, {
      client: fakeClient([], counter2),
      model: "fake-model",
    });
    assert.equal(counter2.calls, 0);
    assert.equal(second.get("k1"), "备注与边界");
    assert.equal(second.get("k3"), "兴趣与习惯");
  } finally {
    configureProfileCategoryCache(null);
    delete process.env.AGENT_USER_PROFILE_DIR;
    await rm(dir, { recursive: true, force: true });
  }
});

test("画像语义分格：模型失败/非法类别时按字段与分区结构化降级，不阻塞读模型", async () => {
  const dir = await mkdtemp(join(tmpdir(), "profile-category-fallback-"));
  process.env.AGENT_USER_PROFILE_DIR = dir;
  configureProfileCategoryCache({ filePath: join(dir, "profile-categories.json") });
  try {
    const failing: ProfileCategoryLlmClient = {
      chat: {
        completions: {
          create: async () => {
            throw new Error("model down");
          },
        },
      },
    };
    const out = await classifyProfileCategories(
      "actor-fb",
      [
        { key: "f1", text: "居住地：杭州", field: "居住地", section: "基本信息" },
        { key: "f2", text: "喜欢游泳", section: "兴趣与习惯" },
        { key: "f3", text: "说话别绕弯子", section: "沟通偏好" },
        { key: "f4", text: "一些难以判断的话", section: "基本信息" },
      ],
      { client: failing, model: "fake" },
    );
    assert.equal(out.get("f1"), "居住与位置");
    assert.equal(out.get("f2"), "兴趣与习惯");
    assert.equal(out.get("f3"), "沟通偏好");
    assert.equal(out.get("f4"), "其他");

    // 模型给出非法类别名 → 丢弃并按降级处理
    const counter = { calls: 0 };
    const badClient = fakeClient(["胡编的类别"], counter);
    const bad = await classifyProfileCategories(
      "actor-fb",
      [{ key: "b1", text: "宠物：猫叫年糕", field: "宠物", section: "基本信息" }],
      { client: badClient, model: "fake" },
    );
    assert.equal(bad.get("b1"), "兴趣与习惯", "字段 宠物 降级到兴趣与习惯");
    assert.equal(fallbackProfileCategory({ field: "备注", section: "" }), "备注与边界");
  } finally {
    configureProfileCategoryCache(null);
    delete process.env.AGENT_USER_PROFILE_DIR;
    await rm(dir, { recursive: true, force: true });
  }
});