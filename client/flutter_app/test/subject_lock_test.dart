import "dart:typed_data";

import "package:camera/camera.dart";
// ignore: depend_on_referenced_packages
import "package:camera_platform_interface/camera_platform_interface.dart";
import "package:flutter/painting.dart";
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/camera_guidance/auto_composition.dart";
import "package:nextbot/features/camera_guidance/camera_guidance_controller.dart";
import "package:nextbot/features/camera_guidance/subject_lock.dart";
import "package:nextbot/features/camera_guidance/vision/realtime_vision_engine.dart";
import "package:nextbot/features/camera_guidance/vision/vision_detection.dart";

class _SequenceVisionEngine implements RealtimeVisionEngine {
  _SequenceVisionEngine(this._detections);

  final List<VisionDetection> _detections;
  int _index = 0;

  @override
  Future<void> initialize() async {}

  @override
  Future<VisionDetection?> analyze(CameraImage frame) async {
    final VisionDetection detection =
        _detections[_index.clamp(0, _detections.length - 1)];
    _index += 1;
    return detection;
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
  const Rect subjectA = Rect.fromLTWH(0.30, 0.30, 0.30, 0.40);
  const Rect subjectB = Rect.fromLTWH(0.02, 0.02, 0.12, 0.12);

  test("IoU 追踪：同一主体更新框，丢失 800ms 保留、2s 后解除", () {
    final SubjectLock lock = SubjectLock();
    final DateTime now = DateTime(2026);
    lock.lock(subjectA);

    // A moved box with a healthy overlap becomes the tracked box.
    final Rect moved = subjectA.translate(0.02, 0.01);
    expect(lock.track(<Rect>[moved], now), moved);
    expect(lock.isLocked, isTrue);

    // No candidate: box is held...
    expect(lock.track(const <Rect>[], now.add(const Duration(milliseconds: 800))),
        isNotNull);
    // ...and released after two seconds.
    expect(lock.track(const <Rect>[], now.add(const Duration(seconds: 3))), isNull);
    expect(lock.isLocked, isFalse);
  });

  test("远离的候选不会抢走锁定主体", () {
    final SubjectLock lock = SubjectLock();
    final DateTime now = DateTime(2026);
    lock.lock(subjectA);
    expect(lock.track(<Rect>[subjectB], now), subjectA);
    expect(lock.track(<Rect>[subjectB], now.add(const Duration(seconds: 3))),
        isNull);
  });

  test("点选主体后 3 秒内不换人；点空白不锁定", () async {
    DateTime clock = DateTime(2026);
    final CameraGuidanceController controller = CameraGuidanceController(
      visionEngine: _SequenceVisionEngine(<VisionDetection>[
        const VisionDetection(subjectRect: subjectA, scene: PhotoScene.portrait),
        const VisionDetection(subjectRect: subjectB, scene: PhotoScene.portrait),
        const VisionDetection(subjectRect: subjectB, scene: PhotoScene.portrait),
      ]),
      analysisInterval: Duration.zero,
      now: () => clock,
    )..setViewport(const Size(390, 844));
    await controller.initialize();

    Future<void> frameAt(int ms) async {
      clock = DateTime(2026).add(Duration(milliseconds: ms));
      controller.submitFrame(_testFrame());
      await Future<void>.delayed(Duration.zero);
    }

    await frameAt(0);
    // Empty space first: no lock, the page keeps the focus gesture.
    expect(
        controller.lockSubjectAt(const Offset(10, 10), const Size(390, 844)),
        isFalse);
    expect(controller.isSubjectLocked, isFalse);

    final Offset center = Offset(
        subjectA.center.dx * 390, subjectA.center.dy * 844);
    expect(controller.lockSubjectAt(center, const Size(390, 844)), isTrue);
    expect(controller.isSubjectLocked, isTrue);

    // The detector now sees a different subject, but the locked one is kept.
    await frameAt(200);
    expect(controller.state.detection!.subjectRect,
        rectMoreOrLessEquals(subjectA, epsilon: 1e-6));
    expect(controller.isSubjectLocked, isTrue);
    await frameAt(2000);
    expect(controller.state.detection!.subjectRect,
        rectMoreOrLessEquals(subjectA, epsilon: 1e-6));
    controller.dispose();
  });

  test("再次点选同一主体解锁", () async {
    DateTime clock = DateTime(2026);
    final CameraGuidanceController controller = CameraGuidanceController(
      visionEngine: _SequenceVisionEngine(<VisionDetection>[
        const VisionDetection(subjectRect: subjectA, scene: PhotoScene.portrait),
      ]),
      analysisInterval: Duration.zero,
      now: () => clock,
    )..setViewport(const Size(390, 844));
    await controller.initialize();
    controller.submitFrame(_testFrame());
    await Future<void>.delayed(Duration.zero);

    final Offset center = Offset(
        subjectA.center.dx * 390, subjectA.center.dy * 844);
    expect(controller.lockSubjectAt(center, const Size(390, 844)), isTrue);
    expect(controller.isSubjectLocked, isTrue);
    expect(controller.lockSubjectAt(center, const Size(390, 844)), isTrue);
    expect(controller.isSubjectLocked, isFalse);
    controller.dispose();
  });
}
