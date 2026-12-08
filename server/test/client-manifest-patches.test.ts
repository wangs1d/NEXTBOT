// 清单补丁表解析：差量更新能不能触发全看这里，字段不完整的补丁必须被丢弃
// （客户端拿不到 sha256 就没法校验，放行只会换来一次白下载）。
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { readClientManifest } from "../src/routes/http/client-manifest.js";

function withTempConfig(content: string | null): {
  dir: string;
  cleanup: () => void;
} {
  const dir = mkdtempSync(join(tmpdir(), "manifest-patches-"));
  mkdirSync(join(dir, "config"), { recursive: true });
  if (content !== null) {
    writeFileSync(join(dir, "config", "client-manifest.android.json"), content);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("android 清单：合法补丁保留，字段不完整的补丁丢弃", async () => {
  const { dir, cleanup } = withTempConfig(
    JSON.stringify({
      latest: "0.2.7",
      minVersion: "0.2.0",
      url: "https://cdn.example.com/NEXTBOT.apk",
      notes: "",
      channel: "byok",
      sha256: "full-sha",
      patches: {
        "0.2.6": {
          url: "https://cdn.example.com/0.2.6-to-0.2.7.patch",
          size: 123,
          sha256: "patch-sha",
          baseSize: 456,
        },
        "0.2.5": { url: "https://cdn.example.com/missing-sha.patch", size: 1 },
      },
    }),
  );
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    const manifest = await readClientManifest("android");
    assert.equal(manifest.sha256, "full-sha");
    assert.deepEqual(manifest.patches, {
      "0.2.6": {
        url: "https://cdn.example.com/0.2.6-to-0.2.7.patch",
        size: 123,
        sha256: "patch-sha",
        baseSize: 456,
      },
    });
  } finally {
    process.chdir(cwd);
    cleanup();
  }
});

test("清单文件缺失：照常返回清单，补丁表为空", async () => {
  const { dir, cleanup } = withTempConfig(null);
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    const manifest = await readClientManifest("android");
    assert.equal(manifest.url, "");
    assert.deepEqual(manifest.patches, {});
    assert.equal(manifest.sha256, "");
  } finally {
    process.chdir(cwd);
    cleanup();
  }
});
