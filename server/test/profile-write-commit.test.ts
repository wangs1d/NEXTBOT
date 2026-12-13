/**
 * 画像唯一写入口测试（2026-12-02 收口配套）。
 *
 * 覆盖 commitProfileWrite 的四条契约：
 *  - 越权写入者抛错（与 memory-authority 同一口径）；
 *  - 无变化不写盘（幂等操作不刷新文件）；
 *  - 同 actor 并发写串行执行、不丢更新；
 *  - 写后钩子拿到的是真正落盘的文本。
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { assertMemoryWriter } from "../src/memory/memory-authority.js";
import {
  commitProfileWrite,
  runProfileSerialized,
} from "../src/services/user-personalization/profile-write-commit.js";
import { UserProfileStore } from "../src/services/user-personalization/user-profile-store.js";

const PROFILE = `# 用户画像

## 基本信息

- 称呼：王哥

## 居住与位置

- 居住地：兴义
`;

function withTempStore(fn: (store: UserProfileStore, actorId: string) => Promise<void>) {
  return async () => {
    const dir = mkdtempSync(join(tmpdir(), "profile-commit-"));
    const prev = process.env.AGENT_USER_PROFILE_DIR;
    process.env.AGENT_USER_PROFILE_DIR = dir;
    try {
      const store = new UserProfileStore(dir);
      const actorId = "commit-test@example.com";
      await store.write(actorId, PROFILE);
      await fn(store, actorId);
    } finally {
      if (prev === undefined) delete process.env.AGENT_USER_PROFILE_DIR;
      else process.env.AGENT_USER_PROFILE_DIR = prev;
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

test(
  "越权写入者抛错（user_profile 槽位只认登记过的 producer）",
  withTempStore(async (store, actorId) => {
    assert.throws(
      () => assertMemoryWriter("user_profile", "NotARegisteredWriter"),
      /越权写入 user_profile/,
    );
    await assert.rejects(
      () => commitProfileWrite(store, actorId, () => PROFILE, { writer: "NotARegisteredWriter" }),
      /越权写入 user_profile/,
    );
  }),
);

test(
  "无变化不写盘：返回 changed=false 且文件 mtime 不变",
  withTempStore(async (store, actorId) => {
    const path = store.profilePath(actorId);
    const before = statSync(path).mtimeMs;
    const result = await commitProfileWrite(store, actorId, (md) => md, {
      writer: "UserProfileAggregator",
    });
    assert.equal(result.changed, false);
    assert.equal(statSync(path).mtimeMs, before, "幂等写入不该刷新文件");

    // 显式 write:false 同样跳过落盘
    const skipped = await commitProfileWrite(
      store,
      actorId,
      () => ({ md: `${PROFILE}\n- 不该出现：X\n`, write: false }),
      { writer: "UserProfileAggregator" },
    );
    assert.equal(skipped.changed, false);
    assert.ok(!readFileSync(path, "utf8").includes("不该出现"));
  }),
);

test(
  "真实变更落盘，写后钩子拿到的是落盘后的文本",
  withTempStore(async (store, actorId) => {
    let seen = "";
    const result = await commitProfileWrite(
      store,
      actorId,
      (md) => md.replace("- 称呼：王哥", "- 称呼：王大佬"),
      {
        writer: "UserProfileAggregator",
        afterCommit: (profile, r) => {
          seen = profile;
          assert.equal(r.changed, true);
        },
      },
    );
    assert.equal(result.changed, true);
    assert.ok(result.profile.includes("王大佬"));
    assert.equal(seen, result.profile);
  }),
);

test(
  "同 actor 并发写串行执行，不丢更新",
  withTempStore(async (store, actorId) => {
    // 三路并发，各自 read-modify-write：没有串行会互相覆盖，只剩最后一条
    await Promise.all(
      ["A", "B", "C"].map((tag) =>
        commitProfileWrite(
          store,
          actorId,
          (md) => `${md}- 并发${tag}：记录${tag}\n`,
          { writer: "UserPersonalizationService" },
        ),
      ),
    );
    const after = await store.read(actorId);
    for (const tag of ["A", "B", "C"]) {
      assert.ok(after.includes(`并发${tag}`), `并发写 ${tag} 丢失`);
    }
  }),
);

test("串行链：前一个任务失败不阻断后一个", async () => {
  const actorId = "serial-fail@example.com";
  await assert.rejects(
    () =>
      runProfileSerialized(actorId, async () => {
        throw new Error("boom");
      }),
    /boom/,
  );
  const ok = await runProfileSerialized(actorId, async () => "ok");
  assert.equal(ok, "ok");
});

test(
  "串行临界区内嵌套 commitProfileWrite 同一 actor 不死锁（重入契约）",
  withTempStore(async (store, actorId) => {
    // 聚合器持锁后经唯一落盘口提交同一 actor：内层必须内联执行而非排到自己队尾
    const nested = runProfileSerialized(actorId, () =>
      commitProfileWrite(store, actorId, (md) => `${md}- 居住地：成都\n`, {
        writer: "UserProfileAggregator",
      }),
    );
    const result = await Promise.race([
      nested,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("嵌套提交挂死：同一 actor 的写链自等待")), 2_000).unref(),
      ),
    ]);
    assert.equal(result.changed, true);
    assert.ok((await store.read(actorId)).includes("居住地：成都"));
  }),
);

test("写锁超龄只告警不释放：后续写仍按序排队", async () => {
  const actorId = "stall-warn@example.com";
  const events: string[] = [];
  const warns: string[] = [];
  const prevWarn = console.warn;
  const prevMs = process.env.AGENT_PROFILE_WRITE_STALL_WARN_MS;
  process.env.AGENT_PROFILE_WRITE_STALL_WARN_MS = "20";
  console.warn = (msg?: unknown) => {
    warns.push(String(msg));
  };
  try {
    const first = runProfileSerialized(actorId, async () => {
      events.push("first:start");
      await new Promise((resolve) => setTimeout(resolve, 120));
      events.push("first:end");
    });
    const second = runProfileSerialized(actorId, async () => {
      events.push("second:start");
    });
    await Promise.all([first, second]);
    assert.deepEqual(events, ["first:start", "first:end", "second:start"], "告警不得释放锁");
    assert.ok(
      warns.some((line) => line.includes("写锁持有超龄") && line.includes(actorId)),
      `应打印超龄告警，实际：${warns.join(" | ")}`,
    );
  } finally {
    console.warn = prevWarn;
    if (prevMs === undefined) delete process.env.AGENT_PROFILE_WRITE_STALL_WARN_MS;
    else process.env.AGENT_PROFILE_WRITE_STALL_WARN_MS = prevMs;
  }
});
