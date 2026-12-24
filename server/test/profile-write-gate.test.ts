import assert from "node:assert/strict";
import test from "node:test";

import {
  classifyProfileWriteOp,
  filterProfileWriteOps,
  isManualProfileOp,
  type ProfileWriteGateInput,
} from "../src/brain/profile-write-gate.js";
import type { ClaimMetadata } from "../src/agentic-memory/claim-metadata.js";

function grounded(quote: string, epistemicStatus: ClaimMetadata["epistemicStatus"] = "self_reported"): ClaimMetadata {
  return {
    epistemicStatus,
    verification: "grounded",
    evidence: [{
      id: `ev-${quote}`,
      sourceRef: "turn:1",
      sourceEventId: "turn:1",
      quote,
      start: 0,
      end: quote.length,
    }],
  };
}

function op(over: Partial<ProfileWriteGateInput> & { line: string }): ProfileWriteGateInput {
  return {
    op: "ADD",
    section: "note",
    metadata: grounded(over.line),
    confidence: 0.9,
    ...over,
  };
}

test("写入闸门：稳定自述事实直接落画像", () => {
  assert.equal(classifyProfileWriteOp(op({ section: "location", line: "居住地：杭州", metadata: grounded("我住在杭州") })).destination, "profile");
  assert.equal(classifyProfileWriteOp(op({ section: "communication", line: "沟通偏好：回答简短直接", metadata: grounded("以后回答简短直接") })).destination, "profile");
  assert.equal(classifyProfileWriteOp(op({ section: "interest", line: "喜好：喜欢喝乌龙茶", metadata: grounded("我喜欢喝乌龙茶") })).destination, "profile");
});

test("写入闸门：当下状态与临时安排归事件记忆，不进长期画像", () => {
  assert.equal(classifyProfileWriteOp(op({ line: "备注：今天很累" })).destination, "ephemeral");
  assert.equal(classifyProfileWriteOp(op({ line: "备注：最近加班好忙", metadata: grounded("最近天天加班好忙") })).destination, "ephemeral");
  assert.equal(classifyProfileWriteOp(op({ line: "备注：明天去面试", metadata: grounded("明天去面试") })).destination, "ephemeral");
  assert.equal(classifyProfileWriteOp(op({ line: "备注：现在有点困" })).reason, "transient_state");
});

test("写入闸门：含糊措辞、低置信、推测、非字段契约不进画像", () => {
  assert.equal(classifyProfileWriteOp(op({ line: "喜好：可能喜欢咖啡", metadata: grounded("我可能喜欢咖啡") })).reason, "hedged_wording");
  assert.equal(classifyProfileWriteOp(op({ line: "喜好：喜欢咖啡", confidence: 0.4 })).reason, "low_confidence");
  assert.equal(classifyProfileWriteOp(op({ line: "喜好：喜欢咖啡", metadata: grounded("我好像喜欢咖啡", "inferred") })).reason, "not_self_reported");
  assert.equal(classifyProfileWriteOp(op({ line: "喜欢游泳", metadata: grounded("我喜欢游泳") })).reason, "missing_field_prefix");
  assert.equal(classifyProfileWriteOp(op({ line: "喜好：喜欢咖啡", metadata: { epistemicStatus: "self_reported", verification: "needs_review", evidence: [] } })).reason, "not_grounded");
});

test("写入闸门：DELETE 与用户手动编辑永远放行", () => {
  const del: ProfileWriteGateInput = { op: "DELETE", section: "interest", line: "喜好：咖啡", match: "咖啡" };
  assert.equal(classifyProfileWriteOp(del).destination, "profile");
  const manual: ProfileWriteGateInput = {
    op: "ADD",
    section: "note",
    line: "备注：今天很累",
    confidence: 0.1,
    metadata: {
      epistemicStatus: "self_reported",
      verification: "grounded",
      evidence: [{ id: "e", sourceRef: "profile-manage:user-edit", sourceEventId: "e", quote: "备注：今天很累", start: 0, end: 7 }],
    },
  };
  assert.equal(isManualProfileOp(manual), true);
  assert.equal(classifyProfileWriteOp(manual).destination, "profile");
});

test("写入闸门批量分流：稳定 / 瞬时 / 不确定各归其位", () => {
  const batch: ProfileWriteGateInput[] = [
    op({ section: "location", line: "居住地：成都", metadata: grounded("我住成都") }),
    op({ line: "备注：今天好累" }),
    op({ line: "喜好：好像喜欢咖啡", metadata: grounded("我好像喜欢咖啡") }),
  ];
  const result = filterProfileWriteOps(batch);
  assert.equal(result.accepted.length, 1);
  assert.equal(result.accepted[0]!.line, "居住地：成都");
  assert.equal(result.ephemeral.length, 1);
  assert.equal(result.uncertain.length, 1);
});