/**
 * 画像写入同一性层测试（2026-12-02 根修配套）。
 *
 * 覆盖三层同一性：
 *  - 字段路由：带「字段：值」的行，落位由注册表决定（居住地→location）；
 *  - 字段单行制：同 section 同字段 latest-wins，值相同幂等丢弃；
 *  - 语义同一性：相似即同一条事实——同分区替换、跨分区丢弃；
 *  - 嵌入端点不可用时降级为归一文本去重（不误杀新事实）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { resolveProfileWriteIdentity } from "../src/services/user-personalization/profile-write-identity.js";
import type { ProfileOp } from "../src/brain/user-profile-aggregator.js";

const PROFILE = [
  "# 用户画像",
  "",
  "## 基本信息",
  "",
  "- 姓名：王铭川",
  "- 年龄：20岁",
  "",
  "## 居住与位置",
  "",
  "- 居住地：贵州兴义下午屯九华苑",
  "",
  "## 兴趣与习惯",
  "",
  "- 喜欢GTA6，关注主机版上线进度",
  "- 爱看刘浩存、刘亦菲、鞠婧祎等女星照片",
  "",
  "## 沟通偏好",
  "",
  "- 语气风格：自然均衡（系统会根据对话自动调整）",
  "",
  "## 备注",
  "",
  "- 在做 next Bot 项目",
  "",
].join("\n");

const add = (section: ProfileOp["section"], line: string): ProfileOp => ({
  op: "ADD",
  section,
  line,
  match: "",
});

test("字段路由：居住地声明写进兴趣分区 → 注册表改判为 location", async () => {
  const { ops, decisions } = await resolveProfileWriteIdentity(PROFILE, [
    add("interest", "居住地：贵阳市观山湖区"),
  ], async () => null);
  assert.equal(ops.length, 1);
  assert.equal(ops[0]!.section, "location");
  assert.ok(decisions.some((d) => d.includes("字段路由")));
});

test("字段单行制：同字段不同值 = 原位替换（UPDATE），值相同 = 幂等丢弃", async () => {
  const replaced = await resolveProfileWriteIdentity(PROFILE, [
    add("basic", "年龄：21岁"),
  ], async () => null);
  assert.equal(replaced.ops.length, 1);
  assert.equal(replaced.ops[0]!.op, "UPDATE");
  assert.equal(replaced.ops[0]!.match, "年龄：20岁");
  assert.equal(replaced.ops[0]!.line, "年龄：21岁");

  const dropped = await resolveProfileWriteIdentity(PROFILE, [
    add("basic", "年龄：20岁"),
  ], async () => null);
  assert.equal(dropped.ops.length, 0, "值相同直接丢弃，不追加");
});

test("归一幂等（无标签行）：标点差异的同一行不重复追加（嵌入端点不可用也拦得住）", async () => {
  const { ops, semanticUsed } = await resolveProfileWriteIdentity(PROFILE, [
    add("interest", "喜欢GTA6，关注主机版上线进度！"),
  ], async () => null);
  assert.equal(semanticUsed, false, "端点不可用已降级");
  assert.equal(ops.length, 0, "归一相同 = 同一行，丢弃");
});

test("语义同一性：同分区相似行 → 原位替换；跨分区相似 → 丢弃", async () => {
  // fake embedder：把指定文本对映射到同向向量，其余正交
  const SAME = new Set(["喜欢玩开放世界大作", "喜欢GTA6，关注主机版上线进度"]);
  const embed = async (texts: string[]) =>
    texts.map((t) => (SAME.has(t) ? [1, 0, 0] : [0, 1, 0]));

  // 兴趣分区已有「喜欢GTA6…」，新行「喜欢玩开放世界大作」与它同向 → 同分区替换
  const sameSection = await resolveProfileWriteIdentity(PROFILE, [
    add("interest", "喜欢玩开放世界大作"),
  ], embed);
  assert.equal(sameSection.ops.length, 1);
  assert.equal(sameSection.ops[0]!.op, "UPDATE");
  assert.equal(sameSection.ops[0]!.match, "喜欢GTA6，关注主机版上线进度");
  assert.ok(sameSection.semanticUsed);

  // 备注已有「喜欢玩开放世界大作」，兴趣分区再来一条 → 跨分区丢弃
  const noteProfile = PROFILE.replace("- 在做 next Bot 项目", "- 喜欢玩开放世界大作");
  const cross = await resolveProfileWriteIdentity(noteProfile, [
    add("interest", "喜欢玩开放世界大作"),
  ], embed);
  assert.equal(cross.ops.length, 0, "事实已在库里，不新增第二份");
});

test("降级路径：端点不可用且无归一重复 → 原样放行（不误杀新事实）", async () => {
  const { ops, semanticUsed } = await resolveProfileWriteIdentity(PROFILE, [
    add("interest", "喜欢在周末骑摩托车跑山"),
  ], async () => null);
  assert.equal(semanticUsed, false);
  assert.equal(ops.length, 1);
  assert.equal(ops[0]!.op, "ADD");
  assert.equal(ops[0]!.line, "喜欢在周末骑摩托车跑山");
});

test("UPDATE/DELETE 原样透传（定位的是既有行，不参与同一性改判）", async () => {
  const ops: ProfileOp[] = [
    { op: "UPDATE", section: "interest", line: "喜欢GTA7", match: "喜欢GTA6" },
    { op: "DELETE", section: "note", match: "next Bot 项目" },
  ];
  const { ops: out } = await resolveProfileWriteIdentity(PROFILE, ops, async () => null);
  assert.deepEqual(out, ops);
});
