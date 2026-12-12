import "dart:async";
import "dart:io";
import "dart:ui" as ui;

import "package:camera/camera.dart";
// ignore: depend_on_referenced_packages
import "package:camera_platform_interface/camera_platform_interface.dart";
import "package:flutter/material.dart";
import "package:flutter/rendering.dart";
import "package:flutter/services.dart";
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/camera_guidance/auto_composition.dart";
import "package:nextbot/features/camera_guidance/camera_guidance_page.dart";
import "package:nextbot/features/camera_guidance/vision/realtime_vision_engine.dart";
import "package:nextbot/features/camera_guidance/vision/vision_detection.dart";

/// QA-only: renders the real camera page over painted stand-in photos and
/// writes one PNG per guidance phase to build/camera-guidance-qa/.
/// Run with CAMERA_GUIDANCE_QA=1.
///
/// The page runs real analysis with a wall-clock throttle, so each phase is
/// driven with `tester.runAsync` sleeps: the same path a phone takes.

enum _Scene { portraitFar, portraitSide, portraitEye, portraitEyeSide, landscape }

class _Shots extends CameraPlatform {
  final StreamController<CameraImageData> frames =
      StreamController<CameraImageData>.broadcast();
  final List<double> zooms = <double>[];
  _Scene scene = _Scene.portraitEye;

  @override
  Future<List<CameraDescription>> availableCameras() async =>
      const <CameraDescription>[
        CameraDescription(
            name: "test",
            lensDirection: CameraLensDirection.back,
            sensorOrientation: 90)
      ];
  @override
  Future<int> createCamera(CameraDescription description, ResolutionPreset? preset,
          {bool enableAudio = false}) async =>
      1;
  @override
  Future<void> initializeCamera(int id,
      {ImageFormatGroup imageFormatGroup = ImageFormatGroup.unknown}) async {}
  @override
  Stream<CameraInitializedEvent> onCameraInitialized(int id) =>
      Stream<CameraInitializedEvent>.value(CameraInitializedEvent(
          id, 1280, 720, ExposureMode.auto, true, FocusMode.auto, true));
  @override
  Stream<CameraErrorEvent> onCameraError(int id) =>
      Stream<CameraErrorEvent>.multi((_) {});
  @override
  Stream<DeviceOrientationChangedEvent> onDeviceOrientationChanged() =>
      Stream<DeviceOrientationChangedEvent>.value(
          const DeviceOrientationChangedEvent(DeviceOrientation.portraitUp));
  @override
  bool supportsImageStreaming() => true;
  @override
  Stream<CameraImageData> onStreamedFrameAvailable(int id,
          {CameraImageStreamOptions? options}) =>
      frames.stream;
  @override
  Future<double> getMinZoomLevel(int id) async => .6;
  @override
  Future<double> getMaxZoomLevel(int id) async => 5;
  @override
  Future<void> setZoomLevel(int id, double zoom) async => zooms.add(zoom);
  @override
  Future<void> dispose(int id) async {}

  @override
  Widget buildPreview(int id) => CustomPaint(painter: _PhotoPainter(scene));

  void emit() => frames.add(CameraImageData(
        format: const CameraImageFormat(ImageFormatGroup.yuv420, raw: 35),
        height: 1,
        width: 1,
        planes: <CameraImagePlane>[
          CameraImagePlane(bytes: Uint8List(1), bytesPerRow: 1, bytesPerPixel: 1)
        ],
      ));
}

class _Vision implements RealtimeVisionEngine {
  _Vision(this.scene);
  final _Scene scene;

  @override
  Future<void> initialize() async {}

  /// 每帧返回一个新对象：控制器会按"同一检测"去重，复用 const 会让 QA
  /// 只分析第一帧。坐标是整幅分析画面的归一化坐标；可见区域在这里是
  /// 竖屏 390x844 下 cover 之后剩下的部分。
  @override
  Future<VisionDetection?> analyze(CameraImage frame) async {
    switch (scene) {
      case _Scene.landscape:
        return VisionDetection(
            subjectRect: null,
            hasSubject: false,
            scene: PhotoScene.landscape,
            confidence: .8);
      case _Scene.portraitFar:
        return VisionDetection(
            subjectRect: const Rect.fromLTRB(.36, .30, .62, .60),
            aimPoint: const Offset(.49, .35),
            subjectSpan: .10,
            scene: PhotoScene.portrait,
            confidence: .9);
      case _Scene.portraitSide:
        return VisionDetection(
            subjectRect: const Rect.fromLTRB(.06, .16, .44, .74),
            aimPoint: const Offset(.23, .27),
            subjectSpan: .22,
            scene: PhotoScene.portrait,
            confidence: .9);
      case _Scene.portraitEye:
        // 眼线落在竖屏可见区域的上三分线上。
        return VisionDetection(
            subjectRect: const Rect.fromLTRB(.28, .14, .72, .84),
            aimPoint: const Offset(.50, .35),
            subjectSpan: .22,
            scene: PhotoScene.portrait,
            confidence: .9);
      case _Scene.portraitEyeSide:
        return VisionDetection(
            subjectRect: const Rect.fromLTRB(.18, .10, .62, .82),
            aimPoint: const Offset(.42, .29),
            subjectSpan: .22,
            scene: PhotoScene.portrait,
            confidence: .9);
    }
  }

  @override
  Future<void> dispose() async {}
}

/// Stand-in photos, painted so the overlay reads on top of something that
/// looks like a photograph.
class _PhotoPainter extends CustomPainter {
  _PhotoPainter(this.scene);
  final _Scene scene;

  @override
  void paint(Canvas canvas, Size size) {
    final Rect all = Offset.zero & size;
    if (scene == _Scene.landscape) {
      canvas.drawRect(
          all,
          Paint()
            ..shader = const LinearGradient(
              begin: Alignment.topCenter,
              end: Alignment.bottomCenter,
              colors: <Color>[Color(0xFF6E9EC9), Color(0xFFD9C7A3)],
            ).createShader(all));
      final Path ridge = Path()
        ..moveTo(0, size.height * .55)
        ..lineTo(size.width * .25, size.height * .40)
        ..lineTo(size.width * .50, size.height * .52)
        ..lineTo(size.width * .75, size.height * .38)
        ..lineTo(size.width, size.height * .50)
        ..lineTo(size.width, size.height * .62)
        ..lineTo(0, size.height * .62)
        ..close();
      canvas.drawPath(ridge, Paint()..color = const Color(0xFF7E8E86));
      canvas.drawRect(
          Rect.fromLTWH(0, size.height * .60, size.width, size.height * .40),
          Paint()..color = const Color(0xFFA89B78));
      final double px = size.width * .40;
      for (int tier = 0; tier < 3; tier++) {
        final double w = size.width * (.12 - tier * .02);
        final double y = size.height * (.40 - tier * .06);
        canvas.drawRect(
            Rect.fromCenter(
                center: Offset(px, y), width: w, height: size.height * .05),
            Paint()..color = const Color(0xFF5A4B3D));
        canvas.drawRect(
            Rect.fromCenter(
                center: Offset(px, y - size.height * .008),
                width: w * 1.35,
                height: size.height * .012),
            Paint()..color = const Color(0xFF3E342B));
      }
      return;
    }
    canvas.drawRect(
        all,
        Paint()
          ..shader = const LinearGradient(
            begin: Alignment.topLeft,
            end: Alignment.bottomRight,
            colors: <Color>[Color(0xFFE7DCCB), Color(0xFFC9BCA6)],
          ).createShader(all));
    canvas.drawRect(
        Rect.fromLTWH(size.width * .06, size.height * .10, size.width * .26,
            size.height * .30),
        Paint()..color = const Color(0xFFBFD6DE));
    final (Offset head, double headR, Offset body) = switch (scene) {
      _Scene.portraitFar => (
          Offset(size.width * .49, size.height * .35),
          size.width * .10,
          Offset(size.width * .49, size.height * .52),
        ),
      _Scene.portraitSide => (
          Offset(size.width * .23, size.height * .27),
          size.width * .14,
          Offset(size.width * .23, size.height * .52),
        ),
      _Scene.portraitEyeSide => (
          Offset(size.width * .40, size.height * .22),
          size.width * .14,
          Offset(size.width * .40, size.height * .52),
        ),
      _ => (
          Offset(size.width * .50, size.height * .22),
          size.width * .14,
          Offset(size.width * .50, size.height * .52),
        ),
    };
    canvas.drawOval(
        Rect.fromCenter(center: body, width: headR * 4.4, height: headR * 3.4),
        Paint()..color = const Color(0xFF4E5A6B));
    canvas.drawCircle(head, headR, Paint()..color = const Color(0xFFD8B08C));
  }

  @override
  bool shouldRepaint(covariant _PhotoPainter old) => old.scene != scene;
}

Future<void> main() async {
  TestWidgetsFlutterBinding.ensureInitialized();
  if (!Platform.environment.containsKey("CAMERA_GUIDANCE_QA")) return;
  const MethodChannel permissions =
      MethodChannel("flutter.baseflow.com/permissions/methods");
  TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
      .setMockMethodCallHandler(permissions,
          (MethodCall call) async =>
              call.method == "requestPermissions" ? <int, int>{1: 1} : 1);
  TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
      .setMockMethodCallHandler(
          const MethodChannel("dev.fluttercommunity.plus/sensors/method"),
          (_) async => null);
  for (final String sensor in <String>["accelerometer", "gyroscope"]) {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
            MethodChannel("dev.fluttercommunity.plus/sensors/$sensor"),
            (_) async => null);
  }
  final CameraPlatform original = CameraPlatform.instance;
  final _Shots camera = _Shots();
  CameraPlatform.instance = camera;
  tearDown(() async {
    CameraPlatform.instance = original;
    await camera.frames.close();
  });

  final File font = File("C:/Windows/Fonts/msyh.ttc");
  final Directory out = Directory("build/camera-guidance-qa")
    ..createSync(recursive: true);

  Future<void> settle(WidgetTester tester, int frames,
      {int frameMs = 140}) async {
    for (int i = 0; i < frames; i++) {
      camera.emit();
      await tester.pump();
      await tester.runAsync(
          () => Future<void>.delayed(Duration(milliseconds: frameMs)));
      await tester.pump();
    }
  }

  Future<void> shoot(WidgetTester tester, _Scene scene, String name,
      {int frames = 3, int frameMs = 140, bool keepPage = false}) async {
    camera.scene = scene;
    final GlobalKey boundary = GlobalKey();
    await tester.pumpWidget(MaterialApp(
        theme: ThemeData(fontFamily: "CameraQA"),
        home: RepaintBoundary(
            key: boundary,
            child: CameraGuidancePage(visionEngine: _Vision(scene)))));
    await tester.pump();
    await tester.pump();
    await settle(tester, frames, frameMs: frameMs);
    // 状态在分析帧里更新；多推一帧，让覆盖层按最新状态重建后再截图。
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 32));
    final RenderRepaintBoundary render =
        boundary.currentContext!.findRenderObject()! as RenderRepaintBoundary;
    await tester.runAsync(() async {
      final ui.Image image = await render.toImage(pixelRatio: 2);
      final ByteData png =
          (await image.toByteData(format: ui.ImageByteFormat.png))!;
      File("${out.path}/$name.png").writeAsBytesSync(png.buffer.asUint8List());
      image.dispose();
    });
    if (!keepPage) {
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump(const Duration(seconds: 1));
    }
  }
  /// 等到覆盖层做完第一次收缩动画（框→环，220ms），环和引导线才会真正
  /// 画上去；只按帧数采样会拍到动画空档。
  Future<void> settleMorph(WidgetTester tester) async {
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 40));
    await tester.pump(const Duration(milliseconds: 240));
    await tester.pump(const Duration(milliseconds: 240));
  }

  Future<void> capture(WidgetTester tester, GlobalKey boundary, String name) async {
    final RenderRepaintBoundary render =
        boundary.currentContext!.findRenderObject()! as RenderRepaintBoundary;
    await tester.runAsync(() async {
      final ui.Image image = await render.toImage(pixelRatio: 2);
      final ByteData png =
          (await image.toByteData(format: ui.ImageByteFormat.png))!;
      File("${out.path}/$name.png").writeAsBytesSync(png.buffer.asUint8List());
      image.dispose();
    });
  }

  testWidgets("QA: camera phases", (WidgetTester tester) async {
    await tester.runAsync(() async {
      if (font.existsSync()) {
        final FontLoader loader = FontLoader("CameraQA");
        loader.addFont(Future<ByteData>.value(
            ByteData.sublistView(font.readAsBytesSync())));
        await loader.load();
      }
      final FontLoader icons = FontLoader("MaterialIcons");
      icons.addFont(rootBundle.load("fonts/MaterialIcons-Regular.otf"));
      await icons.load();
    });
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    // 1) 取景阶段：人刚被认出来，屏幕上只有推荐取景框。
    await shoot(tester, _Scene.portraitFar, "1-framing", frames: 2);

    // 2) 人在画面左侧：准星固定，环在人脸上，中间一条引导线。
    //    取景宽限期（1.6s）走完、框收缩成环之后才截图。
    camera.scene = _Scene.portraitSide;
    final GlobalKey sideKey = GlobalKey();
    await tester.pumpWidget(MaterialApp(
        theme: ThemeData(fontFamily: "CameraQA"),
        home: RepaintBoundary(
            key: sideKey,
            child: CameraGuidancePage(visionEngine: _Vision(_Scene.portraitSide)))));
    await tester.pump();
    await tester.pump();
    await settle(tester, 4);
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 1900)));
    await settle(tester, 3);
    await settleMorph(tester);
    await capture(tester, sideKey, "2-aligning");

    // 3) 眼线落在准星上：环变绿、放大一下，文字换成"保持稳定"。
    camera.scene = _Scene.portraitEye;
    final GlobalKey eyeKey = GlobalKey();
    await tester.pumpWidget(MaterialApp(
        theme: ThemeData(fontFamily: "CameraQA"),
        home: RepaintBoundary(
            key: eyeKey,
            child: CameraGuidancePage(visionEngine: _Vision(_Scene.portraitEye)))));
    await tester.pump();
    await tester.pump();
    await settle(tester, 6);
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 1900)));
    await settle(tester, 10);
    await settleMorph(tester);
    await capture(tester, eyeKey, "3-on-crosshair");

    // 4) 风景：目标地平线（虚线）和手机实时水平线（实线）重合。
    await shoot(tester, _Scene.landscape, "4-scenery", frames: 4);
  });
}
