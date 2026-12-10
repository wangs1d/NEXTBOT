/**
 * 地图瓦片/底图资源本地缓存与预热
 *
 * 解决「每次打开行程地图都慢慢加载」：底图资源（OpenFreeMap 矢量瓦片/样式/字形、
 * Esri 卫星瓦片）原先每次都从境外 CDN 现拉，国内网络下动辄数十秒。
 * 本模块把资源代理到本机 server：
 *   - 首次拉取后落盘（data/tile-cache，TRAVEL_TILE_CACHE_DIR 可覆盖）
 *   - 后续请求毫秒级本地命中；过期条目先回旧数据再后台刷新（SWR）
 *   - 规划完成后预取目的地城市级 + POI 周边瓦片，用户打开地图前已热
 *
 * 安全：只代理白名单域名（tiles.openfreemap.org / arcgisonline.com /
 * demotiles.maplibre.org 地形高程），不是开放代理。
 *
 * 2026-10-25 上游变更：CARTO 免费底图开始强制 API key，未授权瓦片只返回
 * 「API KEY REQUIRED」水印（地图一片黑）。底图改接 OpenFreeMap：免费、无 key、
 * OSM 数据、矢量暗色、自带中文标注；缓存/预热/离线包机制保持不变。
 */
import { getDataDir } from "../config/data-dir.js";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** 上游域名白名单（后缀匹配） */
const ALLOWED_HOST_SUFFIXES = [
  "tiles.openfreemap.org",
  "arcgisonline.com",
  // 3D 地形高程（MapLibre 官方 DEM，JAXA AW3D30，无需 key），经本地代理缓存
  "demotiles.maplibre.org",
];

/** OpenFreeMap 暗色矢量样式（免费、无需 key；瓦片路径按日期版本化） */
const OPENFREEMAP_DARK_STYLE_URL = "https://tiles.openfreemap.org/styles/dark";

/** 改写规则版本（改写 URL 形态变化时 +1，让浏览器旧缓存自然失效） */
const REWRITE_VERSION = 2;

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
/** 预热单次瓦片预算（防城市过大打爆磁盘/上游） */
const WARM_TILE_BUDGET = 800;
/** 预热并发 */
const WARM_CONCURRENCY = 6;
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

  /**
   * 把 JSON 文本中所有白名单域名的绝对 URL 改写为本地代理路径。
   * 用于 TileJSON（tiles.json 内容里的 tiles[] 是上游绝对地址，不改写的话
   * MapLibre worker 会绕过代理直连 CDN——国内网络下挂起，地图永远渲染不出来）。
   * origin 传入时生成绝对地址：MapLibre 的 blob worker 内无法解析相对路径。
   * URL query 不编码，保留 {z}/{x}/{y}、{fontstack}/{range} 令牌原样。
   */
  rewriteWhitelistedUrls(json: string, origin?: string): string {
    const base = origin && origin.startsWith("http") ? origin.replace(/\/+$/, "") : "";
    // v 参数 = 改写规则版本：URL 变化使浏览器旧缓存（曾以 max-age 存过未改写
    // 内容）整体失效，是改写链路升级后的自愈手段
    return json.replace(/https:\/\/[^"'\\\s]+/g, (m) =>
      this.isAllowedUpstream(m) ? `${base}/travel-basemap/fetch?u=${m}&v=${REWRITE_VERSION}` : m,
    );
  }

  /**
   * 行迹底图样式：OpenFreeMap 暗色矢量（MapLibre style JSON）。
   *
   * 2026-10-25 上游变更：CARTO 免费底图开始强制 API key，未授权瓦片只返回
   * 「API KEY REQUIRED」水印。改接 OpenFreeMap：免费、无 key、OSM 数据、矢量
   * 暗色、自带中文名（name:zh），瓦片路径按日期版本化（上游升级 = 换路径）。
   *
   * 这里做三件事：
   *  ① 样式内所有白名单 URL（glyphs / sprite / TileJSON / 自然地球底衬瓦片）
   *     改写成本机代理，worker 不再绕出去直连 CDN；
   *  ② 文本字段统一成中文优先（name:zh → name → name:en）——上游样式对中文
   *     地名输出「拼音 + 中文」两行，行程页要的是干净中文；
   *  ③ sources[*].url 指向的 TileJSON 由代理层的 JSON 改写展开成内联 tiles[]。
   */
  async darkStyleProxied(
    origin?: string,
  ): Promise<{ ok: boolean; body: string; contentType: string }> {
    const res = await this.fetch(OPENFREEMAP_DARK_STYLE_URL);
    if (!res.ok) return { ok: false, body: "", contentType: "application/json" };
    let style: {
      sources?: Record<string, { type?: string; [key: string]: unknown }>;
      layers?: Array<{
        id?: string;
        type?: string;
        source?: string;
        "source-layer"?: string;
        minzoom?: number;
        layout?: Record<string, unknown>;
        paint?: Record<string, unknown>;
        [key: string]: unknown;
      }>;
      terrain?: { source: string; exaggeration?: number };
      light?: Record<string, unknown>;
    };
    try {
      style = JSON.parse(res.body.toString("utf-8")) as typeof style;
    } catch {
      return { ok: false, body: "", contentType: "application/json" };
    }
    const cnName = ["coalesce", ["get", "name:zh"], ["get", "name"], ["get", "name:en"]];
    for (const layer of style.layers ?? []) {
      // 上游 dark 的湖面 rgb(27,27,29) 与陆地 rgb(12,12,12) 几乎同色，湖名还是
      // 近黑字压深水：手机端不做页面调色，必须在这里把水域与湖名抬起来
      if (layer.id === "water" && layer.paint) {
        layer.paint["fill-color"] = "#17414F";
      }
      if (layer.id === "water_name") {
        layer.paint = {
          ...(layer.paint ?? {}),
          "text-color": "rgba(168,206,216,1)",
          "text-halo-color": "#05202A",
          "text-halo-width": 1.6,
        };
        layer.layout = {
          ...(layer.layout ?? {}),
          "text-size": ["interpolate", ["linear"], ["zoom"], 8, 10, 12, 13, 13, 15, 16, 17],
        };
      }
      if (layer.type !== "symbol" || !layer.layout) continue;
      // 路号层（highway_name_motorway 用 ref）与纯图标层没有 text-field：不动
      if (!("text-field" in layer.layout)) continue;
      layer.layout["text-field"] = cnName;
    }

    this.inject3dLayers(style);
    return {
      ok: true,
      body: this.rewriteWhitelistedUrls(JSON.stringify(style), origin),
      contentType: "application/json",
    };
  }
  /**
   * 给底图样式注入 3D：地形高程 + 建筑体块 + 天空。
   *
   * 页面只管把相机压到 pitch（俯仰角），这里保证「压下去之后有东西可看」：
   *   - terrain：MapLibre 官方 DEM（JAXA AW3D30，无需 key），经本机代理缓存；
   *     山地/海岸线不再是平的，路线也随地形起伏。
   *   - fill-extrusion：用 OpenFreeMap 矢量瓦片的 building 层（OpenMapTiles
   *     schema，带 render_height/render_min_height），按真实楼高拉起体块。
   *   - sky：暗色天空与雾，避免压低镜头后背景露出纯黑。
   * 任一部分的数据源缺失时静默跳过（例如上游样式没有 openmaptiles 源）。
   */
  private inject3dLayers(style: {
    sources?: Record<string, { type?: string; [key: string]: unknown }>;
    layers?: Array<{
      id?: string;
      type?: string;
      source?: string;
      "source-layer"?: string;
      minzoom?: number;
      [key: string]: unknown;
    }>;
    terrain?: { source: string; exaggeration?: number };
    light?: Record<string, unknown>;
  }): void {
    style.sources = style.sources ?? {};
    style.layers = style.layers ?? [];

    const terrainId = "travel-terrain-dem";
    if (!style.sources[terrainId]) {
      style.sources[terrainId] = {
        type: "raster-dem",
        tiles: ["https://demotiles.maplibre.org/terrain-tiles/{z}/{x}/{y}.png"],
        tileSize: 256,
        maxzoom: 12,
        encoding: "mapbox",
        attribution: "AW3D30 (JAXA)",
      };
    }
    if (!style.terrain) {
      style.terrain = { source: terrainId, exaggeration: 1.15 };
    }

    const vectorSource = Object.keys(style.sources).find(
      (id) => style.sources![id]?.type === "vector",
    );
    if (vectorSource && !style.layers.some((l) => l.id === "travel-3d-buildings")) {
      const buildingLayer = {
        id: "travel-3d-buildings",
        type: "fill-extrusion",
        source: vectorSource,
        "source-layer": "building",
        minzoom: 13,
        filter: ["match", ["geometry-type"], ["Polygon", "MultiPolygon"], true, false],
        paint: {
          "fill-extrusion-color": [
            "interpolate",
            ["linear"],
            ["coalesce", ["get", "render_height"], 0],
            0,
            "#20242D",
            60,
            "#2A3040",
            150,
            "#39425A",
          ],
          "fill-extrusion-height": [
            "coalesce",
            ["get", "render_height"],
            ["*", ["coalesce", ["get", "building:levels"], 3], 3],
          ],
          "fill-extrusion-base": ["coalesce", ["get", "render_min_height"], 0],
          "fill-extrusion-opacity": 0.85,
        },
      };
      // 插在所有符号（文字/图标）层之前：楼体挡住地面道路，但地名仍浮在最上层
      const firstSymbol = style.layers.findIndex((l) => l.type === "symbol");
      style.layers.splice(firstSymbol >= 0 ? firstSymbol : style.layers.length, 0, buildingLayer);
    }

    if (!style.layers.some((l) => l.type === "sky")) {
      style.layers.push({
        id: "travel-sky",
        type: "sky",
        paint: {
          "sky-color": "#0A1620",
          "horizon-color": "#1A2733",
          "sky-horizon-blend": 0.6,
          "horizon-fog-blur": 0.8,
          "fog-color": "#0B0C0E",
          "fog-ground-blend": 0.5,
        },
      });
    }

    if (!style.light) {
      style.light = { anchor: "viewport", color: "#FFFFFF", intensity: 0.35, position: [1.15, 210, 30] };
    }
  }
  /**
   * 从已代理的样式里提取需要预热的资源。
   *
   * 三个必须注意的点（旧实现都踩过，表现为「预热了一批但一大半 404」）：
   * ① 样式里的 URL 带代理注入的去重参数（`&v=2`），必须剥掉再打上游；
   * ② 带 `{z}/{x}/{y}` 的是**瓦片模板**，要按坐标实例化后请求，不能当静态资源
   *    直接请求（直接请求只会拿到 404）；sprite 同理——它是 `sprite.json` +
   *    `sprite.png`（含 @2x）四件套，基础路径本身不是资源；
   * ③ TileJSON 引用可能是无扩展名的（OpenFreeMap 的 sources.url 就是 `/planet`），
   *    不能只认 `.json` 结尾，否则矢量模板收集不到、预热等于没做。
   */
  private async collectStyleResources(): Promise<{ statics: string[]; templates: string[] }> {
    const statics: string[] = [];
    const templates: string[] = [];
    const style = await this.darkStyleProxied();
    if (!style.ok) return { statics, templates };

    for (const m of style.body.matchAll(/\/travel-basemap\/fetch\?u=(https:[^"\\\s]+)/g)) {
      const raw = m[1]!.replace(/&(?:amp;)?v=\d+$/, "");
      if (raw.includes("{fontstack}") || raw.includes("{range}")) continue; // 字形按需请求
      if (raw.includes("{z}") || raw.includes("{x}") || raw.includes("{y}")) {
        templates.push(raw);
        continue;
      }
      if (isJsonManifestRef(raw)) {
        // TileJSON：取回并提取 tiles[] 里的模板
        const tj = await this.fetch(raw);
        if (tj.ok) {
          try {
            const parsed = JSON.parse(tj.body.toString("utf-8")) as { tiles?: string[] };
            for (const t of parsed.tiles ?? []) {
              if (t.includes("{z}")) templates.push(t.replace(/&(?:amp;)?v=\d+$/, ""));
            }
          } catch { /* 非法 TileJSON 忽略 */ }
        }
        continue;
      }
      if (/sprite/.test(raw)) {
        statics.push(`${raw}.json`, `${raw}.png`, `${raw}@2x.json`, `${raw}@2x.png`);
        continue;
      }
      statics.push(raw);
    }
    return { statics, templates };
  }

  /**
   * 目的地瓦片预热：城市级缩放围绕中心、POI 周边高缩放逐点预热。
   * 矢量（OpenFreeMap）+ 卫星（Esri）双底图都热；预算封顶，fire-and-forget 调用。
   */
  async warmDestination(
    center: { latitude: number; longitude: number },
    pois: Array<{ latitude: number; longitude: number }> = [],
  ): Promise<{ fetched: number; hitCache: number; failed: number }> {
    const urls = new Set<string>();

    // 1. 样式内资源（sprite 等）+ 矢量瓦片模板（统一从样式提取，见 collectStyleResources）
    const { statics, templates: styleTemplates } = await this.collectStyleResources();
    for (const s of statics) urls.add(s);
    const vectorPrimary = pickPrimaryTemplates(styleTemplates.filter(isVectorTileTemplate));

    // 2. 城市级缩放（中心点 3×3）：中低缩放覆盖整城概览
    for (const z of [3, 5, 7, 9, 11, 12]) {
      collectTileUrls(vectorPrimary, center.latitude, center.longitude, z, 1, urls);
    }
    // 3. POI 周边高缩放：行程实际浏览的细节层（矢量 + 卫星双底图）
    //    上限 z14（OpenFreeMap planet maxzoom），更高缩放交给 MapLibre 的 overzoom
    const points = [center, ...pois].slice(0, 40);
    for (const p of points) {
      for (const z of [12, 13, 14]) {
        collectTileUrls(vectorPrimary, p.latitude, p.longitude, z, 1, urls);
        collectTileUrls(ESRI_RASTER_TEMPLATES, p.latitude, p.longitude, z, 1, urls);
      }
    }
    // 3.5 3D 地形高程：DEM 源 maxzoom 为 12，城市视野放大后实际就取 z12。
    //     中心 3×3（约 30km 见方）+ 低缩放各补一格，倾斜视角抬起来就有地形，
    //     不必再为高程等一轮境外回源。
    for (const z of [7, 9, 10, 11, 12]) {
      collectTileUrls(
        TERRAIN_DEM_TEMPLATES,
        center.latitude,
        center.longitude,
        z,
        z === 12 ? 1 : 0,
        urls,
      );
    }

    const list = [...urls].slice(0, WARM_TILE_BUDGET);
    let fetched = 0;
    let hitCache = 0;
    let failed = 0;
    let cursor = 0;
    const worker = async () => {
      while (cursor < list.length) {
        const url = list[cursor++]!;
        const r = await this.fetch(url).catch(() => ({ ok: false, fromCache: false }) as ProxyFetchResult);
        if (r.ok) (r.fromCache ? hitCache++ : fetched++);
        else failed++;
      }
    };
    await Promise.all(Array.from({ length: WARM_CONCURRENCY }, () => worker()));
    return { fetched, hitCache, failed };
  }

  // ══════════════════ 目的地离线包（P3）══════════════════
  //
  // 与 warmDestination 的区别：预热是「尽量多热点」，离线包是「按行程范围备齐，
  // 并给出完整度结论」。断网浏览需要的是后者——用户需要知道「这个目的地离线看得了」。
  // 概览层按 bounds 整块覆盖（缩小时城市不空白），细节层按 POI 周边覆盖（站点级可读）。

  /** 目的地离线包根目录（清单落在这里，瓦片仍在主缓存目录） */
  private packsDir(): string {
    return path.join(this.dir, "packs");
  }

  private packFile(slug: string): string {
    return path.join(this.packsDir(), `${slug}.json`);
  }

  /**
   * 建/补一个目的地的离线包：已有缓存算 ready，缺的出网补齐，失败只记数不中断。
   */
  async packDestination(
    destination: string,
    points: Array<{ latitude: number; longitude: number }>,
    opts: { overviewZooms?: number[]; detailZooms?: number[]; budget?: number } = {},
  ): Promise<DestinationPack> {
    const valid = points.filter(
      (p) => Number.isFinite(p.latitude) && Number.isFinite(p.longitude) && !(p.latitude === 0 && p.longitude === 0),
    );
    const overviewZooms = opts.overviewZooms ?? [6, 8, 10, 11];
    // 细节层到 z14 为止：OpenFreeMap planet maxzoom 14，更高缩放由 MapLibre 的 overzoom 实现
    const detailZooms = opts.detailZooms ?? [12, 13, 14];
    const budget = opts.budget ?? 800;
    const slug = packSlugOf(destination);

    const bounds = boundsOf(valid);
    const urls = new Set<string>();

    // 样式内静态资源（sprite 等）+ 矢量模板：离线时样式本身也必须能本地化解析
    const { statics, templates: styleTemplates } = await this.collectStyleResources();
    for (const s of statics) urls.add(s);
    const primary = pickPrimaryTemplates(styleTemplates.filter(isVectorTileTemplate));

    if (bounds) {
      for (const z of overviewZooms) collectTileUrlsForBounds(primary, bounds, z, urls);
    }
    for (const p of valid.slice(0, 40)) {
      for (const z of detailZooms.filter((v) => v <= MAX_TILE_ZOOM)) {
        collectTileUrls(primary, p.latitude, p.longitude, z, 1, urls);
      }
    }

    const list = [...urls].slice(0, budget);
    let ready = 0;
    let fetched = 0;
    let failed = 0;
    const failedSamples: string[] = [];
    let cursor = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const idx = cursor++;
        if (idx >= list.length) return;
        const url = list[idx]!;
        const r = await this.fetch(url).catch(() => ({ ok: false, fromCache: false }) as ProxyFetchResult);
        if (!r.ok) {
          failed++;
          if (failedSamples.length < 6) failedSamples.push(url.split("/").slice(-3).join("/"));
        } else if (r.fromCache) ready++;
        else fetched++;
      }
    };
    await Promise.all(Array.from({ length: WARM_CONCURRENCY }, () => worker()));

    const pack: DestinationPack = {
      destination,
      slug,
      bounds,
      overviewZooms,
      detailZooms,
      total: list.length,
      ready,
      fetched,
      failed,
      complete: failed === 0 && list.length > 0,
      failedSamples: failedSamples.length > 0 ? failedSamples : undefined,
      createdAt: new Date().toISOString(),
    };
    this.writePack(pack);
    return pack;
  }

  /** 已建离线包列表（按生成时间倒序） */
  listPacks(): DestinationPack[] {
    const out: DestinationPack[] = [];
    try {
      for (const f of fs.readdirSync(this.packsDir())) {
        if (!f.endsWith(".json")) continue;
        try {
          out.push(JSON.parse(fs.readFileSync(path.join(this.packsDir(), f), "utf-8")) as DestinationPack);
        } catch { /* 损坏的清单跳过 */ }
      }
    } catch { /* 目录不存在 = 还没建过包 */ }
    return out.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }

  getPack(destination: string): DestinationPack | null {
    try {
      return JSON.parse(fs.readFileSync(this.packFile(packSlugOf(destination)), "utf-8")) as DestinationPack;
    } catch {
      return null;
    }
  }

  private writePack(pack: DestinationPack): void {
    try {
      fs.mkdirSync(this.packsDir(), { recursive: true });
      fs.writeFileSync(this.packFile(pack.slug), JSON.stringify(pack, null, 2), "utf-8");
    } catch (err) {
      console.warn("[TileCache] 离线包清单写入失败:", err instanceof Error ? err.message : err);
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

/** 样式里可能同时有矢量瓦片（.pbf/.mvt）与栅格底衬（自然地球 .png）：
 *  预热只认矢量——栅格底衬只在低缩放显示，按高缩放预热只会 404。 */
function isVectorTileTemplate(url: string): boolean {
  return /\.(pbf|mvt)(\?|$)/.test(url);
}

/** Esri 卫星瓦片模板（与 panel.html satelliteStyle 一致） */
const ESRI_RASTER_TEMPLATES = [
  "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
];

/** 3D 地形高程瓦片模板（与样式注入的 travel-terrain-dem 同源）。
 *  3D 首开时地形网格是最后到达的一层，不预热就总要等一轮境外回源。 */
const TERRAIN_DEM_TEMPLATES = [
  "https://demotiles.maplibre.org/terrain-tiles/{z}/{x}/{y}.png",
];

/** 经纬度 + 缩放 → 周边半径 radius 格瓦片的绝对 URL 集合 */
function collectTileUrls(
  templates: string[],
  lat: number,
  lon: number,
  z: number,
  radius: number,
  out: Set<string>,
): void {
  const n = Math.pow(2, z);
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat));
  const xTile = Math.floor(((lon + 180) / 360) * n);
  const yTile = Math.floor(
    ((1 - Math.log(Math.tan((clampedLat * Math.PI) / 180) + 1 / Math.cos((clampedLat * Math.PI) / 180)) / Math.PI) / 2) * n,
  );
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dy = -radius; dy <= radius; dy++) {
      const x = xTile + dx;
      const y = yTile + dy;
      if (x < 0 || y < 0 || x >= n || y >= n) continue;
      for (const t of templates) {
        out.add(t.replace("{z}", String(z)).replace("{x}", String(x)).replace("{y}", String(y)));
      }
    }
  }
}

/** 目的地离线包清单：瓦片本体仍在主缓存目录，清单只记录覆盖范围与完整度 */
export interface DestinationPack {
  destination: string;
  slug: string;
  /** 行程点集外接矩形（含余量）；无有效坐标时为 null */
  bounds: { north: number; south: number; east: number; west: number } | null;
  /** 概览层缩放（按 bounds 整块覆盖） */
  overviewZooms: number[];
  /** 细节层缩放（按 POI 周边覆盖） */
  detailZooms: number[];
  total: number;
  /** 建包时已在本地缓存（无需出网） */
  ready: number;
  /** 建包时新拉取 */
  fetched: number;
  /** 拉取失败（断网时这些格子会空白） */
  failed: number;
  /** 完整度结论：无失败即视为离线可用 */
  complete: boolean;
  /** 失败瓦片的 z/x/y 样本（便于定位是哪个层级/哪个镜像没备好） */
  failedSamples?: string[];
  createdAt: string;
}

/** 清单文件名：目的地名归一化后取哈希（中文/空格直接进文件名易踩编码坑） */
export function packSlugOf(destination: string): string {
  return createHash("sha1").update(destination.trim().toLowerCase()).digest("hex").slice(0, 16);
}

/** 行程点集的外接矩形（四周留 10% 余量，避免边界上的站点贴着屏幕边缘） */
export function boundsOf(
  points: Array<{ latitude: number; longitude: number }>,
): DestinationPack["bounds"] {
  if (points.length === 0) return null;
  const lats = points.map((p) => p.latitude);
  const lngs = points.map((p) => p.longitude);
  let south = Math.min(...lats);
  let north = Math.max(...lats);
  let west = Math.min(...lngs);
  let east = Math.max(...lngs);
  const padLat = Math.max((north - south) * 0.1, 0.01);
  const padLng = Math.max((east - west) * 0.1, 0.01);
  south -= padLat;
  north += padLat;
  west -= padLng;
  east += padLng;
  return { north, south, east, west };
}

/** bounds 覆盖的瓦片 URL（含边界格）。单级超过 MAX_BOUNDS_TILES 时跳过该级——
 *  极端 bbox（跨省/跨岛）会把某一级撑到几千格，宁可少一层概览也不能打满外网。 */
const MAX_BOUNDS_TILES = 400;
export function collectTileUrlsForBounds(
  templates: string[],
  bounds: NonNullable<DestinationPack["bounds"]>,
  z: number,
  out: Set<string>,
): void {
  const n = 2 ** z;
  const toX = (lng: number): number => Math.floor(((lng + 180) / 360) * n);
  const toY = (lat: number): number => {
    const clamped = Math.max(-85.05112878, Math.min(85.05112878, lat));
    return Math.floor(
      ((1 - Math.log(Math.tan((clamped * Math.PI) / 180) + 1 / Math.cos((clamped * Math.PI) / 180)) / Math.PI) / 2) * n,
    );
  };
  const x0 = Math.max(0, toX(bounds.west));
  const x1 = Math.min(n - 1, toX(bounds.east));
  const y0 = Math.max(0, toY(bounds.north)); // 北 = 更小的 y
  const y1 = Math.min(n - 1, toY(bounds.south));
  if ((x1 - x0 + 1) * (y1 - y0 + 1) > MAX_BOUNDS_TILES) {
    console.warn(`[TileCache] z${z} 覆盖格数超限，跳过该级概览（bounds 过大）`);
    return;
  }
  for (let x = x0; x <= x1; x++) {
    for (let y = y0; y <= y1; y++) {
      for (const t of templates) {
        out.add(t.replace("{z}", String(z)).replace("{x}", String(x)).replace("{y}", String(y)));
      }
    }
  }
}

/** 同内容镜像（tiles-a/b/c/d）只保留一个 host 的模板。
 *  四个镜像承载的是同一份瓦片，镜像的意义是失败切换而不是多份拷贝——全用会让
 *  每个格子被请求 4 次（既慢又可能被限流）。 */
export function pickPrimaryTemplates(templates: string[]): string[] {
  if (templates.length <= 1) return templates;
  const groups = new Map<string, string[]>();
  for (const t of templates) {
    const host = t.replace(/^https?:\/\//, "").split("/")[0] ?? t;
    const list = groups.get(host);
    if (list) list.push(t);
    else groups.set(host, [t]);
  }
  const first = [...groups.values()][0];
  return first && first.length > 0 ? first : templates.slice(0, 1);
}

/** OpenFreeMap planet 最高 z14；再往上由 MapLibre 用 z14 瓦片放大（overzoom），不需要下载 */
const MAX_TILE_ZOOM = 14;

/** 全局单例 */
export const travelTileCache = new TravelTileCache();

/** 类导出（测试用：注入临时缓存目录 / 扩展白名单后单独实例化） */
export { TravelTileCache };
