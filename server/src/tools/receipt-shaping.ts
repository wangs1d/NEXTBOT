/**
 * query 驱动回执整形统一层（2026-12-07 用户定稿）。
 *
 * 原则（主流「意图驱动取数 + 最小回执」）：回复粒度 = query 粒度。落点不是
 * prompt 硬规则（软约束压不住全量回执的硬诱惑），而是机制：**取数层永远构造
 * 全量事实回执；本层在 ToolRegistry.execute 统一出口按「域注册的裁剪器」把
 * 回执裁到「用户问到的维度」**。回执里没有的数，模型想多说也没数据可说。
 *
 * 新工具接入规范：
 * - 素材流（search_web/图片/视频）、动作类（calendar create/phone/voice）、
 *   单值类（wallet）：**无需注册**——默认全量透传，粒度天然跟 query。
 * - 结构化数值/榜单/多字段实况类（天气/行情/热搜式回执）：**必须注册**
 *   ReceiptShaper——意图解析纯函数放域文件（域归属唯一源），本层只收口裁剪动作。
 * - 各域 shaper 自行保证保留「防幻觉锚字段」（如行情 quoteTime、天气 weatherText）。
 *
 * 红线（本层保证，任何 shaper 不可绕过）：
 * - ok=false 失败回执永不裁；
 * - 无原话（userText 空，主动任务等场景）永不裁——没有意图源就没有裁剪依据；
 * - shaper 抛异常按「无 shaper」处理，原样透出全量回执——整形失败绝不破坏事实链路。
 */

export interface ReceiptShaper<S = unknown> {
  /** 从用户本轮原话确定性解析问到的维度/条数；解析不出（概览提问）返回 null = 不裁。 */
  parseScope(userText: string | undefined | null): S | null;
  /**
   * 按 scope 裁剪全量回执。必须纯函数：不改入参；只处理 ok=true 的结果
   * （失败语义在出口已拦）；返回新对象。
   */
  shape(
    result: Record<string, unknown>,
    scope: NonNullable<S>,
    userText: string | undefined | null,
  ): Record<string, unknown>;
}

const shapers = new Map<string, ReceiptShaper<any>>();

/** 域注册裁剪器（与工具注册同处调用，幂等；重复注册覆盖）。 */
export function registerReceiptShaper(toolName: string, shaper: ReceiptShaper<any>): void {
  shapers.set(toolName, shaper);
}

/**
 * 统一出口整形入口（ToolRegistry.execute 的 skill / 传统工具两条成功路径都调用）。
 * 无 shaper / 失败回执 / 无原话 / 解析不出 / shaper 异常 → 原样返回。
 */
export function shapeReceiptAtOutlet(
  toolName: string,
  result: Record<string, unknown>,
  userText: string | undefined | null,
): Record<string, unknown> {
  const shaper = shapers.get(toolName);
  if (!shaper) return result;
  if (!result || result.ok === false) return result;
  const text = typeof userText === "string" ? userText.trim() : "";
  if (!text) return result;
  try {
    const scope = shaper.parseScope(text);
    if (scope == null) return result;
    const shaped = shaper.shape(result, scope, text);
    console.log(`[receipt-shaping] tool=${toolName} 已按原话裁剪回执`);
    return shaped;
  } catch (err) {
    console.log(
      `[receipt-shaping] tool=${toolName} 整形失败（原样透出）：${err instanceof Error ? err.message : String(err)}`,
    );
    return result;
  }
}

/** 测试隔离：清空全部注册（模块级状态跨用例残留）。 */
export function resetReceiptShapersForTest(): void {
  shapers.clear();
}
