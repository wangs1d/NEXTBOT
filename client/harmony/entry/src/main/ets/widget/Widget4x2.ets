let storage4x2: LocalStorage = new LocalStorage();

@Entry(storage4x2)
@Component
struct Widget4x2 {
  @LocalStorageProp('tone') tone: string = 'empty';
  @LocalStorageProp('chip') chip: string = '';
  @LocalStorageProp('chipColor') chipColor: string = '#A6F3F6F8';
  @LocalStorageProp('dotColor') dotColor: string = '#80F3F6F8';
  @LocalStorageProp('title') title: string = '管家在';
  @LocalStorageProp('titleSize') titleSize: string = '19';
  @LocalStorageProp('sub') sub: string = '';
  @LocalStorageProp('countdown') countdown: string = '';
  @LocalStorageProp('avatar') avatar: string = 'idle';
  @LocalStorageProp('tick1') tick1: string = '';
  @LocalStorageProp('tick1Icon') tick1Icon: string = 'parcel';
  @LocalStorageProp('tick1Route') tick1Route: string = 'schedule';
  @LocalStorageProp('tick2') tick2: string = '';
  @LocalStorageProp('tick2Icon') tick2Icon: string = 'bill';
  @LocalStorageProp('tick2Route') tick2Route: string = 'schedule';
  @LocalStorageProp('showTicker') showTicker: string = '0';

  build() {
    Stack({ alignContent: Alignment.BottomStart }) {
      // 数字人整高贴左下（三态帧：idle / alert / sleep）
      Image(this.avatar === 'alert' ? $r('app.media.card_alert') :
        (this.avatar === 'sleep' ? $r('app.media.card_sleep') : $r('app.media.card_idle')))
        .width(112)
        .height('100%')
        .objectFit(ImageFit.Cover)

      Column() {
        // 顶行：● 状态｜倒计时胶囊 ……… 麦克风入口（落到对话页）
        Row() {
          if (this.chip.length > 0) {
            Row()
              .width(6)
              .height(6)
              .borderRadius(3)
              .backgroundColor(this.dotColor)
            Text(this.chip)
              .fontSize(11)
              .fontColor(this.chipColor)
              .margin({ left: 4 })
          }
          if (this.countdown.length > 0) {
            Text(this.countdown)
              .fontSize(10)
              .fontColor('#FFD9AE')
              .padding({ left: 8, right: 8, top: 2, bottom: 2 })
              .borderRadius(11)
              .backgroundColor('#26FFB86B')
              .margin({ left: 6 })
              .maxLines(1)
          }
          Row() {
          }.layoutWeight(1)
          Row() {
            Image($r('app.media.ic_mic'))
              .width(13)
              .height(13)
          }
          .width(26)
          .height(26)
          .borderRadius(13)
          .backgroundColor('#1FFFFFFF')
          .justifyContent(FlexAlign.Center)
          .onClick(() => {
            postCardAction(this, {
              action: 'router',
              abilityName: 'EntryAbility',
              params: { 'route': 'chat' }
            });
          })
        }
        .width('100%')
        .height(26)

        Text(this.title)
          .fontSize(Number(this.titleSize))
          .fontWeight(FontWeight.Bold)
          .fontColor('#F3F6F8')
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .margin({ top: 4 })
          .width('100%')

        if (this.sub.length > 0) {
          Text(this.sub)
            .fontSize(11)
            .fontColor('#A6F3F6F8')
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .margin({ top: 2 })
            .width('100%')
        }

        Row() {
        }.layoutWeight(1)

        // 底部提醒条：快递 / 账单 / 纪念日（最多两条，逐条可点直达对应页）
        if (this.showTicker === '1' && this.tick1.length > 0) {
          Row()
            .width('100%')
            .height(1)
            .backgroundColor('#1AFFFFFF')
          Row() {
            Image(this.tick1Icon === 'parcel' ? $r('app.media.ic_parcel') :
              (this.tick1Icon === 'bill' ? $r('app.media.ic_bill') : $r('app.media.ic_gift')))
              .width(13)
              .height(13)
            Text(this.tick1)
              .fontSize(11)
              .fontColor('#D9E8ECF2')
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .margin({ left: 6 })
              .layoutWeight(1)
          }
          .width('100%')
          .height(22)
          .margin({ top: 4 })
          .onClick(() => {
            postCardAction(this, {
              action: 'router',
              abilityName: 'EntryAbility',
              params: { 'route': this.tick1Route }
            });
          })
          if (this.tick2.length > 0) {
            Row() {
              Image(this.tick2Icon === 'parcel' ? $r('app.media.ic_parcel') :
                (this.tick2Icon === 'bill' ? $r('app.media.ic_bill') : $r('app.media.ic_gift')))
                .width(13)
                .height(13)
              Text(this.tick2)
                .fontSize(11)
                .fontColor('#D9E8ECF2')
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
                .margin({ left: 6 })
                .layoutWeight(1)
            }
            .width('100%')
            .height(22)
            .margin({ top: 2 })
            .onClick(() => {
              postCardAction(this, {
                action: 'router',
                abilityName: 'EntryAbility',
                params: { 'route': this.tick2Route }
              });
            })
          }
        }
      }
      .width('100%')
      .height('100%')
      .padding({ left: 118, right: 12, top: 10, bottom: 10 })
      .alignItems(HorizontalAlign.Start)
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#F0141B24')
    .borderRadius(16)
    .onClick(() => {
      postCardAction(this, {
        action: 'router',
        abilityName: 'EntryAbility',
        params: { 'route': 'schedule' }
      });
    })
  }
}