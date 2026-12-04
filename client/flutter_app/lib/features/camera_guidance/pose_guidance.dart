import "dart:math" as math;

import "package:flutter/painting.dart";

import "pose_snapshot.dart";

export "pose_snapshot.dart";

class PoseGuidanceResult {
  const PoseGuidanceResult({
    required this.isMatched,
    required this.message,
    required this.progress,
  });

  final bool isMatched;
  final String message;
  final double progress;
}

class PoseGuidanceEngine {
  const PoseGuidanceEngine();

  PoseGuidanceResult? evaluate({
    required PoseTemplateId template,
    required PoseSnapshot? pose,
    bool requireFaceForward = false,
  }) {
    if (template == PoseTemplateId.none && !requireFaceForward) return null;
    if (pose == null) {
      return const PoseGuidanceResult(
        isMatched: false,
        message: "让人物完整入镜",
        progress: 0,
      );
    }
    if (requireFaceForward && pose.faceDirection != FaceDirection.front) {
      return const PoseGuidanceResult(
        isMatched: false,
        message: "让脸转向镜头",
        progress: 0.35,
      );
    }

    final bool matched = switch (template) {
      PoseTemplateId.none => true,
      PoseTemplateId.naturalStanding => _naturalStanding(pose),
      PoseTemplateId.walking => _walking(pose),
      PoseTemplateId.sitting => _sitting(pose),
      PoseTemplateId.handsOnHips => _handsOnHips(pose),
    };
    return PoseGuidanceResult(
      isMatched: matched,
      message: matched ? "动作合适，保持住" : _message(template),
      progress: matched ? 1 : 0.55,
    );
  }

  bool _naturalStanding(PoseSnapshot pose) {
    final PoseLandmark? leftShoulder = pose["leftShoulder"];
    final PoseLandmark? rightShoulder = pose["rightShoulder"];
    final PoseLandmark? leftHip = pose["leftHip"];
    final PoseLandmark? rightHip = pose["rightHip"];
    if (leftShoulder == null ||
        rightShoulder == null ||
        leftHip == null ||
        rightHip == null) {
      return false;
    }
    final double shoulderTilt =
        (rightShoulder.point.dy - leftShoulder.point.dy).abs();
    final double hipTilt = (rightHip.point.dy - leftHip.point.dy).abs();
    return shoulderTilt < 0.08 && hipTilt < 0.10;
  }

  bool _walking(PoseSnapshot pose) {
    final PoseLandmark? left = pose["leftAnkle"];
    final PoseLandmark? right = pose["rightAnkle"];
    if (left == null || right == null) return false;
    return (left.point.dx - right.point.dx).abs() > 0.12;
  }

  bool _sitting(PoseSnapshot pose) {
    final PoseLandmark? leftHip = pose["leftHip"];
    final PoseLandmark? rightHip = pose["rightHip"];
    final PoseLandmark? leftKnee = pose["leftKnee"];
    final PoseLandmark? rightKnee = pose["rightKnee"];
    if (leftHip == null ||
        rightHip == null ||
        leftKnee == null ||
        rightKnee == null) {
      return false;
    }
    return leftKnee.point.dy - leftHip.point.dy > 0.04 &&
        rightKnee.point.dy - rightHip.point.dy > 0.04;
  }

  bool _handsOnHips(PoseSnapshot pose) {
    final PoseLandmark? leftWrist = pose["leftWrist"];
    final PoseLandmark? rightWrist = pose["rightWrist"];
    final PoseLandmark? leftHip = pose["leftHip"];
    final PoseLandmark? rightHip = pose["rightHip"];
    if (leftWrist == null ||
        rightWrist == null ||
        leftHip == null ||
        rightHip == null) {
      return false;
    }
    return _near(leftWrist.point, leftHip.point) &&
        _near(rightWrist.point, rightHip.point);
  }

  bool _near(Offset a, Offset b) => (a - b).distance < 0.12;

  String _message(PoseTemplateId template) {
    return switch (template) {
      PoseTemplateId.naturalStanding => "放松肩膀，自然站好",
      PoseTemplateId.walking => "迈开一步，动作自然一点",
      PoseTemplateId.sitting => "坐直一点，膝盖放松",
      PoseTemplateId.handsOnHips => "双手放在腰间",
      PoseTemplateId.none => "保持自然",
    };
  }

  static double angle(Offset a, Offset center, Offset b) {
    final Offset first = a - center;
    final Offset second = b - center;
    final double denominator = first.distance * second.distance;
    if (denominator == 0) return 0;
    final double cosine = (first.dx * second.dx + first.dy * second.dy) /
        denominator.clamp(0.0001, double.infinity);
    return math.acos(cosine.clamp(-1.0, 1.0));
  }
}
