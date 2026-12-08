import "package:flutter/foundation.dart";

/// 主动消息频率档的进程内活水源（账号级）。
///
/// 真值在服务端 prefs；这里只缓存本次进程最后一次读到的档位，让「我的」页 /
/// 设置页的滑块首帧就落在正确档位。此前卡片固定以「标准」起步、进页后再异步
/// 回填，离散 Slider 对程序化赋值自带 75ms easeInOut 位移动画（见 Flutter
/// material/slider.dart 的 _positionAnimationDuration），表现为每次进入都从
/// 标准档滑向已保存档位。
class ProactivityTierStore {
  ProactivityTierStore._();

  static final ProactivityTierStore instance = ProactivityTierStore._();

  /// null = 本次进程还没从服务端读到过档位。
  final ValueNotifier<String?> tier = ValueNotifier<String?>(null);

  /// 从 `/api/user-preferences` 回包灌入（冷启动/登录后已拉过一次档案）。
  void applyPreferences(Map<String, dynamic> prefs) {
    final Object? proactivity = prefs["proactivity"];
    final Object? raw = proactivity is Map ? proactivity["frequencyTier"] : null;
    if (raw == null) return;
    set(raw.toString());
  }

  void set(String? raw) {
    final String? next = (raw ?? "").trim().isEmpty ? null : raw!.trim();
    if (tier.value == next) return;
    tier.value = next;
  }

  void clear() => set(null);
}
