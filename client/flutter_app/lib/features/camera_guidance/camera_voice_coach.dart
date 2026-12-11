import "dart:async";

import "../../core/services/briefing_tts_api.dart";
import "../../core/services/tts_player.dart";

/// 替别人端相机时的口播。
///
/// 只有被拍的人需要声音。每句都很短，请求失败就是安静——屏幕上的字
/// 始终说的是同一句。音频来源和播放器可以替换，便于测试而不联网。
class VoiceCoach {
  VoiceCoach({
    this.minInterval = const Duration(milliseconds: 2200),
    this.timeout = const Duration(seconds: 4),
    Future<String?> Function(String text, Duration timeout)? fetch,
    Future<void> Function(String base64)? play,
  })  : _fetch = fetch ?? _defaultFetch,
        _play = play ?? _defaultPlay;

  /// 两条口播之间的最短间隔：上一句还没说完，下一句压上去只是噪音。
  final Duration minInterval;
  final Duration timeout;
  final Future<String?> Function(String text, Duration timeout) _fetch;
  final Future<void> Function(String base64) _play;

  bool _on = false;
  DateTime? _lastAt;

  /// 已发出的句子（按顺序），便于验证与排查。
  final List<String> spoken = <String>[];

  bool get isOn => _on;

  void setEnabled(bool value) {
    _on = value;
  }

  static Future<String?> _defaultFetch(String text, Duration timeout) =>
      BriefingTtsApi.fetchSpeech(text, timeout: timeout);

  static Future<void> _defaultPlay(String base64) async {
    await TtsPlayer.instance.playFromBase64(base64);
  }

  Future<void> speak(String text) async {
    if (!_on || text.isEmpty) return;
    final DateTime now = DateTime.now();
    if (_lastAt != null && now.difference(_lastAt!) < minInterval) return;
    _lastAt = now;
    spoken.add(text);
    try {
      final String? audio = await _fetch(text, timeout);
      if (audio == null || audio.isEmpty) return;
      await _play(audio);
    } catch (_) {
      // 安静是这个便利功能可以接受的结果。
    }
  }
}
