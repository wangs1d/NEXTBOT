import { getDataDir } from "../config/data-dir.js";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { writeJsonAtomic } from "../storage/atomic-json.js";

/**
 * 按用户（actor）隔离的 TTS 音色偏好仓。
 *
 * 平台统一提供 Breeze TTS 后，每个用户只需在手机端选一个喜欢的音色。
 * 选择结果必须按 actor 铁隔离（账号 / 未登录设备身份各自一份），绝不能
 * 像旧的 data/service-config.json 那样一份配置全站生效。
 *
 * 落盘：data/tts-voice-preferences.json
 *   { version: 1, actors: { [actorId]: { voiceId, updatedAt } } }
 */
export type ActorTtsVoicePreference = {
  voiceId: string;
  updatedAt: string;
};

type PersistedShape = {
  version: 1;
  actors: Record<string, ActorTtsVoicePreference>;
};

export class ActorTtsVoiceStore {
  private readonly filePath: string;
  private loadPromise: Promise<void> | null = null;
  private persistChain: Promise<void> = Promise.resolve();
  private readonly prefs = new Map<string, ActorTtsVoicePreference>();

  constructor(filePath?: string) {
    this.filePath =
      filePath?.trim() ||
      process.env.TTS_VOICE_PREFERENCES_FILE?.trim() ||
      join(getDataDir(), "tts-voice-preferences.json");
  }

  private ensureLoaded(): Promise<void> {
    this.loadPromise ??= (async () => {
      try {
        const raw = await readFile(this.filePath, "utf8");
        const parsed = JSON.parse(raw) as Partial<PersistedShape>;
        if (parsed?.actors && typeof parsed.actors === "object") {
          for (const [actorId, pref] of Object.entries(parsed.actors)) {
            if (
              pref &&
              typeof pref === "object" &&
              typeof (pref as ActorTtsVoicePreference).voiceId === "string" &&
              (pref as ActorTtsVoicePreference).voiceId.trim()
            ) {
              this.prefs.set(actorId, {
                voiceId: (pref as ActorTtsVoicePreference).voiceId.trim(),
                updatedAt:
                  typeof (pref as ActorTtsVoicePreference).updatedAt === "string"
                    ? (pref as ActorTtsVoicePreference).updatedAt
                    : new Date().toISOString(),
              });
            }
          }
        }
      } catch (err: unknown) {
        const code =
          err && typeof err === "object" && "code" in err
            ? String((err as NodeJS.ErrnoException).code)
            : "";
        if (code !== "ENOENT") throw err;
      }
    })();
    return this.loadPromise;
  }

  async get(actorId: string): Promise<string | null> {
    const key = actorId.trim();
    if (!key) return null;
    await this.ensureLoaded();
    return this.prefs.get(key)?.voiceId ?? null;
  }

  async set(actorId: string, voiceId: string): Promise<void> {
    const key = actorId.trim();
    const value = voiceId.trim();
    if (!key) throw new Error("actorId 不能为空");
    if (!value) throw new Error("voiceId 不能为空");
    await this.ensureLoaded();
    this.prefs.set(key, { voiceId: value, updatedAt: new Date().toISOString() });
    this.schedulePersist();
    await this.persistChain;
  }

  async clear(actorId: string): Promise<void> {
    const key = actorId.trim();
    if (!key) return;
    await this.ensureLoaded();
    if (!this.prefs.delete(key)) return;
    this.schedulePersist();
    await this.persistChain;
  }

  private schedulePersist(): void {
    const snapshot: PersistedShape = {
      version: 1,
      actors: Object.fromEntries(this.prefs),
    };
    this.persistChain = this.persistChain
      .catch(() => undefined)
      .then(() => writeJsonAtomic(this.filePath, snapshot));
  }
}