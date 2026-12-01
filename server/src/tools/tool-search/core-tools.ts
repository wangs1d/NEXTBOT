import { TOOL_DISCOVER_NAME, TOOL_INVOKE_NAME } from "./bridge-tools.js";

/** 检索桥：只有 tool_discover 走"检索 + 加载 schema"分支（执行仍走普通工具管线）。 */
export const TOOL_SEARCH_BRIDGE_NAMES = new Set<string>([TOOL_DISCOVER_NAME]);

export function isToolSearchBridgeName(name: string): boolean {
  return TOOL_SEARCH_BRIDGE_NAMES.has(name);
}

/**
 * 工具面的元工具（发现 + 调度）：不是业务能力，不计入"召回注入"统计，
 * 也不该被可见面预算当成可淘汰的命中工具。2026-12-01 随 P1-2 引入 tool_invoke。
 */
export const TOOL_FACE_META_NAMES = new Set<string>([TOOL_DISCOVER_NAME, TOOL_INVOKE_NAME]);

export function isToolFaceMetaName(name: string): boolean {
  return TOOL_FACE_META_NAMES.has(name);
}
