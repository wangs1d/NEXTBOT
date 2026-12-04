import "package:flutter_test/flutter_test.dart";
import "package:flutter/painting.dart";
import "package:nextbot/features/camera_guidance/alignment_engine.dart";

void main() {
  const AlignmentEngine engine = AlignmentEngine();
  const Rect target = Rect.fromLTWH(0.30, 0.20, 0.40, 0.60);

  test("gives one horizontal action when the subject is left", () {
    final AlignmentResult result = engine.evaluate(
      target: target,
      subject: const Rect.fromLTWH(0.08, 0.20, 0.40, 0.60),
    );

    expect(result.isAligned, isFalse);
    // Moving the camera left brings a subject on the left toward the target.
    expect(result.direction, GuidanceDirection.left);
    expect(result.message, "镜头向左转一点");
  });

  test("asks the user to change distance when the subject is too small", () {
    final AlignmentResult result = engine.evaluate(
      target: target,
      subject: const Rect.fromLTWH(0.42, 0.35, 0.12, 0.24),
    );

    expect(result.direction, GuidanceDirection.closer);
  });

  test("reports aligned only when position, size and horizon fit", () {
    final AlignmentResult result = engine.evaluate(
      target: target,
      subject: const Rect.fromLTWH(0.31, 0.21, 0.39, 0.58),
      horizonRadians: 0.01,
    );

    expect(result.isAligned, isTrue);
    expect(result.direction, GuidanceDirection.none);
    expect(result.progress, 1);
  });

  test("asks for a subject when detection is lost", () {
    final AlignmentResult result = engine.evaluate(
      target: target,
      subject: null,
    );

    expect(result.direction, GuidanceDirection.findSubject);
    expect(result.message, "把人物放进画面");
  });
}
