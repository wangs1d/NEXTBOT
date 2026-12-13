/**
 * 统一 chat 模型出口（2026-12-08 定调：归属与口径人格必须统一）。
 *
 * 唯一规则：凡是「要开口说话 / 要替用户拿主意」的模型调用——用户轮、情报判定、
 * 成稿、主动开口、分支浓缩、后台任务——都按 actorId 取同一个 provider：
 *
 *   1. 该 actor 有 BYOK 绑定且可用 → 用用户的 key（钱是他的额度，话是他的嗓子）；
 *   2. 有绑定却取不出（主密钥轮换 / 密文损坏）→ 返回 null，不许别的 provider 顶上；
 *   3. 无绑定 → 返回 null（2026-12-13 运营方兜底删除，产品定调：模型 key 全部
 *      用户自配，无绑定 = 轮次吃「模型服务还没配置好」引导文案，绝不静默烧别的 key）。
 *      平台 env provider 只留给搜索引擎等平台侧统一服务，不进本出口。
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
};

export function createChatProviderResolver(deps: ChatProviderResolverDeps): ChatProviderResolver {
  return (actorId) => {
    const store = deps.bindings();
    if (!actorId || !store) return null;
    const byok = store.get(actorId);
    if (byok && byok.isEnabled()) return byok;
    // 存着他的 key 却取不出（主密钥轮换 / 密文损坏）= 配置坏了：明确失败，不顶替
    if (byok || store.hasStoredKey(actorId)) return null;
    return null;
  };
}
