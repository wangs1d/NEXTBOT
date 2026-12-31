/**
 * 按 actor 的用户自有模型绑定仓（云端连接版 BYOK，2026-10-20）。
 *
 * 背景：云端连接版（无本地 runtime，exe 直连云端 wss）里 AgentCore 的
 * `externalChat` 解析自运营方环境变量——用户对话烧的是平台 key。本仓让
 * 客户端在 session.init 携带 `modelProvider: {baseUrl, apiKey, model}`
 * 三元组，服务端按 actorId 绑定一份用户自有 provider；agent-core 的
 * 用户轮调用点经 `chatProviderFor(actorId)` 优先取 BYOK，无绑定回落
 * 运营方 provider（旁路 LLM 一律不受影响）。
 *
 * 安全设计：
 * - key 经 AES-256-GCM 加密落盘（model-key-vault），内存驻留一份 provider；
 *   主密钥缺失时不写盘，退回"每次连接重传"。不进日志、不经任何接口回显。
 * - 绑定不过期：客户端离线期间的主动轮次（提醒/后台整理）要用**用户自己的** key，
 *   用不了就跳过并记因，不静默回落运营方 provider。
 * - baseUrl 仅接受 https 公网地址（SSRF 门：拒明文协议、localhost/私网段/
 *   metadata 网段/IPv6 字面量）；上送通道本身要求 wss（connection.ts 校验
 *   x-forwarded-proto / socket.encrypted）。
 * - provider 实例按 actor 缓存、按绑定内容判等复用（thread 历史挂 provider
 *   语义，配置未变不重建）；配置变更才换新实例。
 */

import { UserByokProvider } from "./providers/user-byok-provider.js";
import type { ExternalChatProvider } from "./types.js";
import { validateByokBaseUrl } from "./byok-base-url.js";

export { validateByokBaseUrl } from "./byok-base-url.js";
import {
  deleteModelKey,
  hasModelKey,
  loadModelKeys,
  modelKeyCount,
  modelKeyVaultEnabled,
  saveModelKey,
} from "../services/model-key-vault.js";

/** session.init 上送的用户自有模型三元组 */
export type ActorModelBinding = {
  baseUrl: string;
  apiKey: string;
  model: string;
};

type BindingEntry = {
  binding: ActorModelBinding;
  provider: UserByokProvider;
  /** 视觉能力实测位（2026-12-13）：绑定校验时小图探针结论；null = 未实测（回落白名单） */
  supportsVision: boolean | null;
  /** 原生 function calling 实测位（2026-12-28）：false = 弱模型走 lite 档；null = 未实测 */
  supportsNativeTools: boolean | null;
};

export class ActorModelBindingStore {
  private readonly entries = new Map<string, BindingEntry>();
  private vaultLoaded = false;
  /** 主密钥轮换后解不开的份数：状态口报数，不外传内容 */
  private vaultUndecryptable = 0;

  /**
   * 设置/更新 actor 的绑定。baseUrl 非法（SSRF 门拒绝）返回 false 且不改动
   * 现有绑定；合法时写入并落盘（客户端离线期间的主动轮次要用它）。
   * 绑定内容未变则不重建 provider（thread 历史挂在 provider 实例上）；
   * supportsVision（绑定校验的小图探针实测结论，2026-12-13）随绑定写入/
   * 更新 provider——能力位只进不退（null/undefined 不覆盖已有结论）。
   */
  set(
    actorId: string,
    binding: ActorModelBinding,
    supportsVision?: boolean | null,
    supportsNativeTools?: boolean | null,
  ): boolean {
    const baseUrl = validateByokBaseUrl(binding.baseUrl);
    if (!baseUrl) return false;
    const normalized: ActorModelBinding = { baseUrl, apiKey: binding.apiKey, model: binding.model };
    const existing = this.entries.get(actorId);
    if (existing && bindingKey(existing.binding) === bindingKey(normalized)) {
      existing.supportsVision =
        typeof supportsVision === "boolean" ? supportsVision : existing.supportsVision;
      existing.provider.setVisionCapability(supportsVision);
      existing.supportsNativeTools =
        typeof supportsNativeTools === "boolean"
          ? supportsNativeTools
          : existing.supportsNativeTools;
      existing.provider.setNativeToolsCapability(supportsNativeTools);
      saveModelKey(actorId, normalized, existing.supportsVision, existing.supportsNativeTools);
      return true;
    }
    this.entries.set(actorId, {
      binding: normalized,
      provider: new UserByokProvider({
        ...normalized,
        supportsVision: supportsVision ?? null,
        supportsNativeTools: supportsNativeTools ?? null,
      }),
      supportsVision: typeof supportsVision === "boolean" ? supportsVision : null,
      supportsNativeTools: typeof supportsNativeTools === "boolean" ? supportsNativeTools : null,
    });
    saveModelKey(actorId, normalized, supportsVision, supportsNativeTools);
    return true;
  }

  /**
   * 候选绑定是否与当前生效绑定完全一致（含密钥）——用于保存前校验的短路：
   * 未变化的重连不重复探测，只有新增/换了 key、网关或模型才走一次网络校验。
   */
  matches(actorId: string, binding: ActorModelBinding): boolean {
    this.ensureVaultLoaded();
    const entry = this.entries.get(actorId);
    if (!entry) return false;
    const baseUrl = validateByokBaseUrl(binding.baseUrl);
    if (!baseUrl) return false;
    return (
      bindingKey(entry.binding) ===
      bindingKey({ baseUrl, apiKey: binding.apiKey, model: binding.model })
    );
  }

  /** 撤销绑定（客户端上送空 modelProvider = 用户在 UI 清空了配置）：内存与落盘一起清。 */
  clear(actorId: string): void {
    this.entries.delete(actorId);
    deleteModelKey(actorId);
  }

  /**
   * 该 actor 绑定的视觉能力实测位（2026-12-13）：true/false = 已实测；null = 未实测
   * （旧落盘绑定 / 探针未出结论）。绑定未变但能力位未知时，连接层会用它触发一次
   * 补测（随 validateModelBinding 的小图探针），测出后落仓、后续重连不再重测。
   */
  visionCapabilityOf(actorId: string): boolean | null {
    this.ensureVaultLoaded();
    return this.entries.get(actorId)?.supportsVision ?? null;
  }

  /**
   * 该 actor 绑定的原生 function calling 实测位（2026-12-28）：true/false = 已实测；
   * null = 未实测（旧落盘绑定 / 探针未出结论）。绑定未变但能力位未知时，连接层
   * 触发一次补测（随 validateModelBinding 的工具探针），测出后落仓。
   */
  nativeToolsCapabilityOf(actorId: string): boolean | null {
    this.ensureVaultLoaded();
    return this.entries.get(actorId)?.supportsNativeTools ?? null;
  }

  /** 取该 actor 的 BYOK provider；未配置过返回 null（调用方回落运营方 provider）。 */
  get(actorId: string): ExternalChatProvider | null {
    this.ensureVaultLoaded();
    return this.entries.get(actorId)?.provider ?? null;
  }

  /**
   * 该 actor 的原始 OpenAI 兼容接入三元组（2026-12-14 统一模型调用层内部用）。
   * 旁路裸 SDK 调用（滚动摘要/记忆打分/读图等）必须经 unified-llm 走到这里，
   * 不允许再用平台 env 兜底。密钥仅供服务端进程内使用，绝不外传。
   */
  wireConfig(actorId: string): { apiKey: string; baseURL: string; model: string } | null {
    this.ensureVaultLoaded();
    const entry = this.entries.get(actorId);
    if (!entry) return null;
    return {
      apiKey: entry.binding.apiKey,
      baseURL: entry.binding.baseUrl,
      model: entry.binding.model,
    };
  }

  /** 绑定状态（客户端状态角标用）：只回网关与模型，密钥永不外出。 */
  status(actorId: string): { configured: boolean; model: string; baseUrl: string } | null {
    this.ensureVaultLoaded();
    const entry = this.entries.get(actorId);
    if (!entry) return null;
    return { configured: true, model: entry.binding.model, baseUrl: entry.binding.baseUrl };
  }

  /** 当前有效绑定数（观测/日志用）。 */
  get size(): number {
    this.ensureVaultLoaded();
    return this.entries.size;
  }

  /** 落盘绑定数 + 主密钥轮换后解不开的份数（诊断用，不含密钥）。 */
  persistence(): { vaultEnabled: boolean; stored: number; undecryptable: number } {
    this.ensureVaultLoaded();
    return {
      vaultEnabled: modelKeyVaultEnabled(),
      stored: modelKeyCount(),
      undecryptable: this.vaultUndecryptable,
    };
  }

  /** 落盘里有这个 actor 的 key（用于区分"从没配过"和"配了但解不开"）。 */
  hasStoredKey(actorId: string): boolean {
    return hasModelKey(actorId);
  }

  /** 首次取用时把落盘绑定读回内存（同步、只读一次；主密钥缺失时是空操作）。 */
  private ensureVaultLoaded(): void {
    if (this.vaultLoaded) return;
    this.vaultLoaded = true;
    const { entries, undecryptable } = loadModelKeys();
    this.vaultUndecryptable = undecryptable;
    for (const stored of entries) {
      if (this.entries.has(stored.actorId)) continue;
      const baseUrl = validateByokBaseUrl(stored.baseUrl);
      if (!baseUrl) continue;
      const binding: ActorModelBinding = { baseUrl, apiKey: stored.apiKey, model: stored.model };
      this.entries.set(stored.actorId, {
        binding,
        provider: new UserByokProvider({
          ...binding,
          supportsVision: stored.supportsVision ?? null,
          supportsNativeTools: stored.supportsNativeTools ?? null,
        }),
        supportsVision: typeof stored.supportsVision === "boolean" ? stored.supportsVision : null,
        supportsNativeTools:
          typeof stored.supportsNativeTools === "boolean" ? stored.supportsNativeTools : null,
      });
    }
  }
}

function bindingKey(b: ActorModelBinding): string {
  return `${b.baseUrl}|${b.model}|${b.apiKey}`;
}

