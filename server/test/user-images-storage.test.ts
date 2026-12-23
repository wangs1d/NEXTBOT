/**
 * 用户照片独立存储域（2026-12-21）：
 *   - durable 落 `data/user-images/`，URL 走 `/agent/user-images/`
 *   - 与生成图的 `data/images/`（7 天中转）彻底隔离，避免被短 TTL 带走
 *   - 资料库 listImages 两个域合并展示
 */

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ImageGenerationService } from "../src/services/image-generation-service.js";

// 1x1 PNG（透明像素），足够 sharp 转码
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

function makeService(root: string): ImageGenerationService {
  return new ImageGenerationService({
    storageRoot: join(root, "images"),
    userStorageRoot: join(root, "user-images"),
    providers: [],
  });
}

test("用户照片 durable 落独立目录，URL 指向 /agent/user-images/", async () => {
  const root = mkdtempSync(join(tmpdir(), "user-images-store-"));
  process.env.NEXTBOT_DATA_DIR = join(root, "data");
  const svc = makeService(root);

  const url = await svc.saveImageBuffer(
    "actor-a",
    Buffer.from(TINY_PNG_BASE64, "base64"),
    "session-1",
    undefined,
    { durable: true },
  );

  assert.match(
    url,
    /^\/agent\/user-images\/actor-a\/\d+-[a-f0-9]{8}\.webp$/,
    "durable 照片必须走 user-images 域",
  );
  const name = url.split("/").pop()!;
  assert.ok(
    existsSync(join(root, "user-images", "actor-a", name)),
    "文件必须落在 user-images 目录",
  );
  assert.ok(
    !existsSync(join(root, "images", "actor-a", name)),
    "不能同时落进生成图目录",
  );
});

test("默认（非 durable）仍落生成图目录，两域互不串门", async () => {
  const root = mkdtempSync(join(tmpdir(), "user-images-default-"));
  process.env.NEXTBOT_DATA_DIR = join(root, "data");
  const svc = makeService(root);

  const generated = await svc.saveImageBuffer(
    "actor-a",
    Buffer.from(TINY_PNG_BASE64, "base64"),
    "session-1",
  );
  assert.match(generated, /^\/agent\/images\/actor-a\/\d+-[a-f0-9]{8}\.webp$/);
  const name = generated.split("/").pop()!;

  // 同一个文件名在两个域之间不能互相读到：resolveFilePath 只做路径解析，
  // 真正拦截靠 fileExists——跨域解析出的路径必须没有文件。
  assert.ok(svc.resolveFilePath("actor-a", name), "images 域可解析");
  const crossPath = svc.resolveFilePath("actor-a", name, "user-images");
  assert.equal(
    crossPath === null || !(await svc.fileExists(crossPath)),
    true,
    "生成图不能从 user-images 域读到",
  );

  const userUrl = await svc.saveImageBuffer(
    "actor-a",
    Buffer.from(TINY_PNG_BASE64, "base64"),
    "session-1",
    undefined,
    { durable: true },
  );
  const userName = userUrl.split("/").pop()!;
  assert.ok(svc.resolveFilePath("actor-a", userName, "user-images"), "user-images 域可解析");
  const crossBack = svc.resolveFilePath("actor-a", userName);
  assert.equal(
    crossBack === null || !(await svc.fileExists(crossBack)),
    true,
    "用户照片不能从 images 域读到",
  );
});

test("非法文件名在两个域都被拒绝（路径穿越防护）", () => {
  const root = mkdtempSync(join(tmpdir(), "user-images-guard-"));
  const svc = makeService(root);
  for (const kind of ["images", "user-images"] as const) {
    assert.equal(svc.resolveFilePath("actor-a", "../secret.png", kind), null);
    assert.equal(svc.resolveFilePath("actor-a", "not-a-name.png", kind), null);
    // actorId 里的穿越片段会被净化成下划线；无论如何都必须留在根目录内。
    const p = svc.resolveFilePath("a/../b", "1700000000000-aaaaaaaa.webp", kind);
    if (p) {
      assert.equal(p.includes(".."), false, "净化后的路径不能含 ..");
      assert.ok(
        p.startsWith(join(root, kind === "images" ? "images" : "user-images")),
        "必须留在对应存储域内",
      );
    }
  }
});

test("资料库 listImages 合并生成图与用户照片，URL 前缀各自正确", () => {
  const root = mkdtempSync(join(tmpdir(), "user-images-list-"));
  process.env.NEXTBOT_DATA_DIR = join(root, "data");
  const svc = makeService(root);

  mkdirSync(join(root, "images", "actor-a"), { recursive: true });
  mkdirSync(join(root, "user-images", "actor-a"), { recursive: true });
  writeFileSync(join(root, "images", "actor-a", "1790000000001-aaaaaaaa.webp"), "x");
  writeFileSync(join(root, "user-images", "actor-a", "1790000000002-bbbbbbbb.webp"), "x");

  const list = svc.listImages("actor-a");
  assert.equal(list.length, 2, "两个域都要出现在资料库里");
  const urls = list.map((i) => i.url);
  assert.ok(urls.includes("/agent/images/actor-a/1790000000001-aaaaaaaa.webp"));
  assert.ok(urls.includes("/agent/user-images/actor-a/1790000000002-bbbbbbbb.webp"));
});
