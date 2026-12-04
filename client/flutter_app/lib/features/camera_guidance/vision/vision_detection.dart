import "package:flutter/painting.dart";

import "../pose_snapshot.dart";
import "../scene_guidance.dart";
import "../auto_composition.dart";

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
    this.scene = PhotoScene.unknown,
    this.label = "",
    this.confidence = 0,
  });

  final Rect? subjectRect;
  final double horizonRadians;
  final bool hasSubject;
  final PoseSnapshot? pose;
  final SceneSignals? sceneSignals;
  final PhotoScene scene;
  final String label;
  final double confidence;

  VisionDetection mirrored() => VisionDetection(
        subjectRect: subjectRect == null
            ? null
            : Rect.fromLTRB(1 - subjectRect!.right, subjectRect!.top,
                1 - subjectRect!.left, subjectRect!.bottom),
        hasSubject: hasSubject,
        horizonRadians: -horizonRadians,
        sceneSignals: sceneSignals,
        scene: scene,
        label: label,
        confidence: confidence,
        pose: pose == null
            ? null
            : PoseSnapshot(
                faceDirection: pose!.faceDirection,
                landmarks: pose!.landmarks.map(
                    (String key, PoseLandmark value) => MapEntry(
                        key,
                        PoseLandmark(
                            point: Offset(1 - value.point.dx, value.point.dy),
                            confidence: value.confidence))),
              ),
      );

  VisionDetection withRect(Rect? rect) => VisionDetection(
        subjectRect: rect,
        hasSubject: rect != null,
        pose: pose,
        horizonRadians: horizonRadians,
        sceneSignals: sceneSignals,
        scene: scene,
        label: label,
        confidence: confidence,
      );

  static const VisionDetection lost = VisionDetection(
    subjectRect: null,
    hasSubject: false,
  );
}
