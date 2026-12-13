/**
 * 数据入口（Ingest）——把「图片 → 文字」接到真实的视觉模型上。
 *
 * 为什么不复用主对话的 chat 通道：`streamCompletion` 的 userTurn 只接受 text
 * （见 ws/handlers/pet-reaction.ts 的接口约定），图片要进模型得走 provider 内部的
 * VisionFrame 注入，那条路是给"用户聊天时发图"设计的，不适合服务端主动调。
 * 这里直接走 OpenAI 兼容的 chat/completions，输入一张图，返回一段文字。
 *
 * 模型按图片所属账号解析（unified-llm：账号绑定优先，无平台 API 兜底）。
 *
 * 三个诚实约定：
 *   1. 该账号无绑定模型或不支持视觉 → 抛出可读错误（不静默返回空）。
 *   2. 网络/接口失败 → 抛出带原因的错误，由 extractImage 转成用户可读文案。
 *   3. 视觉能力按绑定的真实模型判定（vision-supported 位），不做模型名猜测。
 */

import { unifiedLlmClient } from "../external-model/unified-llm.js";
import type { IngestVisionExtract } from "./ingest-extractors.js";

/** 单次读图的硬超时：截图上传来是用户在现场等，30s 已经够宽容。 */
const VISION_TIMEOUT_MS = 30_000;

export function createIngestVisionExtract(): IngestVisionExtract {
  return async (
    imageBase64: string,
    mimeType: string,
    prompt: string,
    actorId?: string,
  ): Promise<string> => {
    const resolved = unifiedLlmClient(actorId);
    if (!resolved || !resolved.config.model || !resolved.config.visionSupported) {
      throw new Error("当前没有可用的视觉模型（该账号未绑定支持看图的模型）");
    }
    const cfg = resolved.config;
    const base = cfg.baseURL.replace(/\/+$/, "").replace(/\/v1$/, "");
    const endpoint = `${base}/v1/chat/completions`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), VISION_TIMEOUT_MS);
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${cfg.apiKey}`,
        },
        body: JSON.stringify({
          model: cfg.model,
          temperature: 0,
          max_tokens: 2000,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: prompt },
                {
                  type: "image_url",
                  image_url: { url: `data:${mimeType};base64,${imageBase64}` },
                },
              ],
            },
          ],
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        throw new Error(`视觉模型返回 ${res.status}${body ? `：${body.slice(0, 200)}` : ""}`);
      }
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: unknown } }>;
      };
      const content = json.choices?.[0]?.message?.content;
      if (typeof content === "string") return content;
      // 少数 provider 返回 content 数组（分块），拼起来
      if (Array.isArray(content)) {
        return content
          .map((part) =>
            part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
              ? (part as { text: string }).text
              : "",
          )
          .join("");
      }
      return "";
    } catch (err) {
      if (controller.signal.aborted) throw new Error(`视觉模型超时（${VISION_TIMEOUT_MS}ms）`);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  };
}
