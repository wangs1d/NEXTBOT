import { resolveActorId, isEphemeralActorId } from "../agent/actor-id.js";
import type { AlarmClockService } from "../services/alarm-clock/alarm-clock-service.js";
import type { AlarmCreateInput } from "../services/alarm-clock/alarm-store.js";
import { parseRrule } from "../services/alarm-clock/alarm-rrule.js";
import type { PhoneBridgeCoordinator } from "../services/phone-bridge-coordinator.js";
import { validateCapabilityInput } from "./capability-contract.js";
import type { ToolRegistry } from "./tool-registry.js";

export const ALARM_TOOL_PROPERTIES: Record<string, unknown> = {
  alarmId: { type: "string", description: "alarm_list 返回的本应用闹钟 id；修改/取消/贪睡/停止必填" },
  label: { type: "string", minLength: 1, description: "闹钟名称；alarm_create 必填" },
  fireAt: { type: "string", description: "带时区的 ISO8601 时间；alarm_create 必填" },
  repeatRule: { type: ["string", "null"], description: "RRULE:FREQ=DAILY/WEEKLY/MONTHLY；每周需 BYDAY；null=单次" },
  status: { type: "string", enum: ["active", "paused", "done", "canceled", "all"], description: "alarm_list 默认 active，all 查全部；alarm_update 可设 active/paused" },
  minutes: { type: "integer", minimum: 1, maximum: 1440, description: "alarm_snooze 延后分钟数，默认 5" },
  idempotencyKey: { type: "string", description: "创建幂等键（可选）" },
  dndBypass: { type: "boolean", description: "是否突破免打扰" },
  snooze: {
    type: "object", additionalProperties: false,
    properties: {
      enabled: { type: "boolean" },
      presetsMinutes: { type: "array", minItems: 1, items: { type: "integer", minimum: 1, maximum: 1440 } },
      maxCount: { type: "integer", minimum: 0, maximum: 10 },
    },
  },
  wakeMode: {
    type: "object", required: ["level"], additionalProperties: false,
    properties: {
      level: { type: "string", enum: ["gentle_normal", "voice_talk", "music"] },
      voiceScript: { type: "string" }, musicPlaylist: { type: "string" }, volumeRamp: { type: "boolean" },
    },
  },
};

export function registerAlarmTools(registry: ToolRegistry, service: AlarmClockService, bridge?: PhoneBridgeCoordinator): void {
  for (const action of ["list", "create", "update", "cancel", "snooze", "dismiss"] as const) {
    registry.register(`alarm.${action}`, async (params, ctx) => {
      const actorId = ctx.actorId?.trim() || resolveActorId(ctx);
      if (isEphemeralActorId(actorId)) return { ok: false, error: "actorId is missing" };
      const errors = validateCapabilityInput(params, { type: "object", properties: ALARM_TOOL_PROPERTIES });
      if (errors.length) return { ok: false, error: "invalid_alarm_input", details: errors };
      if (action === "list") {
        const limit = Number(params.limit ?? 50);
        if (!Number.isInteger(limit) || limit < 1 || limit > 200) return { ok: false, error: "limit must be 1-200" };
        const query = String(params.query ?? "").trim().toLowerCase();
        const alarms = service.listAlarms(actorId, params.status === "all" ? undefined : String(params.status ?? "active"))
          .filter((alarm) => alarm.kind === "alarm" && (!query || alarm.label.toLowerCase().includes(query)))
          .sort((a, b) => Date.parse(a.nextFireAt ?? a.fireAt) - Date.parse(b.nextFireAt ?? b.fireAt))
          .slice(0, limit);
        return { ok: true, alarms, count: alarms.length, source: "server", scope: "app_managed_alarms", exactAlarmGranted: bridge?.getDeviceInfo(actorId)?.exactAlarmGranted ?? null };
      }
      // Allowlist the patch: callers cannot change actor ownership, kind or source.
      const patch: Partial<AlarmCreateInput> = {};
      for (const key of ["label", "fireAt", "repeatRule", "snooze", "wakeMode", "dndBypass", "status"] as const) {
        if (params[key] !== undefined) Object.assign(patch, { [key]: params[key] });
      }
      if (patch.status !== undefined && !["active", "paused"].includes(patch.status)) return { ok: false, error: "use alarm_cancel or alarm_dismiss to finish an alarm" };
      if (patch.fireAt !== undefined && (!/(Z|[+-]\d{2}:\d{2})$/i.test(patch.fireAt) || !Number.isFinite(Date.parse(patch.fireAt)))) {
        return { ok: false, error: "fireAt must be ISO8601 with timezone" };
      }
      if (patch.repeatRule) {
        const rule = parseRrule(patch.repeatRule);
        if (!rule || rule.freq === "WEEKLY" && rule.byday.length === 0) return { ok: false, error: "unsupported repeatRule" };
      }
      if (action === "create") {
        if (!patch.label?.trim() || !patch.fireAt) return { ok: false, error: "label and fireAt are required" };
        const result = service.createAlarm({ ...patch, actorId, label: patch.label.trim(), fireAt: patch.fireAt, kind: "alarm", source: "agent", idempotencyKey: String(params.idempotencyKey ?? "") || null });
        return { ok: true, ...result, scope: "app_managed_alarms", deviceSync: "requested", exactAlarmGranted: bridge?.getDeviceInfo(actorId)?.exactAlarmGranted ?? null };
      }
      const alarmId = String(params.alarmId ?? "").trim();
      const current = alarmId ? service.getAlarm(alarmId) : undefined;
      if (!current || current.actorId !== actorId || current.kind !== "alarm") return { ok: false, error: "alarm_not_found" };
      if (action === "update" && Object.keys(patch).length === 0) return { ok: false, error: "alarm update is empty" };
      if (action === "snooze" && (!current.snooze.enabled || (current.snoozeCount ?? 0) >= Math.min(current.snooze.maxCount, 10) || ["paused", "canceled"].includes(current.status))) {
        return { ok: false, error: "alarm_snooze_unavailable" };
      }
      const alarm = action === "update" ? service.updateAlarm(alarmId, patch)
        : action === "cancel" ? service.cancelAlarm(alarmId)
        : action === "snooze" ? service.snoozeAlarm(alarmId, Number(params.minutes ?? 5))
        : service.dismissAlarm(alarmId);
      return { ok: !!alarm, alarm, scope: "app_managed_alarms", deviceSync: "requested" };
    }, { category: "phone", sideEffect: action === "list" ? "read" : "write", requireHonestFailure: true });
  }
}
