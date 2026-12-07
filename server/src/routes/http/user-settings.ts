import { getDataDir } from "../../config/data-dir.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";

import { resolveActorId } from "../../agent/actor-id.js";
import { writeJsonAtomic } from "../../storage/atomic-json.js";

/**
 * 用户端侧设置云备份（2026-12-07）。
 *
 * 背景：Android 卸载重装会清空应用私有存储并重置运行时权限——客户端本地
 * 无论怎么存都跨不过卸载。本端点给手机端「统一设置入口」（UserSettingsStore）
 * 提供按 actor 的云侧持久层：
 *   - 动态页卡片布局（dynamics_layout）——重装登录同账号后拉回即恢复；
 *   - 能力连接意图（capability_intents）——重装后客户端据此自动重放授权弹窗；
 *   - 后续一切端侧用户偏好都可以挂进来（按 key 隔离，互不踩）。
 *
 * 语义：**按 key 合并**，不是整文档覆盖。客户端每次只推变更过的 key，
 * 双设备各自改不同 key 不会互相顶掉；同 key 冲突时后写者胜。
 */

type UserSettings = Record<string, unknown>;

const settingsFilePath =
  process.env.USER_SETTINGS_FILE?.trim() || join(getDataDir(), "user-settings.json");

/** 单 actor 最多 key 数：设置项天然是小集合，超限视为异常写入直接拒 */
const MAX_KEYS_PER_ACTOR = 200;

/** 单 value 序列化上限 64KB：布局/意图都是几百字节量级，超限必有 bug */
const MAX_VALUE_BYTES = 64 * 1024;

let loadPromise: Promise<void> | null = null;
let persistChain: Promise<void> = Promise.resolve();

type PersistedShape = { actors: Record<string, UserSettings> };
const persisted: Record<string, UserSettings> = {};

function ensureLoaded(): Promise<void> {
  loadPromise ??= (async () => {
    try {
      const raw = await readFile(settingsFilePath, "utf8");
      const parsed = JSON.parse(raw) as PersistedShape;
      if (parsed?.actors && typeof parsed.actors === "object") {
        Object.assign(persisted, parsed.actors);
      }
    } catch (e: unknown) {
      const code = e && typeof e === "object" && "code" in e ? String((e as NodeJS.ErrnoException).code) : "";
      if (code !== "ENOENT") throw e;
    }
  })();
  return loadPromise;
}

function schedulePersist(): void {
  persistChain = persistChain.then(() =>
    writeJsonAtomic(settingsFilePath, { actors: persisted } satisfies PersistedShape),
  );
}

function getActorSettings(actorId: string): UserSettings {
  let s = persisted[actorId];
  if (!s || typeof s !== "object") {
    s = {};
    persisted[actorId] = s;
  }
  return s;
}

export function registerUserSettingsRoutes(app: FastifyInstance): void {
  app.get("/api/user-settings", async (request) => {
    const q = (request.query ?? {}) as { userId?: string; sessionId?: string };
    const key = resolveActorId({ userId: q.userId, sessionId: q.sessionId ?? "" });
    await ensureLoaded();
    return { ok: true, settings: getActorSettings(key) };
  });

  app.put("/api/user-settings", async (request, reply) => {
    const body = request.body as {
      userId?: string;
      sessionId?: string;
      settings?: Record<string, unknown>;
    };
    if (!body.userId && !body.sessionId) {
      return reply.code(400).send({ ok: false, error: "userId required" });
    }
    if (!body.settings || typeof body.settings !== "object") {
      return reply.code(400).send({ ok: false, error: "settings object required" });
    }
    const key = resolveActorId({ userId: body.userId, sessionId: body.sessionId ?? "" });
    await ensureLoaded();
    const settings = getActorSettings(key);
    for (const [k, v] of Object.entries(body.settings)) {
      if (!k || k.length > 64) {
        return reply.code(400).send({ ok: false, error: `bad key: ${k}` });
      }
      const bytes = Buffer.byteLength(JSON.stringify(v) ?? "");
      if (bytes > MAX_VALUE_BYTES) {
        return reply.code(400).send({ ok: false, error: `value too large: ${k}` });
      }
      if (!(k in settings) && Object.keys(settings).length >= MAX_KEYS_PER_ACTOR) {
        return reply.code(400).send({ ok: false, error: "too many keys" });
      }
      settings[k] = v;
    }
    schedulePersist();
    return { ok: true, settings };
  });
}
