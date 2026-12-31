import { http } from '@kit.NetworkKit';
import { common } from '@kit.AbilityKit';
import { formBindingData, formProvider } from '@kit.FormKit';
import { hilog } from '@kit.PerformanceAnalysisKit';
import { Prefs } from './Prefs';

const TAG: string = 'NextBotWidget';
const DOMAIN: number = 0x0000;

export const DEFAULT_BASE_URL: string = 'https://api.nextbot.top';
export const KEY_BASE_URL: string = 'baseUrl';
export const KEY_TOKEN: string = 'token';
export const KEY_USER_ID: string = 'userId';
export const KEY_TOKEN_ID: string = 'tokenId';
export const KEY_DEVICE_ID: string = 'deviceId';
export const KEY_BOARD_JSON: string = 'boardJson';
export const KEY_BOARD_AT: string = 'boardAt';
export const KEY_FORMS: string = 'forms';

/** 超过 6 小时就不挂倒计时文案，显示静态时间更可信（与 Android 侧 MAX_COUNTDOWN_MS 同口径） */
const MAX_COUNTDOWN_MS: number = 6 * 60 * 60 * 1000;

export interface BoardSlot {
  kind?: string;
  title: string;
  place?: string;
  startMs: number;
  endMs?: number;
  taskId?: string;
}

export interface BoardTicker {
  kind: string;
  text: string;
  route?: string;
  ref?: string;
}

export interface Board {
  ok?: boolean;
  v?: number;
  updatedAt?: number;
  greeting?: string;
  say?: string;
  now?: BoardSlot;
  next?: BoardSlot;
  ticker?: BoardTicker[];
  progress?: number;
  title?: string;
  text?: string;
  lines?: string[];
}

export interface BindResult {
  ok: boolean;
  token?: string;
  userId?: string;
  tokenId?: string;
  expiresAt?: number;
  error?: string;
  message?: string;
}

export class KeySet {
  static readonly BASE_URL: string = KEY_BASE_URL;
  static readonly TOKEN: string = KEY_TOKEN;
  static readonly USER_ID: string = KEY_USER_ID;
  static readonly TOKEN_ID: string = KEY_TOKEN_ID;
  static readonly DEVICE_ID: string = KEY_DEVICE_ID;
  static readonly BOARD_JSON: string = KEY_BOARD_JSON;
  static readonly BOARD_AT: string = KEY_BOARD_AT;
}

export interface FormEntry {
  id: string;
  name: string;
}

// ── 表单实例登记（formId → 卡片档位），卡片新增 / 移除 / 刷新共用 ──────────────

export async function loadForms(ctx: common.Context): Promise<FormEntry[]> {
  const raw: string = await Prefs.getString(ctx, KEY_FORMS, '[]');
  if (raw.length === 0) {
    return [];
  }
  try {
    const arr: FormEntry[] = JSON.parse(raw) as FormEntry[];
    if (Array.isArray(arr)) {
      return arr.filter((f: FormEntry) => typeof f.id === 'string' && f.id.length > 0);
    }
  } catch (e) {
    hilog.warn(DOMAIN, TAG, 'parse forms failed');
  }
  return [];
}

async function saveForms(ctx: common.Context, list: FormEntry[]): Promise<void> {
  await Prefs.setString(ctx, KEY_FORMS, JSON.stringify(list));
}

export async function addForm(ctx: common.Context, id: string, name: string): Promise<void> {
  if (id.length === 0) {
    return;
  }
  const list: FormEntry[] = await loadForms(ctx);
  const next: FormEntry[] = list.filter((f: FormEntry) => f.id !== id);
  const entry: FormEntry = { id: id, name: name };
  next.push(entry);
  await saveForms(ctx, next);
}

export async function removeForm(ctx: common.Context, id: string): Promise<void> {
  const list: FormEntry[] = await loadForms(ctx);
  const next: FormEntry[] = list.filter((f: FormEntry) => f.id !== id);
  await saveForms(ctx, next);
}

// ── 网络：拉取 v2 今日看板 / 配对码绑定 ───────────────────────────────────

function trimTrailingSlash(url: string): string {
  let out: string = url.trim();
  while (out.endsWith('/')) {
    out = out.substring(0, out.length - 1);
  }
  return out;
}

export async function fetchBoard(baseUrl: string, token: string): Promise<Board | null> {
  const url: string = trimTrailingSlash(baseUrl) + '/api/widget/today';
  const header: Record<string, string> = {
    'Authorization': 'Bearer ' + token,
    'Accept': 'application/json'
  };
  const req = http.createHttp();
  try {
    const res: http.HttpResponse = await req.request(url, {
      method: http.RequestMethod.GET,
      header: header,
      connectTimeout: 8000,
      readTimeout: 8000,
      expectDataType: http.HttpDataType.STRING
    });
    if (res.responseCode === 200 && typeof res.result === 'string') {
      const board: Board = JSON.parse(res.result as string) as Board;
      return board;
    }
    hilog.warn(DOMAIN, TAG, 'today board http %{public}d', res.responseCode);
  } catch (e) {
    hilog.warn(DOMAIN, TAG, 'today board fetch failed');
  } finally {
    req.destroy();
  }
  return null;
}

export async function bindWithCode(baseUrl: string, code: string, deviceId: string,
  deviceLabel: string): Promise<BindResult> {
  const url: string = trimTrailingSlash(baseUrl) + '/api/auth/bind';
  const header: Record<string, string> = {
    'Content-Type': 'application/json',
    'Accept': 'application/json'
  };
  const body: Record<string, string> = {
    'code': code.trim(),
    'deviceId': deviceId,
    'deviceLabel': deviceLabel
  };
  const req = http.createHttp();
  try {
    const res: http.HttpResponse = await req.request(url, {
      method: http.RequestMethod.POST,
      header: header,
      extraData: JSON.stringify(body),
      connectTimeout: 10000,
      readTimeout: 10000,
      expectDataType: http.HttpDataType.STRING
    });
    if (typeof res.result === 'string') {
      const parsed: BindResult = JSON.parse(res.result as string) as BindResult;
      if (res.responseCode === 200 && parsed.ok === true && typeof parsed.token === 'string') {
        return parsed;
      }
      const fail: BindResult = {
        ok: false,
        error: typeof parsed.error === 'string' ? parsed.error : ('HTTP ' + res.responseCode)
      };
      return fail;
    }
    const fail2: BindResult = { ok: false, error: 'HTTP ' + res.responseCode };
    return fail2;
  } catch (e) {
    const fail: BindResult = { ok: false, error: '网络不可用，请检查连接后重试' };
    return fail;
  } finally {
    req.destroy();
  }
}

// ── 缓存与刷新 ──────────────────────────────────────────────────────────

export async function loadCachedBoard(ctx: common.Context): Promise<Board | null> {
  const raw: string = await Prefs.getString(ctx, KEY_BOARD_JSON, '');
  if (raw.length === 0) {
    return null;
  }
  try {
    return JSON.parse(raw) as Board;
  } catch (e) {
    return null;
  }
}

/**
 * 拉最新看板（有 token 时）→ 落缓存 → 把桌面上所有卡片实例重画一遍。
 * 网络失败时沿用上次缓存，不把卡片清空。
 */
export async function refreshAllForms(ctx: common.Context): Promise<Board | null> {
  const token: string = await Prefs.getString(ctx, KEY_TOKEN, '');
  if (token.length > 0) {
    const baseUrl: string = await Prefs.getString(ctx, KEY_BASE_URL, DEFAULT_BASE_URL);
    const board: Board | null = await fetchBoard(baseUrl, token);
    if (board !== null) {
      await Prefs.setString(ctx, KEY_BOARD_JSON, JSON.stringify(board));
      await Prefs.setString(ctx, KEY_BOARD_AT, String(Date.now()));
    }
  }
  await pushAllForms(ctx);
  return await loadCachedBoard(ctx);
}

export async function pushAllForms(ctx: common.Context): Promise<void> {
  const forms: FormEntry[] = await loadForms(ctx);
  if (forms.length === 0) {
    return;
  }
  const board: Board | null = await loadCachedBoard(ctx);
  const nowMs: number = Date.now();
  const minutes: number = nextRefreshMinutes(board, nowMs);
  for (const f of forms) {
    try {
      const data: Record<string, string> = buildCardData(board, f.name === 'widget_2x2', nowMs);
      await formProvider.updateForm(f.id, formBindingData.createFormBindingData(data));
      await formProvider.setFormNextRefreshTime(f.id, minutes);
    } catch (e) {
      hilog.warn(DOMAIN, TAG, 'updateForm failed: %{public}s', f.id);
    }
  }
}

/** 下一次主动刷新落在最近的边界（现在结束 / 下一件开始），夹在 5–30 分钟之间 */
function nextRefreshMinutes(board: Board | null, nowMs: number): number {
  let target: number = 30 * 60 * 1000;
  if (board !== null && board.v === 2) {
    const now: BoardSlot | undefined = board.now;
    const next: BoardSlot | undefined = board.next;
    if (now !== undefined && typeof now.endMs === 'number') {
      const remain: number = now.endMs - nowMs;
      if (remain > 0 && remain < target) {
        target = remain;
      }
    }
    if (next !== undefined && typeof next.startMs === 'number') {
      const remain2: number = next.startMs - nowMs;
      if (remain2 > 0 && remain2 < target) {
        target = remain2;
      }
    }
  }
  let m: number = Math.round(target / 60000);
  if (m < 5) {
    m = 5;
  }
  if (m > 30) {
    m = 30;
  }
  return m;
}

// ── 状态机 → 卡片字段（与 Android TodayWidgetRenderer 同口径） ──────────────

function pad2(n: number): string {
  return n < 10 ? '0' + n : '' + n;
}

function joinPlace(s: BoardSlot): string {
  const place: string = typeof s.place === 'string' ? s.place : '';
  return place.length > 0 ? s.title + ' · ' + place : s.title;
}

function nonEmpty(v: string | undefined): string {
  return typeof v === 'string' ? v : '';
}

/** 今天的 `HH:mm`，明天的 `明天 HH:mm`，更远 `M月d日 HH:mm` */
function timeLabel(ms: number, nowMs: number): string {
  if (ms <= 0) {
    return '';
  }
  const d: Date = new Date(ms);
  const nowD: Date = new Date(nowMs);
  const hm: string = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  if (d.getFullYear() === nowD.getFullYear() && d.getMonth() === nowD.getMonth() &&
    d.getDate() === nowD.getDate()) {
    return hm;
  }
  const tmr: Date = new Date(nowMs);
  tmr.setDate(tmr.getDate() + 1);
  if (d.getFullYear() === tmr.getFullYear() && d.getMonth() === tmr.getMonth() &&
    d.getDate() === tmr.getDate()) {
    return '明天 ' + hm;
  }
  return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hm;
}

/** 静态倒计时文案（服务卡片不能像 Chronometer 那样逐秒走字，用取整到分钟的文字） */
function staticCountdown(ms: number, prefix: string, compact: boolean): string {
  const totalMin: number = Math.floor((ms + 30000) / 60000);
  const h: number = Math.floor(totalMin / 60);
  const m: number = totalMin % 60;
  if (totalMin <= 0) {
    return prefix + '不到 1 分钟';
  }
  // 2×2 卡片窄：用总分钟数，避免「还有 1 小时 40 分」被数字人头像挡住
  if (compact) {
    return prefix + totalMin + ' 分';
  }
  if (h <= 0) {
    return prefix + m + ' 分钟';
  }
  if (m === 0) {
    return prefix + h + ' 小时';
  }
  return prefix + h + ' 小时 ' + m + ' 分';
}

function tickerIcon(kind: string): string {
  if (kind === 'parcel') {
    return 'parcel';
  }
  if (kind === 'bill') {
    return 'bill';
  }
  return 'gift';
}

function tickerRoute(kind: string, route: string | undefined): string {
  if (typeof route === 'string' && route.length > 0) {
    return route;
  }
  if (kind === 'parcel') {
    return 'parcel';
  }
  if (kind === 'bill') {
    return 'bill';
  }
  return 'schedule';
}

function baseCard(): Record<string, string> {
  const d: Record<string, string> = {
    'tone': 'empty',
    'chip': '',
    'chipColor': '#A6F3F6F8',
    'dotColor': '#80F3F6F8',
    'title': '管家在',
    'titleSize': '18',
    'sub': '',
    'countdown': '',
    'avatar': 'idle',
    'tick1': '',
    'tick1Icon': 'parcel',
    'tick1Route': 'schedule',
    'tick2': '',
    'tick2Icon': 'bill',
    'tick2Route': 'schedule',
    'showTicker': '0',
    'showMic': '1'
  };
  return d;
}

export function buildCardData(board: Board | null, compact: boolean, nowMs: number): Record<string, string> {
  const d: Record<string, string> = baseCard();
  const defaultSize: string = compact ? '16' : '19';
  d['titleSize'] = defaultSize;

  // ④ 空态：还没同步过
  if (board === null) {
    d['tone'] = 'empty';
    d['title'] = '管家在';
    d['sub'] = '打开 NEXTBOT 绑定并同步今日看板';
    d['avatar'] = 'idle';
    return d;
  }

  // ② v2 结构化看板
  if (board.v === 2) {
    const now: BoardSlot | undefined = board.now;
    const next: BoardSlot | undefined = board.next;
    const say: string = nonEmpty(board.say);
    const nowD: Date = new Date(nowMs);
    const h: number = nowD.getHours();
    const minute: number = nowD.getMinutes();
    const night: boolean = (h === 23 && minute >= 30) || h < 7;

    // 现在有事：微亮暖调「提醒」数字人 + 绿色「现在」 + 倒计时
    if (now !== undefined) {
      const remain: number = typeof now.endMs === 'number' ? now.endMs - nowMs : 0;
      const live: boolean = typeof now.endMs === 'number' && now.endMs > now.startMs &&
        remain > 0 && remain <= MAX_COUNTDOWN_MS;
      let sub: string = '';
      if (compact) {
        sub = nonEmpty(now.place);
      } else if (next !== undefined) {
        const nLabel: string = timeLabel(next.startMs, nowMs);
        const nRemain: number = next.startMs - nowMs;
        let tail: string = '';
        if (nRemain > 0 && nRemain <= MAX_COUNTDOWN_MS) {
          tail = ' · ' + staticCountdown(nRemain, '还有 ', false);
        }
        sub = '下一件 › ' + nLabel + ' ' + next.title + tail;
      } else {
        sub = say;
      }
      d['tone'] = 'now';
      d['chip'] = '现在';
      d['chipColor'] = '#CFF7E4';
      d['dotColor'] = '#7BE3B0';
      d['avatar'] = 'alert';
      d['title'] = joinPlace(now);
      d['sub'] = sub;
      d['countdown'] = live ? staticCountdown(remain, '还剩 ', compact) : '';
      fillTicker(d, board, 'now');
      return d;
    }

    // 夜间没安排：冷调压暗「睡颜」
    if (night) {
      d['tone'] = 'night';
      d['chip'] = '夜间';
      d['chipColor'] = '#C7CCFF';
      d['dotColor'] = '#9AA4FF';
      d['avatar'] = 'sleep';
      d['title'] = '夜深了';
      d['sub'] = say.length > 0 ? say : '早点休息，别熬了。';
      fillTicker(d, board, 'night');
      return d;
    }

    // 下一件
    if (next !== undefined) {
      const remain: number = next.startMs - nowMs;
      const live: boolean = remain > 0 && remain <= MAX_COUNTDOWN_MS;
      const label: string = timeLabel(next.startMs, nowMs);
      let sub: string = '';
      if (compact) {
        const place: string = nonEmpty(next.place);
        sub = place.length > 0 ? label + ' · ' + place : label;
      } else {
        sub = say;
      }
      d['tone'] = 'next';
      d['chip'] = '下一件';
      d['chipColor'] = '#FFD9AE';
      d['dotColor'] = '#FFB86B';
      d['avatar'] = 'idle';
      d['title'] = next.title;
      d['sub'] = sub;
      d['countdown'] = live ? staticCountdown(remain, '还有 ', compact) : '';
      fillTicker(d, board, 'next');
      return d;
    }

    // 空闲：管家说一句
    const idleSay: string = say.length > 0 ? say : '今天没什么事';
    d['tone'] = 'idle';
    d['chip'] = '在线';
    d['chipColor'] = '#CFF7E4';
    d['dotColor'] = '#7BE3B0';
    d['avatar'] = 'idle';
    d['title'] = compact ? idleSay : '今天没什么事';
    d['titleSize'] = compact ? '13' : '19';
    d['sub'] = compact ? '' : say;
    fillTicker(d, board, 'idle');
    return d;
  }

  // ③ 旧版 v1 降级
  const legacyTitle: string = nonEmpty(board.title);
  const legacyText: string = nonEmpty(board.text);
  if (legacyTitle.length > 0 || legacyText.length > 0) {
    d['tone'] = 'legacy';
    d['title'] = legacyTitle.length > 0 ? legacyTitle : legacyText;
    d['sub'] = legacyTitle.length > 0 ? legacyText : '';
    d['titleSize'] = compact ? '14' : '17';
    d['avatar'] = 'idle';
    return d;
  }

  // ④ 空态兜底
  d['tone'] = 'empty';
  d['title'] = '管家在';
  d['sub'] = '打开 NEXTBOT 绑定并同步今日看板';
  return d;
}

function fillTicker(d: Record<string, string>, board: Board, tone: string): void {
  if (tone === 'empty' || tone === 'legacy') {
    return;
  }
  const ticker: BoardTicker[] | undefined = board.ticker;
  if (ticker === undefined || !Array.isArray(ticker) || ticker.length === 0) {
    return;
  }
  const t1: BoardTicker = ticker[0];
  d['tick1'] = nonEmpty(t1.text);
  d['tick1Icon'] = tickerIcon(t1.kind);
  d['tick1Route'] = tickerRoute(t1.kind, t1.route);
  if (ticker.length > 1) {
    const t2: BoardTicker = ticker[1];
    d['tick2'] = nonEmpty(t2.text);
    d['tick2Icon'] = tickerIcon(t2.kind);
    d['tick2Route'] = tickerRoute(t2.kind, t2.route);
  }
  d['showTicker'] = d['tick1'].length > 0 ? '1' : '0';
}