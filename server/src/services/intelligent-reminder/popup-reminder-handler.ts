import type { ReminderInstance, PopupReminderConfig } from "./types.js";
import { getHistoryLanding } from "../../proactivity/history-landing.js";

export interface PopupReminderHandlerDeps {
  sendToClient: (userId: string, payload: Record<string, unknown>) => Promise<void>;
  logger?: {
    info: (msg: string, ...args: unknown[]) => void;
    error: (msg: string, ...args: unknown[]) => void;
  };
}

export class PopupReminderHandler {
  private deps: PopupReminderHandlerDeps;
  private activePopups = new Map<string, { closeTimer?: NodeJS.Timeout }>();

  constructor(deps: PopupReminderHandlerDeps) {
    this.deps = deps;
  }

  async handle(instance: ReminderInstance): Promise<void> {
    const config = instance.popupConfig ?? {};
    const userId = instance.config.metadata?.userId as string | undefined;

    if (!userId) {
      this.deps.logger?.error("Popup reminder missing userId in metadata");
      return;
    }

    const body = String(instance.config.message ?? instance.config.title ?? "").trim();
    const messageId = `reminder-popup-${instance.config.id}-${instance.currentLevel}`;
    const order = getHistoryLanding().reserveOrder(userId);
    const payload = {
      type: "reminder_popup",
      messageId,
      ...(typeof order === "number" ? { order } : {}),
      reminderId: instance.config.id,
      title: instance.config.title,
      message: instance.config.message,
      priority: instance.config.priority,
      level: instance.currentLevel,
      timestamp: new Date().toISOString(),
      showConfirmButton: config.showConfirmButton ?? true,
      confirmText: config.confirmText ?? "我知道了",
      position: config.position ?? "center",
    };

    try {
      await this.deps.sendToClient(userId, payload);
      // 弹窗内容客户端会落成对话气泡：同步写 WAL（同一 messageId），历史回填不丢。
      if (body) {
        try {
          getHistoryLanding().land({
            actorId: userId,
            messageId,
            text: body,
            source: "push_delivered",
            kind: "reminder_popup",
            threadId: userId,
            ...(typeof order === "number" ? { walExtra: { order } } : {}),
          });
        } catch {
          /* 留底失败不影响弹窗投递 */
        }
      }
      this.deps.logger?.info(`Popup reminder sent: ${instance.config.id}`);

      if (config.autoCloseAfterMs && config.autoCloseAfterMs > 0) {
        const closeTimer = setTimeout(() => {
          this.activePopups.delete(instance.config.id);
        }, config.autoCloseAfterMs);

        this.activePopups.set(instance.config.id, { closeTimer });
      } else {
        this.activePopups.set(instance.config.id, {});
      }
    } catch (error) {
      this.deps.logger?.error(`Failed to send popup reminder: ${error}`);
      throw error;
    }
  }

  getActivePopupCount(): number {
    return this.activePopups.size;
  }

  cleanup(): void {
    for (const popup of this.activePopups.values()) {
      if (popup.closeTimer) {
        clearTimeout(popup.closeTimer);
      }
    }
    this.activePopups.clear();
  }
}
