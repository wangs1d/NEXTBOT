// 今日看板（2026-12-12 定调）
//
// 历史（2026-11-23 §5.2/§5.3）：这里曾按「下一件事 → 待取件 → 今天到期 → 安心话」
// 四档组装常驻通知与桌面小组件的内容。2026-12-12 用户定调：日程、快递、账单
// 三档整条删除（不允许接入），看板只剩一句话。
//
// 常驻通知默认 off 模式（原生一行保活占位），full 模式与桌面小组件看到的
// 都是下面这一句。客户端拿到的字段结构不变（title/text/lines），只贴字。
export type TodayBoardLineKind = "idle";

export type TodayBoardLine = {
  kind: TodayBoardLineKind;
  /** 一行正文，客户端直接贴 */
  text: string;
};

export type TodayBoard = {
  ok: true;
  updatedAt: number;
  /** 常驻通知标题（一行） */
  title: string;
  /** 常驻通知正文（一行） */
  text: string;
  /** 全部展示行（小组件按需取用） */
  lines: TodayBoardLine[];
};

/** 看板唯一内容（2026-12-12 用户定调的安心话文案） */
const IDLE_LINE = "有事随时叫我";

export function buildTodayBoard(now = Date.now()): TodayBoard {
  return {
    ok: true,
    updatedAt: now,
    title: IDLE_LINE,
    text: "管家在",
    lines: [{ kind: "idle", text: IDLE_LINE }],
  };
}
