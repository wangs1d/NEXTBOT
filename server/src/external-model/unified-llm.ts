/**
 * 统一模型接入层（2026-12-14）。
 *
 * 云端是纯 BYOK：平台不持有任何模型 API。所有服务端模型调用——主对话之外的
 * 滚动摘要、记忆打分、联想合成、画像抽取、夜间整理、读图等旁路也算——都必须
 * 经这里解析「当前账号绑定的模型」：
 *   - 有 actorId 且该账号绑定了 provider → 用绑定三元组；
 *   - 否则用显式配置的平台 binding（单机装机形态把用户自己的配置写入 provider
 *     槽位；云端 EXTERNAL_MODEL_PROVIDER=none 时没有 binding，解析为 null）；
 *   - 解析不到就返回 null，调用方跳过——绝不回落 OPENAI_* 或任何硬编码模型名。
 *
 * 注意依赖方向：本模块刻意不 import resolve-provider（那会经 providers →
 * abstract-chat-provider → chat-thread-store → 使用方 形成 module-init 环）。
 * 平台兜底通过 bootstrap 注册的 getter 提供。
 */

import OpenAI from "openai";

import type { ActorModelBindingStore } from "./actor-model-bindings.js";
import { modelSupportsVision } from "./vision-support.js";

export type UnifiedLlmConfig = {
  apiKey: string;
  baseURL: string;
  model: string;
  /** byok = 当前账号绑定；platform = 显式配置的平台 binding（单机装机形态） */
  source: "byok" | "platform";
  /** 该模型是否可接收 image_url（BYOK 实测位优先，白名单兜底） */
  visionSupported: boolean;
};

type PlatformLlmConfig = { apiKey: string; baseURL: string; model: string };

let bindingsGetter: (() => ActorModelBindingStore | null) | null = null;
let platformGetter: (() => PlatformLlmConfig | null) | null = null;

/** bootstrap 装配时注册（与 connection/AgentCore 使用同一个 store 实例）。 */
export function registerActorModelBindings(getter: () => ActorModelBindingStore | null): void {
  bindingsGetter = getter;
}

/** bootstrap 装配时注册：显式配置的平台 binding（云端 none → 返回 null）。 */
export function registerPlatformLlmConfig(getter: () => PlatformLlmConfig | null): void {
  platformGetter = getter;
}

/** 会话 → 账号 映射：摘要器等只拿得到 sessionId 的旁路靠它找回绑定。 */
const sessionActors = new Map<string, string>();
const SESSION_ACTOR_MAP_MAX = 4096;

export function noteSessionActor(sessionId: string | undefined, actorId: string | undefined): void {
  const sid = sessionId?.trim();
  const aid = actorId?.trim();
  if (!sid || !aid || sid === aid) return;
  if (sessionActors.size >= SESSION_ACTOR_MAP_MAX) {
    const oldest = sessionActors.keys().next().value;
    if (oldest !== undefined) sessionActors.delete(oldest);
  }
  sessionActors.set(sid, aid);
}

/** sessionId 反查账号：先查活跃轮次登记，再看裸会话键本身是否就是账号（邮箱形态）。 */
export function actorIdForSession(sessionId: string | undefined): string | undefined {
  const sid = sessionId?.trim();
  if (!sid) return undefined;
  const mapped = sessionActors.get(sid);
  if (mapped) return mapped;
  // 主线程会话键 = actorId（邮箱）；侧聊/笔记等结构化键只在活跃轮次登记里存在
  return sid.includes("@") && !sid.includes(":") ? sid : undefined;
}

/**
 * 解析某个账号本次可用的模型配置。actorId 缺省时只能走平台 binding；
 * 云端（none）下两者都没有 → null（调用方跳过，不产生任何平台调用）。
 */
export function resolveUnifiedLlm(actorId?: string | null): UnifiedLlmConfig | null {
  const aid = actorId?.trim();
  const store = bindingsGetter?.() ?? null;
  if (aid && store) {
    const wire = store.wireConfig(aid);
    if (wire) {
      const measured = store.visionCapabilityOf(aid);
      return {
        ...wire,
        source: "byok",
        visionSupported: typeof measured === "boolean" ? measured : modelSupportsVision(wire.model),
      };
    }
  }
  const platform = platformGetter?.() ?? null;
  if (platform?.apiKey?.trim()) {
    return {
      apiKey: platform.apiKey,
      baseURL: platform.baseURL,
      model: platform.model,
      source: "platform",
      visionSupported: modelSupportsVision(platform.model),
    };
  }
  return null;
}

/** 只拿得到 sessionId 的旁路用这个：先反查账号，再走同一解析。 */
export function resolveUnifiedLlmForSession(sessionId?: string): UnifiedLlmConfig | null {
  return resolveUnifiedLlm(actorIdForSession(sessionId));
}

type CachedClient = { signature: string; client: OpenAI };

const clientCache = new Map<string, CachedClient>();

/**
 * 取该账号的 OpenAI 兼容客户端 + 配置（按绑定内容判等缓存；换 key/网关/模型
 * 自动重建）。返回 null 表示该账号没有可用模型，调用方跳过。
 */
export function unifiedLlmClient(
  actorId?: string | null,
): { client: OpenAI; config: UnifiedLlmConfig } | null {
  const config = resolveUnifiedLlm(actorId);
  if (!config) return null;
  const cacheKey = config.source === "byok" ? `byok:${actorId?.trim()}` : "platform";
  const signature = `${config.baseURL}|${config.model}|${config.apiKey}`;
  let cached = clientCache.get(cacheKey);
  if (!cached || cached.signature !== signature) {
    cached = {
      signature,
      client: new OpenAI({ apiKey: config.apiKey, baseURL: config.baseURL, maxRetries: 1 }),
    };
    clientCache.set(cacheKey, cached);
  }
  return { client: cached.client, config };
}

/** 只拿得到 sessionId 的旁路用这个。 */
export function unifiedLlmClientForSession(
  sessionId?: string,
): { client: OpenAI; config: UnifiedLlmConfig } | null {
  return unifiedLlmClient(actorIdForSession(sessionId));
}
