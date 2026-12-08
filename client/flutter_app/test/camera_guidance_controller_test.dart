import "dart:typed_data";
import "dart:async";

import "package:camera/camera.dart";
// ignore: depend_on_referenced_packages
import "package:camera_platform_interface/camera_platform_interface.dart";
import "package:flutter/painting.dart";
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/camera_guidance/camera_guidance_controller.dart";
import "package:nextbot/features/camera_guidance/alignment_engine.dart";
import "package:nextbot/features/camera_guidance/auto_composition.dart";
import "package:nextbot/features/camera_guidance/camera_guidance_plan.dart";
import "package:nextbot/features/camera_guidance/camera_guidance_state.dart";
import "package:nextbot/features/camera_guidance/scene_guidance.dart";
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

class _DeferredEngine implements RealtimeVisionEngine {
  final Completer<VisionDetection?> result = Completer<VisionDetection?>();
  int calls = 0;
  @override
  Future<void> initialize() async {}
  @override
  Future<VisionDetection?> analyze(CameraImage frame) {
    calls++;
    return result.future;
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
  // Centred on the golden-ratio aim point used by the reversed interaction.
  const Rect foodTarget = Rect.fromLTWH(.17, .368, .66, .50);
  const VisionDetection food =
      VisionDetection(subjectRect: foodTarget, scene: PhotoScene.food);

  test("honors plan stability duration and forgives a brief missed frame",
      () async {
    DateTime clock = DateTime(2026);
    final CameraGuidanceController controller = CameraGuidanceController(
        plan: const CameraGuidancePlan(steps: <CameraGuidanceStep>[
          CameraGuidanceStep(
              title: "美食",
              instruction: "拍细节",
              targetRect: foodTarget,
              subjectType: "food",
              requiredStableMs: 1200)
        ]),
        visionEngine: _SequenceVisionEngine(<VisionDetection>[
          food,
          food,
          food,
          VisionDetection.lost,
          VisionDetection.lost,
          food
        ]),
        analysisInterval: Duration.zero,
        now: () => clock);
    await controller.initialize();
    Future<void> frameAt(int ms) async {
      clock = DateTime(2026).add(Duration(milliseconds: ms));
      controller.submitFrame(_testFrame());
      await Future<void>.delayed(Duration.zero);
    }

    await frameAt(0);
    await frameAt(800);
    expect(controller.state.guidanceReady, isFalse);
    await frameAt(1201);
    expect(controller.state.guidanceReady, isTrue);
    // One dropped detection frame inside the subject hold window must not
    // restart the 1.2s hold from zero: the ring and dot are still where the
    // user left them, only freshness is suspended.
    await frameAt(1250);
    expect(controller.state.guidanceReady, isTrue);
    expect(controller.state.trackingFresh, isFalse);
    expect(controller.state.canCapture, isTrue);
    // The miss outlived the hold window, so readiness is gone for real.
    await frameAt(1800);
    expect(controller.state.guidanceReady, isFalse);
    expect(controller.state.stabilityProgress, 0);
    controller.dispose();
  });

  test("a required person cannot be satisfied by a food detection", () async {
    DateTime clock = DateTime(2026);
    final CameraGuidanceController controller = CameraGuidanceController(
        plan: const CameraGuidancePlan(steps: <CameraGuidanceStep>[
          CameraGuidanceStep(
              title: "人物", instruction: "拍人物", targetRect: foodTarget)
        ]),
        visionEngine: _SequenceVisionEngine(<VisionDetection>[food]),
        analysisInterval: Duration.zero,
        now: () => clock);
    await controller.initialize();
    controller.submitFrame(_testFrame());
    await Future<void>.delayed(Duration.zero);
    clock = clock.add(const Duration(seconds: 2));
    controller.submitFrame(_testFrame());
    await Future<void>.delayed(Duration.zero);
    expect(controller.state.guidanceReady, isFalse);
    expect(controller.state.status, CameraGuidanceStatus.recognizing);
    controller.dispose();
  });

  test(
      "scene changes need sustained evidence and suspend auto framing meanwhile",
      () async {
    DateTime clock = DateTime(2026);
    final CameraGuidanceController controller = CameraGuidanceController(
        visionEngine: _SequenceVisionEngine(<VisionDetection>[
          const VisionDetection(
              subjectRect: foodTarget, scene: PhotoScene.portrait),
          food,
          food,
          food
        ]),
        analysisInterval: Duration.zero,
        now: () => clock);
    await controller.initialize();
    Future<void> frameAt(int ms) async {
      clock = DateTime(2026).add(Duration(milliseconds: ms));
      controller.submitFrame(_testFrame());
      await Future<void>.delayed(Duration.zero);
    }

    await frameAt(0);
    expect(controller.state.sceneType, PhotoScene.portrait);
    await frameAt(100);
    expect(controller.state.sceneType, PhotoScene.portrait);
    // The subject is still tracked while the scene label is being re-judged;
    // dimming the dot here is what made the guide look unstable.
    expect(controller.state.trackingFresh, isTrue);
    await frameAt(500);
    expect(controller.state.sceneType, PhotoScene.portrait);
    final Rect locked = controller.state.targetRect;
    await frameAt(800);
    expect(controller.state.sceneType, PhotoScene.food);
    // A re-classified scene must not move the ring the user is aiming at.
    expect(controller.state.targetRect, locked);
    expect(controller.state.trackingFresh, isTrue);
    controller.dispose();
  });

  test("a background scenery label cannot hide a tracked subject's guide",
      () async {
    DateTime clock = DateTime(2026);
    final CameraGuidanceController controller = CameraGuidanceController(
        visionEngine: _SequenceVisionEngine(<VisionDetection>[
          const VisionDetection(
              subjectRect: foodTarget, scene: PhotoScene.portrait),
          const VisionDetection(
              subjectRect: foodTarget, scene: PhotoScene.landscape),
          const VisionDetection(
              subjectRect: foodTarget, scene: PhotoScene.landscape),
          const VisionDetection(
              subjectRect: foodTarget, scene: PhotoScene.landscape),
        ]),
        analysisInterval: Duration.zero,
        now: () => clock);
    await controller.initialize();
    Future<void> frameAt(int ms) async {
      clock = DateTime(2026).add(Duration(milliseconds: ms));
      controller.submitFrame(_testFrame());
      await Future<void>.delayed(Duration.zero);
    }

    await frameAt(0);
    await frameAt(400);
    await frameAt(900);
    // The ring must not vanish because the classifier read the sky.
    expect(controller.state.sceneType, PhotoScene.portrait);
    expect(controller.state.showTargetGuide, isTrue);
    controller.dispose();
  });

  test("a dropped subject never relocates the locked ring", () async {
    DateTime clock = DateTime(2026);
    final CameraGuidanceController controller = CameraGuidanceController(
        visionEngine: _SequenceVisionEngine(<VisionDetection>[
          const VisionDetection(
              subjectRect: Rect.fromLTWH(.3, .2, .4, .6),
              scene: PhotoScene.portrait),
          VisionDetection.lost,
          VisionDetection.lost,
        ]),
        analysisInterval: Duration.zero,
        now: () => clock);
    await controller.initialize();
    Future<void> frameAt(int ms) async {
      clock = DateTime(2026).add(Duration(milliseconds: ms));
      controller.submitFrame(_testFrame());
      await Future<void>.delayed(Duration.zero);
    }

    await frameAt(0);
    final Rect locked = controller.state.targetRect;
    // Well past the 500ms subject hold window the detection is gone...
    await frameAt(1200);
    expect(controller.state.detection?.hasSubject, isFalse);
    // ...but the ring is still the point the user was told to aim at.
    expect(controller.state.targetRect, locked);
    controller.dispose();
  });

  test("the ring follows the subject and the centre ball is the trigger",
      () async {
    DateTime clock = DateTime(2026);
    final CameraGuidanceController controller = CameraGuidanceController(
        visionEngine: _SequenceVisionEngine(<VisionDetection>[
          const VisionDetection(
              subjectRect: Rect.fromLTWH(-0.10, .318, .30, .60),
              scene: PhotoScene.portrait),
          const VisionDetection(
              subjectRect: Rect.fromLTWH(.30, .318, .40, .60),
              scene: PhotoScene.portrait),
          const VisionDetection(
              subjectRect: Rect.fromLTWH(.30, .318, .40, .60),
              scene: PhotoScene.portrait),
        ]),
        analysisInterval: Duration.zero,
        now: () => clock);
    await controller.initialize();
    // Nothing recognised yet, so there is no ring to find. This is what makes
    // "move the phone to find the ring" a real instruction.
    expect(controller.state.showTargetGuide, isFalse);
    expect(controller.state.ringRect, isNull);
    Future<void> frameAt(int ms) async {
      clock = DateTime(2026).add(Duration(milliseconds: ms));
      controller.submitFrame(_testFrame());
      await Future<void>.delayed(Duration.zero);
    }

    await frameAt(0);
    // The ring is anchored to the subject, which is off to the left of the
    // fixed centre ball: not found.
    expect(controller.state.ringRect, isNotNull);
    expect(controller.state.alignment!.withinRing, isFalse);
    expect(controller.state.status, CameraGuidanceStatus.moving);

    await frameAt(800);
    // Subject is now under the centre reticle; the ball is inside the ring.
    expect(controller.state.ringRect!.center.dx, closeTo(.5, .001));
    expect(controller.state.ringRect!.center.dy, closeTo(.618, .001));
    expect(controller.state.alignment!.withinRing, isTrue);
    expect(controller.state.alignment!.direction, GuidanceDirection.none);

    await frameAt(1600);
    expect(controller.state.guidanceReady, isTrue);
    controller.dispose();
  });

  test("a shot holds its target so a small move cannot switch the scene",
      () async {
    DateTime clock = DateTime(2026);
    const VisionDetection portrait = VisionDetection(
        subjectRect: Rect.fromLTWH(.30, .318, .40, .60),
        scene: PhotoScene.portrait);
    const VisionDetection food = VisionDetection(
        subjectRect: Rect.fromLTWH(.30, .318, .40, .60),
        scene: PhotoScene.food);
    final CameraGuidanceController controller = CameraGuidanceController(
        visionEngine: _SequenceVisionEngine(
            <VisionDetection>[portrait, food, food, food]),
        analysisInterval: Duration.zero,
        now: () => clock);
    await controller.initialize();
    Future<void> frameAt(int ms) async {
      clock = DateTime(2026).add(Duration(milliseconds: ms));
      controller.submitFrame(_testFrame());
      await Future<void>.delayed(Duration.zero);
    }

    await frameAt(0);
    final Rect ring = controller.state.ringRect!;
    expect(controller.state.sceneType, PhotoScene.portrait);
    await controller.recordCapture();
    // The shot is filed; the ring the user was aiming at stays exactly put.
    expect(controller.state.ringRect, ring);

    // A different scene is read right after the shot. Inside the settle window
    // it must be ignored, otherwise a tiny hand movement throws the user into
    // another target area.
    clock = DateTime(2026).add(const Duration(milliseconds: 900));
    controller.submitFrame(_testFrame());
    await Future<void>.delayed(Duration.zero);
    expect(controller.state.sceneType, PhotoScene.portrait);

    // Once the window has passed and the new scene is sustained, it is
    // accepted normally.
    clock = DateTime(2026).add(const Duration(milliseconds: 2000));
    controller.submitFrame(_testFrame());
    await Future<void>.delayed(Duration.zero);
    expect(controller.state.sceneType, PhotoScene.portrait);
    clock = DateTime(2026).add(const Duration(milliseconds: 2700));
    controller.submitFrame(_testFrame());
    await Future<void>.delayed(Duration.zero);
    expect(controller.state.sceneType, PhotoScene.food);
    controller.dispose();
  });

  test("a lens reset drops old inference results and never queues frames",
      () async {
    final _DeferredEngine engine = _DeferredEngine();
    final CameraGuidanceController controller = CameraGuidanceController(
        visionEngine: engine, analysisInterval: Duration.zero);
    await controller.initialize();
    controller.submitFrame(_testFrame());
    controller.submitFrame(_testFrame());
    controller.submitFrame(_testFrame());
    expect(engine.calls, 1);
    controller.resetTracking();
    engine.result.complete(food);
    await Future<void>.delayed(Duration.zero);
    expect(controller.state.detection, isNull);
    expect(controller.state.trackingFresh, isFalse);
    controller.dispose();
  });

  testWidgets("frozen streams remove readiness even if no new frame arrives",
      (WidgetTester tester) async {
    DateTime clock = DateTime(2026);
    final CameraGuidanceController controller = CameraGuidanceController(
        visionEngine: _SequenceVisionEngine(<VisionDetection>[food]),
        analysisInterval: Duration.zero,
        now: () => clock);
    await controller.initialize();
    controller.submitFrame(_testFrame());
    await tester.pump();
    clock = clock.add(const Duration(milliseconds: 800));
    controller.submitFrame(_testFrame());
    await tester.pump();
    expect(controller.state.guidanceReady, isTrue);
    // One gyro spike is hand tremor. The shake has to persist before it
    // cancels an otherwise still frame.
    controller.submitMotion(.8);
    expect(controller.state.guidanceReady, isTrue,
        reason: "a single motion sample is not a shake yet");
    clock = clock.add(const Duration(milliseconds: 250));
    controller.submitMotion(.8);
    expect(controller.state.guidanceReady, isFalse,
        reason: "sustained motion must invalidate readiness");
    clock = clock.add(const Duration(seconds: 2));
    await tester.pump(const Duration(milliseconds: 250));
    // A quiet stream is not a wrong frame: the guide goes stale but the target
    // stays where the user last saw it, so aiming does not start from zero.
    expect(controller.state.detection, isNotNull);
    expect(controller.state.stale, isTrue);
    expect(controller.state.status, CameraGuidanceStatus.recognizing);
    controller.dispose();
  });

  test("explicit free plans remain open after taking a photo", () async {
    final CameraGuidanceController controller = CameraGuidanceController(
        plan: CameraGuidancePlan.free,
        visionEngine: _SequenceVisionEngine(<VisionDetection>[food]));
    await controller.initialize();
    expect(controller.currentStep, isNull);
    await controller.recordCapture();
    expect(controller.state.status, CameraGuidanceStatus.recognizing);
    controller.dispose();
  });

  test("clears a resolved scene blocker", () async {
    const Rect target = Rect.fromLTWH(0.3, 0.2, 0.4, 0.6);
    const VisionDetection blocked = VisionDetection(
      subjectRect: target,
      sceneSignals: SceneSignals(brightness: 0.1),
    );
    const VisionDetection clear = VisionDetection(
      subjectRect: target,
      sceneSignals: SceneSignals(),
    );
    final _SequenceVisionEngine engine =
        _SequenceVisionEngine(<VisionDetection>[blocked, clear]);
    final CameraGuidanceController controller = CameraGuidanceController(
      visionEngine: engine,
      analysisInterval: Duration.zero,
      now: () => DateTime(2026, 12, 3, 12),
    );

    await controller.initialize();
    final CameraImage frame = _testFrame();
    controller.submitFrame(frame);
    await Future<void>.delayed(Duration.zero);
    expect(controller.state.scene, isNotNull);

    controller.submitFrame(frame);
    await Future<void>.delayed(Duration.zero);
    expect(controller.state.scene, isNull);
    controller.dispose();
  });
}
