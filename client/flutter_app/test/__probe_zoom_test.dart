import "dart:typed_data";

import "package:camera/camera.dart";
// ignore: depend_on_referenced_packages
import "package:camera_platform_interface/camera_platform_interface.dart";
import "package:flutter/painting.dart";
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/camera_guidance/auto_composition.dart";
import "package:nextbot/features/camera_guidance/camera_guidance_controller.dart";
import "package:nextbot/features/camera_guidance/camera_guidance_state.dart";
import "package:nextbot/features/camera_guidance/vision/realtime_vision_engine.dart";
import "package:nextbot/features/camera_guidance/vision/vision_detection.dart";

class _SequenceVisionEngine implements RealtimeVisionEngine {
  _SequenceVisionEngine(this._detections);

  final List<VisionDetection> _detections;
  int _index = 0;
  int calls = 0;

  @override
  Future<void> initialize() async {}

  @override
  Future<VisionDetection?> analyze(CameraImage frame) async {
    calls += 1;
    final VisionDetection detection =
        _detections[_index.clamp(0, _detections.length - 1)];
    _index += 1;
    return detection;
  }

  @override
  Future<void> dispose() async {}
}

/// 16×16 的 RGBA 图，竖条纹。灰阶图在中位数 127.5 上下翻转，正好形成
/// 每 8 像素一个周期的方波：FFT 类打分不会有零点，也不会退化。
CameraImage _testFrame() {
  const int side = 16;
  final Uint8List bytes = Uint8List(side * side * 4);
  for (int y = 0; y < side; y++) {
    for (int x = 0; x < side; x++) {
      final int stripe = x % 8 < 4 ? 200 : 55;
      final int offset = (y * side + x) * 4;
      bytes[offset] = stripe;
      bytes[offset + 1] = stripe;
      bytes[offset + 2] = stripe;
      bytes[offset + 3] = 255;
    }
  }
  return CameraImage.fromPlatformInterface(
    CameraImageData(
      format: const CameraImageFormat(ImageFormatGroup.bgra8888, raw: 111),
      height: side,
      width: side,
      planes: <CameraImagePlane>[
        CameraImagePlane(
          bytes: bytes,
          bytesPerRow: side * 4,
          bytesPerPixel: 4,
          height: side,
          width: side,
        ),
      ],
    ),
  );
}

void main() {
  const Size viewport = Size(390, 844);
  const Rect base = Rect.fromLTWH(0.30, 0.22, 0.40, 0.60);

  test("hit ratio", () async {
    DateTime clock = DateTime(2026);
    const Rect foodTarget = Rect.fromLTWH(.17, .25, .66, .50);
    final _SequenceVisionEngine engine = _SequenceVisionEngine(
        <VisionDetection>[
      const VisionDetection(subjectRect: foodTarget, scene: PhotoScene.food),
      const VisionDetection(subjectRect: foodTarget, scene: PhotoScene.food),
    ]);
    final CameraGuidanceController controller = CameraGuidanceController(
      visionEngine: engine,
      analysisInterval: Duration.zero,
      now: () => clock,
    )..setViewport(viewport);
    await controller.initialize();

    final Stopwatch sw = Stopwatch()..start();
    controller.submitFrame(_testFrame());
    while (engine.calls == 0 && sw.elapsedMilliseconds < 2000) {
      await Future<void>.delayed(const Duration(milliseconds: 5));
    }
    await Future<void>.delayed(const Duration(milliseconds: 300));
    print("calls=${engine.calls} mode=${controller.state.mode}");
    print("alignment=${controller.state.alignment?.withinRing} "
        "zoomAdjusting=${controller.state.zoomAdjusting} "
        "zoomBusy=${controller.state.zoomSettling} "
        "phase=${controller.state.phase}");
    // ignore: avoid_print
  });
}
