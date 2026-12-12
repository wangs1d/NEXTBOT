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
    final VisionDetection d =
        _detections[_index.clamp(0, _detections.length - 1)];
    _index += 1;
    // 每帧都是新的检测对象：真机就是这样，重复的常量会被上层当成"同一帧"。
    return VisionDetection(
        subjectRect: d.subjectRect,
        hasSubject: d.hasSubject,
        scene: d.scene,
        confidence: d.confidence,
        aimPoint: d.aimPoint,
        subjectSpan: d.subjectSpan,
        sceneSignals: d.sceneSignals,
        pose: d.pose);
  }

  @override
  Future<void> dispose() async {}
}

/// 按"这一帧送进来的时刻"取检测：测试用 now 驱动时钟，检测与时间点一一对应。
class _TimedVisionEngine implements RealtimeVisionEngine {
  _TimedVisionEngine({required this.now, required this.frames});

  final DateTime Function() now;
  final Map<int, VisionDetection> frames;

  @override
  Future<void> initialize() async {}

  @override
  Future<VisionDetection?> analyze(CameraImage frame) async {
    final int t =
        now().millisecondsSinceEpoch - DateTime(2026).millisecondsSinceEpoch;
    VisionDetection? chosen;
    for (final MapEntry<int, VisionDetection> e in frames.entries) {
      if (e.key == t) chosen = e.value;
    }
    final VisionDetection d = chosen ?? VisionDetection.lost;
    // 每帧都是新的对象：真机就是这样，重复的常量会被上层当成"同一帧"。
    return VisionDetection(
        subjectRect: d.subjectRect,
        hasSubject: d.hasSubject,
        scene: d.scene,
        confidence: d.confidence,
        aimPoint: d.aimPoint,
        subjectSpan: d.subjectSpan);
  }

  @override
  Future<void> dispose() async {}
}

class _DeferredEngine implements RealtimeVisionEngine {
  final Completer<VisionDetection?> result = Completer<VisionDetection?>();  int calls = 0;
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
  // 正中对准点：圆环就在画面几何中心，主体点朝它移动。
  const Rect foodTarget = Rect.fromLTWH(.17, .25, .66, .50);
  // 对准点在准星上（上三分线、水平居中），这样"对准"与构图框大小无关。
  const Offset crosshairAim = Offset(.5, .35);
  const VisionDetection food = VisionDetection(
      subjectRect: foodTarget,
      aimPoint: crosshairAim,
      subjectSpan: .20,
      scene: PhotoScene.food);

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
        // 按时间轴给检测：送进来的帧和它所属的时刻一一对应。
        visionEngine: _TimedVisionEngine(
            now: () => clock,
            frames: <int, VisionDetection>{
              0: food,
              800: food,
              1700: food,
              2500: food,
              3000: food,
              // 短暂丢检：距上次见到 300ms，还在 500ms 保持窗口内。
              3300: VisionDetection.lost,
              // 丢检已持续 900ms，超出保持窗口。
              3900: VisionDetection.lost,
            }),
        analysisInterval: Duration.zero,
        now: () => clock);
    await controller.initialize();
    Future<void> frameAt(int ms) async {
      clock = DateTime(2026).add(Duration(milliseconds: ms));
      controller.submitFrame(_testFrame());
      await Future<void>.delayed(Duration.zero);
    }

    await frameAt(0);
    // 框是镜头的测量基准：主体对镜头来说偏小，控制器会给出 3x 的档位，
    // 镜头没走完之前停在取景阶段。
    expect(controller.takeZoomTarget(), isNotNull);
    expect(controller.state.phase, GuidePhase.framing);
    // 页面把这一档走完、在走完这一刻取 token（页面就是这么做的），并回报
    // 走走完后镜头停在哪一档。
    controller.submitZoomLevel(3.0);
    final int token = controller.zoomToken;
    controller.onZoomApplied(token);
    await frameAt(800);
    // 镜头停了：不再停在取景阶段（环比相位更晚，取决于检测是否新鲜）。
    expect(controller.state.phase, isNot(GuidePhase.framing));
    // 还没走满计划要求的 1200ms。
    expect(controller.state.guidanceReady, isFalse);
    // 新流程先取景：框在屏幕上停留 1.6s，之后才进入对准。
    await frameAt(1700);
    // 镜头已经停了：不再停在取景阶段。
    expect(controller.state.phase, isNot(GuidePhase.framing));
    // 取景窗在 1.6s 结束；之后持续对准满计划要求的 1.2s 才报就绪。
    await frameAt(2500);
    await frameAt(3000);
    expect(controller.state.guidanceReady, isTrue);
    // DOKA 的做法：短暂丢检（小于 500ms 保持窗口）不算"人走了"——到位状态
    // 保留、稳定计时继续，只是这一帧的跟踪不算新鲜；丢检持续超过保持窗口
    // 才撤销到位。快门任何时候都可用（判定只是建议）。
    // 时间必须单调递增：时钟往回拨会让"丢了多久"变成负数。
    await frameAt(3300);
    expect(controller.state.guidanceReady, isTrue);
    expect(controller.state.trackingFresh, isFalse);
    expect(controller.state.canCapture, isTrue);
    // 丢检持续到超过保持窗口：撤销到位，但不拦快门。
    await frameAt(3900);
    expect(controller.state.guidanceReady, isFalse);
    expect(controller.state.canCapture, isTrue);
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
    // 美食不是"人"：这一步永远不会因此变成可以拍。
    expect(controller.state.guidanceReady, isFalse);
    expect(controller.state.phase, isNot(GuidePhase.locked));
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
              subjectRect: Rect.fromLTWH(-0.10, .20, .30, .60),
              aimPoint: Offset(.10, .45),
              subjectSpan: .25,
              scene: PhotoScene.portrait),
          const VisionDetection(
              subjectRect: Rect.fromLTWH(.30, .20, .40, .60),
              aimPoint: Offset(.50, .35),
              subjectSpan: .25,
              scene: PhotoScene.portrait),
          const VisionDetection(
              subjectRect: Rect.fromLTWH(.30, .20, .40, .60),
              aimPoint: Offset(.50, .35),
              subjectSpan: .25,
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
    // 这个人对镜头来说偏小：模拟页面把自动焦段走完，避免一直挂在“待走”。
    controller.takeZoomTarget();
    controller.onZoomApplied(controller.zoomToken);
    // 环贴在人身上：人偏在左侧时环也在左侧，准星没对上，状态是调整中。
    expect(controller.state.targetRingNormalized, isNotNull);
    // 环跟着她走：位置等于她的对准点，而不是屏幕上的准星。
    final Offset ring = controller.state.targetRingNormalized!;
    expect(ring.dy, closeTo(.45, .02));
    expect(ring.dx, lessThan(.3));
    expect(controller.state.mode, SceneMode.subject);

    await frameAt(800);
    // 她走到了准星上：环跟着到 (0.5, 0.35)，准星落在环里。
    final Offset moved = controller.state.targetRingNormalized!;
    expect(moved.dx, closeTo(.5, .02));
    expect(moved.dy, closeTo(.35, .02));

    // 镜头已经停（上一帧里没有档位），持续对准满 700ms 就报就绪。
    controller.takeZoomTarget();
    controller.submitZoomLevel(3.0);
    controller.onZoomApplied(controller.zoomToken);
    await frameAt(1700);
    await frameAt(2600);
    expect(controller.state.guidanceReady, isTrue);
    controller.dispose();
  });

  test("a shot holds its target so a small move cannot switch the scene",
      () async {
    DateTime clock = DateTime(2026);
    const VisionDetection portrait = VisionDetection(
        subjectRect: Rect.fromLTWH(.30, .20, .40, .60),
        scene: PhotoScene.portrait);
    const VisionDetection food = VisionDetection(
        subjectRect: Rect.fromLTWH(.30, .20, .40, .60),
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
    // 测试里没有页面去走变焦：模拟页面领取并走完这一次自动焦段。
    controller.takeZoomTarget();
    controller.submitZoomLevel(3.0);
    controller.onZoomApplied(controller.zoomToken);
    // 之后至少再走满默认 700ms 的稳定窗才报就绪。
    clock = clock.add(const Duration(milliseconds: 1700));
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
    // 持续晃动只让"保持稳定"的进度归零，不再改写判定结论：判定只是建议，
    // 不拦快门，也没有"可以拍/不能拍"这回事。
    expect(controller.state.stabilityProgress, 0);
    expect(controller.state.canCapture, isTrue);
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
      aimPoint: Offset(.5, .35),
      subjectSpan: .25,
      sceneSignals: SceneSignals(brightness: 0.1),
    );
    const VisionDetection clear = VisionDetection(
      subjectRect: target,
      aimPoint: Offset(.5, .35),
      subjectSpan: .25,
      sceneSignals: SceneSignals(),
    );
    DateTime clock = DateTime(2026, 12, 3, 12);
    final _SequenceVisionEngine engine =
        _SequenceVisionEngine(<VisionDetection>[blocked, clear]);
    final CameraGuidanceController controller = CameraGuidanceController(
      visionEngine: engine,
      analysisInterval: Duration.zero,
      now: () => clock,
    );

    await controller.initialize();
    final CameraImage frame = _testFrame();
    controller.submitFrame(frame);
    await Future<void>.delayed(Duration.zero);
    expect(controller.state.scene, isNotNull);

    // 时间要往前走：同一时刻的两帧会被节流当成"还没到下一帧"。
    clock = clock.add(const Duration(milliseconds: 200));
    controller.submitFrame(frame);
    await Future<void>.delayed(Duration.zero);
    expect(controller.state.scene, isNull);
    controller.dispose();
  });
}
