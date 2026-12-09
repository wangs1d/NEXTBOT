import "package:flutter/foundation.dart" show immutable;
import "package:flutter/painting.dart";

/// 不可变的目标锚点。整个引导过程只认它，检测结果不许改它。
@immutable
class GuideAnchor {
  const GuideAnchor({
    required this.center, // 归一化，0..1
    required this.radiusRatio, // 半径 / min(viewport)，建议 0.075
    required this.frameRect, // 归一化目标框（第一段用）
    required this.epoch, // 每次重建 +1
  });

  final Offset center;
  final double radiusRatio;
  final Rect frameRect;
  final int epoch;

  double radiusPx(Size viewport) {
    final double shortSide =
        viewport.width < viewport.height ? viewport.width : viewport.height;
    return (radiusRatio * shortSide).clamp(22.0, 120.0);
  }

  GuideAnchor copyWith({
    Offset? center,
    double? radiusRatio,
    Rect? frameRect,
    int? epoch,
  }) =>
      GuideAnchor(
        center: center ?? this.center,
        radiusRatio: radiusRatio ?? this.radiusRatio,
        frameRect: frameRect ?? this.frameRect,
        epoch: epoch ?? this.epoch,
      );

  @override
  bool operator ==(Object other) =>
      other is GuideAnchor &&
      other.center == center &&
      other.radiusRatio == radiusRatio &&
      other.frameRect == frameRect &&
      other.epoch == epoch;

  @override
  int get hashCode => Object.hash(center, radiusRatio, frameRect, epoch);
}

/// one-euro 滤波：静止强平滑，移动跟手。
class OneEuroFilter {
  OneEuroFilter({this.minCutoff = 1.2, this.beta = 0.007, this.dCutoff = 1.0});

  final double minCutoff;
  final double beta;
  final double dCutoff;

  Offset? _xPrev;
  Offset? _dxPrev;
  double? _tPrev;

  static double _alpha(double cutoff, double dt) {
    final double tau = 1.0 / (2 * 3.141592653589793 * cutoff);
    return 1.0 / (1.0 + tau / dt);
  }

  Offset filter(Offset x, double dtSeconds) {
    if (_xPrev == null || _tPrev == null || dtSeconds <= 0) {
      _xPrev = x;
      _dxPrev = Offset.zero;
      _tPrev = 0;
      return x;
    }
    final double dt = dtSeconds.clamp(0.001, 0.2);
    final Offset dx = (x - _xPrev!) / dt;
    final double aD = _alpha(dCutoff, dt);
    _dxPrev = Offset.lerp(_dxPrev!, dx, aD);
    final double cutoff = minCutoff + beta * _dxPrev!.distance;
    final double a = _alpha(cutoff, dt);
    _xPrev = Offset.lerp(_xPrev!, x, a)!.clamp01();
    return _xPrev!;
  }

  void reset() {
    _xPrev = null;
    _dxPrev = null;
    _tPrev = null;
  }
}

extension on Offset {
  Offset clamp01() => Offset(dx.clamp(0.0, 1.0), dy.clamp(0.0, 1.0));
}
