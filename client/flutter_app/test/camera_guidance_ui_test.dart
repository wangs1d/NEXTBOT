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
import "package:nextbot/features/camera_guidance/auto_frame.dart";
import "package:nextbot/features/camera_guidance/camera_coach_card.dart";
import "package:nextbot/features/camera_guidance/camera_guidance_overlay.dart";
import "package:nextbot/features/camera_guidance/camera_guidance_page.dart";
import "package:nextbot/features/camera_guidance/camera_guidance_state.dart";
import "package:nextbot/features/camera_guidance/first_run_guide.dart";
import "package:nextbot/features/camera_guidance/preview_coordinates.dart";
import "package:nextbot/features/camera_guidance/vision/realtime_vision_engine.dart";
import "package:nextbot/features/camera_guidance/vision/vision_detection.dart";

class _Camera extends CameraPlatform {
  final StreamController<CameraImageData> frames =
      StreamController<CameraImageData>.broadcast();
  final List<double> zooms = <double>[];
  int previewBuilds = 0;
  @override
  Future<List<CameraDescription>> availableCameras() async =>
      const <CameraDescription>[
        CameraDescription(
            name: "test",
            lensDirection: CameraLensDirection.back,
            sensorOrientation: 90)
      ];
  @override
  Future<int> createCamera(
          CameraDescription description, ResolutionPreset? preset,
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
  Future<void> setZoomLevel(int id, double zoom) async {
    zooms.add(zoom);
  }

  @override
  Future<void> dispose(int id) async {}
  @override
  Widget buildPreview(int id) {
    previewBuilds++;
    // Deliberately a simulated scene. QA tests the real UI, not model accuracy.
    return const DecoratedBox(
        decoration: BoxDecoration(
            gradient: LinearGradient(
                begin: Alignment.topLeft,
                end: Alignment.bottomRight,
                colors: <Color>[
              Color(0xFF496E65),
              Color(0xFFB0BEA2),
              Color(0xFF6A7870)
            ])),
        child: Center(
            child: Icon(Icons.person, size: 180, color: Color(0xFFDFDDD1))));
  }

  void emit() => frames.add(CameraImageData(
          format: const CameraImageFormat(ImageFormatGroup.yuv420, raw: 35),
          height: 1,
          width: 1,
          planes: <CameraImagePlane>[
            CameraImagePlane(
                bytes: Uint8List(1), bytesPerRow: 1, bytesPerPixel: 1)
          ]));
}

class _Vision implements RealtimeVisionEngine {
  _Vision(this.scene, {this.subject = const Rect.fromLTWH(.25, .20, .48, .58)});
  final PhotoScene scene;
  final Rect subject;
  @override
  Future<void> initialize() async {}
  @override
  Future<VisionDetection?> analyze(CameraImage frame) async => VisionDetection(
      subjectRect: scene == PhotoScene.landscape ? null : subject,
      hasSubject: scene != PhotoScene.landscape,
      scene: scene,
      confidence: .85);
  @override
  Future<void> dispose() async {}
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  const MethodChannel permissions =
      MethodChannel("flutter.baseflow.com/permissions/methods");
  final CameraPlatform original = CameraPlatform.instance;
  late _Camera camera;

  setUp(() {
    camera = _Camera();
    CameraPlatform.instance = camera;
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(
            permissions,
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
  });
  tearDown(() async {
    CameraPlatform.instance = original;
    await camera.frames.close();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(permissions, null);
  });

  test(
      "platform frame rotations compensate orientation without rotating iOS twice",
      () {
    expect(
        cameraFrameRotation(
            ios: false,
            front: false,
            sensorOrientation: 90,
            orientation: DeviceOrientation.landscapeLeft),
        0);
    expect(
        cameraFrameRotation(
            ios: false,
            front: true,
            sensorOrientation: 270,
            orientation: DeviceOrientation.landscapeLeft),
        0);
    expect(
        cameraFrameRotation(
            ios: false,
            front: false,
            sensorOrientation: 90,
            orientation: DeviceOrientation.portraitUp),
        90);
    expect(
        cameraFrameRotation(
            ios: true,
            front: true,
            sensorOrientation: 90,
            orientation: DeviceOrientation.portraitUp),
        0);
  });

  for (final Size size in <Size>[
    const Size(390, 844),
    const Size(320, 568),
    const Size(844, 390)
  ]) {
    testWidgets("real camera surface fills ${size.width} x ${size.height}",
        (WidgetTester tester) async {
      tester.view.physicalSize = size;
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      await tester.pumpWidget(MaterialApp(
          home:
              CameraGuidancePage(visionEngine: _Vision(PhotoScene.portrait))));
      await tester.pump();
      await tester.pump();
      camera.emit();
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 250));
      // The scene label chip is gone: the viewfinder carries no status copy.
      // The focal-length chips stay — they are the camera's own controls, and
      // every phone shows them.
      expect(find.text("人像"), findsNothing);
      expect(find.text("1×"), findsOneWidget);
      expect(find.text("完成"), findsNothing);
      expect(find.byType(CameraGuidanceOverlay), findsOneWidget);
      expect(tester.takeException(), isNull);
      final int buildsBefore = camera.previewBuilds;
      camera.emit();
      await tester.pump(const Duration(milliseconds: 150));
      expect(camera.previewBuilds, buildsBefore,
          reason: "inference must not rebuild the camera texture");
      await tester.pumpWidget(const SizedBox.shrink());
      await tester.pump(const Duration(seconds: 1));
    });
  }

  testWidgets("automatic zoom walks the lens to the framing box in proportion",
      (WidgetTester tester) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    await tester.pumpWidget(MaterialApp(
        home: CameraGuidancePage(
            visionEngine: _Vision(PhotoScene.portrait,
                subject: const Rect.fromLTWH(.4, .4, .2, .2)))));
    await tester.pump();
    await tester.pump();
    camera.emit();
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 80));
    // The policy uses wall time across camera callbacks.
    await tester.runAsync(
        () => Future<void>.delayed(const Duration(milliseconds: 520)));
    await tester.pump(const Duration(milliseconds: 80));
    // 主体只占框的三分之一，目标约 1.8×：比例闭环一步就推到位，
    // 但单步不会超过 maxStepFactor，也绝不越过 3× 的数字变焦上限。
    final List<double> zooms = camera.zooms;
    expect(zooms, isNotEmpty);
    expect(zooms.last, greaterThan(1.0));
    expect(zooms.last, lessThanOrEqualTo(AutoFrame.maxAutoZoom));
    for (int i = 1; i < zooms.length; i++) {
      expect(zooms[i] / zooms[i - 1],
          lessThanOrEqualTo(AutoFrame.maxStepFactor + 0.001));
    }
    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump(const Duration(seconds: 1));
  });

  testWidgets("guidance card explains recognition, zoom and ready states",
      (WidgetTester tester) async {
    for (final CameraGuidanceState state in <CameraGuidanceState>[
      const CameraGuidanceState(status: CameraGuidanceStatus.recognizing),
      const CameraGuidanceState(
          status: CameraGuidanceStatus.moving, zoomAdjusting: true),
      const CameraGuidanceState(
          status: CameraGuidanceStatus.ready,
          trackingFresh: true,
          sceneType: PhotoScene.food,
          compositionTitle: "美食构图 · 突出细节",
          stabilityProgress: 1),
    ]) {
      await tester.pumpWidget(MaterialApp(
          home: Scaffold(
              body: Center(
                  child: SizedBox(
                      width: 280, child: CameraCoachCard(state: state))))));
      await tester.pump(const Duration(milliseconds: 200));
      expect(
          find.text(state.zoomAdjusting
              ? "正在自动调整取景"
              : state.guidanceReady
                  ? "就是现在，按快门"
                  : "移动手机，寻找彩色圆环"),
          findsOneWidget);
      expect(tester.takeException(), isNull);
    }
  });

  testWidgets("export camera UI review with a simulated preview when requested",
      (WidgetTester tester) async {
    if (Platform.environment["CAMERA_GUIDANCE_QA"] != "1") return;
    final File font = File("C:/Windows/Fonts/msyh.ttc");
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
    final GlobalKey boundary = GlobalKey();
    await tester.pumpWidget(MaterialApp(
        theme: ThemeData(fontFamily: "CameraQA"),
        home: RepaintBoundary(
            key: boundary,
            child: CameraGuidancePage(
                visionEngine: _Vision(PhotoScene.portrait)))));
    await tester.pump();
    await tester.pump();
    camera.emit();
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 300));
    final RenderRepaintBoundary render =
        boundary.currentContext!.findRenderObject()! as RenderRepaintBoundary;
    await tester.runAsync(() async {
      final ui.Image image = await render.toImage(pixelRatio: 2);
      final ByteData png =
          (await image.toByteData(format: ui.ImageByteFormat.png))!;
      final Directory directory = Directory("build/camera-guidance-qa")
        ..createSync(recursive: true);
      File("${directory.path}/portrait-ui.png")
          .writeAsBytesSync(png.buffer.asUint8List());
      image.dispose();
    });
    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump(const Duration(seconds: 1));
  });

  testWidgets("export onboarding guide review when requested",
      (WidgetTester tester) async {
    if (Platform.environment["CAMERA_GUIDANCE_QA"] != "1") return;
    final File font = File("C:/Windows/Fonts/msyh.ttc");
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
    FirstRunGuide.debugForce = true;
    addTearDown(() => FirstRunGuide.debugForce = false);
    final GlobalKey boundary = GlobalKey();
    await tester.pumpWidget(MaterialApp(
        theme: ThemeData(fontFamily: "CameraQA"),
        home: RepaintBoundary(
            key: boundary,
            child: CameraGuidancePage(
                visionEngine: _Vision(PhotoScene.portrait)))));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 900));
    await tester.pump();
    expect(find.text("先让相机框住它"), findsOneWidget);
    final RenderRepaintBoundary render =
        boundary.currentContext!.findRenderObject()! as RenderRepaintBoundary;
    await tester.runAsync(() async {
      final ui.Image image = await render.toImage(pixelRatio: 2);
      final ByteData png =
          (await image.toByteData(format: ui.ImageByteFormat.png))!;
      final Directory directory = Directory("build/camera-guidance-qa")
        ..createSync(recursive: true);
      File("${directory.path}/guide-step1.png")
          .writeAsBytesSync(png.buffer.asUint8List());
      image.dispose();
    });
    await tester.pumpWidget(const SizedBox.shrink());
    await tester.pump(const Duration(seconds: 1));
  });
}
