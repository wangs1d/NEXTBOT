/**
 * 兼容门面（2026-12-07 收敛）。
 *
 * 曾是 recommendation 自带的原子 JSON 持久化副本（头注释明写"与宿主 persist-file
 * 同策略"，即已知重复）。实现已统一到 kernel/json-store.ts，此处仅转发。
 *
 * **新代码请直接从 `kernel/json-store.js` 导入**。
 */
export { readJson, writeJson, writeJsonStrict } from "../kernel/json-store.js";
