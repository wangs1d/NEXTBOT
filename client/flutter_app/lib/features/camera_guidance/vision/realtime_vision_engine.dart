import "package:camera/camera.dart";

import "vision_detection.dart";

/// The only contract the camera feature needs from a real-time model.
///
/// A MediaPipe, TFLite or platform-native implementation can be added behind
/// this interface. The camera page never imports a model SDK directly.
abstract interface class RealtimeVisionEngine {
  Future<void> initialize();

  Future<VisionDetection?> analyze(CameraImage frame);

  Future<void> dispose();
}
