import "package:flutter/services.dart";

int orientationDegrees(DeviceOrientation orientation) => switch (orientation) {
      DeviceOrientation.portraitUp => 0,
      DeviceOrientation.landscapeLeft => 90,
      DeviceOrientation.portraitDown => 180,
      DeviceOrientation.landscapeRight => 270,
    };

/// AVFoundation rotates and mirrors the video output itself. CameraX supplies
/// sensor-oriented bytes; apply display compensation before model inference.
int cameraFrameRotation(
    {required bool ios,
    required bool front,
    required int sensorOrientation,
    required DeviceOrientation orientation}) {
  if (ios) return 0;
  final int compensation = orientationDegrees(orientation);
  return (sensorOrientation + (front ? compensation : -compensation) + 360) %
      360;
}
