import { http } from '@kit.NetworkKit';
import { common } from '@kit.AbilityKit';
import { fileIo } from '@kit.CoreFileKit';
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
export const KEY_FEED_PAGES: string = 'feedPages';
export const KEY_AVATAR_REV: string = 'avatarRev';
export const KEY_AVATAR_AT: string = 'avatarAt';

/** 5 款卡片：与 Android v10 一一对应（2×2 A/C + 2×4 A/B/C） */
export const CARD_2X2_A: string = 'widget_2x2';
export const CARD_2X2_C: string = 'widget_2x2_c';
export const CARD_4X2_A: string = 'widget_4x2';
export const CARD_4X2_B: string = 'widget_4x2_b';
export const CARD_4X2_C: string = 'widget_4x2_c';

/** 自定义数字人头像：卡片通过 formImages(fd) 传图，单张控制在 1.8MB 内（系统上限 2MB） */
const AVATAR_FILE: string = 'widget-avatar.png';
const AVATAR_MAX_BYTES: number = 1800 * 1024;
const AVATAR_TTL_MS: number = 6 * 60 * 60 * 1000;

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
  now?: BoardSlot | null;
  next?: BoardSlot | null;
  ticker?: BoardTicker[];
  progress?: number;
  title?: string;
  text?: string;
  lines?: string[];
  mode?: string;
  agentName?: string;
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

// ── 轮播页码（每个卡片实例各自记住当前第几页，与 Android WidgetFeed.page 同口径）──

async function loadPages(ctx: common.Context): Promise<Record<string, number>> {
  const raw: string = await Prefs.getString(ctx, KEY_FEED_PAGES, '{}');
  try {
    const obj: Record<string, number> = JSON.parse(raw) as Record<string, number>;
    if (obj !== null && typeof obj === 'object') {
      return obj;
    }
  } catch (e) {
    // 坏数据当空表
  }
  const empty: Record<string, number> = {};
  return empty;
}

async function savePages(ctx: common.Context, pages: Record<string, number>): Promise<void> {
  await Prefs.setString(ctx, KEY_FEED_PAGES, JSON.stringify(pages));
}

function normalizePage(raw: number, count: number): number {
  if (count <= 0) {
    return 0;
  }
  const p: number = Number.isFinite(raw) ? Math.floor(raw) : 0;
  return ((p % count) + count) % count;
}

// ── 网络：拉取 v2 今日看板 / 配对码绑定 / 数字人头像 ─────────────────────────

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

function avatarPath(ctx: common.Context): string {
  return ctx.filesDir + '/' + AVATAR_FILE;
}

function hasAvatarFile(ctx: common.Context): boolean {
  try {
    return fileIo.accessSync(avatarPath(ctx));
  } catch (e) {
    return false;
  }
}

async function fetchAvatarBytes(baseUrl: string, token: string): Promise<ArrayBuffer | null> {
  const url: string = trimTrailingSlash(baseUrl) + '/api/agent-avatar';
  const header: Record<string, string> = {
    'Authorization': 'Bearer ' + token,
    'Accept': 'image/*'
  };
  const req = http.createHttp();
  try {
    const res: http.HttpResponse = await req.request(url, {
      method: http.RequestMethod.GET,
      header: header,
      connectTimeout: 8000,
      readTimeout: 10000,
      expectDataType: http.HttpDataType.ARRAY_BUFFER
    });
    if (res.responseCode === 200 && res.result instanceof ArrayBuffer) {
      return res.result as ArrayBuffer;
    }
    hilog.info(DOMAIN, TAG, 'agent avatar http %{public}d', res.responseCode);
  } catch (e) {
    hilog.warn(DOMAIN, TAG, 'agent avatar fetch failed');
  } finally {
    req.destroy();
  }
  return null;
}

/**
 * 同步自定义数字人头像到卡片沙箱文件（/api/agent-avatar 原图字节，账号级云端持久化）。
 *  - 卡片通过 formImages(fd) 读取该文件；超过 1.8MB 或没上传过就回落包内三态形象帧；
 *  - 6 小时内不重复下载；手动刷新卡片 / 绑定成功时 force=true 强制拉一次。
 */
async function ensureAvatar(ctx: common.Context, baseUrl: string, token: string,
  force: boolean): Promise<boolean> {
  const rev: string = await Prefs.getString(ctx, KEY_AVATAR_REV, '');
  const at: number = Number.parseInt(await Prefs.getString(ctx, KEY_AVATAR_AT, '0'));
  const exists: boolean = hasAvatarFile(ctx);
  if (!force && at > 0 && Date.now() - at < AVATAR_TTL_MS) {
    return exists && rev.length > 0;
  }
  const buf: ArrayBuffer | null = await fetchAvatarBytes(baseUrl, token);
  if (buf === null || buf.byteLength === 0) {
    await Prefs.setString(ctx, KEY_AVATAR_AT, String(Date.now()));
    return exists && rev.length > 0;
  }
  if (buf.byteLength > AVATAR_MAX_BYTES) {
    hilog.warn(DOMAIN, TAG, 'avatar too large: %{public}d', buf.byteLength);
    await Prefs.setString(ctx, KEY_AVATAR_AT, String(Date.now()));
    return exists && rev.length > 0;
  }
  try {
    const file: fileIo.File = fileIo.openSync(avatarPath(ctx),
      fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC);
    fileIo.writeSync(file.fd, buf);
    fileIo.closeSync(file);
    const stamp: string = String(Date.now());
    await Prefs.setString(ctx, KEY_AVATAR_REV, stamp);
    await Prefs.setString(ctx, KEY_AVATAR_AT, stamp);
    return true;
  } catch (e) {
    hilog.warn(DOMAIN, TAG, 'avatar save failed');
    return exists && rev.length > 0;
  }
}

/** 解绑时清掉卡片头像缓存，避免下个账号看到上一个账号的数字人形象 */
export async function clearAvatar(ctx: common.Context): Promise<void> {
  try {
    if (hasAvatarFile(ctx)) {
      fileIo.unlinkSync(avatarPath(ctx));
    }
  } catch (e) {
    // 删除失败不阻断解绑
  }
  await Prefs.remove(ctx, KEY_AVATAR_REV);
  await Prefs.remove(ctx, KEY_AVATAR_AT);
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
 * 拉最新看板（有 token 时）→ 同步自定义头像 → 落缓存 → 把桌面上所有卡片实例重画一遍。
 * 网络失败时沿用上次缓存，不把卡片清空。
 */
export async function refreshAllForms(ctx: common.Context, forceAvatar: boolean = false,
  advanceFeed: boolean = false): Promise<Board | null> {
  const token: string = await Prefs.getString(ctx, KEY_TOKEN, '');
  if (token.length > 0) {
    const baseUrl: string = await Prefs.getString(ctx, KEY_BASE_URL, DEFAULT_BASE_URL);
    const board: Board | null = await fetchBoard(baseUrl, token);
    if (board !== null) {
      await Prefs.setString(ctx, KEY_BOARD_JSON, JSON.stringify(board));
      await Prefs.setString(ctx, KEY_BOARD_AT, String(Date.now()));
    }
    await ensureAvatar(ctx, baseUrl, token, forceAvatar);
  }
  await pushAllForms(ctx, advanceFeed);
  return await loadCachedBoard(ctx);
}

function tickerCount(board: Board | null): number {
  if (board === null || board.v !== 2) {
    return 0;
  }
  const ticker: BoardTicker[] | undefined = board.ticker;
  if (ticker === undefined || !Array.isArray(ticker)) {
    return 0;
  }
  return ticker.length;
}

async function updateOneForm(ctx: common.Context, formId: string, cardName: string,
  board: Board | null, nowMs: number, minutes: number, page: number): Promise<void> {
  const data: Record<string, string> = buildCardData(board, cardName, nowMs, page);
  const payload: Record<string, Object> = {};
  const keys: string[] = Object.keys(data);
  for (const k of keys) {
    payload[k] = data[k];
  }
  let fd: number = -1;
  const rev: string = await Prefs.getString(ctx, KEY_AVATAR_REV, '');
  if (rev.length > 0 && hasAvatarFile(ctx)) {
    try {
      const file: fileIo.File = fileIo.openSync(avatarPath(ctx), fileIo.OpenMode.READ_ONLY);
      fd = file.fd;
      const imgKey: string = 'avatar_' + rev;
      const images: Record<string, number> = {};
      images[imgKey] = fd;
      payload['avatarCustom'] = '1';
      payload['avatarImg'] = imgKey;
      payload['formImages'] = images;
    } catch (e) {
      fd = -1;
    }
  }
  if (fd < 0) {
    payload['avatarCustom'] = '0';
    payload['avatarImg'] = '';
  }
  try {
    const binding: formBindingData.FormBindingData = formBindingData.createFormBindingData(payload);
    await formProvider.updateForm(formId, binding);
    await formProvider.setFormNextRefreshTime(formId, minutes);
  } catch (e) {
    hilog.warn(DOMAIN, TAG, 'updateForm failed: %{public}s', formId);
  } finally {
    if (fd >= 0) {
      try {
        fileIo.closeSync(fd);
      } catch (e) {
        // 忽略关闭失败
      }
    }
  }
}

export async function pushAllForms(ctx: common.Context, advanceFeed: boolean = false): Promise<void> {
  const forms: FormEntry[] = await loadForms(ctx);
  if (forms.length === 0) {
    return;
  }
  const board: Board | null = await loadCachedBoard(ctx);
  const nowMs: number = Date.now();
  const minutes: number = nextRefreshMinutes(board, nowMs);
  const count: number = tickerCount(board);
  const pages: Record<string, number> = await loadPages(ctx);
  for (const f of forms) {
    const oldPage: number = normalizePage(typeof pages[f.id] === 'number' ? pages[f.id] : 0, count);
    const page: number = advanceFeed && count > 1 ? (oldPage + 1) % count : oldPage;
    pages[f.id] = page;
    await updateOneForm(ctx, f.id, f.name, board, nowMs, minutes, page);
  }
  await savePages(ctx, pages);
}

/** 只刷新指定卡片实例（系统 onUpdateForm 按实例触发时用，避免重复拉看板/重复推进其他卡片页码） */
export async function refreshForm(ctx: common.Context, formId: string,
  advanceFeed: boolean): Promise<void> {
  const token: string = await Prefs.getString(ctx, KEY_TOKEN, '');
  if (token.length > 0) {
    const baseUrl: string = await Prefs.getString(ctx, KEY_BASE_URL, DEFAULT_BASE_URL);
    const latest: Board | null = await fetchBoard(baseUrl, token);
    if (latest !== null) {
      await Prefs.setString(ctx, KEY_BOARD_JSON, JSON.stringify(latest));
      await Prefs.setString(ctx, KEY_BOARD_AT, String(Date.now()));
    }
    await ensureAvatar(ctx, baseUrl, token, false);
  }
  const forms: FormEntry[] = await loadForms(ctx);
  let cardName: string = '';
  for (const f of forms) {
    if (f.id === formId) {
      cardName = f.name;
    }
  }
  if (cardName.length === 0) {
    return;
  }
  const cached: Board | null = await loadCachedBoard(ctx);
  const nowMs: number = Date.now();
  const minutes: number = nextRefreshMinutes(cached, nowMs);
  const count: number = tickerCount(cached);
  const pages: Record<string, number> = await loadPages(ctx);
  const oldPage: number = normalizePage(typeof pages[formId] === 'number' ? pages[formId] : 0, count);
  const page: number = advanceFeed && count > 1 ? (oldPage + 1) % count : oldPage;
  pages[formId] = page;
  await savePages(ctx, pages);
  await updateOneForm(ctx, formId, cardName, cached, nowMs, minutes, page);
}

/** 单张卡片推进一页并立即刷新（卡片底部圆点点击 message 事件走这里） */
export async function stepFormFeed(ctx: common.Context, formId: string): Promise<void> {
  const forms: FormEntry[] = await loadForms(ctx);
  let cardName: string = '';
  for (const f of forms) {
    if (f.id === formId) {
      cardName = f.name;
    }
  }
  if (cardName.length === 0) {
    return;
  }
  const board: Board | null = await loadCachedBoard(ctx);
  const nowMs: number = Date.now();
  const minutes: number = nextRefreshMinutes(board, nowMs);
  const count: number = tickerCount(board);
  const pages: Record<string, number> = await loadPages(ctx);
  const oldPage: number = normalizePage(typeof pages[formId] === 'number' ? pages[formId] : 0, count);
  const page: number = count > 1 ? (oldPage + 1) % count : oldPage;
  pages[formId] = page;
  await savePages(ctx, pages);
  await updateOneForm(ctx, formId, cardName, board, nowMs, minutes, page);
}

/** 下一次主动刷新落在最近的边界（现在结束 / 下一件开始），夹在 5–30 分钟之间 */
function nextRefreshMinutes(board: Board | null, nowMs: number): number {
  let target: number = 30 * 60 * 1000;
  if (board !== null && board.v === 2) {
    const now: BoardSlot | null | undefined = board.now;
    const next: BoardSlot | null | undefined = board.next;
    if (now !== undefined && now !== null && typeof now.endMs === 'number') {
      const remain: number = now.endMs - nowMs;
      if (remain > 0 && remain < target) {
        target = remain;
      }
    }
    if (next !== undefined && next !== null && typeof next.startMs === 'number') {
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

// ── 状态机 → 卡片字段（与 Android TodayWidgetRenderer v10 同口径） ──────────────

function pad2(n: number): string {
  return n < 10 ? '0' + n : '' + n;
}

function clock(ms: number): string {
  const d: Date = new Date(ms);
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

/** 今天 / 明天 / M月d日 */
function dayWord(ms: number, nowMs: number): string {
  if (ms <= 0) {
    return '今天';
  }
  const d: Date = new Date(ms);
  const nowD: Date = new Date(nowMs);
  if (d.getFullYear() === nowD.getFullYear() && d.getMonth() === nowD.getMonth() &&
    d.getDate() === nowD.getDate()) {
    return '今天';
  }
  const tmr: Date = new Date(nowMs);
  tmr.setDate(tmr.getDate() + 1);
  if (d.getFullYear() === tmr.getFullYear() && d.getMonth() === tmr.getMonth() &&
    d.getDate() === tmr.getDate()) {
    return '明天';
  }
  return (d.getMonth() + 1) + '月' + d.getDate() + '日';
}

/** 今天的 `HH:mm`，明天的 `明天 HH:mm`，更远 `M月d日 HH:mm` */
function timeLabel(ms: number, nowMs: number): string {
  if (ms <= 0) {
    return '';
  }
  const hm: string = clock(ms);
  const day: string = dayWord(ms, nowMs);
  return day === '今天' ? hm : day + ' ' + hm;
}

/** 静态倒计时文案（卡片不能像 Chronometer 那样逐秒走字，用取整到分钟的文字） */
function staticCountdown(ms: number): string {
  const totalMin: number = Math.floor((ms + 30000) / 60000);
  const h: number = Math.floor(totalMin / 60);
  const m: number = totalMin % 60;
  if (totalMin <= 0) {
    return '马上开始';
  }
  if (h <= 0) {
    return '还有 ' + m + ' 分钟';
  }
  if (m === 0) {
    return '还有 ' + h + ' 小时';
  }
  return '还有 ' + h + ' 小时 ' + m + ' 分';
}

function nonEmpty(v: string | undefined): string {
  return typeof v === 'string' ? v : '';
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

interface CardFrame {
  tone: string;
  pose: string;
  eyebrow: string;
  title: string;
  timeChip: string;
  sub: string;
  remainChip: string;
  hero: boolean;
}

function heroFrame(pose: string): CardFrame {
  const f: CardFrame = {
    tone: 'hero', pose: pose, eyebrow: '', title: '', timeChip: '', sub: '', remainChip: '', hero: true
  };
  return f;
}

function normalFrame(tone: string, pose: string, eyebrow: string, title: string,
  sub: string, timeChip: string, remainChip: string): CardFrame {
  const f: CardFrame = {
    tone: tone, pose: pose, eyebrow: eyebrow, title: title, timeChip: timeChip,
    sub: sub, remainChip: remainChip, hero: false
  };
  return f;
}

function frameFor(board: Board | null, cardName: string, nowMs: number): CardFrame {
  const compact: boolean = cardName === CARD_2X2_A || cardName === CARD_2X2_C;
  const style: string = (cardName === CARD_2X2_C || cardName === CARD_4X2_C) ? 'C' :
    (cardName === CARD_4X2_B ? 'B' : 'A');

  // ① 空态：装好还没同步过 → 只放大头像
  if (board === null) {
    return heroFrame('idle');
  }

  // ① 极简：常驻通知切到 minimal，桌面只留管家名 + 一行说明
  if (board.mode === 'minimal') {
    const name: string = nonEmpty(board.agentName);
    return normalFrame('minimal', 'idle', '今日', name.length > 0 ? name : '管家在',
      '极简模式 · 明细不上桌面', '', '');
  }

  // ② v2 结构化看板
  if (board.v === 2) {
    const now: BoardSlot | null | undefined = board.now;
    const next: BoardSlot | null | undefined = board.next;
    const nowD: Date = new Date(nowMs);
    const h: number = nowD.getHours();
    const minute: number = nowD.getMinutes();
    const night: boolean = (h === 23 && minute >= 30) || h < 7;

    if (now !== undefined && now !== null) {
      const metaParts: string[] = [];
      if (!compact && style === 'B' && typeof now.endMs === 'number' && now.endMs > now.startMs) {
        metaParts.push(clock(now.startMs) + '–' + clock(now.endMs));
      }
      const place: string = nonEmpty(now.place);
      if (place.length > 0) {
        metaParts.push(place);
      }
      return normalFrame('now', 'alert', '现在', now.title, metaParts.join(' · '), '', '');
    }

    // 夜间没有任何事项 → 只放睡着的数字人
    if (night) {
      return heroFrame('sleep');
    }

    if (next !== undefined && next !== null) {
      const remain: number = next.startMs - nowMs;
      const place2: string = nonEmpty(next.place);
      const eyebrow: string = '下一件 · ' + dayWord(next.startMs, nowMs);
      const remainChip: string = remain > 0 ? staticCountdown(remain) : '马上开始';
      return normalFrame('next', 'idle', eyebrow, next.title, place2,
        timeLabel(next.startMs, nowMs), remainChip);
    }

    // 没有日程但有提醒：带底部信息流的款式直接展示（2×2 C 与全部 2×4 款）
    const ticker: BoardTicker[] | undefined = board.ticker;
    const feedCount: number = (ticker !== undefined && Array.isArray(ticker)) ? ticker.length : 0;
    const feedCapable: boolean = !compact || style === 'C';
    if (feedCapable && feedCount > 0) {
      return normalFrame('feed', 'idle', '今日提醒', '有 ' + feedCount + ' 条提醒', '', '', '');
    }

    // 空闲：没有任何事项 → 只放大头像
    return heroFrame('idle');
  }

  // ③ 旧版 v1 看板：有真实文案才显示
  const legacyTitle: string = nonEmpty(board.title);
  const legacyText: string = nonEmpty(board.text);
  if (legacyTitle.length > 0 || legacyText.length > 0) {
    const title: string = legacyTitle.length > 0 ? legacyTitle : legacyText;
    const meta: string = legacyTitle.length > 0 ? legacyText : '';
    return normalFrame('legacy', 'idle', '今天', title, meta, '', '');
  }

  // ④ 空态兜底
  return heroFrame('idle');
}

function baseCard(): Record<string, string> {
  const d: Record<string, string> = {
    'tone': 'hero',
    'hero': '1',
    'pose': 'idle',
    'avatarCustom': '0',
    'avatarImg': '',
    'eyebrow': '',
    'title': '',
    'timeChip': '',
    'sub': '',
    'remainChip': '',
    'showNext': '0',
    'nextTime': '',
    'nextTitle': '',
    'nextChip': '',
    'showFeed': '0',
    'f1Icon': 'parcel',
    'f1Text': '',
    'f1Route': 'schedule',
    'f2Icon': 'bill',
    'f2Text': '',
    'f2Route': 'schedule',
    'showDots': '0',
    'd1': '', 'd2': '', 'd3': '', 'd4': '', 'd5': '', 'd6': '', 'd7': '', 'd8': ''
  };
  return d;
}

function setDot(d: Record<string, string>, idx: number, value: string): void {
  d['d' + idx] = value;
}

export function buildCardData(board: Board | null, cardName: string, nowMs: number,
  feedPage: number): Record<string, string> {
  const d: Record<string, string> = baseCard();
  const f: CardFrame = frameFor(board, cardName, nowMs);
  d['tone'] = f.tone;
  d['hero'] = f.hero ? '1' : '0';
  d['pose'] = f.pose;
  d['eyebrow'] = f.eyebrow;
  d['title'] = f.title;
  d['timeChip'] = f.timeChip;
  d['sub'] = f.sub;
  d['remainChip'] = f.remainChip;

  if (board === null || board.v !== 2) {
    return d;
  }

  // 2×4 B 的「下一件」段：只在「现在」态且确有下一件时显示
  const next: BoardSlot | null | undefined = board.next;
  if (cardName === CARD_4X2_B && f.tone === 'now' && next !== undefined && next !== null) {
    const remain: number = next.startMs - nowMs;
    d['showNext'] = '1';
    d['nextTime'] = timeLabel(next.startMs, nowMs);
    d['nextTitle'] = next.title;
    d['nextChip'] = remain > 0 ? staticCountdown(remain) : '马上开始';
  }

  // 底部两行竖向信息流：只有 现在 / 下一件 / 纯提醒 态展示；空闲、夜间、空态不显示
  const feedTone: boolean = f.tone === 'now' || f.tone === 'next' || f.tone === 'feed';
  const ticker: BoardTicker[] | undefined = board.ticker;
  const list: BoardTicker[] = (ticker !== undefined && Array.isArray(ticker)) ? ticker : [];
  const feedAllowed: boolean = feedTone && cardName !== CARD_2X2_A && list.length > 0;
  if (!feedAllowed) {
    return d;
  }
  const total: number = list.length;
  const page: number = normalizePage(feedPage, total);
  const first: BoardTicker = list[page];
  d['showFeed'] = '1';
  d['f1Text'] = nonEmpty(first.text);
  d['f1Icon'] = tickerIcon(first.kind);
  d['f1Route'] = tickerRoute(first.kind, first.route);
  if (total > 1) {
    const second: BoardTicker = list[(page + 1) % total];
    d['f2Text'] = nonEmpty(second.text);
    d['f2Icon'] = tickerIcon(second.kind);
    d['f2Route'] = tickerRoute(second.kind, second.route);
    d['showDots'] = '1';
    const maxDots: number = 8;
    const visible: number = Math.min(total, maxDots);
    let windowStart: number = 0;
    if (total > maxDots) {
      windowStart = page - Math.floor(visible / 2);
      if (windowStart < 0) {
        windowStart = 0;
      }
      if (windowStart > total - visible) {
        windowStart = total - visible;
      }
    }
    for (let i = 0; i < maxDots; i++) {
      if (i < visible) {
        const p: number = windowStart + i;
        setDot(d, i + 1, p === page ? 'on' : 'off');
      } else {
        setDot(d, i + 1, '');
      }
    }
  }
  return d;
}
