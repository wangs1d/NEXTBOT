import "dart:math" as math;

import "package:flutter/painting.dart";
import "package:mediapipe_vision/mediapipe_vision.dart" show NormalizedLandmark;

import "../pose_snapshot.dart";
import "../scene_guidance.dart";
import "../auto_composition.dart";
import "vision_detection.dart";

/// Converts MediaPipe's 33 normalized pose landmarks into the small,
/// SDK-free [VisionDetection] the guidance layer understands.
///
/// Kept separate from the model adapter so bbox/pose mapping can be unit
/// tested without loading native libraries or a camera.
abstract final class MediaPipeLandmarkMapper {
  static const Map<int, String> jointIndices = <int, String>{
    11: "leftShoulder",
    12: "rightShoulder",
    23: "leftHip",
    24: "rightHip",
    15: "leftWrist",
    16: "rightWrist",
    25: "leftKnee",
    26: "rightKnee",
    27: "leftAnkle",
    28: "rightAnkle",
  };

  static VisionDetection toDetection(
    List<NormalizedLandmark> landmarks, {
    required double brightness,
  }) {
    if (landmarks.isEmpty) return VisionDetection.lost;

    final Map<String, PoseLandmark> pose = <String, PoseLandmark>{};
    for (final MapEntry<int, String> entry in jointIndices.entries) {
      if (entry.key >= landmarks.length) continue;
      final NormalizedLandmark landmark = landmarks[entry.key];
      final double? visibility = landmark.visibility;
      if (visibility != null && visibility < 0.35) continue;
      if (!landmark.x.isFinite || !landmark.y.isFinite) continue;
      pose[entry.value] = PoseLandmark(
        point: Offset(
          landmark.x.clamp(0.0, 1.0).toDouble(),
          landmark.y.clamp(0.0, 1.0).toDouble(),
        ),
        confidence: visibility ?? 1,
      );
    }

    final Rect? subject = subjectRect(landmarks);
    return VisionDetection(
      subjectRect: subject,
      hasSubject: subject != null,
      pose: pose.isEmpty
          ? null
          : PoseSnapshot(
              landmarks: pose,
              faceDirection: faceDirection(landmarks),
            ),
      sceneSignals: SceneSignals(brightness: brightness),
      scene: PhotoScene.portrait,
      label: "person",
      confidence: 0.8,
    );
  }

  /// Derives a person box from the visible landmarks. Pose Landmarker does
  /// not emit a box; a padded landmark hull is stable enough for framing.
  static Rect? subjectRect(List<NormalizedLandmark> landmarks) {
    double minX = 1;
    double maxX = 0;
    double minY = 1;
    double maxY = 0;
    int count = 0;
    for (final NormalizedLandmark landmark in landmarks) {
      final double? visibility = landmark.visibility;
      if (visibility != null && visibility < 0.35) continue;
      if (!landmark.x.isFinite || !landmark.y.isFinite) continue;
      if (landmark.x < -0.05 || landmark.x > 1.05) continue;
      if (landmark.y < -0.05 || landmark.y > 1.05) continue;
      minX = math.min(minX, landmark.x);
      maxX = math.max(maxX, landmark.x);
      minY = math.min(minY, landmark.y);
      maxY = math.max(maxY, landmark.y);
      count += 1;
    }
    if (count < 4) return null;
    final double width = maxX - minX;
    final double height = maxY - minY;
    if (width < 0.04 || height < 0.08) return null;
    final double padX = width * 0.10 + 0.02;
    final double padY = height * 0.05 + 0.02;
    return Rect.fromLTRB(
      (minX - padX).clamp(0.0, 1.0).toDouble(),
      (minY - padY).clamp(0.0, 1.0).toDouble(),
      (maxX + padX).clamp(0.0, 1.0).toDouble(),
      (maxY + padY).clamp(0.0, 1.0).toDouble(),
    );
  }

  /// Coarse head orientation from the nose and ear landmarks. It only drives
  /// "让脸转向镜头", so a simple horizontal/vertical offset is enough.
  static FaceDirection faceDirection(List<NormalizedLandmark> landmarks) {
    if (landmarks.length <= 8) return FaceDirection.unknown;
    final NormalizedLandmark nose = landmarks[0];
    final NormalizedLandmark leftEar = landmarks[7];
    final NormalizedLandmark rightEar = landmarks[8];
    if ((leftEar.visibility ?? 1) < 0.3 || (rightEar.visibility ?? 1) < 0.3) {
      return FaceDirection.unknown;
    }
    final double span = (rightEar.x - leftEar.x).abs();
    if (span < 0.02) return FaceDirection.unknown;
    final double midX = (leftEar.x + rightEar.x) / 2;
    final double horizontal = (nose.x - midX) / span;
    if (horizontal > 0.22) return FaceDirection.left;
    if (horizontal < -0.22) return FaceDirection.right;
    final double midY = (leftEar.y + rightEar.y) / 2;
    final double vertical = (nose.y - midY) / span;
    if (vertical < -0.30) return FaceDirection.up;
    if (vertical > 0.30) return FaceDirection.down;
    return FaceDirection.front;
  }
}
