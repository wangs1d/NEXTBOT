import { common } from '@kit.AbilityKit';
import { util } from '@kit.ArkTS';
import { Prefs } from '../common/Prefs';
import {
  bindWithCode,
  clearAvatar,
  BindResult,
  Board,
  BoardSlot,
  DEFAULT_BASE_URL,
  FormEntry,
  KeySet,
  loadForms,
  loadCachedBoard,
  pushAllForms,
  refreshAllForms
} from '../common/BoardService';

@Entry
@Component
struct Index {
  @State baseUrl: string = DEFAULT_BASE_URL;
  @State code: string = '';
  @State bound: boolean = false;
  @State busy: boolean = false;
  @State status: string = '';
  @State boardChip: string = '';
  @State boardTitle: string = '还没同步';
  @State boardSub: string = '';
  @State updatedText: string = '';
  @State routeHint: string = '';
  @State cardCount: number = 0;

  private ctx(): common.UIAbilityContext {
    return this.getUIContext().getHostContext() as common.UIAbilityContext;
  }

  aboutToAppear(): void {
    this.init();
  }

  async init(): Promise<void> {
    const ctx: common.UIAbilityContext = this.ctx();
    const savedBase: string = await Prefs.getString(ctx, KeySet.BASE_URL, DEFAULT_BASE_URL);
    this.baseUrl = savedBase;
    const token: string = await Prefs.getString(ctx, KeySet.TOKEN, '');
    this.bound = token.length > 0;
    const forms: FormEntry[] = await loadForms(ctx);
    this.cardCount = forms.length;
    const route: string | undefined = AppStorage.get<string>('openRoute');
    if (route !== undefined) {
      this.routeHint = this.routeText(route);
    }
    if (this.bound) {
      await this.refresh(false);
    } else {
      const cached: Board | null = await loadCachedBoard(ctx);
      this.applyBoard(cached, 0);
    }
  }

  private routeText(route: string): string {
    if (route === 'chat') {
      return '来自桌面卡片的麦克风入口 · 对话';
    }
    if (route === 'parcel') {
      return '来自桌面卡片的提醒条 · 快递';
    }
    if (route === 'bill') {
      return '来自桌面卡片的提醒条 · 账单';
    }
    return '来自桌面卡片 · 今日行程';
  }

  private applyBoard(board: Board | null, updatedAt: number): void {
    if (board === null) {
      this.boardChip = '';
      this.boardTitle = '还没同步';
      this.boardSub = '绑定后这里会显示今日看板，并同步到桌面卡片';
      this.updatedText = '';
      return;
    }
    if (board.v === 2) {
      const now: BoardSlot | null | undefined = board.now;
      const next: BoardSlot | null | undefined = board.next;
      if (now !== undefined && now !== null) {
        this.boardChip = '现在';
        this.boardTitle = now.place !== undefined && now.place.length > 0 ? now.title + ' · ' + now.place : now.title;
        this.boardSub = board.say !== undefined ? board.say : '';
      } else if (next !== undefined && next !== null) {
        this.boardChip = '下一件';
        this.boardTitle = next.title;
        this.boardSub = next.place !== undefined ? next.place : (board.say !== undefined ? board.say : '');
      } else {
        this.boardChip = '在线';
        this.boardTitle = '今天没什么事';
        this.boardSub = board.say !== undefined ? board.say : '';
      }
    } else {
      this.boardChip = '';
      this.boardTitle = board.title !== undefined ? board.title : '今日看板';
      this.boardSub = board.text !== undefined ? board.text : '';
    }
    if (updatedAt > 0) {
      const d: Date = new Date(updatedAt);
      const hm: string = (d.getHours() < 10 ? '0' : '') + d.getHours() + ':' +
        (d.getMinutes() < 10 ? '0' : '') + d.getMinutes();
      this.updatedText = '同步于 ' + hm;
    }
  }

  async refresh(forceAvatar: boolean = false): Promise<void> {
    const ctx: common.UIAbilityContext = this.ctx();
    const board: Board | null = await refreshAllForms(ctx, forceAvatar, false);
    const atStr: string = await Prefs.getString(ctx, KeySet.BOARD_AT, '0');
    this.applyBoard(board, Number.parseInt(atStr));
    const forms: FormEntry[] = await loadForms(ctx);
    this.cardCount = forms.length;
  }

  async onBind(): Promise<void> {
    if (this.busy) {
      return;
    }
    const input: string = this.code.trim();
    if (input.length !== 6) {
      this.status = '请输入 6 位绑定码';
      return;
    }
    this.busy = true;
    this.status = '绑定中…';
    const ctx: common.UIAbilityContext = this.ctx();
    let base: string = this.baseUrl.trim();
    if (base.length === 0) {
      base = DEFAULT_BASE_URL;
    }
    while (base.endsWith('/')) {
      base = base.substring(0, base.length - 1);
    }
    this.baseUrl = base;
    await Prefs.setString(ctx, KeySet.BASE_URL, base);
    let deviceId: string = await Prefs.getString(ctx, KeySet.DEVICE_ID, '');
    if (deviceId.length === 0) {
      deviceId = 'harmony-' + util.generateRandomUUID(true);
      await Prefs.setString(ctx, KeySet.DEVICE_ID, deviceId);
    }
    const res: BindResult = await bindWithCode(base, input, deviceId, '鸿蒙手机');
    if (res.ok && res.token !== undefined) {
      await Prefs.setString(ctx, KeySet.TOKEN, res.token);
      await Prefs.setString(ctx, KeySet.USER_ID, res.userId !== undefined ? res.userId : '');
      await Prefs.setString(ctx, KeySet.TOKEN_ID, res.tokenId !== undefined ? res.tokenId : '');
      this.bound = true;
      this.code = '';
      this.status = '绑定成功，已同步卡片';
      await this.refresh(true);
    } else {
      this.status = '绑定失败：' + (res.error !== undefined ? res.error : '未知错误');
    }
    this.busy = false;
  }

  async onUnbind(): Promise<void> {
    const ctx: common.UIAbilityContext = this.ctx();
    await Prefs.remove(ctx, KeySet.TOKEN);
    await Prefs.remove(ctx, KeySet.USER_ID);
    await Prefs.remove(ctx, KeySet.TOKEN_ID);
    await Prefs.remove(ctx, KeySet.BOARD_JSON);
    await Prefs.remove(ctx, KeySet.BOARD_AT);
    await clearAvatar(ctx);
    this.bound = false;
    this.status = '已解绑，桌面卡片回到未绑定态';
    await pushAllForms(ctx);
    this.applyBoard(null, 0);
  }

  async onRefreshClick(): Promise<void> {
    if (this.busy) {
      return;
    }
    this.busy = true;
    this.status = '同步中…';
    await this.refresh(true);
    this.status = '已刷新 ' + this.cardCount + ' 张桌面卡片';
    this.busy = false;
  }

  build() {
    Scroll() {
      Column() {
        Text('NextBot 鸿蒙服务卡片')
          .fontSize(22)
          .fontWeight(FontWeight.Bold)
          .fontColor('#F3F6F8')
          .width('100%')
        Text('数字人 + 现在/下一件 + 倒计时 + 快递账单提醒，5 款卡片直接放在鸿蒙桌面')
          .fontSize(13)
          .fontColor('#A6F3F6F8')
          .margin({ top: 6 })
          .width('100%')

        if (this.routeHint.length > 0) {
          Text(this.routeHint)
            .fontSize(12)
            .fontColor('#FFD9AE')
            .padding({ left: 10, right: 10, top: 6, bottom: 6 })
            .borderRadius(10)
            .backgroundColor('#26FFB86B')
            .margin({ top: 10 })
            .width('100%')
        }

        // 今日看板摘要
        Column() {
          Row() {
            Text('今日看板')
              .fontSize(13)
              .fontColor('#A6F3F6F8')
            if (this.boardChip.length > 0) {
              Text(this.boardChip)
                .fontSize(11)
                .fontColor('#CFF7E4')
                .padding({ left: 8, right: 8, top: 2, bottom: 2 })
                .borderRadius(10)
                .backgroundColor('#1F7BE3B0')
                .margin({ left: 8 })
            }
            Row() {
            }.layoutWeight(1)
            if (this.updatedText.length > 0) {
              Text(this.updatedText)
                .fontSize(11)
                .fontColor('#80F3F6F8')
            }
          }.width('100%')

          Text(this.boardTitle)
            .fontSize(20)
            .fontWeight(FontWeight.Bold)
            .fontColor('#F3F6F8')
            .margin({ top: 8 })
            .width('100%')
          if (this.boardSub.length > 0) {
            Text(this.boardSub)
              .fontSize(13)
              .fontColor('#A6F3F6F8')
              .margin({ top: 4 })
              .width('100%')
          }
          Text('桌面上已添加 ' + this.cardCount + ' 张 NextBot 卡片')
            .fontSize(12)
            .fontColor('#80F3F6F8')
            .margin({ top: 8 })
            .width('100%')
        }
        .width('100%')
        .padding(16)
        .borderRadius(18)
        .backgroundColor('#141B24')
        .margin({ top: 16 })

        // 绑定区
        if (!this.bound) {
          Column() {
            Text('绑定这台手机')
              .fontSize(16)
              .fontWeight(FontWeight.Bold)
              .fontColor('#F3F6F8')
              .width('100%')
            Text('在已登录的 NextBot 客户端或管理后台生成 6 位绑定码，10 分钟内有效')
              .fontSize(12)
              .fontColor('#A6F3F6F8')
              .margin({ top: 6 })
              .width('100%')
            Text('服务器地址')
              .fontSize(12)
              .fontColor('#80F3F6F8')
              .margin({ top: 14 })
              .width('100%')
            TextInput({ text: this.baseUrl, placeholder: DEFAULT_BASE_URL })
              .fontSize(14)
              .height(44)
              .backgroundColor('#1F2A36')
              .fontColor('#F3F6F8')
              .placeholderColor('#66F3F6F8')
              .borderRadius(12)
              .margin({ top: 6 })
              .onChange((v: string) => {
                this.baseUrl = v;
              })
            Text('6 位绑定码')
              .fontSize(12)
              .fontColor('#80F3F6F8')
              .margin({ top: 12 })
              .width('100%')
            TextInput({ text: this.code, placeholder: '例如 482913' })
              .type(InputType.Number)
              .maxLength(6)
              .fontSize(18)
              .height(44)
              .backgroundColor('#1F2A36')
              .fontColor('#F3F6F8')
              .placeholderColor('#66F3F6F8')
              .borderRadius(12)
              .margin({ top: 6 })
              .onChange((v: string) => {
                this.code = v;
              })
            Button(this.busy ? '绑定中…' : '绑定并同步卡片')
              .fontSize(15)
              .height(44)
              .width('100%')
              .borderRadius(12)
              .backgroundColor('#2BB673')
              .fontColor('#FFFFFF')
              .enabled(!this.busy)
              .margin({ top: 16 })
              .onClick(() => {
                this.onBind();
              })
          }
          .width('100%')
          .padding(16)
          .borderRadius(18)
          .backgroundColor('#141B24')
          .margin({ top: 14 })
        } else {
          Column() {
            Text('已绑定 · 卡片会自动跟随今日看板')
              .fontSize(15)
              .fontWeight(FontWeight.Bold)
              .fontColor('#F3F6F8')
              .width('100%')
            Text('卡片的网络刷新由系统按约 30 分钟周期触发，也会在「现在」或「下一件」到点时自动刷新；回到本页点刷新可立即同步。')
              .fontSize(12)
              .fontColor('#A6F3F6F8')
              .margin({ top: 8 })
              .width('100%')
            Row() {
              Button(this.busy ? '同步中…' : '刷新卡片')
                .fontSize(15)
                .height(42)
                .borderRadius(12)
                .backgroundColor('#2BB673')
                .fontColor('#FFFFFF')
                .enabled(!this.busy)
                .layoutWeight(1)
                .onClick(() => {
                  this.onRefreshClick();
                })
              Button('解绑')
                .fontSize(15)
                .height(42)
                .borderRadius(12)
                .backgroundColor('#2A3644')
                .fontColor('#F3F6F8')
                .margin({ left: 10 })
                .width(96)
                .onClick(() => {
                  this.onUnbind();
                })
            }
            .width('100%')
            .margin({ top: 14 })
          }
          .width('100%')
          .padding(16)
          .borderRadius(18)
          .backgroundColor('#141B24')
          .margin({ top: 14 })
        }

        if (this.status.length > 0) {
          Text(this.status)
            .fontSize(13)
            .fontColor('#FFD9AE')
            .margin({ top: 12 })
            .width('100%')
        }

        // 桌面添加指引
        Column() {
          Text('怎么把卡片放到鸿蒙桌面')
            .fontSize(15)
            .fontWeight(FontWeight.Bold)
            .fontColor('#F3F6F8')
            .width('100%')
          Text('1. 绑定成功后回到桌面，长按空白处或双指捏合，进入桌面编辑')
            .fontSize(12)
            .fontColor('#A6F3F6F8')
            .margin({ top: 10 })
            .width('100%')
          Text('2. 点「服务卡片」→ 下滑找「NextBot 今日卡片」，或直接在主屏下滑搜索 NextBot')
            .fontSize(12)
            .fontColor('#A6F3F6F8')
            .margin({ top: 8 })
            .width('100%')
          Text('3. 选「今日 · 形象 / 面板 / 日程」（2×4 宽卡）或「今日 · 下一件 / 提醒」（2×2 小卡）拖到桌面')
            .fontSize(12)
            .fontColor('#A6F3F6F8')
            .margin({ top: 8 })
            .width('100%')
          Text('4. 点卡片任意位置进入本页；底部提醒条直达对应模块，点圆点可切换下一条提醒')
            .fontSize(12)
            .fontColor('#A6F3F6F8')
            .margin({ top: 8 })
            .width('100%')
        }
        .width('100%')
        .padding(16)
        .borderRadius(18)
        .backgroundColor('#141B24')
        .margin({ top: 14, bottom: 28 })
      }
      .width('100%')
      .padding({ left: 16, right: 16, top: 20 })
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#0E131B')
    .align(Alignment.Top)
  }
}