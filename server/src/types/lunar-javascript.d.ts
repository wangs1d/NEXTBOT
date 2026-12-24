/**
 * lunar-javascript@1.7.9 最小类型声明（该包不带 .d.ts）。
 * 只声明本项目用到的 API：农历 ↔ 公历换算。
 * 闰月用负数月份表示（如农历闰六月 = -6）。
 */
declare module "lunar-javascript" {
  export class Solar {
    static fromYmd(year: number, month: number, day: number): Solar;
    static fromDate(date: Date): Solar;
    getYear(): number;
    getMonth(): number;
    getDay(): number;
    toYmd(): string;
    getLunar(): Lunar;
  }
  export class Lunar {
    static fromYmd(year: number, month: number, day: number): Lunar;
    static fromDate(date: Date): Lunar;
    getYear(): number;
    getMonth(): number;
    getDay(): number;
    getSolar(): Solar;
  }
  export const LunarUtil: Record<string, unknown>;
  export const SolarUtil: Record<string, unknown>;
  const _default: { Solar: typeof Solar; Lunar: typeof Lunar };
  export default _default;
}