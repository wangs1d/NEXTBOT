let storage2x2: LocalStorage = new LocalStorage();

@Entry(storage2x2)
@Component
struct Widget2x2 {
  @LocalStorageProp('tone') tone: string = 'empty';
  @LocalStorageProp('chip') chip: string = '';
  @LocalStorageProp('chipColor') chipColor: string = '#A6F3F6F8';
  @LocalStorageProp('dotColor') dotColor: string = '#80F3F6F8';
  @LocalStorageProp('title') title: string = '管家在';
  @LocalStorageProp('titleSize') titleSize: string = '16';
  @LocalStorageProp('sub') sub: string = '';
  @LocalStorageProp('countdown') countdown: string = '';
  @LocalStorageProp('avatar') avatar: string = 'idle';

  build() {
    Stack({ alignContent: Alignment.BottomEnd }) {
      // 数字人贴右下
      Image(this.avatar === 'alert' ? $r('app.media.card_alert') :
        (this.avatar === 'sleep' ? $r('app.media.card_sleep') : $r('app.media.card_idle')))
        .width(74)
        .height('100%')
        .objectFit(ImageFit.Cover)

      Column() {
        // 顶行：● 状态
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
        }
        .width('100%')
        .height(20)

        Text(this.title)
          .fontSize(Number(this.titleSize))
          .fontWeight(FontWeight.Bold)
          .fontColor('#F3F6F8')
          .maxLines(2)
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

        if (this.countdown.length > 0) {
          Text(this.countdown)
            .fontSize(10)
            .fontColor('#FFD9AE')
            .padding({ left: 8, right: 8, top: 2, bottom: 2 })
            .borderRadius(11)
            .backgroundColor('#26FFB86B')
            .maxLines(1)
        }
      }
      .width('100%')
      .height('100%')
      .padding({ left: 10, right: 80, top: 10, bottom: 10 })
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