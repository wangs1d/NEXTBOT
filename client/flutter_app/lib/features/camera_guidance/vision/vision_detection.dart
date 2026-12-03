import "package:flutter/painting.dart";

import "../pose_guidance.dart";
import "../scene_guidance.dart";

/// A normalized detection produced by the on-device vision adapter.
///
/// Coordinates use the same orientation as the camera preview and are in the
/// range 0..1. Keeping this type independent from a model SDK means the
/// overlay and alignment logic can be tested without a device or a model.
class VisionDetection {
  const VisionDetection({
    required this.subjectRect,
    this.horizonRadians = 0,
    this.hasSubject = true,
    this.pose,
    this.sceneSignals,
  });

  final Rect? subjectRect;
  final double horizonRadians;
  final bool hasSubject;
  final PoseSnapshot? pose;
  final SceneSignals? sceneSignals;

  static const VisionDetection lost = VisionDetection(
    subjectRect: null,
    hasSubject: false,
  );
}
