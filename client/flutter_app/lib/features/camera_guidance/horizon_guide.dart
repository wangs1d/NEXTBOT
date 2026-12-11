/// 风景的三分提示："往上或往下一点"。
enum HorizonNudge { up, down, none }

/// 风景构图：让地平线落到三分线上。
///
/// 风景没有可以裁进画面的人，能"往上或往下一点"的只有手机角度。相机本身
/// 不告诉你地平线在哪，所以用画面亮度分布估计：竖屏画面里，每一行亮度
/// 变化的拐点就是"天空 / 地面"的交界。手机转动一帧，这个交界就动一点，
/// 所以只在它偏离三分超过 [tolerance] 时才提示，且连续几帧同向才出声，
/// 不追着噪点晃。
class HorizonGuide {
  HorizonGuide({this.tolerance = 0.06, this.hold = 3});

  /// 交界带比例达到它才算一条"地平线"。城市街景、室内很少有这种带。
  static const double minTransition = 0.12;

  /// 偏离三分超过多少才提示（画面高度的比例）。
  final double tolerance;

  /// 连续多少帧同向才提示。
  final int hold;

  /// 当前画面的估计地平线高度（0..1），null 表示这一帧测不出。
  double? horizonRatio;

  HorizonNudge _pending = HorizonNudge.none;
  int _votes = 0;
  HorizonNudge _shown = HorizonNudge.none;

  /// 当前提示。
  HorizonNudge get nudge => _shown;

  /// 开始一份取景（点选目标、转动手机）：清掉提示，重新累计。
  void reset() {
    _pending = HorizonNudge.none;
    _votes = 0;
    _shown = HorizonNudge.none;
    horizonRatio = null;
  }

  /// 每帧喂一次：`rowLuminance[y]` 是画面第 y 行的平均亮度（0..1，从上到下）。
  /// 返回本帧提示（和 [nudge] 一致）。
  HorizonNudge update(List<double> rowLuminance) {
    final double? ratio = estimateHorizon(rowLuminance);
    horizonRatio = ratio;
    final HorizonNudge next = _decide(ratio);
    if (next == _pending) {
      _votes += 1;
    } else {
      _pending = next;
      _votes = 1;
    }
    // 提示消失不需要攒票：地平线一落到三分线上，"往上/往下"就该立刻撤掉。
    if (next == HorizonNudge.none) {
      _shown = HorizonNudge.none;
      _votes = 0;
    } else if (_votes >= hold) {
      _shown = next;
    }
    return _shown;
  }

  HorizonNudge _decide(double? ratio) {
    if (ratio == null) return HorizonNudge.none;
    // 天空在上：地平线该落在上方三分（上 1/3）；天空占比不到一半时，
    // 地平线该落在下方三分。两条线都算"三分线"，取离得更近的那条。
    const double upperThird = 1 / 3;
    const double lowerThird = 2 / 3;
    final double toUpper = ratio - upperThird;
    final double toLower = ratio - lowerThird;
    final double best = toUpper.abs() <= toLower.abs() ? toUpper : toLower;
    if (best.abs() <= tolerance) return HorizonNudge.none;
    // 地平线在目标线下方 → 画面要往上抬（把地平线抬上去）。
    return best > 0 ? HorizonNudge.up : HorizonNudge.down;
  }

  /// 提示语。手机往上/往下一点，指的是转动手机。
  static String message(HorizonNudge nudge) => switch (nudge) {
        HorizonNudge.up => "手机往上一点，地平线正好压在下三分",
        HorizonNudge.down => "手机往下一点，地平线正好压在上三分",
        HorizonNudge.none => "",
      };

  /// 估计地平线高度：先平滑逐行亮度，再找相邻两行差最大的位置。差值太
  /// 小时返回 null（没有天空/地面的交界，比如整面墙）。
  static double? estimateHorizon(List<double> rowLuminance) {
    final int n = rowLuminance.length;
    if (n < 16) return null;
    final List<double> smooth = List<double>.filled(n, 0);
    const int radius = 2;
    for (int y = 0; y < n; y++) {
      double sum = 0;
      int count = 0;
      for (int k = y - radius; k <= y + radius; k++) {
        if (k < 0 || k >= n) continue;
        sum += rowLuminance[k];
        count += 1;
      }
      smooth[y] = sum / count;
    }
    int best = -1;
    double bestDelta = 0;
    // 两头各留 12% 不找：画面边缘的渐晕也会造出"交界"。
    final int from = (n * 0.12).round();
    final int to = n - from - 1;
    for (int y = from; y < to; y++) {
      final double delta = (smooth[y + 1] - smooth[y]).abs();
      if (delta > bestDelta) {
        bestDelta = delta;
        best = y;
      }
    }
    if (best < 0 || bestDelta < minTransition) return null;
    return (best + 0.5) / n;
  }
}
