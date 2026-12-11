/**
 * 目的地知识库（数据外置 loader）—— 仅保留非 POI 的静态参考数据。
 *
 * 2026-12-10 POI/坐标兜底退役：poi-db.json 与 coordinates.json 及其读取逻辑
 * 已删除。规划必须走实时源（国内高德 / 国外 Wikidata），失败即诚实失败，
 * 不再用本地字面量冒充真实搜索结果（deriveDataQuality 的 'knowledge' 分支
 * 一并移除）。保留的只有两类不参与「真实数据保证」的静态参考：
 *   - destination-info.json   目的地实用信息（签证/货币/时区/贴士，无 POI）
 *
 * 数据文件：data/travel-knowledge/*.json（可用 TRAVEL_KNOWLEDGE_DIR 覆盖目录）
 */
import { getDataDir } from "../../config/data-dir.js";
import fs from 'fs';
import path from 'path';
import { serverRoot } from '../../config/paths.js';

/**
 * 仓库内置种子数据目录（server/data/travel-knowledge，随代码分发）。
 * 数据根（getDataDir）只装运行时可写数据，种子 JSON 不会自动播种过去——
 * 2026-10-25 巴厘岛规划事故：数据根无 travel-knowledge → 全空载 →
 * 国内外分流恒国外。数据根缺文件时逐文件回落到这里，
 * 用户在数据根放的扩充/修正仍然优先（回落只在「读取失败」时发生）。
 */
const BUNDLED_SEED_DIR = (() => {
  const candidates = [
    path.join(serverRoot(), 'data', 'travel-knowledge'),
    path.join(process.cwd(), 'data', 'travel-knowledge'),
  ];
  return candidates.find((d) => fs.existsSync(d)) ?? null;
})();

/** 目的地实用信息（与 PlanningService.TravelInfo 结构一致，避免循环依赖用结构类型） */
export interface KnownTravelInfo {
  destination: string;
  /** 匹配别名（服务端读取，不在下发给前端的字段中） */
  aliases?: string[];
  intro?: string;
  packing?: string[];
  visa: { required: boolean; type: string; notes?: string };
  currency: { name: string; code: string; symbol: string; rateToCNY?: number };
  timezone: { name: string; offset: string };
  language: string[];
  voltage: string;
  socket: string;
  bestSeason: { months: string[]; description: string };
  emergency: { police?: string; ambulance?: string; touristHotline?: string; chinaEmbassy?: string };
  customs: string[];
  tips: string[];
}

function loadJson<T>(dir: string, file: string, fallback: T): T {
  const parse = (p: string): T | null => {
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf-8')) as T;
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };
  const primary = parse(path.join(dir, file));
  if (primary !== null) return primary;
  if (BUNDLED_SEED_DIR && path.resolve(BUNDLED_SEED_DIR) !== path.resolve(dir)) {
    const seeded = parse(path.join(BUNDLED_SEED_DIR, file));
    if (seeded !== null) {
      console.warn(
        `[KnowledgeBase] ${file} 在数据根缺失或不合法，回落内置种子（${BUNDLED_SEED_DIR}）`,
      );
      return seeded;
    }
  }
  console.warn(`[KnowledgeBase] ${file} 读取失败，使用空数据（目录: ${dir}）`);
  return fallback;
}

class KnowledgeBase {
  private readonly dir: string;
  private readonly travelInfos: KnownTravelInfo[];

  constructor() {
    this.dir = path.resolve(
      process.env.TRAVEL_KNOWLEDGE_DIR || path.join(getDataDir(), 'travel-knowledge'),
    );
    this.travelInfos = loadJson<KnownTravelInfo[]>(this.dir, 'destination-info.json', []);
  }

  /** 数据目录（诊断/测试用） */
  get dataDir(): string {
    return this.dir;
  }

  /** 目的地实用信息（签证/货币/时区/贴士等），按 destination + aliases 关键词命中 */
  findKnownTravelInfo(destName: string): KnownTravelInfo | null {
    const q = destName.toLowerCase();
    for (const info of this.travelInfos) {
      const keywords = [info.destination.toLowerCase(), ...(info.aliases ?? [])];
      if (keywords.some((k) => q.includes(k))) return info;
    }
    return null;
  }
}

export const knowledgeBase = new KnowledgeBase();
