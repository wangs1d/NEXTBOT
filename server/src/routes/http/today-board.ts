// 今日看板路由（2026-12-30 v2）
//
// GET /api/widget/today —— 常驻通知与桌面小组件（2×2 / 4×2）共用的唯一数据源。
// 排序、文案、脱敏都在服务端算完（见 services/today-board.ts）：客户端拿到什么就贴什么。
//
// 身份：与其它路由同口径，走 requireActor（token / 设备身份裁决），不信任 query 自报 userId。
// （老客户端仍会带 ?userId=…，周界 hook 会把它当「自报值」忽略。）
import type { FastifyInstance } from "fastify";

import { requireActor } from "../../http/request-actor.js";
import { buildTodayBoard, type TodayBoardDeps } from "../../services/today-board.js";

export type TodayBoardRouteDeps = {
  scheduleTasks: TodayBoardDeps["scheduleTasks"];
  /** 账单 / 快递台账（可选：缺了只少轮播，不影响日程槽） */
  ledger?: TodayBoardDeps["ledger"];
  /** 重要日子（可选：缺了只少纪念日轮播） */
  importantDates?: TodayBoardDeps["importantDates"];
};

export function registerTodayBoardRoutes(app: FastifyInstance, deps: TodayBoardRouteDeps): void {
  app.get("/api/widget/today", async (request, reply) => {
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    return buildTodayBoard(
      {
        scheduleTasks: deps.scheduleTasks,
        ledger: deps.ledger ?? null,
        importantDates: deps.importantDates ?? null,
      },
      actorId,
    );
  });
}