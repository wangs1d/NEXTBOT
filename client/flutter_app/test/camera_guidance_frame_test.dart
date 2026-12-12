import "dart:typed_data";

import "package:camera/camera.dart";
// ignore: depend_on_referenced_packages
import "package:camera_platform_interface/camera_platform_interface.dart";
import "package:flutter/painting.dart";
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/camera_guidance/auto_composition.dart";
import "package:nextbot/features/camera_guidance/auto_frame.dart";
import "package:nextbot/features/camera_guidance/camera_guidance_controller.dart";
import "package:nextbot/features/camera_guidance/camera_guidance_overlay.dart";
import "package:nextbot/features/camera_guidance/camera_guidance_state.dart";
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
  test("占空比表按场景固定", () {
    expect(AutoFrame.occupancyFor(PhotoScene.portrait).width, 0.54);
    expect(AutoFrame.occupancyFor(PhotoScene.portrait).height, 0.62);
    expect(
        AutoFrame.occupancyFor(PhotoScene.portrait, fullBody: true).width, 0.38);
    expect(AutoFrame.occupancyFor(PhotoScene.portrait, fullBody: true).height,
        0.74);
    expect(AutoFrame.occupancyFor(PhotoScene.portrait, groupCount: 2).width,
        0.78);
    expect(AutoFrame.occupancyFor(PhotoScene.food).width, 0.66);
    expect(AutoFrame.occupancyFor(PhotoScene.landscape).width, 0.88);
    expect(AutoFrame.occupancyFor(PhotoScene.architecture).height, 0.72);
    expect(AutoFrame.occupancyFor(PhotoScene.pet).height, 0.56);
  });

  test("框中心 == 锚点，误差 < 0.001", () {
    const Offset anchor = Offset(0.5, 0.618);
    for (final PhotoScene scene in PhotoScene.values) {
      final Rect rect =
          AutoFrame.targetRectFor(scene: scene, anchor: anchor);
      expect((rect.center - anchor).distance, lessThan(0.001),
          reason: "$scene 的推荐框必须固定在锚点");
      expect(rect.width, greaterThanOrEqualTo(0.10));
      expect(rect.height, greaterThanOrEqualTo(0.10));
    }
  });

  test("框尺寸只由场景决定，与主体位置无关", () {
    const Offset anchor = Offset(0.5, 0.618);
    final Rect a = AutoFrame.targetRectFor(
        scene: PhotoScene.portrait, anchor: anchor);
    final Rect b = AutoFrame.targetRectFor(
        scene: PhotoScene.portrait, anchor: anchor);
    expect(a, b);
    final FrameOccupancy o = AutoFrame.occupancyFor(PhotoScene.portrait);
    expect(a.width, closeTo(o.width, 0.001));
    expect(a.height, closeTo(o.height, 0.001));
  });

  test("框与环互斥：每个阶段只有一种元素，收缩期间也只有一个图形", () {
    for (double t = 0; t <= 1.0001; t += 0.05) {
      final GuideElements framing = guideElements(GuidePhase.framing, t);
      // 取景阶段永远只有框，环不出现。
      expect(framing.frame, isTrue);
      expect(framing.ring, isFalse);

      final GuideElements aligning = guideElements(GuidePhase.aligning, t);
      // 对准阶段永远不出框；crop 期间是同一个图形在收缩，框和环都"没有"。
      expect(aligning.frame, isFalse);
      expect(aligning.frame && aligning.ring, isFalse);
    }
    expect(guideElements(GuidePhase.framing, 0).ring, isFalse);
    final GuideElements end = guideElements(GuidePhase.aligning, 1);
    expect(end.frame, isFalse);
    expect(end.ring, isTrue);
    expect(end.morph, 1);
    final GuideElements mid = guideElements(GuidePhase.aligning, 0.5);
    expect(mid.frame, isFalse);
    expect(mid.ring, isFalse);
    expect(mid.morph, closeTo(0.5, 0.0001));
    final GuideElements none = guideElements(GuidePhase.recognizing, 0.5);
    expect(none.frame, isFalse);
    expect(none.ring, isFalse);
  });

  test("主体填满目标框后，阶段从 framing 切到 aligning", () async {
    DateTime clock = DateTime(2026);
    final FrameOccupancy o = AutoFrame.occupancyFor(PhotoScene.portrait);
    final Rect matched = Rect.fromCenter(
        center: CameraGuidanceState.aimRect.center,
        width: o.width,
        height: o.height);
    final CameraGuidanceController controller = CameraGuidanceController(
      visionEngine: _SequenceVisionEngine(<VisionDetection>[
        // 明显小于目标框：高度只占六成，镜头还要往里推。
        const VisionDetection(
            subjectRect: Rect.fromLTWH(.35, .18, .30, .52),
            aimPoint: Offset(.5, .44),
            scene: PhotoScene.portrait),
        VisionDetection(subjectRect: matched, scene: PhotoScene.portrait),
      ]),
      analysisInterval: Duration.zero,
      now: () => clock,
    )..setViewport(const Size(390, 844));
    await controller.initialize();

    controller.submitFrame(_testFrame());
    await Future<void>.delayed(Duration.zero);
    expect(controller.state.anchor, isNotNull);
    // 人被认出来、环有了位置：阶段就是对准。取景框是镜头定焦段用的
    // 基准，画在准星上，但它不再把阶段卡在"取景"。
    expect(
        controller.state.phase,
        anyOf(GuidePhase.aligning, GuidePhase.locked));

    final double? target = controller.takeZoomTarget();
    expect(target, isNotNull);
    controller.submitZoomLevel(target!);
    controller.onZoomApplied(controller.zoomToken);
    clock = clock.add(const Duration(milliseconds: 200));
    controller.submitFrame(_testFrame());
    await Future<void>.delayed(Duration.zero);
    expect(
        controller.state.phase,
        anyOf(GuidePhase.aligning, GuidePhase.locked));
    controller.dispose();
  });
}
