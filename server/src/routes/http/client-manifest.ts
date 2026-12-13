// HTTP 路由：客户端版本清单（桌面客户端启动检查 + 后期 runtime 收回的总开关）
//
// GET /api/client/manifest —— 返回最新版本 / 最低可用版本 / 安装包下载地址 / 更新说明 / 运行通道。
//   - 发版流程：新版 setup.exe 传 OBS → 改 config/client-manifest.json。文件每次请求实时
//     读取，改完即生效（无需重启、无需重新构建）；后期可挂管理台直接写该文件。
//   - channel 总开关："byok" = 内测期 runtime 随安装包装到用户机器本地跑（自带 key）；
//     收回 runtime 切统一 API 服务时改 "platform"，客户端下次启动读到即切换，必要时同步
//     抬 minVersion 强制淘汰旧版。版本推送 / 强制升级 / 业务形态切换全在这一个接口完成。
//   - 环境变量 CLIENT_MANIFEST_* 可逐字段覆盖文件值（部署期不改文件的临时调整）。
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";

/** 差量补丁条目：键为「客户端当前版本」，补丁把该版本安装包逐字节还原成最新包 */
export type ClientPatchDto = {
  url: string;
  size: number;
  sha256: string;
  baseSize: number;
};

type ClientManifestDto = {
  latest: string;
  minVersion: string;
  url: string;
  notes: string;
  channel: string;
  /** 最新安装包的 sha256（客户端下载完成后校验；空 = 不校验） */
  sha256: string;
  /** 差量补丁表（无键 = 该版本只能全量下载） */
  patches: Record<string, ClientPatchDto>;
};

/** 内置兜底（config/client-manifest.json 缺失/损坏时使用），与当前客户端版本对齐 */
const DEFAULT_MANIFEST: ClientManifestDto = {
  latest: "0.1.0",
  minVersion: "0.1.0",
  url: "",
  notes: "",
  channel: "byok",
  sha256: "",
  patches: {},
};

const ENV_BY_FIELD = {
  latest: "CLIENT_MANIFEST_LATEST",
  minVersion: "CLIENT_MANIFEST_MIN_VERSION",
  url: "CLIENT_MANIFEST_URL",
  notes: "CLIENT_MANIFEST_NOTES",
  channel: "CLIENT_MANIFEST_CHANNEL",
  sha256: "CLIENT_MANIFEST_SHA256",
} as const;

/**
 * 补丁表清洗：只保留字段完整的条目——缺 sha256/尺寸的补丁客户端无法校验，
 * 放行只会换来一次「下完才发现不能用」的流量浪费。
 */
function normalizePatches(raw: unknown): Record<string, ClientPatchDto> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out: Record<string, ClientPatchDto> = {};
  for (const [version, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const p = value as Partial<ClientPatchDto>;
    if (typeof p.url !== "string" || p.url.length === 0) continue;
    if (typeof p.sha256 !== "string" || p.sha256.length === 0) continue;
    if (typeof p.size !== "number" || !(p.size > 0)) continue;
    out[version.trim()] = {
      url: p.url,
      size: p.size,
      sha256: p.sha256,
      baseSize: typeof p.baseSize === "number" ? p.baseSize : 0,
    };
  }
  return out;
}

/** 按账号灰度发版：名单（邮箱，大小写不敏感）+ 名单外看到的版本号 */
function readTargeting(file: Partial<ClientManifestDto>): {
  accounts: string[];
  defaultLatest: string;
} {
  const raw = (file as { targetAccounts?: unknown }).targetAccounts;
  const accounts = Array.isArray(raw)
    ? raw
        .filter((v): v is string => typeof v === "string")
        .map((v) => v.trim().toLowerCase())
        .filter((v) => v.length > 0)
    : [];
  const rawDefault = (file as { defaultLatest?: unknown }).defaultLatest;
  const defaultLatest =
    typeof rawDefault === "string" ? rawDefault.trim() : "";
  return { accounts, defaultLatest };
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;

export async function readClientManifest(
  edition: string | null = null,
  platform: string | null = null,
  account: string | null = null,
): Promise<ClientManifestDto> {
  // 发行版双清单（NEXTBOT_EDITION / PAI_EDITION 同名值）：edition="oss" 读
  // client-manifest.oss.json（缺失回落主文件）；"internal"/null 读主文件，存量行为零变化。
  // 注意：这是「分发版本」维度，与 channel（byok/platform 运行形态开关）正交，勿混用。
  //
  // 平台清单（2026-12-08 自分发 APK）：platform="android" 读
  // client-manifest.android.json——桌面端装的是 .exe，安卓装的是 .apk，下载
  // 地址不能共用。**平台文件缺失时不回落主清单**：回落会把 .exe 地址发给安卓，
  // 更新弹窗把用户引向装不上的包；缺省清单 url 为空，客户端按"已最新"处理。
  const fileBase = platform && SLUG_RE.test(platform)
    ? `client-manifest.${platform}.json`
    : edition && edition !== "internal" && SLUG_RE.test(edition)
      ? `client-manifest.${edition}.json`
      : "client-manifest.json";
  let file: Partial<ClientManifestDto> = {};
  try {
    file = JSON.parse(
      await readFile(
        join(process.cwd(), "config", fileBase),
        "utf8",
      ),
    ) as Partial<ClientManifestDto>;
  } catch {
    // 文件缺失/损坏：回退内置兜底。接口必须始终可用，客户端启动检查强依赖它。
  }
  const merged: ClientManifestDto = { ...DEFAULT_MANIFEST, patches: {} };
  for (const field of Object.keys(ENV_BY_FIELD) as (keyof typeof ENV_BY_FIELD)[]) {
    const fromFile = file[field];
    if (typeof fromFile === "string") merged[field] = fromFile;
    const fromEnv = process.env[ENV_BY_FIELD[field]];
    if (fromEnv && fromEnv.length > 0) merged[field] = fromEnv;
  }
  merged.patches = normalizePatches(file.patches);
  // 按账号灰度发版（2026-12-13）：targetAccounts 非空时，名单内账号看完整
  // 清单（latest = 文件里的 latest）；名单外与匿名请求看到 defaultLatest 且
  // 不带补丁表——版本号不大于本地就不会弹更新，等于对名单外用户隐藏本次
  // 发版。注意：请求身份来自周界的 token 归属（accessUserId，客户端 NbClient
  // 对自家域名自动附带），匿名/自报身份一律按名单外处理，绝不看自报值。
  const { accounts, defaultLatest } = readTargeting(file);
  if (accounts.length > 0) {
    const targeted =
      account !== null && accounts.includes(account.trim().toLowerCase());
    if (!targeted) {
      if (defaultLatest.length > 0) merged.latest = defaultLatest;
      merged.patches = {};
    }
  }
  return merged;
}

export function registerClientManifestRoutes(app: FastifyInstance): void {
  app.get("/api/client/manifest", async (request) => {
    const query = (request.query ?? {}) as { edition?: string; platform?: string };
    const manifest = await readClientManifest(
      query.edition?.trim() || null,
      query.platform?.trim() || null,
      request.accessUserId ?? null,
    );
    return { ok: true, ...manifest };
  });
}
