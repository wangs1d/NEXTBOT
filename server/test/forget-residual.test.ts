import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";

import { StructuredFactStore } from "../src/agentic-memory/structured-fact-store.js";
import { UserUnderstandingStore } from "../src/agentic-memory/user-understanding-store.js";
import { applyProfileOps } from "../src/brain/user-profile-aggregator.js";
import type { ClaimMetadata } from "../src/agentic-memory/claim-metadata.js";
import {
  auditForgetResiduals,
  matchForgetResidual,
  type ResidualProjection,
} from "../src/memory/evaluation/forget-residual.js";

const grounded = (quote: string): ClaimMetadata => ({
  epistemicStatus: "self_reported",
  verification: "grounded",
  evidence: [{ id: `ev-${quote}`, sourceRef: "turn:1", sourceEventId: "turn:1", quote, start: 0, end: quote.length }],
});

function projections(actorId: string, facts: StructuredFactStore, understandings: UserUnderstandingStore): ResidualProjection[] {
  return [
    ...facts.getActiveFacts(actorId).map((fact) => ({
      kind: "fact" as const,
      id: fact.id,
      text: `${fact.field}：${fact.value}`,
      extra: fact.field,
    })),
    ...understandings.getActiveUnderstandings(actorId).map((note) => ({
      kind: "understanding" as const,
      id: note.id,
      text: `${note.topic} ${note.note}`,
      extra: note.topic,
    })),
  ];
}

test("遗忘后各投影残留为零：事实库 / 理解档案 / 画像投影", () => {
  const db = new Database(":memory:");
  const facts = new StructuredFactStore(db);
  const understandings = new UserUnderstandingStore(db);
  const actor = "forget-residual-user";
  try {
    facts.applyFact({
      actorId: actor,
      field: "居住地",
      value: "杭州",
      confidence: 0.9,
      sourceRef: "turn:1",
      metadata: grounded("我住在杭州"),
    }, "StructuredFactStore");
    understandings.applyUnderstanding({
      actorId: actor,
      topic: "居住地",
      note: "用户住在杭州",
      kind: "literal",
      sourceRef: "turn:1",
      metadata: grounded("我住在杭州"),
    });

    const before = projections(actor, facts, understandings);
    assert.ok(before.length >= 2, "写入后应有事实与理解两个投影");
    const beforeReport = auditForgetResiduals(before, { field: "居住地", value: "杭州" });
    assert.equal(beforeReport.residual, before.length, "遗忘前所有目标投影都应被识别");
    assert.equal(beforeReport.residualRate, 1);

    // 遗忘：字段级清除事实 + 理解精确遗忘
    facts.clearFact(actor, "居住地");
    const note = understandings.getActiveUnderstandings(actor).find((item) => item.topic === "居住地");
    assert.ok(note);
    assert.equal(understandings.forgetById(actor, note.id), true);

    const after = projections(actor, facts, understandings);
    const afterReport = auditForgetResiduals(after, { field: "居住地", value: "杭州" });
    assert.equal(afterReport.residual, 0, `遗忘后仍有残留：${afterReport.items.map((item) => `${item.kind}:${item.text}`).join("；")}`);
    // 投影已被清空时没有可扫对象，残留率按 null（不把「没扫到」冒充「已干净」）。
    assert.ok(afterReport.residualRate === null || afterReport.residualRate === 0);
  } finally {
    db.close();
  }
});

test("画像删除投影后不再包含旧值；旧值不被后续复查误判", () => {
  const current = "## 居住与位置\n- 居住地：杭州\n";
  const projected = applyProfileOps(current, [{
    op: "DELETE",
    section: "location",
    line: "",
    match: "居住地",
  }]).profile;
  assert.ok(!projected.includes("杭州"), "删除后画像行不得保留旧值");
  const report = auditForgetResiduals(
    [{ kind: "line", id: "line-1", text: projected }],
    { field: "居住地", value: "杭州" },
  );
  assert.equal(report.residual, 0);
});

test("空目标不误报；部分匹配（如只给字段）按字段命中", () => {
  const item: ResidualProjection = { kind: "line", id: "l", text: "居住地：杭州" };
  assert.equal(matchForgetResidual(item, {}), null);
  assert.equal(matchForgetResidual(item, { field: "居住地" }), "居住地");
  assert.equal(matchForgetResidual({ kind: "line", id: "l2", text: "职业：设计师" }, { field: "居住地", value: "杭州" }), null);
});