// 上下文 Provider 注册表（与 proactivity/module.ts 的触发源目录同一套「注册制」）：
// 加一个数据来源 = 写一个 Provider + registerContextProvider 一行；
// 删 = 删一行；不改 Service、不改调用方。

import {
  CONTEXT_PROVIDER_LAYERS,
  type ContextProvider,
  type ContextProviderLayer,
} from "./types.js";

const registry = new Map<string, ContextProvider>();

/** 登记一个 provider（同 id 覆盖，便于运行期热替换/测试替身）。 */
export function registerContextProvider(provider: ContextProvider): void {
  registry.set(provider.id, provider);
}

export function unregisterContextProvider(id: string): boolean {
  return registry.delete(id);
}

export function getContextProvider(id: string): ContextProvider | undefined {
  return registry.get(id);
}

/** 全量列出（可按目标层过滤）：同层按 order → id 稳定排序。 */
export function listContextProviders(filter?: { layer?: ContextProviderLayer }): ContextProvider[] {
  return [...registry.values()]
    .filter((p) => !filter?.layer || p.layer === filter.layer)
    .sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || a.id.localeCompare(b.id));
}

/** 门面：上下文来源全景（诊断 / 设置页 / 审计可直接消费）。 */
export function describeContextProviders(): {
  total: number;
  byLayer: Record<ContextProviderLayer, string[]>;
  providers: Array<{
    id: string;
    layer: ContextProviderLayer;
    description: string;
    emptyReason?: string;
  }>;
} {
  const providers = listContextProviders();
  const byLayer = Object.fromEntries(
    CONTEXT_PROVIDER_LAYERS.map((layer) => [layer, providers.filter((p) => p.layer === layer).map((p) => p.id)]),
  ) as Record<ContextProviderLayer, string[]>;
  return {
    total: providers.length,
    byLayer,
    providers: providers.map((p) => ({
      id: p.id,
      layer: p.layer,
      description: p.description,
      ...(p.emptyReason ? { emptyReason: p.emptyReason } : {}),
    })),
  };
}

/** 测试隔离用：清空注册表。 */
export function resetContextProvidersForTest(): void {
  registry.clear();
}