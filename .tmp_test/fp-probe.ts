import { conversationFingerprint } from "../server/src/agent/turn-context-compiler.ts";
const base = conversationFingerprint("我出来散步了。");
for (const s of [
  "我出来散步了",
  "我出来散步了。",
  "用户：我出来散步了。",
  "- [2026/12/25 周四 20:07] 用户：我出来散步了。",
  "（2026-12-25）我出来散步了。",
  "[日志固化 2026-12-25 20:07·用户] 我出来散步了。",
  "日志固化 2026-12-25 20:07·用户：我出来散步了。",
]) {
  const fp = conversationFingerprint(s);
  console.log(fp === base ? "MATCH " : "MISS  ", JSON.stringify(s), fp);
}
