// 清单块级差分索引（blockmap）解析：字段不完整的 blockmap 必须丢弃
// （客户端拿不到 sha256 就没法校验整包，放行只会换来一次白下载）。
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
  const dir = mkdtempSync(join(tmpdir(), "manifest-blockmap-"));
  mkdirSync(join(dir, "config"), { recursive: true });
  if (content !== null) {
    writeFileSync(join(dir, "config", "client-manifest.android.json"), content);
  }
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("android 清单：合法 blockmap 保留，字段不完整的 blockmap 丢弃", async () => {
  const { dir, cleanup } = withTempConfig(
    JSON.stringify({
      latest: "0.2.7",
      minVersion: "0.2.0",
      url: "https://cdn.example.com/NEXTBOT.apk",
      notes: "",
      channel: "byok",
      sha256: "full-sha",
      blockmap: {
        url: "https://cdn.example.com/0.2.7-abcd1234.blockmap",
        size: 322612,
        sha256: "bm-sha",
      },
    }),
  );
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    const manifest = await readClientManifest("android");
    assert.equal(manifest.sha256, "full-sha");
    assert.deepEqual(manifest.blockmap, {
      url: "https://cdn.example.com/0.2.7-abcd1234.blockmap",
      size: 322612,
      sha256: "bm-sha",
    });
  } finally {
    process.chdir(cwd);
    cleanup();
  }

  const broken = withTempConfig(
    JSON.stringify({
      latest: "0.2.7",
      minVersion: "0.2.0",
      url: "https://cdn.example.com/NEXTBOT.apk",
      notes: "",
      channel: "byok",
      sha256: "full-sha",
      blockmap: { url: "https://cdn.example.com/missing-sha.blockmap", size: 1 },
    }),
  );
  process.chdir(broken.dir);
  try {
    const manifest = await readClientManifest("android");
    assert.equal(manifest.blockmap, null);
  } finally {
    process.chdir(cwd);
    broken.cleanup();
  }
});

test("清单文件缺失：照常返回清单，blockmap 为空", async () => {
  const { dir, cleanup } = withTempConfig(null);
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    const manifest = await readClientManifest("android");
    assert.equal(manifest.url, "");
    assert.equal(manifest.blockmap, null);
    assert.equal(manifest.sha256, "");
  } finally {
    process.chdir(cwd);
    cleanup();
  }
});

test("ABI 变体：合法变体保留（含各自 blockmap），无 url 的变体丢弃", async () => {
  const { dir, cleanup } = withTempConfig(
    JSON.stringify({
      latest: "0.2.11",
      minVersion: "0.2.0",
      url: "https://cdn.example.com/NEXTBOT.apk",
      notes: "",
      channel: "byok",
      sha256: "fat-sha",
      blockmap: null,
      variants: {
        "arm64-v8a": {
          url: "https://cdn.example.com/NEXTBOT-arm64-v8a.apk",
          sha256: "arm64-sha",
          blockmap: {
            url: "https://cdn.example.com/arm64.blockmap",
            size: 40,
            sha256: "arm64-bm-sha",
          },
        },
        "armeabi-v7a": {
          sha256: "no-url-sha",
          blockmap: null,
        },
      },
    }),
  );
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    const manifest = await readClientManifest("android");
    assert.deepEqual(Object.keys(manifest.variants), ["arm64-v8a"]);
    assert.equal(manifest.variants["arm64-v8a"]?.url, "https://cdn.example.com/NEXTBOT-arm64-v8a.apk");
    assert.equal(manifest.variants["arm64-v8a"]?.sha256, "arm64-sha");
    assert.deepEqual(manifest.variants["arm64-v8a"]?.blockmap, {
      url: "https://cdn.example.com/arm64.blockmap",
      size: 40,
      sha256: "arm64-bm-sha",
    });
  } finally {
    process.chdir(cwd);
    cleanup();
  }
});

test("按账号灰度：名单内看新版本，名单外与匿名看 defaultLatest 且无 blockmap", async () => {
  const { dir, cleanup } = withTempConfig(
    JSON.stringify({
      latest: "0.2.8",
      minVersion: "0.2.0",
      url: "https://cdn.example.com/NEXTBOT.apk",
      notes: "gray release",
      channel: "byok",
      sha256: "full-sha-0.2.8",
      blockmap: {
        url: "https://cdn.example.com/0.2.8-abcd1234.blockmap",
        size: 123,
        sha256: "bm-sha",
      },
      targetAccounts: ["516927927@qq.com", " Alpha@Example.COM "],
      defaultLatest: "0.2.6",
      variants: {
        "arm64-v8a": {
          url: "https://cdn.example.com/NEXTBOT-arm64-v8a.apk",
          sha256: "arm64-sha",
          blockmap: null,
        },
      },
    }),
  );
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    // 名单内（大小写不敏感、带空白）→ 完整清单
    const targeted = await readClientManifest("android", null, "516927927@qq.com");
    assert.equal(targeted.latest, "0.2.8");
    assert.equal(targeted.blockmap?.url, "https://cdn.example.com/0.2.8-abcd1234.blockmap");
    assert.equal(targeted.variants["arm64-v8a"]?.url, "https://cdn.example.com/NEXTBOT-arm64-v8a.apk");
    const targetedUpper = await readClientManifest("android", null, "alpha@example.com");
    assert.equal(targetedUpper.latest, "0.2.8");
    // 名单外 → defaultLatest 且块索引清空（版本不大于本地 = 不弹更新）
    const outsider = await readClientManifest("android", null, "other@qq.com");
    assert.equal(outsider.latest, "0.2.6");
    assert.equal(outsider.blockmap, null);
    assert.deepEqual(outsider.variants, {});
    // 匿名（无 token）→ 同名单外，绝不看自报值
    const anonymous = await readClientManifest("android", null, null);
    assert.equal(anonymous.latest, "0.2.6");
    assert.equal(anonymous.blockmap, null);
  } finally {
    process.chdir(cwd);
    cleanup();
  }
});

test("灰度字段缺失或名单为空：保持旧行为，所有人看同一清单", async () => {
  const { dir, cleanup } = withTempConfig(
    JSON.stringify({
      latest: "0.2.8",
      minVersion: "0.2.0",
      url: "https://cdn.example.com/NEXTBOT.apk",
      notes: "",
      channel: "byok",
      sha256: "full-sha",
      blockmap: null,
      targetAccounts: [],
    }),
  );
  const cwd = process.cwd();
  process.chdir(dir);
  try {
    const anonymous = await readClientManifest("android", null, null);
    const account = await readClientManifest("android", null, "anyone@qq.com");
    assert.equal(anonymous.latest, "0.2.8");
    assert.equal(account.latest, "0.2.8");
  } finally {
    process.chdir(cwd);
    cleanup();
  }
});