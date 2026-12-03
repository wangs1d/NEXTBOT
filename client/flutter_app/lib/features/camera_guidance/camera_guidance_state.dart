import "package:flutter/painting.dart";

import "alignment_engine.dart";
import "pose_guidance.dart";
import "scene_guidance.dart";
import "vision/vision_detection.dart";

enum CameraGuidanceStatus {
  initializing,
  recognizing,
  moving,
  aligned,
  ready,
  captured,
  completed,
  permissionDenied,
  error,
}

class CameraGuidanceState {
  const CameraGuidanceState({
    required this.status,
    required this.stepIndex,
    required this.stepCount,
    required this.targetRect,
    this.detection,
    this.alignment,
    this.pose,
    this.scene,
    this.stabilityProgress = 0,
    this.errorMessage,
  });

  factory CameraGuidanceState.initial(CameraGuidanceStepData step) {
    return CameraGuidanceState(
      status: CameraGuidanceStatus.initializing,
      stepIndex: 0,
      stepCount: step.stepCount,
      targetRect: step.targetRect,
    );
  }

  final CameraGuidanceStatus status;
  final int stepIndex;
  final int stepCount;
  final Rect targetRect;
  final VisionDetection? detection;
  final AlignmentResult? alignment;
  final PoseGuidanceResult? pose;
  final SceneGuidanceResult? scene;
  final double stabilityProgress;
  final String? errorMessage;

  bool get canCapture => status == CameraGuidanceStatus.ready;

  CameraGuidanceState copyWith({
    CameraGuidanceStatus? status,
    int? stepIndex,
    int? stepCount,
    Rect? targetRect,
    VisionDetection? detection,
    AlignmentResult? alignment,
    PoseGuidanceResult? pose,
    SceneGuidanceResult? scene,
    double? stabilityProgress,
    String? errorMessage,
  }) {
    return CameraGuidanceState(
      status: status ?? this.status,
      stepIndex: stepIndex ?? this.stepIndex,
      stepCount: stepCount ?? this.stepCount,
      targetRect: targetRect ?? this.targetRect,
      detection: detection ?? this.detection,
      alignment: alignment ?? this.alignment,
      pose: pose ?? this.pose,
      scene: scene ?? this.scene,
      stabilityProgress: stabilityProgress ?? this.stabilityProgress,
      errorMessage: errorMessage ?? this.errorMessage,
    );
  }
}

/// Small value object used to keep the state independent from the plan type.
class CameraGuidanceStepData {
  const CameraGuidanceStepData({
    required this.targetRect,
    required this.stepCount,
  });

  final Rect targetRect;
  final int stepCount;
}
