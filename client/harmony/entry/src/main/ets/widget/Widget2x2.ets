let storage2x2: LocalStorage = new LocalStorage();

@Entry(storage2x2)
@Component
struct Widget2x2 {
  @LocalStorageProp('tone') tone: string = 'hero';
  @LocalStorageProp('hero') hero: string = '1';
  @LocalStorageProp('pose') pose: string = 'idle';
  @LocalStorageProp('avatarCustom') avatarCustom: string = '0';
  @LocalStorageProp('avatarImg') avatarImg: string = '';
  @LocalStorageProp('eyebrow') eyebrow: string = '';
  @LocalStorageProp('title') title: string = '';
  @LocalStorageProp('timeChip') timeChip: string = '';
  @LocalStorageProp('sub') sub: string = '';
  @LocalStorageProp('remainChip') remainChip: string = '';

  build() {
    Stack({ alignContent: Alignment.Center }) {
      if (this.hero === '1') {
        // 空态 / 夜间 / 空闲：虚拟形象放大撑满整张卡
        if (this.avatarCustom === '1') {
          Image(this.avatarImg)
            .width('100%')
            .height('100%')
            .objectFit(ImageFit.Contain)
            .margin(3)
        } else {
          Image(this.pose === 'sleep' ? $r('app.media.card_sleep') :
            (this.pose === 'alert' ? $r('app.media.card_alert') : $r('app.media.card_idle')))
            .width('100%')
            .height('100%')
            .objectFit(ImageFit.Contain)
            .margin(3)
        }
      } else {
        // 2×2 A「今日·下一件」：eyebrow → 事项 + 右侧放大时间 → 地点 → 剩余时长胶囊
        Column() {
          Text(this.eyebrow)
            .fontSize(10)
            .fontWeight(FontWeight.Bold)
            .fontColor('#80FFFFFF')
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .width('100%')
          Row() {
            Text(this.title)
              .fontSize(21)
              .fontWeight(FontWeight.Bold)
              .fontColor('#FFFFFF')
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .layoutWeight(1)
            if (this.timeChip.length > 0) {
              Text(this.timeChip)
                .fontSize(20)
                .fontWeight(FontWeight.Bold)
                .fontColor('#FFFFFF')
                .maxLines(1)
                .margin({ left: 5 })
            }
          }
          .width('100%')
          .margin({ top: 3 })
          .alignItems(VerticalAlign.Center)
          if (this.sub.length > 0) {
            Text(this.sub)
              .fontSize(12.5)
              .fontColor('#A6FFFFFF')
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .margin({ top: 2 })
              .width('100%')
          }
          if (this.remainChip.length > 0) {
            Text(this.remainChip)
              .fontSize(11)
              .fontColor('#D2FFFFFF')
              .maxLines(1)
              .padding({ left: 9, right: 9, top: 3, bottom: 3 })
              .borderRadius(14)
              .backgroundColor('#14FFFFFF')
              .margin({ top: 6 })
          }
        }
        .width('100%')
        .height('100%')
        .padding({ left: 12, right: 12, top: 9, bottom: 10 })
        .alignItems(HorizontalAlign.Start)
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor('#D9000000')
    .borderRadius(20)
    .border({ width: 1, color: '#33FFFFFF' })
    .onClick(() => {
      postCardAction(this, {
        action: 'router',
        abilityName: 'EntryAbility',
        params: { 'route': 'chat' }
      });
    })
  }
}
