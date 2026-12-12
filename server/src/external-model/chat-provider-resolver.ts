/**
 * 统一 chat 模型出口（2026-12-08 定调：归属与口径人格必须统一）。
 *
 * 唯一规则：凡是「要开口说话 / 要替用户拿主意」的模型调用——用户轮、情报判定、
 * 成稿、主动开口、分支浓缩、后台任务——都按 actorId 取同一个 provider：
 *
 *   1. 该 actor 有 BYOK 绑定且可用 → 用用户的 key（钱是他的额度，话是他的嗓子）；
 *   2. 有绑定却取不出（主密钥轮换 / 密文损坏）→ 返回 null，**不许**回落平台
 *      顶上：钱是他的额度，宁可这一轮明确跑不了；
 *   3. 无绑定 → 回落运营方 / 装机 provider（仅单机形态；多租户云端
 *      ACCESS_AUTH_REQUIRED=1 时调用方必须让 fallback 返回 null——模型 BYOK-only，
 *      平台 key 只留给搜索引擎等平台侧统一服务，不烧在用户轮上）。
 *
 * 历史分裂（已修）：用户轮走 agent-core.chatProviderFor（BYOK 优先），情报判定 /
 * 成稿 / 主动开口 / 分支浓缩各拿全局 externalChat（平台 key）——用户 App 里选
 * 了模型 A，后台扫描与推送却烧平台模型 B，且离线主动轮次摸不到自己的 key。
 *
 * 不在本出口内的「专模」（强制统一会直接坏链路，各自单配）：
 *   - embedding（工具检索 / 记忆向量）
 *   - TTS（Breeze / SiliconFlow / edge）
 *   - 识图 VLM（IMAGE_VLM_MODEL）
 *   - 图像生成（IMAGE_GEN_MODEL）
 *   - 语音对话适配器（OPENAI_CHAT_MODEL）
 */
import type { ActorModelBindingStore } from "./actor-model-bindings.js";
import type { ExternalChatProvider } from "./types.js";

export type ChatProviderResolver = (actorId?: string | null) => ExternalChatProvider | null;

export type ChatProviderResolverDeps = {
  /** 按 actor 的 BYOK 绑定仓（装配晚绑定：运行期取，bootstrap 之后才就绪） */
  bindings: () => ActorModelBindingStore | null;
  /** 无 BYOK 时的回落 provider（运营方 / 装机配置）；未启用请返回 null */
  fallback: () => ExternalChatProvider | null;
};

export function createChatProviderResolver(deps: ChatProviderResolverDeps): ChatProviderResolver {
  const byokOf = (actorId: string, store: ActorModelBindingStore | null): ExternalChatProvider | null | undefined => {
    if (!store) return undefined;
    const byok = store.get(actorId);
    if (byok && byok.isEnabled()) return byok;
    // 存着他的 key 却取不出（主密钥轮换 / 密文损坏）= 配置坏了：不回落平台
    if (byok || store.hasStoredKey(actorId)) return null;
    return undefined;
  };

  return (actorId) => {
    if (actorId) {
      const resolved = byokOf(actorId, deps.bindings());
      if (resolved !== undefined) return resolved;
    }
    return deps.fallback();
  };
}
