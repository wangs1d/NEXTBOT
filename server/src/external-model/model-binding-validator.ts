/**
 * 模型绑定保存前有效性校验（2026-12-12）。
 *
 * 背景：此前 modelProvider 上送什么就存什么——实盘一把 36 位、非 `sk-` 格式的
 * 字符串被静默落盘，用户要等真发消息才看到 401（DeepSeek 的
 * "Your api key: ****77cc is invalid"）。这里在保存前用一次真实请求验明：
 *   1. `GET {base}/models`：一次验证「网络可达 + 密钥有效」，并带回模型清单；
 *   2. 端点不支持 /models（404/405，如智谱）时，用所选模型发一次最小对话探针
 *      （max_tokens 压到 8，成本可忽略），同样能验出 key/baseUrl/模型是否可用。
 *
 * 判定口径（与客户端 ModelApiTester 同源，服务端是权威闸门）：
 *  - 401/403 → 密钥无效，拒绝保存；
 *  - /models 200 但没有所选模型 → 允许保存，附 warning（有的网关只回别名，
 *    不能据此硬拦；真正的模型错误会在对话探针/实际调用里暴露）；
 *  - 连接失败/超时 → 拒绝保存（保存的是一个马上要用、且此刻连不上的端点）；
 *  - 其他 HTTP 错误 → 拒绝保存并回显状态码与响应摘要。
 */

import { normalizeLocalBaseUrl, validateByokBaseUrl } from "./byok-base-url.js";

export type ModelBindingValidation =
  | {
      ok: true;
      warning: string | null;
      models: string[];
      /** 视觉能力实测（2026-12-13）：true=收过图 / false=端点明确拒图 / null=未测出（网络抖动等） */
      supportsVision: boolean | null;
      /**
       * 原生 function calling 能力实测（2026-12-28 触发源治理）：true=返回结构化
       * tool_calls / false=200 但把调用退化到正文（弱模型/网关降级）/ null=未测出。
       * false 时该 BYOK 模型走 lite 工具面（小工具集 + 低温度），防弱模型吐文本 JSON。
       */
      supportsNativeTools: boolean | null;
    }
  | {
      ok: false;
      code: "INVALID_BASE_URL" | "INVALID_KEY" | "UNREACHABLE" | "ENDPOINT_ERROR";
      message: string;
    };

export type ModelBindingCandidate = {
  baseUrl: string;
  apiKey: string;
  model: string;
};

type ValidateOptions = {
  /** 单机自配形态（PUT /api/service-config）：允许 http 与私网/本机端点（Ollama 等） */
  allowLocalBase?: boolean;
  timeoutMs?: number;
  /** 测试注入；默认全局 fetch */
  fetchImpl?: typeof fetch;
};

const DEFAULT_TIMEOUT_MS = 8000;
const CHAT_PROBE_TIMEOUT_MS = 20_000;
const VISION_PROBE_TIMEOUT_MS = 20_000;
const MAX_MODELS = 50;
const MAX_BODY_CHARS = 240;

/** 1x1 透明 PNG（20 字节）：视觉探针的最小合法图片，token 成本可忽略 */
const VISION_PROBE_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/** 端点拒图时响应里的特征词（各家措辞不一，宽松匹配防漏判） */
const VISION_REJECT_RE =
  /image|vision|multimodal|multi-modal|image_url|content part|图片|视觉|多模态/i;

/** 原生 function calling 探针的最小工具定义（无副作用，仅探测结构化 tool_calls 通道） */
const TOOL_PROBE_TOOL = {
  type: "function" as const,
  function: {
    name: "ping",
    description: "Health probe. Call this with v=1.",
    parameters: {
      type: "object",
      properties: { v: { type: "integer" } },
      required: ["v"],
    },
  },
};
/** 端点明确拒收 tools 字段时的报错特征词 */
const TOOL_REJECT_RE = /tool|function|tool_choice|tools/i;

function clipBody(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_BODY_CHARS ? `${flat.slice(0, MAX_BODY_CHARS)}…` : flat;
}

async function readText(res: Response): Promise<string> {
  try {
    return await res.text();
  } catch {
    return "";
  }
}

function parseModelIds(body: string): string[] {
  try {
    const parsed = JSON.parse(body) as { data?: unknown };
    const data = Array.isArray(parsed?.data) ? parsed.data : [];
    return data
      .map((item) => (item && typeof item === "object" ? String((item as { id?: unknown }).id ?? "") : ""))
      .filter((id) => id.length > 0);
  } catch {
    return [];
  }
}

function errorText(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === "AbortError" || /abort|timeout|timed out/i.test(err.message)) return "连接超时";
    return err.message.split("\n")[0] ?? "未知错误";
  }
  return String(err);
}

async function fetchWithTimeout(
  doFetch: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await doFetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** /models 不可用时的最小对话探针：能直接验出 key / baseUrl / 模型名到底行不行 */
async function chatProbe(args: {
  root: string;
  apiKey: string;
  model: string;
  doFetch: typeof fetch;
  timeoutMs: number;
}): Promise<ModelBindingValidation> {
  const { root, apiKey, model, doFetch, timeoutMs } = args;
  const call = async (maxTokens: number): Promise<Response> =>
    fetchWithTimeout(
      doFetch,
      `${root}/chat/completions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: "ping" }],
          max_tokens: maxTokens,
          stream: false,
        }),
      },
      timeoutMs,
    );

  try {
    let res = await call(8);
    let body = await readText(res);
    // 思考型模型嫌 max_tokens 太小会报错：放大一次再试（与客户端探针同口径）
    if (!res.ok && res.status === 400 && /max_tokens|max output|maximum/i.test(body)) {
      res = await call(1024);
      body = await readText(res);
    }
    if (res.ok) {
      return {
        ok: true,
        warning: null,
        models: [model],
        supportsVision: await probeVisionCapability({ root, apiKey, model, doFetch, timeoutMs }),
        supportsNativeTools: await probeToolCallingCapability({ root, apiKey, model, doFetch, timeoutMs }),
      };
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, code: "INVALID_KEY", message: `API Key 无效（服务商返回 ${res.status}），请核对后重填` };
    }
    if (res.status === 400 && /model/i.test(body)) {
      return {
        ok: false,
        code: "ENDPOINT_ERROR",
        message: `模型「${model}」在该接口不可用：${clipBody(body)}`,
      };
    }
    return {
      ok: false,
      code: "ENDPOINT_ERROR",
      message: `对话探针失败（HTTP ${res.status}）：${clipBody(body) || "服务商未返回说明"}`,
    };
  } catch (err) {
    return { ok: false, code: "UNREACHABLE", message: `无法连接模型服务：${errorText(err)}` };
  }
}

/**
 * 视觉能力实测（2026-12-13 根修）：对用户自有模型发一次 1x1 PNG 的最小多模态请求。
 * 200 = 模型接收 image_url（支持视觉）；400/422 且报错提及图片/多模态 = 明确不支持；
 * 其余（网络抖动、max_tokens 争论、限流等）= null，回落模型名白名单判断。
 * 用户接入的模型名服务端枚举不全，能力以实测为准——「用户的模型支持视觉就该看图」。
 */
async function probeVisionCapability(args: {
  root: string;
  apiKey: string;
  model: string;
  doFetch: typeof fetch;
  timeoutMs: number;
}): Promise<boolean | null> {
  const { root, apiKey, model, doFetch, timeoutMs } = args;
  const call = (maxTokens: number): Promise<Response> =>
    fetchWithTimeout(
      doFetch,
      `${root}/chat/completions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "1" },
                {
                  type: "image_url",
                  image_url: { url: `data:image/png;base64,${VISION_PROBE_PNG}` },
                },
              ],
            },
          ],
          max_tokens: maxTokens,
          stream: false,
        }),
      },
      timeoutMs,
    );

  try {
    let res = await call(8);
    let body = "";
    // 思考型模型嫌 max_tokens 太小会报错（与 chatProbe 同口径）：放大一次再试
    if (!res.ok && (res.status === 400 || res.status === 422)) {
      body = await readText(res);
      if (/max_tokens|max output|maximum/i.test(body)) {
        res = await call(1024);
        body = "";
      }
    }
    if (res.ok) return true;
    if ((res.status === 400 || res.status === 422) && !body) {
      body = await readText(res);
    }
    if (VISION_REJECT_RE.test(body)) return false;
    return null;
  } catch {
    return null;
  }
}

/**
 * 原生 function calling 能力实测（2026-12-28 触发源治理）。
 *
 * 发一次带最小 tools 定义的请求：
 *   - 200 且 choices[0].message.tool_calls 非空 → true（走完整工具面）；
 *   - 200 但无 tool_calls（把调用写进正文/直接聊天）→ false（弱模型/网关降级，
 *     走 lite 工具面：小工具集 + 低温度，减少吐文本 JSON 的概率）；
 *   - 400/422 且报错提及 tool/function → false（端点拒收 tools）；
 *   - 其它（限流/5xx/网络/解析失败）→ null（不误判，保持默认工具面）。
 */
async function probeToolCallingCapability(args: {
  root: string;
  apiKey: string;
  model: string;
  doFetch: typeof fetch;
  timeoutMs: number;
}): Promise<boolean | null> {
  const { root, apiKey, model, doFetch, timeoutMs } = args;
  const call = (maxTokens: number): Promise<Response> =>
    fetchWithTimeout(
      doFetch,
      `${root}/chat/completions`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          messages: [{ role: "user", content: "Call the ping tool with v=1." }],
          tools: [TOOL_PROBE_TOOL],
          tool_choice: "auto",
          max_tokens: maxTokens,
          stream: false,
        }),
      },
      timeoutMs,
    );

  try {
    let res = await call(64);
    let body = await readText(res);
    // 思考型模型嫌 max_tokens 太小会报错：放大一次再试（与 chatProbe 同口径）
    if (!res.ok && (res.status === 400 || res.status === 422) && /max_tokens|max output|maximum/i.test(body)) {
      res = await call(1024);
      body = await readText(res);
    }
    if (res.ok) {
      try {
        const parsed = JSON.parse(body) as {
          choices?: Array<{ message?: { tool_calls?: unknown; content?: unknown } }>;
        };
        const toolCalls = parsed.choices?.[0]?.message?.tool_calls;
        return Array.isArray(toolCalls) && toolCalls.length > 0;
      } catch {
        return null;
      }
    }
    if ((res.status === 400 || res.status === 422) && TOOL_REJECT_RE.test(body)) return false;
    return null;
  } catch {
    return null;
  }
}

export async function validateModelBinding(
  candidate: ModelBindingCandidate,
  opts: ValidateOptions = {},
): Promise<ModelBindingValidation> {
  const rawBase = candidate.baseUrl.trim();
  const base = opts.allowLocalBase ? normalizeLocalBaseUrl(rawBase) : validateByokBaseUrl(rawBase);
  if (!base) {
    return {
      ok: false,
      code: "INVALID_BASE_URL",
      message: opts.allowLocalBase
        ? "接口地址必须是合法的 http(s) 地址"
        : "接口地址必须是 https 公网地址",
    };
  }
  const apiKey = candidate.apiKey.trim();
  if (apiKey.length < 8) {
    return { ok: false, code: "INVALID_KEY", message: "API Key 看起来不完整，请核对后重填" };
  }
  const model = candidate.model.trim();
  const doFetch = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const root = base.replace(/\/+$/, "");

  try {
    const res = await fetchWithTimeout(
      doFetch,
      `${root}/models`,
      { headers: { Authorization: `Bearer ${apiKey}` } },
      timeoutMs,
    );
    if (res.status === 401 || res.status === 403) {
      return { ok: false, code: "INVALID_KEY", message: `API Key 无效（服务商返回 ${res.status}），请核对后重填` };
    }
    if (res.ok) {
      const ids = parseModelIds(await readText(res));
      const warning =
        model && ids.length > 0 && !ids.includes(model)
          ? `该 Key 的可用模型里没有「${model}」，请确认模型名（可用：${ids.slice(0, 5).join("、")}${ids.length > 5 ? " 等" : ""}）`
          : null;
      const supportsVision = await probeVisionCapability({ root, apiKey, model, doFetch, timeoutMs });
      const supportsNativeTools = await probeToolCallingCapability({ root, apiKey, model, doFetch, timeoutMs });
      return { ok: true, warning, models: ids.slice(0, MAX_MODELS), supportsVision, supportsNativeTools };
    }
    if (res.status === 404 || res.status === 405) {
      if (!model) {
        return {
          ok: false,
          code: "ENDPOINT_ERROR",
          message: `端点不支持 /models（HTTP ${res.status}），请填写模型名后重试`,
        };
      }
      return await chatProbe({ root, apiKey, model, doFetch, timeoutMs: opts.timeoutMs ?? CHAT_PROBE_TIMEOUT_MS });
    }
    const body = clipBody(await readText(res));
    return {
      ok: false,
      code: "ENDPOINT_ERROR",
      message: `模型服务返回 HTTP ${res.status}${body ? `：${body}` : ""}`,
    };
  } catch (err) {
    return { ok: false, code: "UNREACHABLE", message: `无法连接模型服务：${errorText(err)}` };
  }
}
