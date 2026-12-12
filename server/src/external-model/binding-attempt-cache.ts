/**
 * 被拒模型绑定的短期记忆（2026-12-12）。
 *
 * 保存前校验要发一次真实请求（最长 8s）。旧客户端不走 HTTP 保存入口，而是每次
 * 连上都把同一份 modelProvider 再送一遍——绑定被拒后不会进绑定仓，`matches()`
 * 永远为 false，于是每次重连都重新探测同一把无效 key。这里记一份带 TTL 的拒绝
 * 结果：同一 actor + 同一三元组在窗口内直接复用上次的结论，不重复打模型服务。
 *
 * key 只存指纹（sha256 截断），不让明文密钥留在进程内的一张表里。
 */

import { createHash } from "node:crypto";

export type BindingRejection = { code: string; message: string };

/** 三元组指纹：actor + 网关 + 模型 + 密钥，任一变化即视为新绑定，需要重新探测。 */
export function bindingFingerprint(
  actorId: string,
  binding: { baseUrl: string; apiKey: string; model: string },
): string {
  return createHash("sha256")
    .update(`${actorId}\n${binding.baseUrl}\n${binding.model}\n${binding.apiKey}`)
    .digest("hex")
    .slice(0, 32);
}

type CacheOptions = {
  ttlMs?: number;
  now?: () => number;
  /** 上限：单机多租户够用，超出按插入顺序淘汰最旧的一条 */
  maxEntries?: number;
};

export class BindingRejectionCache {
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly maxEntries: number;
  private readonly map = new Map<string, { at: number; rejection: BindingRejection }>();

  constructor(opts: CacheOptions = {}) {
    this.ttlMs = opts.ttlMs ?? 10 * 60_000;
    this.now = opts.now ?? (() => Date.now());
    this.maxEntries = opts.maxEntries ?? 500;
  }

  get(key: string): BindingRejection | null {
    const hit = this.map.get(key);
    if (!hit) return null;
    if (this.now() - hit.at >= this.ttlMs) {
      this.map.delete(key);
      return null;
    }
    return hit.rejection;
  }

  set(key: string, rejection: BindingRejection): void {
    this.map.set(key, { at: this.now(), rejection });
    if (this.map.size <= this.maxEntries) return;
    const oldest = this.map.keys().next().value;
    if (oldest !== undefined) this.map.delete(oldest);
  }

  delete(key: string): void {
    this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  get size(): number {
    return this.map.size;
  }
}

/** 进程内单例：WS 保存路径与 HTTP 保存入口共用（HTTP 成功后要清掉同名拒绝记录）。 */
export const bindingRejectionCache = new BindingRejectionCache({ ttlMs: 10 * 60_000, maxEntries: 500 });
