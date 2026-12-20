/**
 * 习惯打卡台账（内存存储；2026-12-18 从 routes/http/schedule.ts 抽到 service 层）。
 *
 * 账号隔离：每条记录带 `sessionId`（会话键），所有对外方法都以调用方 actorId
 * 为准做归属校验（数据访问层强制）：
 *   - 创建 / 列表：会话键必须属于本人（否则 SessionOwnershipError 403）；
 *   - 按 habitId 打卡 / 查连胜：记录不存在或不属于本人一律 ResourceNotFoundError 404。
 */
import { randomUUID } from "crypto";

import {
  ResourceNotFoundError,
  requireOwnedSessionKey,
  sessionKeyBelongsToActor,
} from "../security/session-ownership.js";

/** 习惯打卡条目。checkins 为打卡时刻的 ISO 字符串列表。 */
export type HabitLog = {
  id: string;
  sessionId: string;
  title: string;
  frequency: string;
  target?: number;
  createdAt: string;
  checkins: string[];
};

/** 取 ISO 字符串对应的本地日期（YYYY-MM-DD）。 */
function isoToDateKey(iso: string): string {
  return iso.slice(0, 10);
}

/**
 * 计算连续打卡天数：从今日向前回溯，遇到无打卡的日期即停止。
 * 若今日未打卡但昨日打卡，则从昨日开始计数（保证「连续至最近」语义）。
 */
function computeStreak(checkins: string[]): number {
  const dateSet = new Set(checkins.map(isoToDateKey));
  if (dateSet.size === 0) return 0;
  let streak = 0;
  const cursor = new Date();
  // 若今日未打卡，则从昨日开始计数
  if (!dateSet.has(isoToDateKey(cursor.toISOString()))) {
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  while (dateSet.has(isoToDateKey(cursor.toISOString()))) {
    streak += 1;
    cursor.setUTCDate(cursor.getUTCDate() - 1);
  }
  return streak;
}

export class ScheduleHabitLogService {
  private readonly byId = new Map<string, HabitLog>();

  private ownedHabitOrThrow(actorId: string, habitId: string): HabitLog {
    const habit = this.byId.get(habitId);
    if (!habit || !sessionKeyBelongsToActor(habit.sessionId, actorId)) {
      throw new ResourceNotFoundError("habit");
    }
    return habit;
  }

  createForActor(
    actorId: string,
    rawSessionKey: string | null | undefined,
    input: { title: string; frequency: string; target?: number },
  ): HabitLog {
    const sessionId = requireOwnedSessionKey(actorId, rawSessionKey);
    const habit: HabitLog = {
      id: randomUUID(),
      sessionId,
      title: input.title,
      frequency: input.frequency,
      target: input.target,
      createdAt: new Date().toISOString(),
      checkins: [],
    };
    this.byId.set(habit.id, habit);
    return habit;
  }

  listForActor(actorId: string, rawSessionKey: string | null | undefined): HabitLog[] {
    const sessionId = requireOwnedSessionKey(actorId, rawSessionKey);
    return Array.from(this.byId.values()).filter((h) => h.sessionId === sessionId);
  }

  checkinForActor(actorId: string, habitId: string): { habit: HabitLog; streak: number } {
    const habit = this.ownedHabitOrThrow(actorId, habitId);
    const nowIso = new Date().toISOString();
    const todayKey = isoToDateKey(nowIso);
    // 同一天重复打卡仅记一次
    if (!habit.checkins.some((c) => isoToDateKey(c) === todayKey)) {
      habit.checkins.push(nowIso);
    }
    return { habit, streak: computeStreak(habit.checkins) };
  }

  streakForActor(actorId: string, habitId: string): { streak: number; totalCheckins: number } {
    const habit = this.ownedHabitOrThrow(actorId, habitId);
    return { streak: computeStreak(habit.checkins), totalCheckins: habit.checkins.length };
  }
}

export const scheduleHabitLogService = new ScheduleHabitLogService();