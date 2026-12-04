import "package:flutter/painting.dart";

enum PoseTemplateId {
  none,
  naturalStanding,
  walking,
  sitting,
  handsOnHips,
}

enum FaceDirection { unknown, front, left, right, up, down }

class PoseLandmark {
  const PoseLandmark({required this.point, this.confidence = 1});

  final Offset point;
  final double confidence;
}

/// Normalized pose output. Keys match the joints the overlay draws, so the
/// native MediaPipe adapter can map its landmarks here without exposing SDK
/// classes to the rest of the feature.
class PoseSnapshot {
  const PoseSnapshot({
    required this.landmarks,
    this.faceDirection = FaceDirection.front,
  });

  final Map<String, PoseLandmark> landmarks;
  final FaceDirection faceDirection;

  PoseLandmark? operator [](String name) => landmarks[name];

  static PoseSnapshot demo(PoseTemplateId template) {
    final Map<String, PoseLandmark> points = <String, PoseLandmark>{
      "leftShoulder": const PoseLandmark(point: Offset(0.40, 0.34)),
      "rightShoulder": const PoseLandmark(point: Offset(0.60, 0.34)),
      "leftHip": const PoseLandmark(point: Offset(0.43, 0.58)),
      "rightHip": const PoseLandmark(point: Offset(0.57, 0.58)),
      "leftWrist": const PoseLandmark(point: Offset(0.37, 0.52)),
      "rightWrist": const PoseLandmark(point: Offset(0.63, 0.52)),
      "leftKnee": const PoseLandmark(point: Offset(0.44, 0.76)),
      "rightKnee": const PoseLandmark(point: Offset(0.56, 0.76)),
      "leftAnkle": const PoseLandmark(point: Offset(0.44, 0.93)),
      "rightAnkle": const PoseLandmark(point: Offset(0.56, 0.93)),
    };
    if (template == PoseTemplateId.walking) {
      points["leftAnkle"] = const PoseLandmark(point: Offset(0.35, 0.92));
      points["rightAnkle"] = const PoseLandmark(point: Offset(0.59, 0.93));
    }
    if (template == PoseTemplateId.sitting) {
      points["leftKnee"] = const PoseLandmark(point: Offset(0.34, 0.67));
      points["rightKnee"] = const PoseLandmark(point: Offset(0.66, 0.67));
    }
    if (template == PoseTemplateId.handsOnHips) {
      points["leftWrist"] = const PoseLandmark(point: Offset(0.43, 0.58));
      points["rightWrist"] = const PoseLandmark(point: Offset(0.57, 0.58));
    }
    return PoseSnapshot(landmarks: points);
  }
}
