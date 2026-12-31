let storage4x2: LocalStorage = new LocalStorage();

@Entry(storage4x2)
@Component
struct Widget4x2 {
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
  @LocalStorageProp('showFeed') showFeed: string = '0';
  @LocalStorageProp('f1Icon') f1Icon: string = 'parcel';
  @LocalStorageProp('f1Text') f1Text: string = '';
  @LocalStorageProp('f1Route') f1Route: string = 'schedule';
  @LocalStorageProp('f2Icon') f2Icon: string = 'bill';
  @LocalStorageProp('f2Text') f2Text: string = '';
  @LocalStorageProp('f2Route') f2Route: string = 'schedule';
  @LocalStorageProp('showDots') showDots: string = '0';
  @LocalStorageProp('d1') d1: string = '';
  @LocalStorageProp('d2') d2: string = '';
  @LocalStorageProp('d3') d3: string = '';
  @LocalStorageProp('d4') d4: string = '';
  @LocalStorageProp('d5') d5: string = '';
  @LocalStorageProp('d6') d6: string = '';
  @LocalStorageProp('d7') d7: string = '';
  @LocalStorageProp('d8') d8: string = '';

  build() {
    Stack({ alignContent: Alignment.BottomStart }) {
      if (this.hero === '1') {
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
        // 2×4 A「今日·形象」：左侧整高数字人（贴左贴底，无底框无描边）
        if (this.avatarCustom === '1') {
          Image(this.avatarImg)
            .width(70)
            .height('100%')
            .objectFit(ImageFit.Cover)
        } else {
          Image(this.pose === 'sleep' ? $r('app.media.card_sleep') :
            (this.pose === 'alert' ? $r('app.media.card_alert') : $r('app.media.card_idle')))
            .width(70)
            .height('100%')
            .objectFit(ImageFit.Cover)
        }

        // 右侧 header + 底部两行竖向信息流
        Column() {
          Text(this.eyebrow)
            .fontSize(9)
            .fontWeight(FontWeight.Bold)
            .fontColor('#80FFFFFF')
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .width('100%')
          Row() {
            Text(this.title)
              .fontSize(17)
              .fontWeight(FontWeight.Bold)
              .fontColor('#FFFFFF')
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
              .layoutWeight(1)
            if (this.timeChip.length > 0) {
              Text(this.timeChip)
                .fontSize(15.5)
                .fontWeight(FontWeight.Bold)
                .fontColor('#FFFFFF')
                .maxLines(1)
                .margin({ left: 3 })
            }
          }
          .width('100%')
          .margin({ top: 2 })
          .alignItems(VerticalAlign.Center)
          Row() {
            if (this.sub.length > 0) {
              Text(this.sub)
                .fontSize(9)
                .fontColor('#A6FFFFFF')
                .maxLines(1)
                .textOverflow({ overflow: TextOverflow.Ellipsis })
                .layoutWeight(1)
            }
            if (this.remainChip.length > 0) {
              Text(this.remainChip)
                .fontSize(7.5)
                .fontColor('#D2FFFFFF')
                .maxLines(1)
                .padding({ left: 5, right: 5, top: 1, bottom: 1 })
                .borderRadius(9)
                .backgroundColor('#14FFFFFF')
                .margin({ left: 4 })
            }
          }
          .width('100%')
          .margin({ top: 2 })
          .alignItems(VerticalAlign.Center)
          Row() {
          }
          .layoutWeight(1)

          if (this.showFeed === '1') {
            Stack({ alignContent: Alignment.Bottom }) {
              Column() {
                Row() {
                  Image(this.f1Icon === 'parcel' ? $r('app.media.ic_parcel') :
                    (this.f1Icon === 'bill' ? $r('app.media.ic_bill') : $r('app.media.ic_gift')))
                    .width(11)
                    .height(11)
                  Text(this.f1Text)
                    .fontSize(8.5)
                    .fontWeight(FontWeight.Bold)
                    .fontColor('#F2FFFFFF')
                    .maxLines(1)
                    .textOverflow({ overflow: TextOverflow.Ellipsis })
                    .margin({ left: 3.5 })
                    .layoutWeight(1)
                }
                .width('100%')
                .height(19)
                .padding({ left: 5, right: 5 })
                .backgroundColor('#14FFFFFF')
                .borderRadius(8)
                .alignItems(VerticalAlign.Center)
                .onClick(() => {
                  postCardAction(this, {
                    action: 'router',
                    abilityName: 'EntryAbility',
                    params: { 'route': this.f1Route }
                  });
                })
                if (this.f2Text.length > 0) {
                  Row() {
                    Image(this.f2Icon === 'parcel' ? $r('app.media.ic_parcel') :
                      (this.f2Icon === 'bill' ? $r('app.media.ic_bill') : $r('app.media.ic_gift')))
                      .width(11)
                      .height(11)
                    Text(this.f2Text)
                      .fontSize(8.5)
                      .fontColor('#99FFFFFF')
                      .maxLines(1)
                      .textOverflow({ overflow: TextOverflow.Ellipsis })
                      .margin({ left: 3.5 })
                      .layoutWeight(1)
                  }
                  .width('100%')
                  .height(19)
                  .margin({ top: 2 })
                  .padding({ left: 5, right: 5 })
                  .backgroundColor('#08FFFFFF')
                  .borderRadius(8)
                  .alignItems(VerticalAlign.Center)
                  .onClick(() => {
                    postCardAction(this, {
                      action: 'router',
                      abilityName: 'EntryAbility',
                      params: { 'route': this.f2Route }
                    });
                  })
                }
              }
              .width('100%')
              .padding({ bottom: 9 })

              if (this.showDots === '1') {
                Row() {
                  if (this.d1.length > 0) {
                    Row().width(4).height(4).borderRadius(2).margin({ left: 2, right: 2 })
                      .backgroundColor(this.d1 === 'on' ? '#FFFFFF' : '#40FFFFFF')
                  }
                  if (this.d2.length > 0) {
                    Row().width(4).height(4).borderRadius(2).margin({ left: 2, right: 2 })
                      .backgroundColor(this.d2 === 'on' ? '#FFFFFF' : '#40FFFFFF')
                  }
                  if (this.d3.length > 0) {
                    Row().width(4).height(4).borderRadius(2).margin({ left: 2, right: 2 })
                      .backgroundColor(this.d3 === 'on' ? '#FFFFFF' : '#40FFFFFF')
                  }
                  if (this.d4.length > 0) {
                    Row().width(4).height(4).borderRadius(2).margin({ left: 2, right: 2 })
                      .backgroundColor(this.d4 === 'on' ? '#FFFFFF' : '#40FFFFFF')
                  }
                  if (this.d5.length > 0) {
                    Row().width(4).height(4).borderRadius(2).margin({ left: 2, right: 2 })
                      .backgroundColor(this.d5 === 'on' ? '#FFFFFF' : '#40FFFFFF')
                  }
                  if (this.d6.length > 0) {
                    Row().width(4).height(4).borderRadius(2).margin({ left: 2, right: 2 })
                      .backgroundColor(this.d6 === 'on' ? '#FFFFFF' : '#40FFFFFF')
                  }
                  if (this.d7.length > 0) {
                    Row().width(4).height(4).borderRadius(2).margin({ left: 2, right: 2 })
                      .backgroundColor(this.d7 === 'on' ? '#FFFFFF' : '#40FFFFFF')
                  }
                  if (this.d8.length > 0) {
                    Row().width(4).height(4).borderRadius(2).margin({ left: 2, right: 2 })
                      .backgroundColor(this.d8 === 'on' ? '#FFFFFF' : '#40FFFFFF')
                  }
                }
                .width('100%')
                .height(8)
                .justifyContent(FlexAlign.Center)
                .onClick(() => {
                  postCardAction(this, {
                    action: 'message',
                    params: { msg: 'feedNext' }
                  });
                })
              }
            }
            .width('100%')
          }
        }
        .width('100%')
        .height('100%')
        .padding({ left: 77, right: 9, top: 7, bottom: 4 })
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
