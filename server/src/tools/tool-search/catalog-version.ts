import type { ChatCompletionTool } from "openai/resources/chat/completions";
import { getToolIntentMetadata } from "./intent-metadata.js";

/** 保留导出：其他地方仍用它做确定性序列化（例如图签名）。 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

/**
 * 全量工具面的内容签名（缓存/代际判定的键）。
 *
 * 2026-12-01 重写：此前每轮对全部工具做 `canonicalJson` 深拷贝 + 数组排序 +
 * 一次大字符串 sha256，且每轮调用两次（builtin + extra）。176 个工具时是几十 KB
 * 级临时分配，1000 个工具就是 MB 级，全部落在事件循环上。
 *
 * 现改为**流式双通道哈希**：
 *   - 不构造中间字符串（对象按 key 排序后直接喂字符）；
 *   - 不做全局排序：每个工具的哈希按「和 + 计数」合并，天然与顺序无关
 *     （与旧实现同一契约：同集合不同顺序 → 同签名）；
 *   - intent 元数据仍计入（改别名/例句必须让缓存失效）。
 *
 * 冲突概率：两条独立 32 位通道 + 计数，足以做进程内缓存键；它不是安全边界
 * （签名不参与鉴权），也不写进任何持久化契约。
 */
export function computeToolsSignature(tools: ChatCompletionTool[], contextVersion = ""): string {
  const list = tools ?? [];
  const memo = _signatureMemo.get(list);
  if (memo && memo.contextVersion === contextVersion) return memo.signature;

  let sumA = 0;
  let sumB = 0;
  let count = 0;
  for (const tool of list) {
    const state: HashState = { a: 0x811c9dc5, b: 0x9e3779b9 };
    hashString(state, tool.type ?? "");
    if (tool.type === "function") {
      hashString(state, tool.function?.name ?? "");
      hashString(state, tool.function?.description ?? "");
      hashValue(state, tool.function?.parameters);
      hashValue(state, getToolIntentMetadata(tool.function?.name ?? ""));
    }
    sumA = (sumA + state.a) >>> 0;
    sumB = (sumB + state.b) >>> 0;
    count += 1;
  }
  const signature = `${count}:${sumA.toString(16)}:${sumB.toString(16)}:${hashOfString(contextVersion)}`;
  // 数组身份 memo：同一份数组（如模块级缓存的内置工具）重复调用零成本。
  // 数组内容若被原地修改，身份不变 → 这里返回旧签名；工具面按构造即为不可变
  // （每次变更都会新建数组），故以身份为键是安全的。
  _signatureMemo.set(list, { signature, contextVersion });
  return signature;
}

const _signatureMemo = new WeakMap<
  readonly ChatCompletionTool[],
  { signature: string; contextVersion: string }
>();

type HashState = { a: number; b: number };

function hashString(state: HashState, value: string): void {
  let a = state.a;
  let b = state.b;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    a = Math.imul(a ^ code, 16777619) >>> 0;
    b = Math.imul(b ^ (code + i), 2246822519) >>> 0;
  }
  // 边界符：避免 ("ab","c") 与 ("a","bc") 同构。
  state.a = Math.imul(a ^ 0x1f, 16777619) >>> 0;
  state.b = Math.imul(b ^ 0x9e3779b9, 2246822519) >>> 0;
}

function hashValue(state: HashState, value: unknown): void {
  if (value === null || value === undefined) {
    hashString(state, "\u0000null");
    return;
  }
  switch (typeof value) {
    case "string":
      hashString(state, value);
      return;
    case "number":
      hashString(state, `#${Number.isFinite(value) ? value : "nan"}`);
      return;
    case "boolean":
      hashString(state, value ? "\u0001t" : "\u0001f");
      return;
    case "bigint":
      hashString(state, `#${value.toString()}`);
      return;
    case "object": {
      if (Array.isArray(value)) {
        hashString(state, "\u0002[");
        for (const item of value) hashValue(state, item);
        hashString(state, "\u0002]");
        return;
      }
      if (value instanceof Date) {
        hashString(state, value.toISOString());
        return;
      }
      hashString(state, "\u0003{");
      const record = value as Record<string, unknown>;
      // 对象内部仍按 key 排序：属性顺序不应影响语义。
      for (const key of Object.keys(record).sort()) {
        hashString(state, key);
        hashValue(state, record[key]);
      }
      hashString(state, "\u0003}");
      return;
    }
    default:
      return;
  }
}

function hashOfString(value: string): string {
  const state: HashState = { a: 0x811c9dc5, b: 0x9e3779b9 };
  hashString(state, value);
  return `${state.a.toString(16)}${state.b.toString(16)}`;
}
