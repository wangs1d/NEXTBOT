/**
 * 旅游 POI / 地理编码数据源启动自检（2026-10-27，根治「静默降级」类事故）。
 *
 * 当前数据源分工（2026-12-10 收敛）：
 *   1. POI 国内：高德（AMAP_WEB_KEY）；
 *   2. POI 国外：Wikidata 免 key（景点/酒店/餐厅/咖啡）；
 *   3. 地理编码兜底：Nominatim（冷门国际地名；失败还有 Photon）。
 * 历史上曾接过 OSM Overpass、Foursquare，均因镜像不可用/无法注册而下线。
 *
 * 为什么需要自检：以上每次降级如果是静默的（无 key 跳过、失败返回空、
 * 无任何启动期告警），问题会积累到用户侧集中爆发。启动时并行探活全部
 * 外部源 + 校验配置，一张健康表当场输出；缺配置/不可达大声告警并给修复
 * 指引。本模块只观测不干预请求链路行为。
 */

type SourceStatus = "ok" | "degraded" | "down" | "unconfigured";

interface SourceCheck {
  name: string;
  role: string;
  status: SourceStatus;
  detail: string;
  fix?: string;
}

const PROBE_TIMEOUT_MS = 6_000;

async function probe(url: string, headers: Record<string, string> = {}): Promise<{ ok: boolean; http: number; note: string }> {
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "NextBot/1.0 (travel source health check)", ...headers },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return { ok: res.ok, http: res.status, note: `${Date.now() - t0}ms` };
  } catch (err) {
    return { ok: false, http: 0, note: err instanceof Error ? err.message : String(err) };
  }
}

async function runTravelSourceHealthCheck(): Promise<SourceCheck[]> {
  const checks = await Promise.all([
    (async (): Promise<SourceCheck> => {
      const key = (process.env.AMAP_WEB_KEY || "").trim();
      if (!key) {
        return { name: "高德 AMap", role: "国内 POI + 国内地理编码", status: "unconfigured", detail: "未配置 AMAP_WEB_KEY", fix: "server/.env.local 填 AMAP_WEB_KEY" };
      }
      const r = await probe(`https://restapi.amap.com/v3/geocode/geo?key=${key}&address=北京`);
      return { name: "高德 AMap", role: "国内 POI + 国内地理编码", status: r.ok ? "ok" : "down", detail: r.ok ? `HTTP ${r.http} ${r.note}` : `HTTP ${r.http} ${r.note}` };
    })(),
    (async (): Promise<SourceCheck> => {
      // wikimedia 对大陆网络时通时断（2026-10-27 实测：上午通、午间超时、傍晚通），
      // 与运行链路一致地重试一次，避免把网络波动误报成源挂了
      let r = await probe("https://query.wikidata.org/sparql?format=json&query=" + encodeURIComponent("ASK {}"), { Accept: "application/sparql-results+json" });
      if (!r.ok) {
        await new Promise((res) => setTimeout(res, 1_200));
        r = await probe("https://query.wikidata.org/sparql?format=json&query=" + encodeURIComponent("ASK {}"), { Accept: "application/sparql-results+json" });
      }
      return { name: "Wikidata", role: "国际 POI 免 key 实时发现（景点/酒店/餐厅）", status: r.ok ? "ok" : "down", detail: r.ok ? `HTTP ${r.http} ${r.note}` : `波动不可达（${r.note}）——运行链路会重试，仍不可达则国际规划报错` };
    })(),
    (async (): Promise<SourceCheck> => {
      const r = await probe("https://nominatim.openstreetmap.org/search?q=bali&format=json&limit=1");
      return { name: "Nominatim", role: "国际地理编码（未知国际地名）", status: r.ok ? "ok" : "down", detail: r.ok ? `HTTP ${r.http} ${r.note}` : `不可达（${r.note}）——未知国际地名地理编码仅剩 Photon` };
    })(),
  ]);
  return checks;
}

function renderSourceHealthReport(checks: SourceCheck[]): string {
  const icon: Record<SourceStatus, string> = { ok: "✅", degraded: "⚠️ ", down: "❌", unconfigured: "🟡" };
  const lines = checks.map((c) => `  ${icon[c.status]} ${c.name.padEnd(12)} ${c.role} — ${c.detail}`);
  const fixes = checks.filter((c) => c.fix);
  if (fixes.length > 0) {
    lines.push("  修复指引:");
    for (const c of fixes) lines.push(`   → ${c.name}: ${c.fix}`);
  }
  return lines.join("\n");
}

/** 探活结果（健康端点 /travel-map/source-health 直接吐给前端/运维） */
export type { SourceCheck, SourceStatus };

/** 执行一次全量探活，返回结构化健康表（不打印） */
export async function getTravelSourceHealth(): Promise<SourceCheck[]> {
  return runTravelSourceHealthCheck();
}

/** 启动期执行：打一张表，缺配置的情况升级为 console.warn 告警（不阻塞启动） */
export async function logTravelSourceHealth(): Promise<void> {
  try {
    const checks = await runTravelSourceHealthCheck();
    const bad = checks.filter((c) => c.status !== "ok");
    if (bad.length === 0) {
      console.log(`[travel-source-health] 数据源全部健康:\n${renderSourceHealthReport(checks)}`);
      return;
    }
    const intlDead = bad.some((c) => c.name === "Wikidata" && c.status === "down");
    console.warn(
      `[travel-source-health] ${checks.length - bad.length}/${checks.length} 数据源健康，${bad.length} 项降级:\n${renderSourceHealthReport(checks)}` +
        (intlDead ? "\n[travel-source-health] ⚠️ 国际 POI 实时源不可达，国际行程将诚实报错。" : ""),
    );
  } catch (err) {
    console.warn(`[travel-source-health] 自检失败（不影响服务）: ${err instanceof Error ? err.message : String(err)}`);
  }
}