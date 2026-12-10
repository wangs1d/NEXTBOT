/**
 * 国家多边形边界判定（国内目的地/坐标归属的最终口径）
 *
 * 背景：此前用「GCJ 大矩形 + 排除盒」判定坐标是否国内（china-gcj-zone.ts）。
 * 那套规则对边界地带不够严谨：排除盒覆盖不到的邻国（蒙古、中亚、南亚）只能
 * 保守沿用旧行为，孤岛/飞地也只能按矩形近似。这里改为真实国家多边形
 * 做点包含判定，矩形围栏只作为数据缺失时的兜底。
 *
 * 数据：仓库内置 server/data/geo/domestic-admin0.geojson，由 Natural Earth
 * 10m admin-0（public domain）抽取 CHN/TWN/HKG/MAC 四个要素、坐标保留 4 位
 * 小数（约 11m）后生成，约 280KB。10m 精度是边界判定的下限：110m/50m 在
 * 二连浩特—扎门乌德一侧会把境外点误判进国内，50m 还会漏掉港澳。
 *
 * 坐标：内部统一 WGS-84（GeoJSON 原生坐标系），[lon, lat]。
 * 文件缺失时返回 null，由调用方回落到矩形围栏。
 */

import fs from "node:fs";
import path from "node:path";
import { serverRoot } from "../config/paths.js";
import { getDataDir } from "../config/data-dir.js";

/** 视为「国内 POI 区」的 ADM0_A3（110m 数据里 HKG/MAC 不存在，仅作兼容） */
const DOMESTIC_ADM0_A3 = new Set(["CHN", "TWN", "HKG", "MAC"]);

type Ring = number[][]; // [[lon, lat], ...]

interface PolygonPart {
  /** [lonMin, latMin, lonMax, latMax] */
  bbox: [number, number, number, number];
  outer: Ring;
  holes: Ring[];
}

interface GeoJsonGeometry {
  type: string;
  coordinates: unknown;
}

interface GeoJsonFeature {
  properties?: { ADM0_A3?: string; ADMIN?: string };
  geometry?: GeoJsonGeometry | null;
}

interface GeoJsonCollection {
  features?: GeoJsonFeature[];
}

let cached: PolygonPart[] | null | undefined;
let loadWarned = false;

/** 数据文件候选路径：仓库种子优先，其次数据根（支持用户自行更新） */
function resolveDataFile(): string | null {
  const candidates = [
    path.join(serverRoot(), "data", "geo", "domestic-admin0.geojson"),
    path.join(process.cwd(), "data", "geo", "domestic-admin0.geojson"),
    path.join(getDataDir(), "geo", "domestic-admin0.geojson"),
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

function ringBBox(ring: Ring): [number, number, number, number] {
  let lonMin = Infinity;
  let latMin = Infinity;
  let lonMax = -Infinity;
  let latMax = -Infinity;
  for (const [lon, lat] of ring) {
    if (lon < lonMin) lonMin = lon;
    if (lon > lonMax) lonMax = lon;
    if (lat < latMin) latMin = lat;
    if (lat > latMax) latMax = lat;
  }
  return [lonMin, latMin, lonMax, latMax];
}

/** 单个 GeoJSON polygon 坐标（[outer, ...holes]）→ PolygonPart */
function toPart(raw: unknown): PolygonPart | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const rings = raw.filter(
    (r): r is Ring => Array.isArray(r) && r.length >= 3 && Array.isArray(r[0]),
  );
  if (rings.length === 0) return null;
  const outer = rings[0];
  return { bbox: ringBBox(outer), outer, holes: rings.slice(1) };
}

/** geometry → 若干 PolygonPart（MultiPolygon 展开，Polygon 自身一part） */
function geometryToParts(geom: GeoJsonGeometry | null | undefined): PolygonPart[] {
  if (!geom || !Array.isArray(geom.coordinates)) return [];
  if (geom.type === "Polygon") {
    const part = toPart(geom.coordinates);
    return part ? [part] : [];
  }
  if (geom.type === "MultiPolygon") {
    return (geom.coordinates as unknown[])
      .map(toPart)
      .filter((p): p is PolygonPart => p !== null);
  }
  return [];
}

function loadPolygons(): PolygonPart[] | null {
  if (cached !== undefined) return cached;
  const file = resolveDataFile();
  if (!file) {
    if (!loadWarned) {
      loadWarned = true;
      console.warn("[country-polygons] 未找到国家多边形数据，国内判定回落矩形围栏");
    }
    cached = null;
    return null;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as GeoJsonCollection;
    const parts: PolygonPart[] = [];
    for (const feature of raw.features ?? []) {
      const code = feature.properties?.ADM0_A3;
      if (!code || !DOMESTIC_ADM0_A3.has(code)) continue;
      parts.push(...geometryToParts(feature.geometry));
    }
    if (parts.length === 0) {
      console.warn(`[country-polygons] ${file} 未匹配到国内多边形，回落矩形围栏`);
      cached = null;
      return null;
    }
    cached = parts;
    return cached;
  } catch (err) {
    console.warn(
      `[country-polygons] 读取 ${file} 失败，回落矩形围栏: ${err instanceof Error ? err.message : String(err)}`,
    );
    cached = null;
    return null;
  }
}

/**
 * 射线法点包含判定（GeoJSON 坐标 [lon, lat]）。
 * 边界上的点按包含处理（产品侧宁可判国内，也不让境内 POI 走国外源）。
 */
function pointInRing(lon: number, lat: number, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const onEdge =
      (xi === xj && xi === lon && lat >= Math.min(yi, yj) && lat <= Math.max(yi, yj)) ||
      (yi === yj && yi === lat && lon >= Math.min(xi, xj) && lon <= Math.max(xi, xj));
    if (onEdge) return true;
    const intersects =
      yi > lat !== yj > lat &&
      lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi;
    if (intersects) inside = !inside;
  }
  return inside;
}

function pointInPart(lon: number, lat: number, part: PolygonPart): boolean {
  const [lonMin, latMin, lonMax, latMax] = part.bbox;
  if (lon < lonMin || lon > lonMax || lat < latMin || lat > latMax) return false;
  if (!pointInRing(lon, lat, part.outer)) return false;
  // 孔洞（如中国境内的内飞地）内不算包含
  for (const hole of part.holes) {
    if (pointInRing(lon, lat, hole)) return false;
  }
  return true;
}

/**
 * 坐标是否落在国内 POI 区（中国大陆 + 港澳台）。
 *
 * @returns true/false 为多边形判定结果；数据文件不可用时返回 null，
 *          调用方应回落 china-gcj-zone 的矩形围栏。
 */
export function isDomesticCoordinate(lat: number, lon: number): boolean | null {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  const parts = loadPolygons();
  if (!parts) return null;
  for (const part of parts) {
    if (pointInPart(lon, lat, part)) return true;
  }
  return false;
}

/** 测试用：清空多边形缓存 */
export function resetCountryPolygonsForTest(): void {
  cached = undefined;
  loadWarned = false;
}
