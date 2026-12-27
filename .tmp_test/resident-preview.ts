/**
 * 用线上真实事实（2026-12-27 从 ECS memory-primary.db 导出的谓词/值）离线预览
 * 常驻核心画像块的渲染结果，以及组装进 prompt 后的稳定层位置。
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { buildResidentCoreProfile } from "../server/src/agent/resident-profile.js";
import { assembleSystemPrompt } from "../server/src/agent/prompt-assembler.js";
import { MemoryPrimaryService } from "../server/src/memory-primary/service.js";
import { MemoryPrimaryStore } from "../server/src/memory-primary/store.js";

const dir = mkdtempSync(join(tmpdir(), "nb-resident-preview-"));
const store = new MemoryPrimaryStore(join(dir, "memory-primary.db"));
const primary = new MemoryPrimaryService(store);
const actor = "2378709729@qq.com";

const seeds: Array<[string, string, string?]> = [
  ["称呼", "大哥"],
  ["沟通偏好", "用语音回复"],
  ["沟通偏好", "不喜欢一味顺从道歉，希望Agent有主见、敢顶他，反感“舔”式回应"],
  ["沟通偏好", "称呼Agent为‘king’，也常喊他‘小弟’"],
  ["老婆", "刘浩存"],
  ["姓名", "王铭川"],
  ["年龄", "20岁"],
  ["居住地", "贵州兴义下午屯九华苑"],
  ["爱好", "喜欢GTA6，关注主机版上线进度"],
  ["持仓", "航天电子，近期亏损腰斩、闲钱紧张"],
  ["备注", "在做 next Bot 项目，注册企业名中，计划成立AI科技公司"],
];

for (const [predicate, value, category] of seeds) {
  primary.recordFact(actor, {
    entity: "user",
    predicate,
    value,
    temporal: "current",
    confidence: 0.95,
    manual: true,
    sourceRef: "preview",
    category: category ?? null,
  } as never);
}
const active = primary.listFacts(actor, { status: "active", limit: 500 });
const profile = buildResidentCoreProfile(active);
console.log("── resident block ──");
console.log(profile.block);
console.log("revision:", profile.revision, "| factIds:", profile.factIds.length, "| fingerprints:", profile.fingerprints.length);

const assembled = assembleSystemPrompt("你是助理。", {
  persona: "【人格】\n…",
  residentProfile: profile.block,
  memoryCurrentState: "【当前状态】\n- 最近按问句召回的一条",
} as never);
console.log("\n── stable tail ──");
console.log(assembled.stableSystemPrompt.slice(-420));
console.log("\nresident in dynamic?", (assembled.dynamicSystemPrompt ?? "").includes("【常驻画像】"));
store.close();
process.exit(0);