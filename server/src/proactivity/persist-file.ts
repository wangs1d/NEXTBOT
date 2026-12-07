/**
 * 兼容门面（2026-12-07 收敛）。
 *
 * 本文件曾是 proactivity 的私有 JSON 落盘工具，但被 40+ 个模块 import，实际上
 * 早已是全局基础设施——位置在 proactivity 下属于历史意外。实现已迁至
 * kernel/json-store.ts，这里只做转发，避免一次性改动 40 个调用点。
 *
 * **新代码请直接从 `kernel/json-store.js` 导入**，别再从这里拿。
 */
export { readJson, writeJson, writeJsonStrict } from "../kernel/json-store.js";
