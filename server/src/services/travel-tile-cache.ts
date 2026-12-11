/**
 * 白名单上游资源代理（磁盘缓存 + SWR）
 *
 * 现存唯一调用方是 GET /travel-basemap/fetch：Flutter 行程卡 2D 兜底地图
 * （flutter_map）的 Esri World Street Map 栅格瓦片经它转发（手机不直连
 * 第三方瓦片源）。首次拉取落盘（data/tile-cache，TRAVEL_TILE_CACHE_DIR
 * 可覆盖），SWR 先回旧数据再后台刷新。
 *
 * 安全：只代理白名单域名（arcgisonline.com / tiles.openfreemap.org /
 * demotiles.maplibre.org），不是开放代理。后两个 host 是 2026-12-10 退役的
 * OpenFreeMap MapLibre 栈的遗留——行程页地图已换高德 JS SDK，白名单保留
 * 只为存量磁盘缓存仍可命中，新流量不会再产生。
 */
import { createHash } from "node:crypto";
import { getDataDir } from "../config/data-dir.js";
import fs from "node:fs";
import path from "node:path";

/** 上游域名白名单（后缀匹配） */
const ALLOWED_HOST_SUFFIXES = [
  "tiles.openfreemap.org",
  "arcgisonline.com",
  // 3D 地形高程（MapLibre 官方 DEM，JAXA AW3D30，无需 key），经本地代理缓存
  "demotiles.maplibre.org",
];

/** 清单类资源（style / TileJSON / sprite.json）：带 .json 或**无扩展名**
 *  （MapLibre source.url 约定，如 OpenFreeMap 的 `/planet`、`/styles/dark`）。 */
function isJsonManifestRef(url: string): boolean {
  if (/\.json(\?|$)/.test(url)) return true;
  try {
    return !/\.[a-z0-9]{2,6}$/i.test(new URL(url).pathname);
  } catch {
    return false;
  }
}

/** 缓存条目新鲜期：瓦片基本不可变，30 天足够长 */
const FRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** 清单类资源（样式 / TileJSON / sprite）内容随上游升级会变（2026-10-25 实例：
 *  CARTO 开始强制 API key + 换版本化路径，旧样式静默失效），所以只信 10 分钟：
 *  过期后后台回源换新的，本次响应仍先发磁盘上的旧副本。 */
const MANIFEST_FRESH_TTL_MS = 10 * 60 * 1000;
function freshTtlOf(url: string): number {
  return isJsonManifestRef(url) ? MANIFEST_FRESH_TTL_MS : FRESH_TTL_MS;
}
/** 内存 LRU 上限（条目数；瓦片均 ~10-50KB，500 条 ≤ ~25MB） */
const MEMORY_MAX_ENTRIES = 500;
/** 单资源拉取超时：上游 CDN 偶发慢（TLS 握手/边缘节点），10s 会把 curl 3s
 *  能拿到的资源判死 → 502 → 地图永远等不到 idle、marker 上不来 */
const FETCH_TIMEOUT_MS = 20_000;
/** 超时/5xx 后的重试间隔 */
const FETCH_RETRY_DELAY_MS = 800;

interface MemoryEntry {
  body: Buffer;
  contentType: string;
  createdAt: number;
}

interface ProxyFetchResult {
  ok: boolean;
  status: number;
  contentType: string;
  body: Buffer;
  fromCache: boolean;
}

class TravelTileCache {
  private readonly dir: string;
  private readonly memory = new Map<string, MemoryEntry>();
  private readonly inFlight = new Map<string, Promise<ProxyFetchResult>>();
  /** 测试/内网扩展白名单（TRAVEL_TILE_ALLOW_HOSTS，逗号分隔；localhost/127.0.0.1 允许 http） */
  private readonly extraHosts: string[];

  constructor() {
    this.dir = path.resolve(
      process.env.TRAVEL_TILE_CACHE_DIR || path.join(getDataDir(), "tile-cache"),
    );
    fs.mkdirSync(this.dir, { recursive: true });
    this.extraHosts = (process.env.TRAVEL_TILE_ALLOW_HOSTS || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  }

  get cacheDir(): string {
    return this.dir;
  }

  /** 上游 URL 是否在白名单内 */
  isAllowedUpstream(rawUrl: string): boolean {
    try {
      const u = new URL(rawUrl);
      if (u.protocol !== "https:" && !this.isLoopbackHost(u.hostname)) return false;
      if (ALLOWED_HOST_SUFFIXES.some((s) => u.hostname === s || u.hostname.endsWith("." + s))) {
        return true;
      }
      return this.extraHosts.some((h) => u.hostname === h || u.hostname.endsWith("." + h));
    } catch {
      return false;
    }
  }

  private isLoopbackHost(hostname: string): boolean {
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "[::1]";
  }

  private keyOf(url: string): string {
    return createHash("sha1").update(url).digest("hex");
  }

  private filePathOf(key: string): string {
    // 二级目录防单目录文件过多
    return path.join(this.dir, key.slice(0, 2), `${key.slice(2)}.body`);
  }

  private metaPathOf(key: string): string {
    return path.join(this.dir, key.slice(0, 2), `${key.slice(2)}.meta.json`);
  }

  /**
   * 经缓存取资源：内存 → 磁盘 → 上游。
   * 过期条目先回旧数据，同时触发后台刷新（不阻塞响应）。
   */
  async fetch(url: string): Promise<ProxyFetchResult> {
    if (!this.isAllowedUpstream(url)) {
      return { ok: false, status: 403, contentType: "text/plain", body: Buffer.from("upstream not allowed"), fromCache: false };
    }
    const key = this.keyOf(url);
    const ttl = freshTtlOf(url);

    const mem = this.memory.get(key);
    if (mem && Date.now() - mem.createdAt < ttl) {
      this.touch(key, mem);
      return { ok: true, status: 200, contentType: mem.contentType, body: mem.body, fromCache: true };
    }
    const disk = this.readDisk(key);
    const stale = mem ?? disk;
    if (stale) {
      // 过期也先把旧数据立刻发出去，回源放后台：清单 10 分钟就过期，而上游
      // 抽风时一次回源要 27~42s（实测），同步等等于让整张底图黑屏。
      if (disk && stale === disk) this.remember(key, disk);
      this.revalidate(url, key);
      return { ok: true, status: 200, contentType: stale.contentType, body: stale.body, fromCache: true };
    }

    // 冷启动（从未缓存过）：没有旧数据可发，只能同步回源
    return this.fetchSingleFlight(url, key);
  }

  /** 后台补缓存：同一资源只挂一个在途任务，失败不动已有旧数据。 */
  private revalidate(url: string, key: string): void {
    if (this.inFlight.has(key)) return;
    const task = this.fetchUpstream(url, key).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, task);
    task.catch(() => {});
  }

  private fetchSingleFlight(url: string, key: string): Promise<ProxyFetchResult> {
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const task = this.fetchUpstream(url, key).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, task);
    return task;
  }

  private async fetchUpstream(url: string, key: string): Promise<ProxyFetchResult> {
    // 超时/5xx 重试一次（404 等确定失败不浪费；并发去重在 fetch() 入口已做，
    // 重试不会放大上游压力）
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(url, {
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
          headers: { "User-Agent": "NextbotTravelTileCache/1.0" },
        });
        if (!res.ok) {
          if (res.status >= 500 && attempt === 0) {
            await new Promise((r) => setTimeout(r, FETCH_RETRY_DELAY_MS));
            continue;
          }
          return { ok: false, status: res.status, contentType: "text/plain", body: Buffer.from(`upstream ${res.status}`), fromCache: false };
        }
        const body = Buffer.from(await res.arrayBuffer());
        const entry: MemoryEntry = {
          body,
          contentType: res.headers.get("content-type") || "application/octet-stream",
          createdAt: Date.now(),
        };
        this.remember(key, entry);
        this.writeDisk(key, url, entry);
        return { ok: true, status: 200, contentType: entry.contentType, body: entry.body, fromCache: false };
      } catch {
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, FETCH_RETRY_DELAY_MS));
          continue;
        }
        return { ok: false, status: 502, contentType: "text/plain", body: Buffer.from("upstream fetch failed"), fromCache: false };
      }
    }
    return { ok: false, status: 502, contentType: "text/plain", body: Buffer.from("upstream fetch failed"), fromCache: false };
  }

  private remember(key: string, entry: MemoryEntry): void {
    this.evictIfNeeded();
    this.memory.set(key, entry);
  }

  private touch(key: string, entry: MemoryEntry): void {
    // Map 迭代按插入序：delete+set 即 LRU touch
    this.memory.delete(key);
    this.memory.set(key, entry);
  }

  private evictIfNeeded(): void {
    if (this.memory.size < MEMORY_MAX_ENTRIES) return;
    const oldest = this.memory.keys().next().value;
    if (oldest !== undefined) this.memory.delete(oldest);
  }

  private readDisk(key: string): MemoryEntry | null {
    try {
      const bodyPath = this.filePathOf(key);
      const metaPath = this.metaPathOf(key);
      if (!fs.existsSync(bodyPath) || !fs.existsSync(metaPath)) return null;
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf-8")) as { contentType?: string; createdAt?: number };
      if (!meta.createdAt) return null;
      return { body: fs.readFileSync(bodyPath), contentType: meta.contentType || "application/octet-stream", createdAt: meta.createdAt };
    } catch {
      return null;
    }
  }

  private writeDisk(key: string, url: string, entry: MemoryEntry): void {
    try {
      fs.mkdirSync(path.dirname(this.filePathOf(key)), { recursive: true });
      fs.writeFileSync(this.filePathOf(key), entry.body);
      fs.writeFileSync(
        this.metaPathOf(key),
        JSON.stringify({ url, contentType: entry.contentType, createdAt: entry.createdAt }),
      );
    } catch {
      // 磁盘写失败不影响响应（内存仍有）
    }
  }

  /** 诊断统计（/travel-basemap/stats 用） */
  stats(): { cacheDir: string; memoryEntries: number; diskFiles: number; diskBytes: number } {
    let diskFiles = 0;
    let diskBytes = 0;
    try {
      for (const d of fs.readdirSync(this.dir)) {
        const sub = path.join(this.dir, d);
        if (!fs.statSync(sub).isDirectory()) continue;
        for (const f of fs.readdirSync(sub)) {
          if (!f.endsWith(".body")) continue;
          diskFiles++;
          diskBytes += fs.statSync(path.join(sub, f)).size;
        }
      }
    } catch { /* ignore */ }
    return { cacheDir: this.dir, memoryEntries: this.memory.size, diskFiles, diskBytes };
  }
}

/** 全局单例 */
export const travelTileCache = new TravelTileCache();

/** 类导出（测试用：注入临时缓存目录 / 扩展白名单后单独实例化） */
export { TravelTileCache };
