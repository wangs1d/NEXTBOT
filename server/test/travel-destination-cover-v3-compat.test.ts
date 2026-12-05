/**
 * 封面库 v3 → v4 兼容读取（独立文件：store 是单例，旧版文件必须独占进程级设置）。
 *
 * 覆盖：
 *   - v3 的 covers/superseded/coverDirs 原样保留；
 *   - v3 的 variants（已分配给行程的封面）迁入 v4 pool，不丢图、不重复下载；
 *   - 迁移后文件立即写成 v4（含 pool）。
 */

import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "dest-cover-v3-test-"));
process.env.TRAVEL_MEDIA_STORE_DIR = dir;
const file = join(dir, "destination-covers.json");
writeFileSync(
  file,
  JSON.stringify({
    version: 3,
    covers: {
      杭州: {
        url: "/travel/media/assets/destcoverhangzhou-111/cover.jpg",
        source: "vlm-pick",
        ts: Date.now(),
        originUrl: "https://upload.wikimedia.org/westlake.jpg",
      },
    },
    superseded: { "https://upload.wikimedia.org/old.jpg": "杭州" },
    coverDirs: { "destcoverhangzhou-111": "杭州" },
    variants: {
      杭州: [
        {
          url: "/travel/media/assets/destcoverhangzhou-111/cover.jpg",
          originUrl: "https://upload.wikimedia.org/westlake.jpg",
          ts: Date.now(),
        },
        {
          url: "/travel/media/assets/destcoverhangzhou-222/second.jpg",
          originUrl: "https://upload.wikimedia.org/leifeng.jpg",
          ts: Date.now(),
        },
      ],
    },
  }),
  "utf-8",
);

const { destinationCoverStore } = await import(
  "../src/skills/travel-planning/travel-destination-cover-store.js"
);

after(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("destinationCoverStore v3 兼容", () => {
  it("v3 主封面与升级映射保留，variants 迁入 v4 pool", () => {
    assert.equal(
      destinationCoverStore.get("杭州")?.url,
      "/travel/media/assets/destcoverhangzhou-111/cover.jpg",
    );
    assert.equal(
      destinationCoverStore.resolveSuperseded("https://upload.wikimedia.org/old.jpg")?.url,
      "/travel/media/assets/destcoverhangzhou-111/cover.jpg",
    );
    assert.deepEqual(
      destinationCoverStore.listPool("杭州").map((v) => v.url),
      [
        "/travel/media/assets/destcoverhangzhou-111/cover.jpg",
        "/travel/media/assets/destcoverhangzhou-222/second.jpg",
      ],
    );
    const raw = JSON.parse(readFileSync(file, "utf-8")) as { version: number; pool: unknown };
    assert.equal(raw.version, 4);
    assert.ok(raw.pool && typeof raw.pool === "object");
  });
});
