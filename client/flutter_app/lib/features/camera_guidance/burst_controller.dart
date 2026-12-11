import "dart:async";

import "package:flutter/foundation.dart";
import "package:flutter/services.dart";

/// 按住快门连拍。
///
/// 连拍是一串照片，不是"替你挑一张"：每一帧都保留，按会话归组，像胶卷一样。
/// 这里只管节奏（上一张拍完再拍下一张、上限 [maxFrames]），拍照本身由页面
/// 注入，所以没有相机依赖、可以单独测。
class BurstController extends ChangeNotifier {
  BurstController({
    required Future<void> Function() shoot,
    required bool Function() canStart,
    required bool Function() isCapturing,
    this.maxFrames = 10,
    this.gap = const Duration(milliseconds: 220),
    Future<void> Function(Duration)? sleep,
    VoidCallback? onStarted,
  })  : _shoot = shoot,
        _canStart = canStart,
        _isCapturing = isCapturing,
        _sleep = sleep ?? _realSleep,
        _onStarted = onStarted;

  final Future<void> Function() _shoot;
  final bool Function() _canStart;
  final bool Function() _isCapturing;
  final Future<void> Function(Duration) _sleep;
  final VoidCallback? _onStarted;
  final int maxFrames;
  final Duration gap;

  bool _bursting = false;
  bool _disposed = false;
  int _count = 0;

  bool get isBursting => _bursting;

  /// 这一串已经拍了多少张。
  int get captured => _count;

  /// 一串拍完（两张以上）时回调，页面用它提示 "连拍 N 张"。
  void Function(int count)? onFinished;

  static Future<void> _realSleep(Duration duration) =>
      Future<void>.delayed(duration);

  Future<void> start() async {
    if (_bursting || _disposed || !_canStart()) return;
    _bursting = true;
    _count = 0;
    notifyListeners();
    _onStarted?.call();
    unawaited(HapticFeedback.heavyImpact());
    while (_bursting && !_disposed && _count < maxFrames) {
      while (_isCapturing() && _bursting && !_disposed) {
        await _sleep(const Duration(milliseconds: 40));
      }
      if (!_bursting || _disposed) break;
      await _shoot();
      _count += 1;
      await _sleep(gap);
    }
    final int total = _count;
    _bursting = false;
    _count = 0;
    if (_disposed) return;
    notifyListeners();
    if (total > 1) onFinished?.call(total);
  }

  Future<void> stop() async {
    if (!_bursting) return;
    _bursting = false;
  }

  @override
  void dispose() {
    _disposed = true;
    _bursting = false;
    super.dispose();
  }
}
