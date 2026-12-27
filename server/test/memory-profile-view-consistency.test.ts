import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { createMemoryPrimaryService, MemoryWriteGateway } from "../src/memory-primary/index.js";
import {
  applyProfileMarkdownDiff,
  profileSectionForFact,
  renderUserProfileMarkdown,
} from "../src/memory-primary/profile-view.js";

test("画像投影：多值事实完整保留，理解单列且不写死系统样板行", () => {
  const dir = mkdtempSync(join(tmpdir(), "nb-profile-view-"));
  const primary = createMemoryPrimaryService(join(dir, "memory-primary.db"));
  const gw = new MemoryWriteGateway(primary);
  const actor = "inst_profile_view_test";
  for (const [predicate, value, extra] of [
    ["称呼", "周哥", {}],
    ["沟通偏好", "不喜欢听大道理，喜欢直接", {}],
    ["饮食偏好", "爱喝冰美式", {}],
    ["饮食偏好", "不吃香菜", {}],
    ["理解·压力", "压力大时想有人陪着聊两句", { category: "understanding", epistemic: "inferred", confidence: 0.78, metadata: { kind: "understanding", topic: "压力" } }],
  ] as const) {
    const r = gw.writeFact(actor, { entity: "user", predicate, value, temporal: "current", manual: true, sourceRef: "test", ...extra } as any);
    assert.equal(r.ok, true, `write ${predicate} failed`);
  }
  const active = primary.listFacts(actor, { status: "active", limit: 50 });
  const understanding = active.find((f) => f.predicate === "理解·压力")!;
  assert.equal(profileSectionForFact(understanding), "理解与印象");

  const md = renderUserProfileMarkdown(primary, actor);
  assert.match(md, /爱喝冰美式/);
  assert.match(md, /不吃香菜/);
  assert.match(md, /## 理解与印象/);
  assert.match(md, /理解（推测，未必准）/);
  assert.doesNotMatch(md, /语气风格|回复偏好/);

  // 同内容回写不得误删主库多值事实
  const diff = applyProfileMarkdownDiff(primary, actor, md, md);
  assert.equal(diff.forgotten, 0);
  assert.equal(primary.listFacts(actor, { status: "active", limit: 50 }).length, 5);
  primary.store.close();
});