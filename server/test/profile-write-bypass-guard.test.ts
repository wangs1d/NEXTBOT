/**
 * 画像写盘旁路守卫（2026-12-02 收口配套）。
 *
 * 「重复写入」之所以反复复发，根因是判据再准也挡不住新加的写盘旁路。
 * 这个测试把「谁可以写 USER_PROFILE.md」从口头约定变成可断言的事实：
 * 扫描 src 下所有 .ts，只允许唯一落盘口与 store 自身出现 store.write 调用。
 *
 * 新增写方时，要么改走 commitProfileWrite，要么显式加进 ALLOWED —— 后者
 * 应当在 PR 里被看到并解释理由，而不是悄悄绕过同一性判定。
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// 源码根目录：常规运行取本文件相对路径；转译器/打包环境可用 env 覆盖。
const SRC =
  process.env.PROFILE_GUARD_SRC_DIR?.trim() ||
  join(fileURLToPath(new URL(".", import.meta.url)), "..", "src");

/** 允许直接调用 UserProfileStore.write 的文件（相对 src，posix 路径） */
const ALLOWED: readonly string[] = [
  // 唯一落盘口自身
  "services/user-personalization/profile-write-commit.ts",
  // 契约缺省降级路径（未装配 commit 的脚本/测试）；运行时已在装配层注入 commit
  "services/user-personalization/profile-fact-authority.ts",
];

/**
 * 匹配「对画像 store 的直写」。
 *
 * 只认画像专属的接收者名（profileStore）或标注了 UserProfileStore 的变量，
 * 不按裸 `store.write(` 匹配——别的存储也叫 store（如 browser-handoff 的
 * 任务存储），泛匹配会误报。
 */
const DIRECT_WRITE = /\bprofileStore\s*\.\s*write\s*\(|: UserProfileStore\b[\s\S]{0,120}?\bstore\s*\.\s*write\s*\(/;

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...listTsFiles(full));
    else if (entry.endsWith(".ts")) out.push(full);
  }
  return out;
}

function toPosix(p: string): string {
  return p.split(sep).join("/");
}

test("画像写盘旁路守卫：仅允许唯一落盘口直写 USER_PROFILE.md", () => {
  const offenders: string[] = [];
  for (const file of listTsFiles(SRC)) {
    const rel = toPosix(relative(SRC, file));
    if (ALLOWED.includes(rel)) continue;
    const text = readFileSync(file, "utf8");
    if (DIRECT_WRITE.test(text)) offenders.push(rel);
  }
  assert.deepEqual(
    offenders,
    [],
    `以下文件绕过 commitProfileWrite 直写画像（请改走唯一落盘口，或显式加入 ALLOWED）: ${offenders.join(", ")}`,
  );
});

test("唯一落盘口确实在使用 assertMemoryWriter 做越权校验", () => {
  const text = readFileSync(join(SRC, "services/user-personalization/profile-write-commit.ts"), "utf8");
  assert.match(text, /assertMemoryWriter\(\s*"user_profile"/);
});
