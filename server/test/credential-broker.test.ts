// 凭证保险箱（2026-12-11）：明文不落盘、不进模型上下文，只在执行边界注入。
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { CredentialBroker } from "../src/security/credential-broker.js";

const T0 = new Date(2026, 11, 11, 12, 0, 0).getTime();

test("凭证加密落盘：文件里看不到明文，reveal 只在宿主侧可用", () => {
  const dir = mkdtempSync(join(tmpdir(), "nextbot-cred-"));
  try {
    const broker = new CredentialBroker({ dataDir: dir, nowFn: () => T0 });
    const meta = broker.put("u1", "mail", "password", "super-secret-123");
    assert.equal(meta.connector, "mail");
    assert.equal(meta.name, "password");

    const disk = readFileSync(join(dir, "credentials.json"), "utf8");
    assert.ok(!disk.includes("super-secret-123"), "磁盘上不能出现明文");

    assert.equal(
      broker.list("u1").some((c) => c.connector === "mail" && c.name === "password"),
      true,
    );
    assert.equal(broker.reveal("u1", "mail", "password"), "super-secret-123");
    assert.equal(broker.reveal("u2", "mail", "password"), null, "按 actor 隔离");

    const list = broker.list("u1");
    assert.equal(list.length, 1);
    assert.equal("value" in (list[0] as unknown as Record<string, unknown>), false, "元数据不含明文");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("引用替换：嵌套入参里的 $cred:connector:name 在执行边界解析", () => {
  const dir = mkdtempSync(join(tmpdir(), "nextbot-cred-"));
  try {
    const broker = new CredentialBroker({ dataDir: dir, nowFn: () => T0 });
    broker.put("u1", "mail", "password", "p@ss");
    broker.put("u1", "mail", "user", "me@example.com");

    const input = {
      connector: "mail",
      auth: { user: "$cred:mail:user", password: "$cred:mail:password" },
      list: ["$cred:mail:user", "plain"],
      nested: { keep: 1 },
    };
    const resolved = broker.resolveRefs(input, "u1") as typeof input;
    assert.equal(resolved.auth.user, "me@example.com");
    assert.equal(resolved.auth.password, "p@ss");
    assert.equal(resolved.list[0], "me@example.com");
    assert.equal(resolved.list[1], "plain");
    assert.equal(resolved.nested.keep, 1);
    // 不改原对象
    assert.equal(input.auth.password, "$cred:mail:password");

    // 不存在的引用保持原样，让工具如实失败
    const missing = broker.resolveRefs({ x: "$cred:mail:missing" }, "u1") as { x: string };
    assert.equal(missing.x, "$cred:mail:missing");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("删除与更新：更新保留同一 id，删除后不可读", () => {
  const dir = mkdtempSync(join(tmpdir(), "nextbot-cred-"));
  try {
    let now = T0;
    const broker = new CredentialBroker({ dataDir: dir, nowFn: () => now });
    const first = broker.put("u1", "sms", "token", "old");
    now += 1000;
    const second = broker.put("u1", "sms", "token", "new");
    assert.equal(first.id, second.id, "同 connector+name 更新而非新增");
    assert.equal(broker.reveal("u1", "sms", "token"), "new");

    assert.equal(broker.delete("u1", "sms", "token"), true);
    assert.equal(broker.reveal("u1", "sms", "token"), null);
    assert.equal(broker.delete("u1", "sms", "token"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
