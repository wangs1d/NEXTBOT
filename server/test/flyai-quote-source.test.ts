import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveFlyAiBin } from "../src/services/booking/quote/flyai-quote-source.js";

test("FLYAI_BIN 指向失效路径时按文件名回退 PATH，不把已装 CLI 判成未安装", () => {
  const dir = mkdtempSync(join(tmpdir(), "flyai-bin-"));
  const name = process.platform === "win32" ? "flyai.cmd" : "flyai";
  writeFileSync(join(dir, name), "");
  const oldPath = process.env.PATH;
  const oldPrefix = process.env.NPM_CONFIG_PREFIX;
  process.env.PATH = `${dir}${process.platform === "win32" ? ";" : ":"}${oldPath ?? ""}`;
  process.env.NPM_CONFIG_PREFIX = dir;
  try {
    assert.equal(resolveFlyAiBin("/nonexistent/bin/flyai"), join(dir, name));
  } finally {
    if (oldPath === undefined) delete process.env.PATH;
    else process.env.PATH = oldPath;
    if (oldPrefix === undefined) delete process.env.NPM_CONFIG_PREFIX;
    else process.env.NPM_CONFIG_PREFIX = oldPrefix;
    rmSync(dir, { recursive: true, force: true });
  }
});
