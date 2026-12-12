import "dart:async";
import "dart:typed_data";

import "package:camera/camera.dart";
// ignore: depend_on_referenced_packages
import "package:camera_platform_interface/camera_platform_interface.dart";
import "package:flutter/painting.dart";
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/camera_guidance/auto_composition.dart";
import "package:nextbot/features/camera_guidance/camera_guidance_controller.dart";
import "package:nextbot/features/camera_guidance/guide_geometry.dart";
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
  const Size viewport = Size(390, 844);
  const Rect base = Rect.fromLTWH(0.30, 0.22, 0.40, 0.60);

  test("静止 30 帧，环心位移为 0", () async {
    DateTime clock = DateTime(2026);
    // ±2px of hand/model jitter on a 390x844 surface.
    final List<VisionDetection> frames = List<VisionDetection>.generate(
      30,
      (int i) {
        final double dx = (i.isEven ? 1 : -1) * 2 / viewport.width;
        final double dy = (i.isEven ? 1 : -1) * 2 / viewport.height;
        return VisionDetection(
          subjectRect: base.shift(Offset(dx, dy)),
          scene: PhotoScene.portrait,
        );
      },
    );
    final CameraGuidanceController controller = CameraGuidanceController(
      visionEngine: _SequenceVisionEngine(frames),
      analysisInterval: Duration.zero,
      now: () => clock,
    )..setViewport(viewport);
    await controller.initialize();

    final List<Offset?> points = <Offset?>[];
    GuideAnchor? firstAnchor;
    for (int i = 0; i < 30; i++) {
      clock = DateTime(2026).add(Duration(milliseconds: 33 * i));
      controller.submitFrame(_testFrame());
      await Future<void>.delayed(Duration.zero);
      final GuideAnchor? anchor = controller.state.anchor;
      expect(anchor, isNotNull);
      firstAnchor ??= anchor;
      // Strict equality: not "close", exactly the same anchor.
      expect(anchor, firstAnchor);
      points.add(controller.state.subjectPoint);
    }

    // Judge steady-state drift: the first sample is the filter's seed value,
    // not a settled frame.
    final Offset origin = points[5]!;
    double maxDrift = 0;
    for (final Offset? point in points.skip(5)) {
      expect(point, isNotNull);
      maxDrift = point!.distance > maxDrift ? (point - origin).distance : maxDrift;
    }
    expect(maxDrift, lessThan(0.005));
    expect(controller.state.ringRect!.center, firstAnchor!.center);
    controller.dispose();
  });

  test("场景重分类不重建 anchor", () async {
    DateTime clock = DateTime(2026);
    const VisionDetection portrait =
        VisionDetection(subjectRect: base, scene: PhotoScene.portrait);
    const VisionDetection food =
        VisionDetection(subjectRect: base, scene: PhotoScene.food);
    final CameraGuidanceController controller = CameraGuidanceController(
      visionEngine: _SequenceVisionEngine(<VisionDetection>[
        portrait,
        food,
        food,
        portrait,
        portrait,
      ]),
      analysisInterval: Duration.zero,
      now: () => clock,
    )..setViewport(viewport);
    await controller.initialize();

    Future<void> frameAt(int ms) async {
      clock = DateTime(2026).add(Duration(milliseconds: ms));
      controller.submitFrame(_testFrame());
      await Future<void>.delayed(Duration.zero);
    }

    await frameAt(0);
    final GuideAnchor anchor = controller.state.anchor!;
    expect(controller.state.sceneType, PhotoScene.portrait);

    // portrait → food needs 650ms of sustained evidence.
    await frameAt(100);
    await frameAt(800);
    expect(controller.state.sceneType, PhotoScene.food);
    expect(controller.state.anchor, anchor);

    // food → portrait likewise.
    await frameAt(900);
    await frameAt(1600);
    expect(controller.state.sceneType, PhotoScene.portrait);
    expect(controller.state.anchor, anchor);
    expect(controller.state.anchor!.epoch, anchor.epoch);
    controller.dispose();
  });

  test("丢检 1.2s 内 anchor 不变、opacity 递减", () async {
    DateTime clock = DateTime(2026);
    final CameraGuidanceController controller = CameraGuidanceController(
      visionEngine: _SequenceVisionEngine(<VisionDetection>[
        const VisionDetection(subjectRect: base, scene: PhotoScene.portrait),
        VisionDetection.lost,
        VisionDetection.lost,
      ]),
      analysisInterval: Duration.zero,
      now: () => clock,
    )..setViewport(viewport);
    await controller.initialize();

    Future<void> frameAt(int ms) async {
      clock = DateTime(2026).add(Duration(milliseconds: ms));
      controller.submitFrame(_testFrame());
      await Future<void>.delayed(Duration.zero);
    }

    await frameAt(0);
    final GuideAnchor anchor = controller.state.anchor!;
    expect(controller.state.subjectOpacity, 1);

    // 600ms lost: dimmed but the dot and the anchor stay.
    await frameAt(600);
    expect(controller.state.anchor, anchor);
    expect(controller.state.subjectOpacity, closeTo(0.4, 0.0001));
    expect(controller.state.subjectPoint, isNotNull);

    // 1.3s lost: the dot is dropped, the anchor still does not move.
    await frameAt(1300);
    expect(controller.state.anchor, anchor);
    expect(controller.state.subjectOpacity, 0);
    expect(controller.state.subjectPoint, isNull);
    controller.dispose();
  });

  test("变焦期间不判定对准：withinRing 恒为 false、进度保持", () async {
    DateTime clock = DateTime(2026);
    const Rect foodTarget = Rect.fromLTWH(.17, .25, .66, .50);
    final CameraGuidanceController controller = CameraGuidanceController(
      visionEngine: _SequenceVisionEngine(<VisionDetection>[
        const VisionDetection(
            subjectRect: foodTarget,
            aimPoint: Offset(.5, .35),
            subjectSpan: .22,
            scene: PhotoScene.food),
        const VisionDetection(
            subjectRect: foodTarget,
            aimPoint: Offset(.5, .35),
            subjectSpan: .22,
            scene: PhotoScene.food),
      ]),
      analysisInterval: Duration.zero,
      now: () => clock,
    )..setViewport(viewport);
    await controller.initialize();

    controller.submitFrame(_testFrame());
    await Future<void>.delayed(Duration.zero);
    expect(controller.state.alignment!.withinRing, isTrue);

    // 页面正在走一次自动焦段：350ms 里画面在变，这一小段不判定"对准"。
    controller.submitZoomBusy(true);
    controller.submitFrame(_testFrame());
    await Future<void>.delayed(Duration.zero);

    expect(controller.state.zoomSettling, isTrue);
    expect(controller.state.guidanceReady, isFalse);
    controller.submitZoomBusy(false);
    controller.dispose();
  });
}
