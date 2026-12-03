import "package:camera/camera.dart";
import "package:flutter/painting.dart";

import "../pose_guidance.dart";
import "../scene_guidance.dart";
import "realtime_vision_engine.dart";
import "vision_detection.dart";

/// Temporary local adapter used while the model package is being selected.
///
/// It returns a centered person-shaped box so that the complete camera flow,
/// alignment state machine and reference overlay can be exercised on a real
/// phone. Replacing this class with the selected on-device detector does not
/// change the UI or controller APIs.
class MockVisionEngine implements RealtimeVisionEngine {
  @override
  Future<void> initialize() async {}

  @override
  Future<VisionDetection?> analyze(CameraImage frame) async {
    return const VisionDetection(
      subjectRect: Rect.fromLTWH(0.29, 0.20, 0.42, 0.58),
      pose: PoseSnapshot(
        landmarks: <String, PoseLandmark>{
          "leftShoulder": PoseLandmark(point: Offset(0.40, 0.34)),
          "rightShoulder": PoseLandmark(point: Offset(0.60, 0.34)),
          "leftHip": PoseLandmark(point: Offset(0.43, 0.58)),
          "rightHip": PoseLandmark(point: Offset(0.57, 0.58)),
          "leftWrist": PoseLandmark(point: Offset(0.37, 0.52)),
          "rightWrist": PoseLandmark(point: Offset(0.63, 0.52)),
          "leftKnee": PoseLandmark(point: Offset(0.44, 0.76)),
          "rightKnee": PoseLandmark(point: Offset(0.56, 0.76)),
          "leftAnkle": PoseLandmark(point: Offset(0.44, 0.93)),
          "rightAnkle": PoseLandmark(point: Offset(0.56, 0.93)),
        },
      ),
      sceneSignals: SceneSignals(),
    );
  }

  @override
  Future<void> dispose() async {}
}
