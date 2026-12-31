import { preferences } from '@kit.ArkData';
import { common } from '@kit.AbilityKit';

const STORE_NAME: string = 'nextbot_prefs';

/**
 * 极简键值存储：UIAbility 与 FormExtensionAbility 共用同一个 preferences 文件
 * （同一应用沙箱，卡片扩展读到的就是 App 绑定后写入的 token / 最近一次看板缓存）。
 */
export class Prefs {
  static async getString(ctx: common.Context, key: string, def: string = ''): Promise<string> {
    try {
      const p: preferences.Preferences = await preferences.getPreferences(ctx, STORE_NAME);
      const v: preferences.ValueType = await p.get(key, def);
      return typeof v === 'string' ? (v as string) : def;
    } catch (e) {
      return def;
    }
  }

  static async setString(ctx: common.Context, key: string, value: string): Promise<void> {
    try {
      const p: preferences.Preferences = await preferences.getPreferences(ctx, STORE_NAME);
      await p.put(key, value);
      await p.flush();
    } catch (e) {
      // 写失败不阻断卡片刷新，下一次同步会再写
    }
  }

  static async remove(ctx: common.Context, key: string): Promise<void> {
    try {
      const p: preferences.Preferences = await preferences.getPreferences(ctx, STORE_NAME);
      await p.delete(key);
      await p.flush();
    } catch (e) {
    }
  }
}