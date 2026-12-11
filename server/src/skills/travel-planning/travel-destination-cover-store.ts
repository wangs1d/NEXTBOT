/**
 * 目的地代表性封面库（单例）
 *
 * 定位：行程卡海报区背景必须是「目的地本身最具代表性的真实照片」（如
 * 杭州→西湖全景、北京→故宫）。这张照片是目的地级别的形象照，与任何单个
 * POI 都不同——挂到某个景点名下会造成「张冠李戴」，因此独立成库按目的地
 * 缓存，不进 POI 媒体库。
 *
 * 2026-12-05 起按「本地预置图库」形态组织：
 *   - pool：每个目的地预生成的多张精选照（默认 6 张，落本机 assets）；
 *   - covers：该目的地的主封面（兼容 /travel/media/destination-cover 出口）；
 *   - 每份行程从 pool 里挑一张没被用过的，不再为每次规划现搜外网。
 * pool 是分配的唯一来源；variants（v3）已并入 pool。
 *
 * 来源（由 TravelPlanningService 解析后写入）：
 *   vlm-pick       = 多候选经视觉模型终审选出（2026-09-28 起，见
 *                    PlanningService.resolveDestinationCover 的候选池+打分+终审）
 *   media-library  = 媒体库（飞猪官图 curated 优先 / 高德·Wikimedia 兜底图）
 *                    的招牌景点照片（2026-12-11 起：旅游卡片不再用图片搜索端口）
 *   web-search     = 退役前由宿主图片搜索端口补库落盘的存量值；
 *                    wikipedia-lead/wikimedia 同理，仅历史记录仍在
 *
 * 旧图升级（supersede）：封面重新解析出更好的图时，把旧 URL/旧资产目录登记
 * 到升级映射；/travel/media/remote 与 /travel/media/assets 两个出口查映射后
 * 改发当前封面——已烤死在历史聊天快照/行程 JSON 里的旧封面自动换新，无需
 * 改写任何存量数据。pool 内图片落独立目录、不登记目录映射，避免被主封面
 * 的升级映射 302 掉。
 *
 * 存储：data/travel-media/destination-covers.json 单文件（低频写，同步刷盘），
 * 进程内 Map + 懒加载。v4 形状：{ version:4, covers, superseded, coverDirs, pool }；
 * 兼容读取 v3（variants 迁入 pool）、v2 与 v1 平铺形状。
 * TRAVEL_MEDIA_STORE_DIR 环境变量可覆盖存储根目录（与 POI 媒体库一致，测试用）。
 */
import { getDataDir } from "../../config/data-dir.js";
import fs from 'fs';
import path from 'path';

export type DestinationCoverSource =
  | 'vlm-pick'
  | 'media-library'
  | 'web-search'
  | 'wikipedia-lead'
  | 'wikimedia';

export interface DestinationCover {
  url: string;
  source: DestinationCoverSource;
  /** 原始远程地址（图片真实来源）：同一目的地多份行程去重时用来排除已用过的图 */
  originUrl?: string;
}

interface CoverRecord {
  url: string;
  source: DestinationCoverSource;
  ts: number;
  originUrl?: string;
}

/** 目的地图库中的一张精选照（预生成、可被任一行程选用） */
export interface CoverPoolRecord {
  url: string;
  /** 原始远程地址：候选池按此排除，避免同一张图以不同本地文件名重复入库 */
  originUrl?: string;
  /** 图片内容哈希（本地资产才有）：跨 URL/跨目的地内容去重 */
  sha256?: string;
  source: DestinationCoverSource;
  ts: number;
}

interface StoreFileV4 {
  version: 4;
  covers: Record<string, CoverRecord>;
  /** 旧封面 URL（远程 wikimedia）→ 目的地归一键 */
  superseded: Record<string, string>;
  /** 目的封面对象目录名（fileNameFor(dest-cover-xxx)）→ 目的地归一键 */
  coverDirs: Record<string, string>;
  /** 目的地归一键 → 预置图库（多张精选照，供每份行程各取一张） */
  pool: Record<string, CoverPoolRecord[]>;
}

/** 旧版（v3）文件形状：variants 在读取时迁入 pool */
interface StoreFileV3 {
  version: 3;
  covers?: Record<string, CoverRecord>;
  superseded?: Record<string, string>;
  coverDirs?: Record<string, string>;
  variants?: Record<string, Array<{ url: string; originUrl?: string; ts?: number }>>;
}

/** 封面有效期：仅用于旧数据的主封面回退；pool 内图片长期有效 */
const COVER_TTL_MS = 30 * 24 * 3600 * 1000;

/** 缓存键归一化：忽略大小写/空白/括号注记，剥尾部行政区划后缀（「杭州市」≈「杭州」） */
export function destinationCoverKey(destination: string): string {
  return normalizeDest(destination);
}

function normalizeDest(destination: string): string {
  return destination
    .toLowerCase()
    .replace(/[（(].*?[)）]/g, '')
    .replace(/\s+/g, '')
    .replace(/(特别行政区|自治州|地区|市|县|盟)$/, '');
}

/** 目的地封面对象的本地资产 URL 前缀（/travel/media/assets/<dir>/<file>） */
const COVER_ASSET_DIR_RE = /^\/travel\/media\/assets\/([^/]+)\/[^/]+$/;

/** 剥掉 Commons imageinfo 附带的 utm 跟踪尾参（?utm_source=... 到串尾） */
function stripUtm(url: string): string {
  return url.replace(/\?utm_source=[^#]*$/, '');
}

/** 单目的地图库上限：防止反复规划时无限膨胀（也避免磁盘占用失控） */
const MAX_POOL_PER_DEST = 24;

class TravelDestinationCoverStore {
  private file: string;
  private mem = new Map<string, CoverRecord>();
  private superseded = new Map<string, string>();
  private coverDirs = new Map<string, string>();
  private pool = new Map<string, CoverPoolRecord[]>();
  private loaded = false;

  constructor() {
    const root = process.env.TRAVEL_MEDIA_STORE_DIR || path.join(getDataDir(), 'travel-media');
    this.file = path.join(root, 'destination-covers.json');
  }

  /** 读取目的地封面（未过期才返回；命中不区分来源——代表性照是稳定事实） */
  get(destination: string): DestinationCover | null {
    this.ensureLoaded();
    const hit = this.mem.get(normalizeDest(destination));
    if (!hit || !hit.url) return null;
    if (Date.now() - hit.ts > COVER_TTL_MS) return null;
    return { url: hit.url, source: hit.source, ...(hit.originUrl ? { originUrl: hit.originUrl } : {}) };
  }

  /** 读取目的地封面（无视 TTL）：升级映射登记时需要拿到「被换下的旧图」 */
  peek(destination: string): DestinationCover | null {
    this.ensureLoaded();
    const hit = this.mem.get(normalizeDest(destination));
    return hit?.url
      ? { url: hit.url, source: hit.source, ...(hit.originUrl ? { originUrl: hit.originUrl } : {}) }
      : null;
  }

  /** 目的地预置图库（拷贝返回，调用方可安全遍历） */
  listPool(destination: string): CoverPoolRecord[] {
    this.ensureLoaded();
    return [...(this.pool.get(normalizeDest(destination)) ?? [])];
  }

  /** 已入库的原始远程图地址：候选池按此排除，避免同一张图重复入库 */
  poolOrigins(destination: string): Set<string> {
    const out = new Set<string>();
    for (const v of this.listPool(destination)) {
      if (v.originUrl) out.add(v.originUrl);
    }
    return out;
  }

  /** 入库一张精选照（按 URL + 内容哈希去重；单目的地上限 24 张） */
  addToPool(
    destination: string,
    record: { url: string; originUrl?: string; sha256?: string; source?: DestinationCoverSource },
  ): boolean {
    const url = record.url?.trim();
    if (!url) return false;
    this.ensureLoaded();
    const key = normalizeDest(destination);
    const list = this.pool.get(key) ?? [];
    if (list.some((v) => v.url === url)) return false;
    if (record.sha256 && list.some((v) => v.sha256 === record.sha256)) return false;
    list.push({
      url,
      ...(record.originUrl ? { originUrl: record.originUrl } : {}),
      ...(record.sha256 ? { sha256: record.sha256 } : {}),
      source: record.source ?? 'wikimedia',
      ts: Date.now(),
    });
    this.pool.set(key, list.slice(-MAX_POOL_PER_DEST));
    this.persist();
    return true;
  }

  /** 清空目的地图库（管理端强制重建用；旧文件留在磁盘，历史卡片地址不受影响） */
  resetPool(destination: string): void {
    this.ensureLoaded();
    if (!this.pool.delete(normalizeDest(destination))) return;
    this.persist();
  }

  /**
   * 驱逐目的地封面（强制刷新用）：移除并返回旧记录（无视 TTL）；无记录返回
   * null。superseded/coverDirs 升级映射刻意保留——刷新换新图后，历史卡片烤死
   * 的旧资产目录/旧远程 URL 仍能改发当前封面。
   */
  evict(destination: string): DestinationCover | null {
    this.ensureLoaded();
    const key = normalizeDest(destination);
    const hit = this.mem.get(key);
    if (!hit) return null;
    this.mem.delete(key);
    this.persist();
    return { url: hit.url, source: hit.source };
  }

  set(destination: string, cover: DestinationCover): void {
    const url = cover.url?.trim();
    if (!url) return;
    this.ensureLoaded();
    this.mem.set(normalizeDest(destination), {
      url,
      source: cover.source,
      ts: Date.now(),
      ...(cover.originUrl ? { originUrl: cover.originUrl } : {}),
    });
    this.persist();
  }

  /**
   * 登记「旧封面已升级」：oldUrl 是被换下的旧封面地址（远程 URL 或本地资产
   * URL）。之后两个静态出口命中该地址时改发当前封面。
   * 远程 URL 统一剥掉 Commons imageinfo 的 utm 跟踪尾参后存键（存量卡片烤的
   * URL 带不带 utm 都能命中）。
   */
  markSuperseded(destination: string, oldUrl: string): void {
    const url = oldUrl?.trim();
    if (!url || url.startsWith('/travel/media/assets/destcover')) return;
    this.ensureLoaded();
    this.superseded.set(stripUtm(url), normalizeDest(destination));
    this.persist();
  }

  /** 登记目的地的封面对象目录：该目录下任何文件的请求都路由到当前封面 */
  registerCoverDir(destination: string, localAssetUrl: string): void {
    const m = COVER_ASSET_DIR_RE.exec(localAssetUrl?.trim() ?? '');
    if (!m) return;
    this.ensureLoaded();
    this.coverDirs.set(m[1]!, normalizeDest(destination));
    this.persist();
  }

  /**
   * 旧封面地址 → 当前封面。命中（且当前封面与请求的不同）返回当前封面；
   * 未命中返回 null（出口按原样服务）。
   */
  resolveSuperseded(url: string): DestinationCover | null {
    const u = url?.trim();
    if (!u) return null;
    this.ensureLoaded();
    // 远程旧 URL：查升级映射（utm 尾参归一 + 原样双查，兼容新旧登记形态）
    let destKey = this.superseded.get(stripUtm(u)) ?? this.superseded.get(u);
    // 本地封面对象目录：目录级路由（目录内任何历史文件都换发当前封面）
    if (!destKey) {
      const m = COVER_ASSET_DIR_RE.exec(u);
      if (m && this.coverDirs.has(m[1]!)) destKey = this.coverDirs.get(m[1]!);
    }
    if (!destKey) return null;
    const current = this.mem.get(destKey);
    if (!current?.url || current.url === u) return null;
    return { url: current.url, source: current.source };
  }

  get stats(): { entries: number; poolEntries: number } {
    this.ensureLoaded();
    let poolEntries = 0;
    for (const list of this.pool.values()) poolEntries += list.length;
    return { entries: this.mem.size, poolEntries };
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!fs.existsSync(this.file)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf-8')) as
        | StoreFileV4
        | StoreFileV3
        | Record<string, CoverRecord>;
      const version = (raw as { version?: number }).version;
      if (version === 4) {
        const v4 = raw as StoreFileV4;
        for (const [key, rec] of Object.entries(v4.covers ?? {})) {
          if (rec && typeof rec.url === 'string' && rec.url) this.mem.set(key, rec);
        }
        for (const [url, dest] of Object.entries(v4.superseded ?? {})) {
          if (typeof dest === 'string' && dest) this.superseded.set(url, dest);
        }
        for (const [dir, dest] of Object.entries(v4.coverDirs ?? {})) {
          if (typeof dest === 'string' && dest) this.coverDirs.set(dir, dest);
        }
        for (const [key, list] of Object.entries(v4.pool ?? {})) {
          if (!Array.isArray(list)) continue;
          const kept = list.filter(
            (v): v is CoverPoolRecord => !!v && typeof v.url === 'string' && !!v.url,
          ).slice(-MAX_POOL_PER_DEST);
          if (kept.length > 0) this.pool.set(key, kept);
        }
        return;
      }
      if (version === 3 || version === 2) {
        // v2/v3 → v4：v3 的 variants 就是已分配给行程的图片，直接迁入 pool（文件不重下）；
        // v2 没有 variants，pool 由服务层首次解析时用主封面播种。
        const legacy = raw as StoreFileV3;
        for (const [key, rec] of Object.entries(legacy.covers ?? {})) {
          if (rec && typeof rec.url === 'string' && rec.url) this.mem.set(key, rec);
        }
        for (const [url, dest] of Object.entries(legacy.superseded ?? {})) {
          if (typeof dest === 'string' && dest) this.superseded.set(url, dest);
        }
        for (const [dir, dest] of Object.entries(legacy.coverDirs ?? {})) {
          if (typeof dest === 'string' && dest) this.coverDirs.set(dir, dest);
        }
        for (const [key, list] of Object.entries(legacy.variants ?? {})) {
          if (!Array.isArray(list)) continue;
          const kept: CoverPoolRecord[] = list
            .filter((v) => !!v && typeof v.url === 'string' && !!v.url)
            .map((v) => ({
              url: v.url,
              ...(v.originUrl ? { originUrl: v.originUrl } : {}),
              source: 'wikimedia' as const,
              ts: typeof v.ts === 'number' ? v.ts : Date.now(),
            }))
            .slice(-MAX_POOL_PER_DEST);
          if (kept.length > 0) this.pool.set(key, kept);
        }
        // 迁移后立即按 v4 落盘，下次启动不再走兼容分支
        this.persist();
        return;
      }
      // v1 平铺形状：整体即 covers（pool 由服务层首次解析时补齐）
      for (const [key, rec] of Object.entries(raw as Record<string, CoverRecord>)) {
        if (rec && typeof rec.url === 'string' && rec.url) this.mem.set(key, rec);
      }
    } catch (err) {
      console.warn('[DestinationCoverStore] 封面缓存读取失败（忽略重建）:', err instanceof Error ? err.message : err);
    }
  }

  private persist(): void {
    const payload: StoreFileV4 = {
      version: 4,
      covers: Object.fromEntries(this.mem),
      superseded: Object.fromEntries(this.superseded),
      coverDirs: Object.fromEntries(this.coverDirs),
      pool: Object.fromEntries(this.pool),
    };
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(payload, null, 2), 'utf-8');
    } catch (err) {
      console.warn('[DestinationCoverStore] 封面缓存写入失败:', err instanceof Error ? err.message : err);
    }
  }
}

export const destinationCoverStore = new TravelDestinationCoverStore();
