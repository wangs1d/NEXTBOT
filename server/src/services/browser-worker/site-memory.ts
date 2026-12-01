/**
 * 站点经验（site memory）：把「某站点上哪类元素点得通」沉淀下来，
 * 下一轮同类任务直接把提示塞给 Worker 的决策脑，减少试错步数。
 *
 * 刻意做得很轻：
 *   - 只记「成功点击过的元素（role + 可读名）」与该站点最后一次成功 URL，
 *     不记整条动作序列（序列会随页面改版失效，误导线上的代价比省几步更大）；
 *   - 有界（默认 200 个 host × 6 条），落盘一次读一次写，原子替换；
 *   - 全部 best-effort：读写失败一律降级为空经验，绝不打断浏览器任务。
 */

import { readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { mkdir } from "node:fs/promises";

interface SiteRecord {
  host: string;
  lastGoodUrl: string;
  /** 成功点击过的元素（role + name），去重后按最近使用排序。 */
  targets: string[];
  updatedAt: number;
}

type StoreShape = { version: 1; sites: Record<string, SiteRecord> };

const MAX_HOSTS = 200;
const MAX_TARGETS = 6;

export class BrowserSiteMemory {
  private loaded = false;
  private store: StoreShape = { version: 1, sites: {} };
  private writeChain: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {}

  private hostOf(url: string | undefined): string {
    if (!url) return "";
    try {
      return new URL(url).hostname.toLowerCase();
    } catch {
      return "";
    }
  }

  private async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as StoreShape;
      if (parsed && parsed.version === 1 && parsed.sites && typeof parsed.sites === "object") {
        this.store = parsed;
      }
    } catch {
      /* 首次运行 / 文件损坏：从空开始 */
    }
  }

  /** 该站点的经验提示（没有则返回空串，调用方据此决定要不要带上「站点经验」段）。 */
  async hintFor(url: string | undefined): Promise<string> {
    const host = this.hostOf(url);
    if (!host) return "";
    await this.ensureLoaded();
    const rec = this.store.sites[host];
    if (!rec || rec.targets.length === 0) return "";
    return `${host} 上曾成功点击过：${rec.targets.slice(0, 4).join("、")}（元素名可能随改版变化，认不出就按当前页面重新找）`;
  }

  /** 记一次成功点击。 */
  async recordClick(url: string | undefined, role: string, name: string): Promise<void> {
    const host = this.hostOf(url);
    const cleanName = String(name ?? "").trim().slice(0, 40);
    if (!host || !cleanName) return;
    await this.ensureLoaded();
    const target = `${role}:${cleanName}`;
    const rec: SiteRecord = this.store.sites[host] ?? { host, lastGoodUrl: url ?? "", targets: [], updatedAt: 0 };
    rec.targets = [target, ...rec.targets.filter((t) => t !== target)].slice(0, MAX_TARGETS);
    rec.lastGoodUrl = url ?? rec.lastGoodUrl;
    rec.updatedAt = Date.now();
    this.store.sites[host] = rec;
    this.trim();
    this.scheduleWrite();
  }

  /** 记一次「在这个页面拿到了结果」（供下次直接 navigate 到落地页）。 */
  async recordResult(url: string | undefined): Promise<void> {
    const host = this.hostOf(url);
    if (!host) return;
    await this.ensureLoaded();
    const rec: SiteRecord = this.store.sites[host] ?? { host, lastGoodUrl: "", targets: [], updatedAt: 0 };
    rec.lastGoodUrl = url ?? rec.lastGoodUrl;
    rec.updatedAt = Date.now();
    this.store.sites[host] = rec;
    this.scheduleWrite();
  }

  private trim(): void {
    const entries = Object.values(this.store.sites);
    if (entries.length <= MAX_HOSTS) return;
    entries
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(MAX_HOSTS)
      .forEach((r) => delete this.store.sites[r.host]);
  }

  private scheduleWrite(): void {
    this.writeChain = this.writeChain.then(async () => {
      try {
        await mkdir(dirname(this.filePath), { recursive: true });
        const tmp = `${this.filePath}.${process.pid}.tmp`;
        await writeFile(tmp, JSON.stringify(this.store), "utf8");
        await rename(tmp, this.filePath);
      } catch {
        /* best-effort：经验丢失不影响任务 */
      }
    });
  }

  /** 等待挂起的落盘（测试/退出用）。 */
  async flush(): Promise<void> {
    await this.writeChain;
  }
}
