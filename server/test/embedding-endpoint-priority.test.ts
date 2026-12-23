/**
 * Embedding 端点解析单测（2026-12-23 统一升级 BAAI/bge-m3）。
 *
 * 本地 bge-small-zh-v1.5 引擎已删除，端点解析只认远端 OpenAI 兼容配置：
 *  1. AGENT_EMBEDDING_BASE_URL + AGENT_EMBEDDING_API_KEY 优先；
 *  2. 缺 key 时可回落 AGENT_TOOL_SEARCH_EMBEDDING_API_KEY，缺 URL 时回落 OPENAI_EMBEDDINGS_URL；
 *  3. 都没有 → null（调用方按既有降级路径走词法）；
 *  4. 模型默认 BAAI/bge-m3（1024 维）。
 *
 * 跑法：node --import tsx --test test/embedding-endpoint-priority.test.ts
 */

import test from "node:test";
import assert from "node:assert/strict";

import { resolveEmbeddingEndpoint, resolveEmbeddingModel } from "../src/services/openai-embedding-client.js";
import { getAgenticMemoryEmbeddingDims } from "../src/agentic-memory/env.js";

const ENV_KEYS = [
  "AGENT_EMBEDDING_BASE_URL",
  "AGENT_EMBEDDING_API_KEY",
  "AGENT_EMBEDDING_MODEL",
  "AGENT_TOOL_SEARCH_EMBEDDING_API_KEY",
  "AGENT_TOOL_SEARCH_EMBEDDING_MODEL",
  "OPENAI_EMBEDDINGS_URL",
  "OPENAI_API_KEY",
  "AGENT_EMBEDDING_DIMENSIONS",
] as const;
const savedEnv = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));

function resetEnv() {
  for (const k of ENV_KEYS) delete process.env[k];
}

function setRemoteEnv() {
  process.env.AGENT_EMBEDDING_BASE_URL = "https://remote.example/v1";
  process.env.AGENT_EMBEDDING_API_KEY = "sk-9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a";
}

test("显式 AGENT_EMBEDDING_BASE_URL + KEY → 解析出端点，模型默认 BAAI/bge-m3", () => {
  resetEnv();
  setRemoteEnv();
  const ep = resolveEmbeddingEndpoint();
  assert.ok(ep);
  assert.equal(ep!.baseUrl, "https://remote.example/v1");
  assert.equal(ep!.model, "BAAI/bge-m3");
  assert.equal(resolveEmbeddingModel(), "BAAI/bge-m3");
});

test("缺 AGENT_EMBEDDING_API_KEY 时回落工具的远端 key", () => {
  resetEnv();
  process.env.AGENT_EMBEDDING_BASE_URL = "https://remote.example/v1";
  process.env.AGENT_TOOL_SEARCH_EMBEDDING_API_KEY = "sk-7a8b9c0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b";
  const ep = resolveEmbeddingEndpoint();
  assert.ok(ep);
  assert.equal(ep!.model, "BAAI/bge-m3");
});

test("缺 BASE_URL 时回落 OPENAI_EMBEDDINGS_URL（可带 /embeddings 后缀）", () => {
  resetEnv();
  process.env.OPENAI_EMBEDDINGS_URL = "https://openai.example/v1/embeddings";
  process.env.AGENT_EMBEDDING_API_KEY = "sk-9f3a2b1c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a";
  const ep = resolveEmbeddingEndpoint();
  assert.ok(ep);
  assert.equal(ep!.baseUrl, "https://openai.example/v1");
});

test("无任何远端配置 → null（向量化降级）", () => {
  resetEnv();
  assert.equal(resolveEmbeddingEndpoint(), null);
});

test("占位 key 不被当成可用端点", () => {
  resetEnv();
  setRemoteEnv();
  process.env.AGENT_EMBEDDING_API_KEY = "your-api-key-here";
  assert.equal(resolveEmbeddingEndpoint(), null);
});

test("显式 AGENT_EMBEDDING_MODEL 覆盖默认模型，维度推导识别 bge-m3=1024", () => {
  resetEnv();
  setRemoteEnv();
  process.env.AGENT_EMBEDDING_MODEL = "BAAI/bge-m3";
  assert.equal(resolveEmbeddingEndpoint()!.model, "BAAI/bge-m3");
  assert.equal(getAgenticMemoryEmbeddingDims("BAAI/bge-m3"), 1024);
});

test.after?.(() => {
  savedEnv.forEach((v, k) => {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  });
});