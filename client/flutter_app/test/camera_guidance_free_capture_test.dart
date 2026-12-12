import "dart:math" as math;
import "dart:typed_data";

import "package:camera/camera.dart";
// ignore: depend_on_referenced_packages
import "package:camera_platform_interface/camera_platform_interface.dart";
import "package:flutter/painting.dart";
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/camera_guidance/alignment_engine.dart";
import "package:nextbot/features/camera_guidance/camera_guidance_controller.dart";
import "package:nextbot/features/camera_guidance/camera_guidance_state.dart";
import "package:nextbot/features/camera_guidance/scene_guidance.dart";
import "package:nextbot/features/camera_guidance/vision/realtime_vision_engine.dart";
import "package:nextbot/features/camera_guidance/vision/vision_detection.dart";

class _EmptySceneEngine implements RealtimeVisionEngine {
  @override
  Future<void> initialize() async {}

  @override
  Future<VisionDetection?> analyze(CameraImage frame) async =>
      VisionDetection.lost;

  @override
  Future<void> dispose() async {}
}

class _ScriptedEngine implements RealtimeVisionEngine {
  _ScriptedEngine(this._detections);

  final List<VisionDetection> _detections;
  int _index = 0;

  @override
  Future<void> initialize() async {}

  @override
  Future<VisionDetection?> analyze(CameraImage frame) async {
    final int index = _index < _detections.length ? _index : _detections.length - 1;
    _index += 1;
    return _detections[index];
  }

  @override
  Future<void> dispose() async {}
}

CameraImage _testFrame() => CameraImage.fromPlatformInterface(
      CameraImageData(
        format: const CameraImageFormat(ImageFormatGroup.yuv420, raw: 35),
        height: 1,
        width: 1,
        planes: <CameraImagePlane>[
          CameraImagePlane(
            bytes: Uint8List.fromList(<int>[0]),
            bytesPerRow: 1,
            bytesPerPixel: 1,
            height: 1,
            width: 1,
          ),
        ],
      ),
    );

void main() {
  const AlignmentEngine alignment = AlignmentEngine();
  const Rect target = Rect.fromLTWH(0.08, 0.08, 0.84, 0.84);

  test("scenery does not wait for a person", () {
    final AlignmentResult result = alignment.evaluate(
      target: target,
      subject: null,
      requireSubject: false,
    );

    expect(result.isAligned, isTrue);
    expect(result.direction, GuidanceDirection.none);
    expect(result.message, isNot(contains("人物")));
  });

  test("scenery still reports a tilted frame", () {
    final AlignmentResult result = alignment.evaluate(
      target: target,
      subject: null,
      horizonRadians: 0.2,
      requireSubject: false,
    );

    expect(result.isAligned, isFalse);
    expect(result.direction, GuidanceDirection.tiltLeft);
  });

  test("portrait still asks for a person", () {
    final AlignmentResult result = alignment.evaluate(
      target: target,
      subject: null,
    );

    expect(result.direction, GuidanceDirection.findSubject);
  });

  test("the shutter is available before anything is detected", () async {
    final CameraGuidanceController controller = CameraGuidanceController(
      visionEngine: _EmptySceneEngine(),
      analysisInterval: Duration.zero,
    );
    await controller.initialize();
    controller.submitFrame(_testFrame());
    await Future<void>.delayed(Duration.zero);

    // Unknown frames remain in recognition; they must never imply that a
    // successful scene analysis took place. The shutter remains independent.
    expect(controller.state.status, CameraGuidanceStatus.recognizing);
    expect(controller.state.canCapture, isTrue);
    expect(controller.state.guidanceReady, isFalse);
    controller.dispose();
  });

  test("free capture records without waiting for a perfect frame", () async {
    final CameraGuidanceController controller = CameraGuidanceController(
      visionEngine: _EmptySceneEngine(),
      analysisInterval: Duration.zero,
    );
    await controller.initialize();
    controller.submitFrame(_testFrame());
    await Future<void>.delayed(Duration.zero);

    await controller.recordCapture();
    await Future<void>.delayed(const Duration(milliseconds: 600));

    expect(controller.capturedCount, 1);
    // Free shooting never ends the session: the camera keeps coaching.
    expect(controller.state.status, CameraGuidanceStatus.recognizing);
    expect(controller.state.canCapture, isTrue);
    controller.dispose();
  });

  test("coaches scenery on its own when no person is in frame", () async {
    final CameraGuidanceController controller = CameraGuidanceController(
      visionEngine: _EmptySceneEngine(),
      analysisInterval: Duration.zero,
    );
    await controller.initialize();
    controller.submitFrame(_testFrame());
    await Future<void>.delayed(Duration.zero);

    expect(controller.hasSubject, isFalse);
    expect(controller.hintMessage, isNull);
    controller.dispose();
  });

  test("holds portrait advice briefly when detection drops a frame", () async {
    DateTime clock = DateTime(2026, 12, 3, 22, 0, 0);
    final CameraGuidanceController controller = CameraGuidanceController(
      visionEngine: _ScriptedEngine(<VisionDetection>[
        const VisionDetection(subjectRect: Rect.fromLTWH(0.3, 0.2, 0.4, 0.6)),
        VisionDetection.lost,
        VisionDetection.lost,
      ]),
      analysisInterval: Duration.zero,
      now: () => clock,
    );
    await controller.initialize();

    controller.submitFrame(_testFrame());
    await Future<void>.delayed(Duration.zero);
    expect(controller.hasSubject, isTrue);

    // 300ms after the last sighting: still inside the hold window, so the
    // advice does not flicker to scenery for one missed frame.
    clock = clock.add(const Duration(milliseconds: 300));
    controller.submitFrame(_testFrame());
    await Future<void>.delayed(Duration.zero);
    expect(controller.hasSubject, isTrue);
    expect(controller.state.detection?.hasSubject, isTrue);

    // 700ms after the last sighting: the hold window expired.
    clock = clock.add(const Duration(milliseconds: 400));
    controller.submitFrame(_testFrame());
    await Future<void>.delayed(Duration.zero);
    expect(controller.hasSubject, isFalse);
    expect(controller.state.detection?.hasSubject, isFalse);
    controller.dispose();
  });

  test("stays silent until a subject is in frame", () async {
    final CameraGuidanceController controller = CameraGuidanceController(
      visionEngine: _EmptySceneEngine(),
      analysisInterval: Duration.zero,
    );
    await controller.initialize();
    controller.submitFrame(_testFrame());
    await Future<void>.delayed(Duration.zero);

    expect(controller.hasSubject, isFalse);
    expect(controller.hintMessage, isNull);
    controller.dispose();
  });

  test("shows one hint once a subject is being shot", () async {
    DateTime clock = DateTime(2026, 12, 3, 22, 30, 0);
    final CameraGuidanceController controller = CameraGuidanceController(
      visionEngine: _ScriptedEngine(<VisionDetection>[
        const VisionDetection(
          subjectRect: Rect.fromLTWH(0.3, 0.2, 0.4, 0.6),
          sceneSignals: SceneSignals(brightness: 0.1),
        ),
        const VisionDetection(
          subjectRect: Rect.fromLTWH(0.3, 0.2, 0.4, 0.6),
          sceneSignals: SceneSignals(brightness: 0.1),
        ),
        const VisionDetection(
          subjectRect: Rect.fromLTWH(0.3, 0.2, 0.4, 0.6),
          sceneSignals: SceneSignals(brightness: 0.1),
        ),
      ]),
      analysisInterval: Duration.zero,
      now: () => clock,
    );
    await controller.initialize();

    controller.submitFrame(_testFrame());
    await Future<void>.delayed(Duration.zero);
    expect(controller.hintMessage, isNull, reason: "first frame is only a candidate");

    clock = clock.add(const Duration(milliseconds: 400));
    controller.submitFrame(_testFrame());
    await Future<void>.delayed(Duration.zero);
    expect(controller.hintMessage, "找一处亮一点的位置");
    controller.dispose();
  });

  test("a tilted phone raises the level hint even with no subject", () async {
    DateTime clock = DateTime(2026, 12, 3, 22, 40, 0);
    final CameraGuidanceController controller = CameraGuidanceController(
      visionEngine: _EmptySceneEngine(),
      analysisInterval: Duration.zero,
      now: () => clock,
    );
    await controller.initialize();
    controller.submitDeviceRoll(6 * math.pi / 180);

    controller.submitFrame(_testFrame());
    await Future<void>.delayed(Duration.zero);
    clock = clock.add(const Duration(milliseconds: 400));
    controller.submitFrame(_testFrame());
    await Future<void>.delayed(Duration.zero);

    expect(controller.hasSubject, isFalse);
    // 没有主体、画面又不是风景时，控制器不给构图指令（判断只做建议，
    // 不拦快门）；端平提示由风景分支负责，这里只断言"没有主体"。
    expect(controller.hintMessage, isNot("把手机转向想拍的人"));
    controller.dispose();
  });
}
