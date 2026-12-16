import "dart:io" show Platform;

import "package:flutter/foundation.dart" show debugPrint, kIsWeb;
import "package:flutter/services.dart";

/// 导航语音播报出口（2026-12-16）。
///
/// 念什么、什么时候念由导航页决定，页面只把句子经 `TravelNavBridge` 的
/// `speak` 事件交给宿主，这里转给原生 TTS：
///  - Android System WebView 没有 speechSynthesis，声音必须走这条通道；
///  - iOS WKWebView 自带 speechSynthesis，页面直接本地念，这里不用管；
///  - 桌面 / Web 没有导航页，一律静默。
///
/// 页面上不放任何语音控件（2026-12-16 用户定稿：只在后台播报）。
class NavVoiceService {
  NavVoiceService._();

  static const MethodChannel _channel = MethodChannel("nextbot/nav_voice");

  static bool get _supported => !kIsWeb && Platform.isAndroid;

  /// 念一句。原生侧用 QUEUE_FLUSH：新句子直接压掉上一句，不排队积压。
  static Future<void> speak(String text) async {
    final String s = text.trim();
    if (!_supported || s.isEmpty) return;
    try {
      await _channel.invokeMethod<void>("speak", <String, Object?>{"text": s});
    } on MissingPluginException {
      // 插件缺失（未注册 / 旧包）：静默，导航照常
    } catch (e) {
      debugPrint("[NavVoice] speak 失败: $e");
    }
  }

  /// 停播（退出导航页 / 页面关闭时调用）
  static Future<void> stop() async {
    if (!_supported) return;
    try {
      await _channel.invokeMethod<void>("stop");
    } catch (_) {
      // 退出页面时停播失败无影响
    }
  }
}
