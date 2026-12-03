// 「说出去的话」台账（2026-12-03 用户定调）。
//
// 两件事必须有账可查：
//  1. 内容去重：后台扫描（短信/邮件/日程/任务）会反复扫到同一件事，换个说法又生成
//     一条主动消息。只靠 dedupKey 拦不住「同一件事不同措辞」，这里按正文判断；
//  2. 是否发送过：发送成功后要留标记，已说过的内容不再进待发区、不再被重投——
//     否则重启/重连/重试时会当新消息再说一遍（用户实测：同一条备案消息 9 分钟两次）。
//
// 只记「真正送达」的正文（内联 WS 或系统推送成功），补推/重试不重复记。
// TTL 72h、每 actor 上限 80 条：够挡住「隔天同一件事再说一遍」，也不会把文件撑大。
import { readJson, writeJson } from "./persist-file.js";
import { isSameTopicText } from "./text-duplicate.js";

export type SpokenEntry = {
  actorId: string;
  /** 消息 id（topic + 正文指纹）：同一句话重试得到同一个 key */
  key: string;
  text: string;
  at: number;
  /** 事由 id（2026-12-03）：内容级去重只在**同一件事**内生效——
   *  两条不同的跟进用同一句模板话术（「今天面试辛苦了」）是合法的两件事，
   *  不能因为字面相同吞掉第二条。 */
  topicId?: string;
};

type Shape = { entries: SpokenEntry[] };

const TTL_MS = 72 * 60 * 60 * 1000;
const MAX_ENTRIES_PER_ACTOR = 80;

export class SpokenLedger {
  private entries: SpokenEntry[] = [];
  private dirty = false;

  constructor(private readonly path?: string) {
    if (!path) return;
    const raw = readJson<Shape>(path, { entries: [] });
    this.entries = Array.isArray(raw.entries) ? raw.entries : [];
  }

  /** 是否已经说过：同 dedupKey，或正文与近期说过的某条属于同一件事 */
  hasSpoken(
    actorId: string,
    key: string,
    text: string,
    now = Date.now(),
    windowMs = 3 * 60 * 60 * 1000,
    topicId?: string,
  ): { spoken: boolean; reason?: string; matchedAt?: number } {
    const body = String(text ?? "").trim();
    for (let i = this.entries.length - 1; i >= 0; i--) {
      const e = this.entries[i]!;
      if (e.actorId !== actorId) continue;
      if (now - e.at > TTL_MS) continue;
      if (key && e.key === key) return { spoken: true, reason: "same_key", matchedAt: e.at };
      if (now - e.at > windowMs) continue;
      // 内容级去重只在同一件事内生效：不同事由即使模板话术完全相同也应各自说出
      if (topicId && e.topicId && e.topicId !== topicId) continue;
      if (body && isSameTopicText(e.text, body)) {
        return { spoken: true, reason: "same_topic", matchedAt: e.at };
      }
    }
    return { spoken: false };
  }

  /** 记一条真正说出去的正文（同 key 覆盖，避免重试/补推堆多条） */
  record(entry: SpokenEntry): void {
    const text = String(entry.text ?? "").trim();
    if (!text || !entry.actorId) return;
    const idx = this.entries.findIndex((e) => e.actorId === entry.actorId && e.key === entry.key);
    if (idx >= 0) this.entries[idx] = { ...entry, text };
    else this.entries.push({ ...entry, text });
    this.prune(entry.at);
    this.dirty = true;
  }

  recent(actorId: string, limit = 20): SpokenEntry[] {
    return this.entries
      .filter((e) => e.actorId === actorId)
      .sort((a, b) => b.at - a.at)
      .slice(0, limit);
  }

  private prune(now: number): void {
    this.entries = this.entries.filter((e) => now - e.at <= TTL_MS);
    const byActor = new Map<string, SpokenEntry[]>();
    for (const e of this.entries) {
      const list = byActor.get(e.actorId) ?? [];
      list.push(e);
      byActor.set(e.actorId, list);
    }
    const keep = new Set<SpokenEntry>();
    for (const list of byActor.values()) {
      list.sort((a, b) => a.at - b.at);
      for (const e of list.slice(-MAX_ENTRIES_PER_ACTOR)) keep.add(e);
    }
    this.entries = this.entries.filter((e) => keep.has(e));
  }

  flush(): void {
    if (!this.path || !this.dirty) return;
    writeJson(this.path, { entries: this.entries });
    this.dirty = false;
  }
}
