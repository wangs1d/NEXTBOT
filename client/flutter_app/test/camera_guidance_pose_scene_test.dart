import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/camera_guidance/pose_guidance.dart";
import "package:nextbot/features/camera_guidance/scene_guidance.dart";

void main() {
  const PoseGuidanceEngine poseEngine = PoseGuidanceEngine();

  test("accepts a natural standing pose", () {
    final PoseGuidanceResult? result = poseEngine.evaluate(
      template: PoseTemplateId.naturalStanding,
      pose: PoseSnapshot.demo(PoseTemplateId.naturalStanding),
    );

    expect(result, isNotNull);
    expect(result!.isMatched, isTrue);
    expect(result.progress, 1);
  });

  test("asks the user to turn their face toward camera", () {
    const PoseSnapshot pose = PoseSnapshot(
      landmarks: <String, PoseLandmark>{},
      faceDirection: FaceDirection.left,
    );
    final PoseGuidanceResult? result = poseEngine.evaluate(
      template: PoseTemplateId.none,
      pose: pose,
      requireFaceForward: true,
    );

    expect(result!.isMatched, isFalse);
    expect(result.message, "让脸转向镜头");
  });

  test("detects a walking template from separated ankles", () {
    final PoseGuidanceResult? result = poseEngine.evaluate(
      template: PoseTemplateId.walking,
      pose: PoseSnapshot.demo(PoseTemplateId.walking),
    );

    expect(result!.isMatched, isTrue);
  });

  test("prioritizes occlusion before brightness in scene guidance", () {
    const SceneGuidanceEngine engine = SceneGuidanceEngine();
    final SceneGuidanceResult? result = engine.evaluate(
      const SceneSignals(brightness: 0.1, subjectOccluded: true),
    );

    expect(result!.message, "把人物前面的遮挡移开");
  });

  test("returns a simple light instruction for a dark scene", () {
    const SceneGuidanceEngine engine = SceneGuidanceEngine();
    final SceneGuidanceResult? result = engine.evaluate(
      const SceneSignals(brightness: 0.1),
    );

    expect(result!.message, "找一处亮一点的位置");
  });

  test("angle helper returns a right angle", () {
    final double angle = PoseGuidanceEngine.angle(
      const Offset(0, 1),
      Offset.zero,
      const Offset(1, 0),
    );

    expect(angle, closeTo(1.5708, 0.0001));
  });
}
