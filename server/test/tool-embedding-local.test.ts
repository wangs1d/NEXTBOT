import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const ENV_KEYS = [
  "AGENT_TOOL_EMBEDDING_PROVIDER",
  "AGENT_NEURAL_EMBED_ENABLED",
  "AGENT_NEURAL_EMBED_MODEL",
  "AGENT_TOOL_SEARCH_EMBEDDING",
  "AGENT_TOOL_SEARCH_EMBEDDING_MODEL",
  "AGENT_TOOL_SEARCH_EMBEDDING_CACHE",
  "AGENT_TOOL_SEARCH_EMBEDDING_API_KEY",
  "AGENT_EMBEDDING_API_KEY",
  "AGENT_EMBEDDING_BASE_URL",
  "AGENT_EMBEDDING_MODEL",
  "AGENT_NEURAL_SIDECAR_URL",
] as const;

test("工具 embedding：本地模式已下线，统一走远端 bge-m3，旧模型缓存不命中", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tool-embedding-remote-"));
  const originalFetch = globalThis.fetch;
  const originalEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

  process.env.AGENT_TOOL_EMBEDDING_PROVIDER = "local";
  process.env.AGENT_NEURAL_EMBED_ENABLED = "on";
  process.env.AGENT_NEURAL_EMBED_MODEL = "BAAI/bge-m3";
  process.env.AGENT_TOOL_SEARCH_EMBEDDING = "auto";
  process.env.AGENT_TOOL_SEARCH_EMBEDDING_MODEL = "BAAI/bge-m3";
  process.env.AGENT_TOOL_SEARCH_EMBEDDING_API_KEY = "probe-remote-key";
  process.env.AGENT_EMBEDDING_API_KEY = "probe-remote-key";
  process.env.AGENT_EMBEDDING_BASE_URL = "https://embed.example/v1";
  process.env.AGENT_EMBEDDING_MODEL = "BAAI/bge-m3";
  process.env.AGENT_NEURAL_SIDECAR_URL = "http://127.0.0.1:1";

  try {
    const { resetToolSearchConfigForTests } = await import("../src/tools/tool-search/env.js");
    const {
      getToolEmbedding,
      getToolEmbeddingsForCatalog,
      invalidateEmbeddingCache,
    } = await import("../src/tools/tool-search/tool-embedding.js");

    await t.test("只认当前模型（bge-m3/1024）的缓存，旧 bge-small 与错维度条目被忽略", () => {
      const cachePath = join(dir, "mixed-cache.json");
      process.env.AGENT_TOOL_SEARCH_EMBEDDING_CACHE = cachePath;
      resetToolSearchConfigForTests();
      invalidateEmbeddingCache();
      writeFileSync(
        cachePath,
        JSON.stringify({
          schemaVersion: 2,
          meta: { model: "BAAI/bge-m3", dimension: 1024, builtAt: Date.now() },
          entries: {
            stale: {
              contentHash: "same",
              model: "bge-small-zh-v1.5",
              views: [{ key: "definition", kind: "definition", contentHash: "same", vector: Array(512).fill(0.1) }],
              updatedAt: Date.now(),
            },
            current: {
              contentHash: "same",
              model: "BAAI/bge-m3",
              views: [{ key: "definition", kind: "definition", contentHash: "same", vector: Array(1024).fill(0.2) }],
              updatedAt: Date.now(),
            },
            wrongDim: {
              contentHash: "same",
              model: "BAAI/bge-m3",
              views: [{ key: "definition", kind: "definition", contentHash: "same", vector: Array(1023).fill(0.3) }],
              updatedAt: Date.now(),
            },
          },
        }),
      );

      assert.equal(getToolEmbedding("stale"), null);
      assert.equal(getToolEmbedding("wrongDim"), null);
      assert.equal(getToolEmbedding("current")?.length, 1024);
      const active = getToolEmbeddingsForCatalog(["stale", "current", "wrongDim", "missing"]);
      assert.deepEqual([...active.keys()], ["current"]);
    });
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of ENV_KEYS) {
      const value = originalEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});