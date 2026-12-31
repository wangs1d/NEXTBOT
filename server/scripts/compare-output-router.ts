/**
 * 输出路由根修 · 优化前后效果对比（可复现脚本）
 *
 * 用法（在 server/ 下）：
 *   node --import tsx scripts/compare-output-router.ts
 *
 * 做法：
 *   - 「优化前」：从 git HEAD 取出旧 stream-chat-helpers.ts 的四个分散判据
 *     （extractJsonToolCalls / createStreamJsonToolCallSanitizer /
 *       detectToolProtocolResidue / sanitizeAssistantVisibleText）真实执行；
 *   - 「优化后」：走新单一判定核（流式守卫 + finalizeAssistantVisibleOutput）；
 *   - 样本：2026-12-28 晚新用户 2282178194 真实漏出原文 + 合法/普通/截断对照样本；
 *   - 流式按 1 字符分片（最坏切分），输出逐项对比表。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  createStreamJsonToolCallSanitizer as newStreamGuard,
  detectToolProtocolResidue as newDetect,
  extractJsonToolCalls as newExtract,
  finalizeAssistantVisibleOutput,
} from "../src/external-model/stream-chat-helpers.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const serverRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(serverRoot, "..");

const KNOWN_TOOLS = ["web_search", "web_fetch", "calendar", "background_task"];

/** 事故原文：2282178194 22:48:58 漏成 102 字符气泡（query 为字面 \u 非法转义） */
const INCIDENT_BAD_JSON = String.raw`{"type": "function", "name": "web_search", "parameters": {"action": "web", "query": "\u\uf\ue00\ueb"}}`;
const VALID_TYPE_FIRST_JSON =
  '{"type": "function", "name": "web_search", "parameters": {"action": "web", "query": "今天天气"}}';

type Sample = { id: string; label: string; text: string };

const SAMPLES: Sample[] = [
  { id: "S1", label: "事故原文（坏 \\u 转义 JSON 工具调用）", text: INCIDENT_BAD_JSON },
  {
    id: "S2",
    label: "前置语 + 事故原文 + 尾句",
    text: `我帮你查一下。\n${INCIDENT_BAD_JSON}\n稍等。`,
  },
  {
    id: "S3",
    label: "合法 JSON 工具调用（首键 type）",
    text: `我查一下。\n${VALID_TYPE_FIRST_JSON}`,
  },
  { id: "S4", label: "普通 JSON 正文数据", text: '数据是 {"city":"北京","temp":3} 完毕' },
  { id: "S5", label: "坏花括号但不是工具调用", text: "写法像这样 {a: 1, } 就行" },
  {
    id: "S6",
    label: "截断的工具调用 JSON（未闭合）",
    text: '我先查 {"type":"function","name":"web_search","parameters":{"q":"今天天气',
  },
];

function chunkBy(text: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size) out.push(text.slice(i, i + size));
  return out;
}

type LegacyHelpers = {
  createStreamJsonToolCallSanitizer: (opts?: { knownToolNames?: string[] }) => {
    feed: (d: string) => string;
    flush: () => string;
  };
  detectToolProtocolResidue: (text: string, opts?: { knownToolNames?: string[] }) => boolean;
  extractJsonToolCalls: (
    text: string,
    opts?: { knownToolNames?: string[] },
  ) => Array<{ name?: string; argumentsChunk?: string }>;
  sanitizeAssistantVisibleText: (text: string, opts?: { knownToolNames?: string[] }) => string;
};

async function loadLegacyHelpers(): Promise<{ legacy: LegacyHelpers; cleanup: () => void }> {
  const rel = "server/src/external-model/stream-chat-helpers.ts";
  const src = execFileSync("git", ["show", `HEAD:${rel}`], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  // 旧文件放回同目录（相对导入 ../utils/protocol-markers.js 才能解析）
  const tmpDir = path.join(serverRoot, "src", "external-model");
  const tmpFile = path.join(tmpDir, `__legacy_router_${process.pid}.ts`);
  if (!existsSync(tmpDir)) mkdirSync(tmpDir, { recursive: true });
  writeFileSync(tmpFile, src, "utf8");
  const mod = (await import(pathToFileURL(tmpFile).href)) as unknown as LegacyHelpers;
  return {
    legacy: mod,
    cleanup: () => {
      try {
        rmSync(tmpFile, { force: true });
      } catch {
        /* ignore */
      }
    },
  };
}

function runLegacy(legacy: LegacyHelpers, text: string) {
  const stream = legacy.createStreamJsonToolCallSanitizer({ knownToolNames: KNOWN_TOOLS });
  let streamed = "";
  for (const c of chunkBy(text, 1)) streamed += stream.feed(c);
  streamed += stream.flush();
  // 旧出口链：detect 只打告警，sanitize 是唯一文本出口
  const detected = legacy.detectToolProtocolResidue(streamed, { knownToolNames: KNOWN_TOOLS });
  const visible = legacy.sanitizeAssistantVisibleText(streamed, { knownToolNames: KNOWN_TOOLS });
  const calls = legacy.extractJsonToolCalls(text, { knownToolNames: KNOWN_TOOLS });
  return { detected, visible, calls: calls.length, leaked: /\bweb_search\b|"type"\s*:\s*"function"|\\u/.test(visible) };
}

function runNew(text: string) {
  const stream = newStreamGuard({ knownToolNames: KNOWN_TOOLS });
  let streamed = "";
  for (const c of chunkBy(text, 1)) streamed += stream.feed(c);
  streamed += stream.flush();
  const preDetected = newDetect(text, { knownToolNames: KNOWN_TOOLS });
  const finalized = finalizeAssistantVisibleOutput(streamed, {
    site: "compare",
    knownToolNames: KNOWN_TOOLS,
  });
  const calls = newExtract(text, { knownToolNames: KNOWN_TOOLS });
  // 新链路的违规来自两段：流式守卫扣留 + 出口终判（真实服务里流式段由
  // consumeNormalizedStream 统一记 stream 埋点，这里合并展示）
  const allViolations = [...stream.getViolations(), ...finalized.violations];
  return {
    preDetected,
    visible: finalized.text,
    calls: calls.length,
    violations: allViolations.map(
      (v) => `${v.kind}${v.recoveredCallName ? `(${v.recoveredCallName})` : ""}`,
    ),
    streamLeakInGuard: stream.getViolations().length,
    leaked: /\bweb_search\b|"type"\s*:\s*"function"|\\u/.test(finalized.text),
  };
}

function esc(s: string): string {
  const clipped = s.length > 66 ? `${s.slice(0, 63)}…` : s;
  return clipped.length === 0 ? "（空）" : clipped.replace(/\n/g, "\\n");
}

async function main() {
  const { legacy, cleanup } = await loadLegacyHelpers();
  try {
    const rows: string[] = [];
    const detail: Array<Record<string, unknown>> = [];
    for (const s of SAMPLES) {
      const before = runLegacy(legacy, s.text);
      const after = runNew(s.text);
      detail.push({ id: s.id, label: s.label, before, after });
      rows.push(
        [
          s.id,
          s.label,
          before.leaked ? "❌ 原文漏成气泡" : "✅ 未漏",
          esc(before.visible),
          `工具提取=${before.calls} · detect=${before.detected}`,
          after.leaked ? "❌ 仍漏" : "✅ 0 泄漏",
          esc(after.visible),
          `工具提取=${after.calls} · violations=[${after.violations.join(", ")}]`,
        ].join(" | "),
      );
    }
    console.log("| 样本 | 场景 | 优化前泄漏 | 优化前气泡文本（1字符分片流式+旧出口） | 优化前提取/检测 | 优化后泄漏 | 优化后气泡文本 | 优化后提取/违规 |");
    console.log("|---|---|---|---|---|---|---|---|");
    for (const r of rows) console.log(`| ${r} |`);
    const outFile = path.join(__dirname, "results", "output-router-compare.json");
    writeFileSync(outFile, JSON.stringify(detail, null, 2), "utf8");
    console.log(`\n明细已写入 ${outFile}`);
  } finally {
    cleanup();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});