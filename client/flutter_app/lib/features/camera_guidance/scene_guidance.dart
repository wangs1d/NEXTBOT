class SceneSignals {
  const SceneSignals({
    this.brightness = 0.5,
    this.backlit = false,
    this.motionLevel = 0,
    this.subjectOccluded = false,
  });

  final double brightness;
  final bool backlit;
  final double motionLevel;
  final bool subjectOccluded;
}

class SceneGuidanceResult {
  const SceneGuidanceResult({required this.message, required this.progress});

  final String message;
  final double progress;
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

  SceneGuidanceResult? evaluate(SceneSignals? signals) {
    if (signals == null) return null;
    if (signals.subjectOccluded) {
      return const SceneGuidanceResult(
        message: "把人物前面的遮挡移开",
        progress: 0.2,
      );
    }
    if (signals.brightness < darkThreshold) {
      return const SceneGuidanceResult(
        message: "找一处亮一点的位置",
        progress: 0.35,
      );
    }
    if (signals.brightness > brightThreshold) {
      return const SceneGuidanceResult(
        message: "避开直射强光",
        progress: 0.40,
      );
    }
    if (signals.backlit) {
      return const SceneGuidanceResult(
        message: "让光线从人物前面照过来",
        progress: 0.45,
      );
    }
    if (signals.motionLevel > motionThreshold) {
      return const SceneGuidanceResult(
        message: "先稳住手机",
        progress: 0.5,
      );
    }
    return null;
  }
}
