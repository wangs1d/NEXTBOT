/**
 * 行程载荷内存存储（桌面/手机行程页面用；2026-12-18 从 routes/http/travel-map.ts 抽到 service）。
 *
 * 账号隔离：每份载荷带归属 `actorId`（周界裁决身份）。对外只有按 actor 取件的方法
 * （数据访问层强制）：不属于本人的 id 与不存在同样查不到，不泄露存在性。
 * 载荷体积小、生命周期短（页面打开期间），不落盘；最多 32 份、24h 过期（懒清理）。
 */
import { randomUUID } from "node:crypto";

interface StoredPlanPayload {
  payload: unknown;
  createdAt: number;
  /** 归属用户（周界裁决）：取回时必须与请求者一致 */
  actorId: string;
}

const MAX_PLANS = 32;
const PLAN_TTL_MS = 24 * 60 * 60 * 1000;

export class TravelPlanPayloadStore {
  private readonly plans = new Map<string, StoredPlanPayload>();

  private prune(): void {
    const now = Date.now();
    for (const [id, item] of this.plans) {
      if (now - item.createdAt > PLAN_TTL_MS) this.plans.delete(id);
    }
    while (this.plans.size > MAX_PLANS) {
      // 淘汰最旧的一份
      let oldestId = "";
      let oldestAt = Number.POSITIVE_INFINITY;
      for (const [id, item] of this.plans) {
        if (item.createdAt < oldestAt) {
          oldestAt = item.createdAt;
          oldestId = id;
        }
      }
      if (!oldestId) break;
      this.plans.delete(oldestId);
    }
  }

  /** 以该 actor 名义存入一份行程载荷，返回取数 id 与页面地址。 */
  putForActor(actorId: string, payload: unknown): { id: string; url: string } {
    this.prune();
    const id = randomUUID().replace(/-/g, "").slice(0, 16);
    this.plans.set(id, { payload, createdAt: Date.now(), actorId });
    return { id, url: `/travel-map?id=${id}` };
  }

  /** 取本人名下的载荷；不存在 / 已过期 / 不属于本人 一律 undefined。 */
  getForActor(actorId: string, id: string): unknown | undefined {
    const key = String(id ?? "").trim();
    if (!key || !actorId) return undefined;
    const item = this.plans.get(key);
    if (!item || item.actorId !== actorId) return undefined;
    return item.payload;
  }
}

export const travelPlanPayloadStore = new TravelPlanPayloadStore();