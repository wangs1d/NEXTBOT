// 今日看板路由（2026-11-23 需求 §5.2/§5.3；2026-12-12 简化）
//
// GET /api/widget/today —— 常驻通知与桌面小组件共用的数据源。
// 2026-12-12 起看板只有一句安心话（日程/快递/账单三档已删），
// 不再依赖任何业务数据源，路由无参数直接应答。
import type { FastifyInstance } from "fastify";

import { buildTodayBoard } from "../../services/today-board.js";

export function registerTodayBoardRoutes(app: FastifyInstance): void {
  app.get("/api/widget/today", async () => buildTodayBoard());
}
