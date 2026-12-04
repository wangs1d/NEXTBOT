import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/camera_guidance/scene_guidance.dart";

void main() {
  const SceneGuidanceEngine engine = SceneGuidanceEngine();

  test("prioritizes occlusion before brightness for a person", () {
    final SceneGuidanceResult? result = engine.evaluate(
      const SceneSignals(brightness: 0.1, subjectOccluded: true),
    );

    expect(result!.message, "把人物前面的遮挡移开");
  });

  test("returns a simple light instruction for a dark scene", () {
    final SceneGuidanceResult? result = engine.evaluate(
      const SceneSignals(brightness: 0.1),
    );

    expect(result!.message, "找一处亮一点的位置");
  });

  test("skips person-only checks for objects and scenery", () {
    final SceneGuidanceResult? result = engine.evaluate(
      const SceneSignals(brightness: 0.95, backlit: true, subjectOccluded: true),
      subjectCentric: false,
    );

    expect(result, isNull);
  });

  test("still reports shaky hands for any subject", () {
    final SceneGuidanceResult? result = engine.evaluate(
      const SceneSignals(motionLevel: 0.9),
      subjectCentric: false,
    );

    expect(result, isNotNull);
  });
}
