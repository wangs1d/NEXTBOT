import test from "node:test";
import assert from "node:assert/strict";

import { validateModelBinding } from "../src/external-model/model-binding-validator.js";

/**
 * 模型绑定保存前校验：密钥无效必须在保存前拒绝，而不是等首轮对话 401。
 * 全部通过注入 fetch 打桩，不依赖外网。
 */
const BASE = "https://api.deepseek.com";

function stub(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): typeof fetch {
  return ((input: unknown, init?: RequestInit) => Promise.resolve(handler(String(input), init))) as unknown as typeof fetch;
}

test("401：密钥无效，直接拒绝保存（实盘 36 位非 sk- 字符串的回归）", async () => {
  const v = await validateModelBinding(
    { baseUrl: BASE, apiKey: "69123456789012345678901234567890abcd", model: "deepseek-flash" },
    { fetchImpl: stub(() => new Response("{}", { status: 401 })) },
  );
  assert.equal(v.ok, false);
  if (!v.ok) {
    assert.equal(v.code, "INVALID_KEY");
    assert.match(v.message, /无效/);
  }
});

test("/models 200 且模型在清单里：通过、无告警", async () => {
  const v = await validateModelBinding(
    { baseUrl: BASE, apiKey: "sk-valid-key-0123456789", model: "deepseek-chat" },
    {
      fetchImpl: stub(
        () =>
          new Response(JSON.stringify({ data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }] }), {
            status: 200,
          }),
      ),
    },
  );
  assert.equal(v.ok, true);
  if (v.ok) {
    assert.equal(v.warning, null);
    assert.deepEqual(v.models, ["deepseek-chat", "deepseek-reasoner"]);
  }
});

test("/models 200 但模型不在清单：允许保存但带告警（网关只回别名时不能硬拦）", async () => {
  const v = await validateModelBinding(
    { baseUrl: BASE, apiKey: "sk-valid-key-0123456789", model: "my-alias" },
    {
      fetchImpl: stub(
        () => new Response(JSON.stringify({ data: [{ id: "deepseek-chat" }] }), { status: 200 }),
      ),
    },
  );
  assert.equal(v.ok, true);
  if (v.ok) assert.match(v.warning ?? "", /my-alias/);
});

test("/models 404 → 最小对话探针 200：通过", async () => {
  const calls: string[] = [];
  const v = await validateModelBinding(
    { baseUrl: "https://open.bigmodel.cn/api/paas/v4", apiKey: "sk-valid-key-0123456789", model: "glm-4" },
    {
      fetchImpl: stub((url) => {
        calls.push(url);
        if (url.endsWith("/models")) return new Response("not found", { status: 404 });
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
      }),
    },
  );
  assert.equal(v.ok, true);
  // 对话探针 1 次 + 视觉能力探针 1 次 + 原生 function calling 探针 1 次（2026-12-28 触发源治理）
  assert.equal(calls.filter((u) => u.endsWith("/chat/completions")).length, 3);
  if (v.ok) {
    assert.equal(v.supportsVision, true);
    // 200 但 message 无 tool_calls → 弱模型判定（走 lite 档）
    assert.equal(v.supportsNativeTools, false);
  }
});

test("原生工具探针：返回结构化 tool_calls → supportsNativeTools=true（强模型走完整工具面）", async () => {
  const v = await validateModelBinding(
    { baseUrl: BASE, apiKey: "sk-valid-key-0123456789", model: "deepseek-chat" },
    {
      fetchImpl: stub((url, init) => {
        if (url.endsWith("/models")) {
          return new Response(JSON.stringify({ data: [{ id: "deepseek-chat" }] }), { status: 200 });
        }
        const body = String(init?.body ?? "");
        // 带 tools 的探针请求：返回原生 tool_calls
        if (body.includes('"tools"')) {
          return new Response(
            JSON.stringify({
              choices: [
                { message: { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "ping", arguments: '{"v":1}' } }] } },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
      }),
    },
  );
  assert.equal(v.ok, true);
  if (v.ok) assert.equal(v.supportsNativeTools, true);
});

test("原生工具探针：端点 400 明确拒收 tools → supportsNativeTools=false", async () => {
  const v = await validateModelBinding(
    { baseUrl: BASE, apiKey: "sk-valid-key-0123456789", model: "weak-free-model" },
    {
      fetchImpl: stub((url, init) => {
        if (url.endsWith("/models")) {
          return new Response(JSON.stringify({ data: [{ id: "weak-free-model" }] }), { status: 200 });
        }
        if (String(init?.body ?? "").includes('"tools"')) {
          return new Response(
            JSON.stringify({ error: { message: "tools parameter is not supported for this model" } }),
            { status: 400 },
          );
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
      }),
    },
  );
  assert.equal(v.ok, true);
  if (v.ok) assert.equal(v.supportsNativeTools, false);
});

test("视觉探针：端点 400 且报错提及 image → supportsVision=false（非视觉模型的回归）", async () => {
  const v = await validateModelBinding(
    { baseUrl: BASE, apiKey: "sk-valid-key-0123456789", model: "deepseek-chat" },
    {
      fetchImpl: stub((url) => {
        if (url.endsWith("/models")) {
          return new Response(JSON.stringify({ data: [{ id: "deepseek-chat" }] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ error: { message: "image content is not supported for this model" } }),
          { status: 400 },
        );
      }),
    },
  );
  assert.equal(v.ok, true);
  if (v.ok) assert.equal(v.supportsVision, false);
});

test("视觉探针：收图 200 → supportsVision=true（BYOK 自定义模型名也按实测放行）", async () => {
  const v = await validateModelBinding(
    { baseUrl: BASE, apiKey: "sk-valid-key-0123456789", model: "my-custom-alias" },
    {
      fetchImpl: stub((url) => {
        if (url.endsWith("/models")) {
          return new Response(JSON.stringify({ data: [{ id: "my-custom-alias" }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
      }),
    },
  );
  assert.equal(v.ok, true);
  if (v.ok) assert.equal(v.supportsVision, true);
});

test("视觉探针：400 与图片无关（如上下文超限）→ supportsVision=null 回落白名单", async () => {
  const v = await validateModelBinding(
    { baseUrl: BASE, apiKey: "sk-valid-key-0123456789", model: "deepseek-flash" },
    {
      fetchImpl: stub((url) => {
        if (url.endsWith("/models")) {
          return new Response(JSON.stringify({ data: [{ id: "deepseek-flash" }] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ error: { message: "context length exceeded" } }),
          { status: 400 },
        );
      }),
    },
  );
  assert.equal(v.ok, true);
  if (v.ok) assert.equal(v.supportsVision, null);
});

test("/models 404 → 对话探针 401：仍判密钥无效", async () => {
  const v = await validateModelBinding(
    { baseUrl: "https://example-gateway.com/v1", apiKey: "sk-valid-key-0123456789", model: "m1" },
    {
      fetchImpl: stub((url) =>
        url.endsWith("/models")
          ? new Response("nf", { status: 405 })
          : new Response("{}", { status: 401 }),
      ),
    },
  );
  assert.equal(v.ok, false);
  if (!v.ok) assert.equal(v.code, "INVALID_KEY");
});

test("对话探针报模型不存在（400 + model 字样）：拒绝并回显", async () => {
  const v = await validateModelBinding(
    { baseUrl: "https://example-gateway.com/v1", apiKey: "sk-valid-key-0123456789", model: "nope" },
    {
      fetchImpl: stub((url) =>
        url.endsWith("/models")
          ? new Response("nf", { status: 404 })
          : new Response(JSON.stringify({ error: { message: "Model Not Exist" } }), { status: 400 }),
      ),
    },
  );
  assert.equal(v.ok, false);
  if (!v.ok) {
    assert.equal(v.code, "ENDPOINT_ERROR");
    assert.match(v.message, /nope/);
  }
});

test("网络异常/超时：拒绝并说明原因", async () => {
  const v = await validateModelBinding(
    { baseUrl: BASE, apiKey: "sk-valid-key-0123456789", model: "deepseek-chat" },
    {
      fetchImpl: stub(() => {
        throw Object.assign(new Error("connect ECONNREFUSED"), { name: "TypeError" });
      }),
    },
  );
  assert.equal(v.ok, false);
  if (!v.ok) assert.equal(v.code, "UNREACHABLE");
});

test("其他 HTTP 错误：拒绝并带状态码", async () => {
  const v = await validateModelBinding(
    { baseUrl: BASE, apiKey: "sk-valid-key-0123456789", model: "deepseek-chat" },
    { fetchImpl: stub(() => new Response("upstream boom", { status: 502 })) },
  );
  assert.equal(v.ok, false);
  if (!v.ok) {
    assert.equal(v.code, "ENDPOINT_ERROR");
    assert.match(v.message, /502/);
  }
});

test("key 过短：保存前直接拒（不发网络请求）", async () => {
  let called = 0;
  const v = await validateModelBinding(
    { baseUrl: BASE, apiKey: "sk-1", model: "deepseek-chat" },
    {
      fetchImpl: stub(() => {
        called += 1;
        return new Response("{}", { status: 200 });
      }),
    },
  );
  assert.equal(v.ok, false);
  if (!v.ok) assert.equal(v.code, "INVALID_KEY");
  assert.equal(called, 0);
});

test("baseUrl 门：云端形态拒 http/私网；单机形态放行本地端点", async () => {
  const cloudHttp = await validateModelBinding(
    { baseUrl: "http://127.0.0.1:11434/v1", apiKey: "sk-valid-key-0123456789", model: "qwen" },
    { fetchImpl: stub(() => new Response("{}", { status: 200 })) },
  );
  assert.equal(cloudHttp.ok, false);
  if (!cloudHttp.ok) assert.equal(cloudHttp.code, "INVALID_BASE_URL");

  const local = await validateModelBinding(
    { baseUrl: "http://127.0.0.1:11434/v1", apiKey: "sk-valid-key-0123456789", model: "qwen" },
    {
      allowLocalBase: true,
      fetchImpl: stub(
        () => new Response(JSON.stringify({ data: [{ id: "qwen" }] }), { status: 200 }),
      ),
    },
  );
  assert.equal(local.ok, true);
});
