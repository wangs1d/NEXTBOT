import { AbilityConstant, UIAbility, Want } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { hilog } from '@kit.PerformanceAnalysisKit';

const TAG: string = 'NextBotAbility';

export default class EntryAbility extends UIAbility {
  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    this.rememberRoute(want);
  }

  onNewWant(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    this.rememberRoute(want);
  }

  private rememberRoute(want: Want): void {
    try {
      const params: Record<string, Object> | undefined = want.parameters;
      if (params !== undefined) {
        const routeVal: Object | undefined = params['route'];
        if (routeVal !== undefined) {
          AppStorage.setOrCreate('openRoute', routeVal.toString());
        }
      }
    } catch (e) {
      hilog.warn(0x0000, TAG, 'read route failed');
    }
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    windowStage.loadContent('pages/Index', (err) => {
      if (err && err.code) {
        hilog.error(0x0000, TAG, 'loadContent failed: %{public}s', JSON.stringify(err));
      }
    });
  }
}