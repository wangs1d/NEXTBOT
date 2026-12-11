import "dart:math" as math;

class SceneSignals {
  const SceneSignals({
    this.brightness = 0.5,
    this.backlit = false,
    this.motionLevel = 0,
    this.subjectOccluded = false,
    this.contrast = 0.2,
    this.saturation = 0.3,
    this.warmth = 0,
    this.skyRatio = 0,
    this.faceBrightness,
    this.surroundBrightness,
  });

  final double brightness;

  /// 逆光：脸部区域明显比画面四周暗。由帧像素（脸的亮度 vs 四周亮度）
  /// 和肩髋关键点一起判定，见 `MediaPipeVisionEngine`。
  final bool backlit;

  /// 手机抖动 0..1，直接来自陀螺仪。
  final double motionLevel;

  /// 遮挡：人的肩或髋在上一帧还看得见、这一帧突然看不见。
  final bool subjectOccluded;

  /// 脸部区域的平均亮度，0..1。为 null 表示这一帧没测到（比如画面全平）。
  final double? faceBrightness;

  /// 画面四周一圈的平均亮度，0..1。
  final double? surroundBrightness;

  /// Frame statistics used by the live film preview. They come from the same
  /// 384px frame the vision pipeline already converts, so the preview matrix
  /// costs nothing extra.
  final double contrast;
  final double saturation;
  final double warmth;

  /// 画面上部（前 45%）像天空/亮背景的比例，0..1。风景的目标地平线
  /// 据此决定放在上方还是下方三分之一。
  final double skyRatio;
}

/// How much a lighting problem costs the shot.
///
/// [ruinsShot] is the only thing on screen allowed to be red: it marks a
/// problem that will wreck the photo no matter how well it is framed.
enum SceneSeverity { advice, ruinsShot }

class SceneGuidanceResult {
  const SceneGuidanceResult({
    required this.message,
    required this.progress,
    this.severity = SceneSeverity.advice,
    this.action,
  });

  final String message;
  final double progress;
  final SceneSeverity severity;

  /// The concrete thing to do about it, shown as the small caption line.
  final String? action;
}

class SceneGuidanceEngine {
  const SceneGuidanceEngine({
    this.darkThreshold = 0.22,
    this.brightThreshold = 0.88,
    this.motionThreshold = 0.72,
    this.backlitRatio = 1.6,
    this.backlitMinSurround = 0.45,
  });

  final double darkThreshold;
  final double brightThreshold;
  final double motionThreshold;

  /// 脸比四周暗多少倍才算逆光。1.6 是"背景明显比脸亮"的下限：室内侧光
  /// 和阴天通常在 1.2 上下，靠窗背光常见 2 倍以上。误报一次要用户白走一趟，
  /// 所以宁严勿宽。
  final double backlitRatio;

  /// 四周本身就暗（夜景、黄昏）时不算逆光：那是环境，不是光位。
  final double backlitMinSurround;

  /// 从帧像素（或测试数据）推一个"逆光"判定：脸相对四周暗、而四周本身
  /// 不暗。拿不到脸或四周的亮度就返回 false。
  bool isBacklit({
    double? faceBrightness,
    double? surroundBrightness,
  }) {
    if (faceBrightness == null || surroundBrightness == null) return false;
    if (surroundBrightness < backlitMinSurround) return false;
    final double ratio = surroundBrightness / math.max(faceBrightness, 0.02);
    return ratio >= backlitRatio;
  }

  /// [subjectCentric] selects the checks that only make sense for a person:
  /// a backlit face or a blocked subject. Scenery keeps the exposure and
  /// shake checks, which apply to any frame, and skips the rest so a bright
  /// landscape or a wall in the frame is not reported as a mistake.
  SceneGuidanceResult? evaluate(
    SceneSignals? signals, {
    bool subjectCentric = true,
  }) {
    if (signals == null) return null;
    if (subjectCentric && signals.subjectOccluded) {
      return const SceneGuidanceResult(
        message: "把人物前面的遮挡移开",
        progress: 0.2,
        action: "换个角度，别让人挡住她",
      );
    }
    if (signals.brightness < darkThreshold) {
      return const SceneGuidanceResult(
        message: "找一处亮一点的位置",
        progress: 0.35,
        severity: SceneSeverity.ruinsShot,
        action: "太暗了，脸会糊成一片",
      );
    }
    if (subjectCentric && signals.brightness > brightThreshold) {
      return const SceneGuidanceResult(
        message: "避开直射强光",
        progress: 0.40,
        action: "让她站到阴影里，或换个方向",
      );
    }
    if (subjectCentric && signals.backlit) {
      return const SceneGuidanceResult(
        message: "让光线从人物前面照过来",
        progress: 0.45,
        severity: SceneSeverity.ruinsShot,
        action: "她逆光了，脸是黑的：换个位置，或压低曝光",
      );
    }
    if (signals.motionLevel > motionThreshold) {
      return const SceneGuidanceResult(
        message: "先稳住手机",
        progress: 0.5,
        severity: SceneSeverity.ruinsShot,
        action: "手在抖，屏住呼吸",
      );
    }
    return null;
  }
}
