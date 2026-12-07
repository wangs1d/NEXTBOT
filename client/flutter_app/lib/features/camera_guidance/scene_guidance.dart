class SceneSignals {
  const SceneSignals({
    this.brightness = 0.5,
    this.backlit = false,
    this.motionLevel = 0,
    this.subjectOccluded = false,
    this.contrast = 0.2,
    this.saturation = 0.3,
    this.warmth = 0,
  });

  final double brightness;
  final bool backlit;
  final double motionLevel;
  final bool subjectOccluded;

  /// Frame statistics used by the live film preview. They come from the same
  /// 384px frame the vision pipeline already converts, so the preview matrix
  /// costs nothing extra.
  final double contrast;
  final double saturation;
  final double warmth;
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
  });

  final double darkThreshold;
  final double brightThreshold;
  final double motionThreshold;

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
