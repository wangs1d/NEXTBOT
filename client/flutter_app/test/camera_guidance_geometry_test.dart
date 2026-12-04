import "dart:math" as math;

import "package:flutter/painting.dart";
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/camera_guidance/camera_guidance_plan.dart";
import "package:nextbot/features/camera_guidance/horizon_sensor.dart";
import "package:nextbot/features/camera_guidance/pose_snapshot.dart";
import "package:nextbot/features/camera_guidance/vision/vision_detection.dart";

void main() {
  test("upright phones are level and flat phones have no observable horizon",
      () {
    expect(HorizonSensor.rollFromAcceleration(0, 9.8), closeTo(0, .00001));
    expect(HorizonSensor.rollFromAcceleration(.1, .1), isNull);
    expect(HorizonSensor.rollFromAcceleration(double.nan, 9.8), isNull);
    expect(HorizonSensor.rollFromAcceleration(9.8, 0, orientation: math.pi / 2),
        closeTo(0, .00001));
    expect(
        HorizonSensor.rollFromAcceleration(-9.8, 0,
            orientation: 3 * math.pi / 2),
        closeTo(0, .00001));
  });

  test("front preview mirrors rectangles and landmarks exactly once", () {
    const VisionDetection detection = VisionDetection(
        subjectRect: Rect.fromLTWH(.1, .2, .3, .5),
        pose: PoseSnapshot(landmarks: <String, PoseLandmark>{
          "leftShoulder": PoseLandmark(point: Offset(.2, .3), confidence: .7)
        }));
    final VisionDetection mirrored = detection.mirrored();
    expect(mirrored.subjectRect!.left, closeTo(.6, .00001));
    expect(mirrored.pose!["leftShoulder"]!.point, const Offset(.8, .3));
    expect(mirrored.pose!["leftShoulder"]!.confidence, .7);
    expect(mirrored.mirrored().subjectRect!.left, closeTo(.1, .00001));
  });

  test("invalid plan targets stay finite, non-empty and inside the frame", () {
    final CameraGuidanceStep step =
        CameraGuidanceStep.fromJson(<String, dynamic>{
      "overlay": <String, dynamic>{
        "normalizedRect": <String, dynamic>{
          "left": 2,
          "top": -1,
          "width": -2,
          "height": double.infinity
        }
      }
    });
    expect(step.targetRect.left, inInclusiveRange(0, 1));
    expect(step.targetRect.top, inInclusiveRange(0, 1));
    expect(step.targetRect.right, lessThanOrEqualTo(1));
    expect(step.targetRect.bottom, lessThanOrEqualTo(1));
    expect(step.targetRect.isEmpty, isFalse);
    expect(step.targetRect.isFinite, isTrue);
  });
}
