import "dart:async";
import "dart:math" as math;

import "package:camera/camera.dart";
import "package:flutter/material.dart";
import "package:flutter/foundation.dart"
    show defaultTargetPlatform, TargetPlatform;
import "package:flutter/services.dart";
import "package:permission_handler/permission_handler.dart";
import "package:photo_manager/photo_manager.dart";

import "../../core/vision/pick_gallery_vision.dart";
import "../../core/vision/vision_image_compress.dart";
import "../../core/vision/vision_wire_frame.dart";
import "camera_guidance_controller.dart";
import "auto_composition.dart";
import "camera_coach_card.dart";
import "camera_guidance_overlay.dart";
import "camera_guidance_plan.dart";
import "camera_guidance_shots_page.dart";
import "camera_guidance_state.dart";
import "coaching_cue_card.dart";
import "coaching_cues.dart";
import "composition_candidates.dart";
import "composition_sheet.dart";
import "composition_templates.dart";
import "filter_recommendation.dart";
import "filter_recommendation_bar.dart";
import "horizon_sensor.dart";
import "photo_auto_enhance.dart";
import "photo_capture_ledger.dart";
import "photo_preset_store.dart";
import "photo_saver.dart";
import "photo_score.dart";
import "preview_coordinates.dart";
import "scene_guidance.dart";
import "vision/mediapipe_vision_engine.dart";
import "vision/realtime_vision_engine.dart";

/// The camera surface.
///
/// Design rules taken from where camera apps have converged:
/// * The viewfinder is the interface. Nothing permanent sits on top of it.
/// * Advice appears only while a subject is actually being photographed, one
///   line at a time, and disappears once the problem is solved.
/// * Every shot is graded on device and saved to the phone's photo library.
class CameraGuidancePage extends StatefulWidget {
  const CameraGuidancePage({
    super.key,
    this.plan,
    this.visionEngine,
    this.referenceImageBytes,
    this.autoCapture = false,
  });

  /// Agent-provided shooting plan (docs §8.1). Null opens a normal camera.
  final CameraGuidancePlan? plan;
  final RealtimeVisionEngine? visionEngine;

  /// Reference frame the agent wants the user to match (docs §9.3).
  final Uint8List? referenceImageBytes;

  /// Fire the shutter by itself once the frame is aligned. Off by default:
  /// the moment to press belongs to the person holding the phone, and the
  /// camera only says "就是现在".
  final bool autoCapture;

  static Future<List<VisionWireFrame>?> show(
    BuildContext context, {
    CameraGuidancePlan? plan,
    Uint8List? referenceImageBytes,
  }) {
    return Navigator.of(context).push<List<VisionWireFrame>>(
      MaterialPageRoute<List<VisionWireFrame>>(
        builder: (_) => CameraGuidancePage(
          plan: plan,
          referenceImageBytes: referenceImageBytes,
        ),
      ),
    );
  }

  @override
  State<CameraGuidancePage> createState() => _CameraGuidancePageState();
}

class _CameraGuidancePageState extends State<CameraGuidancePage>
    with WidgetsBindingObserver {
  static const Color _accent = Color(0xFF56E39F);

  /// Agent-provided shooting plan present → the session was started by the
  /// Agent and the final shot is reported back (metadata only, never bytes).
  /// A free guided session (no plan) is a camera for the user's own photos:
  /// everything lands in the library and nothing is handed to the chat.
  bool get _isAgentSession => widget.plan != null;

  late final CameraGuidanceController _guidance;
  late final HorizonSensor _horizon;
  StreamSubscription<double>? _rollSubscription;
  StreamSubscription<double>? _motionSubscription;
  PhotoPreset _preset = PhotoPreset.auto;
  FlutterCameraController? _camera;
  List<CameraDescription> _lenses = const <CameraDescription>[];
  int _lensIndex = 0;

  final List<CameraShot> _shots = <CameraShot>[];

  /// One id per guided session: burst frames and multi-step plans share it,
  /// which is what album burst grouping reconciles on.
  late final String _sessionId =
      "s-${DateTime.now().millisecondsSinceEpoch}";

  Uint8List? _referenceBytes;

  bool _openingCamera = false;
  int _cameraEpoch = 0;
  DeviceOrientation? _streamOrientation;
  bool _capturing = false;
  bool _processing = false;
  bool _flash = false;
  bool _delivered = false;
  double _zoom = 1;
  bool _canZoom = true;
  double _minZoom = 1;
  double _maxZoom = 1;
  bool _zoomBusy = false;
  Completer<void>? _zoomSettled;
  final AutoZoomPolicy _zoomPolicy = AutoZoomPolicy();
  Timer? _zoomTimer;
  Timer? _autoCaptureTimer;
  DateTime? _lastZoomAt;
  DateTime? _lastReadyHaptic;
  bool _wasReady = false;

  Offset? _focusAt;
  double _exposureOffset = 0;
  Timer? _focusTimer;

  /// Newest photo in the phone's own library, shown in the bottom-left corner
  /// exactly like a system camera's gallery button.
  Uint8List? _galleryThumb;

  String? _toast;
  String? _toastDetail;
  Timer? _toastTimer;

  /// Panels that only exist while the user asks for them. The viewfinder
  /// never carries a button for any of these: a double tap opens the framing
  /// choices, a long press opens the cue card, and both close on their own.
  bool _showCompositions = false;
  bool _showCues = false;
  bool _showFilters = false;
  Timer? _filterTimer;
  Timer? _lessonTimer;
  PhotoScene? _filterScene;

  /// The framing template under the subject: null follows the scene
  /// automatically, a value is the user's manual pick from the framing sheet.
  CompositionTemplate? _templateOverride;

  /// The template currently drawn on the viewfinder: the manual pick, or the
  /// camera's scene-appropriate default.
  CompositionTemplate get _activeTemplate =>
      _templateOverride ??
      CompositionTemplates.autoFor(_guidance.state.sceneType);
  CompositionCandidate? _lesson;
  int? _lessonScore;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _referenceBytes = widget.referenceImageBytes;
    _guidance = CameraGuidanceController(
      plan: widget.plan,
      visionEngine: widget.visionEngine ?? MediaPipeVisionEngine(),
    )..addListener(_onGuidanceChanged);
    _horizon = HorizonSensor()..start();
    _rollSubscription = _horizon.rollRadians.listen(_guidance.submitDeviceRoll);
    _motionSubscription = _horizon.motion.listen(_guidance.submitMotion);
    _zoomTimer = Timer.periodic(
        const Duration(milliseconds: 80), (_) => unawaited(_tickAutoZoom()));
    unawaited(_loadPreset());
    // Let the camera permission dialog land first; the gallery permission then
    // follows once the viewfinder is up.
    unawaited(Future<void>.delayed(
      const Duration(milliseconds: 600),
      _loadGalleryThumb,
    ));
    unawaited(_openCamera());
  }

  Future<void> _loadPreset() async {
    final PhotoPreset preset = await PhotoPresetStore.load();
    if (mounted) setState(() => _preset = preset);
  }

  /// Reads the latest photo straight from the system library so the corner
  /// button shows the user's real gallery instead of an empty placeholder.
  Future<void> _loadGalleryThumb() async {
    try {
      final PermissionState permission =
          await PhotoManager.requestPermissionExtend();
      if (!permission.hasAccess) return;
      final List<AssetPathEntity> paths = await PhotoManager.getAssetPathList(
        type: RequestType.image,
        onlyAll: true,
      );
      if (paths.isEmpty) return;
      final List<AssetEntity> latest =
          await paths.first.getAssetListPaged(page: 0, size: 1);
      if (latest.isEmpty) return;
      final Uint8List? thumb = await latest.first.thumbnailDataWithSize(
        const ThumbnailSize(200, 200),
        quality: 85,
      );
      if (!mounted || thumb == null) return;
      setState(() => _galleryThumb = thumb);
    } catch (_) {
      // Desktop and permission-denied devices simply keep the placeholder.
    }
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.resumed &&
        _camera == null &&
        !_openingCamera) {
      unawaited(_openCamera());
    }
    if (state == AppLifecycleState.inactive) {
      unawaited(_closeCamera());
    }
  }

  Future<void> _openCamera() async {
    if (_openingCamera || !mounted) return;
    _openingCamera = true;
    final int epoch = _cameraEpoch;
    try {
      final PermissionStatus permission = await Permission.camera.request();
      if (!permission.isGranted) {
        _guidance.setPermissionDenied();
        return;
      }
      final List<CameraDescription> cameras = await availableCameras();
      if (!mounted || epoch != _cameraEpoch) return;
      if (cameras.isEmpty) {
        _guidance.setError("暂时找不到可用摄像头");
        return;
      }
      _lenses = cameras;
      final int backIndex = cameras.indexWhere(
        (CameraDescription camera) =>
            camera.lensDirection == CameraLensDirection.back,
      );
      _lensIndex = backIndex >= 0 ? backIndex : 0;
      await _mountLens(cameras[_lensIndex]);
    } on CameraException catch (error) {
      _guidance.setError(_cameraErrorMessage(error));
    } catch (_) {
      _guidance.setError("相机打开失败，请稍后重试");
    } finally {
      _openingCamera = false;
      if (mounted &&
          epoch != _cameraEpoch &&
          _camera == null &&
          WidgetsBinding.instance.lifecycleState == AppLifecycleState.resumed) {
        unawaited(_openCamera());
      }
    }
  }

  Future<void> _mountLens(CameraDescription description) async {
    final int epoch = _cameraEpoch;
    _guidance.resetTracking();
    _zoomPolicy.reset();
    _guidance.mirrorPreview = defaultTargetPlatform != TargetPlatform.iOS &&
        description.lensDirection == CameraLensDirection.front;
    _streamOrientation = null;
    _syncVisionRotation(description);
    final FlutterCameraController camera = await _createCamera(description);
    if (!mounted || epoch != _cameraEpoch) {
      await camera.dispose();
      return;
    }
    try {
      _minZoom = await camera.getMinZoomLevel();
      _maxZoom = await camera.getMaxZoomLevel();
      _zoom = 1.0.clamp(_minZoom, _maxZoom);
      await camera.setZoomLevel(_zoom);
    } catch (_) {
      _minZoom = _maxZoom = _zoom = 1;
    }
    if (!mounted || epoch != _cameraEpoch) {
      await camera.dispose();
      return;
    }
    setState(() {
      _camera = camera;
      _canZoom = _maxZoom - _minZoom > 0.01;
    });
    await _guidance.initialize();
    if (!mounted || !identical(camera, _camera)) return;
    try {
      await camera.startImageStream(_submitFrame);
    } catch (_) {
      // Desktop cameras may expose preview without an image stream. The page
      // still takes pictures, it just loses live coaching.
    }
  }

  /// Photos are the deliverable, so ask for the largest preset the device
  /// accepts and step down instead of failing to open the camera at all.
  Future<FlutterCameraController> _createCamera(
    CameraDescription description,
  ) async {
    const List<ResolutionPreset> presets = <ResolutionPreset>[
      ResolutionPreset.veryHigh,
      ResolutionPreset.high,
      ResolutionPreset.medium,
    ];
    Object? lastError;
    for (final ResolutionPreset preset in presets) {
      final FlutterCameraController controller = FlutterCameraController(
        description,
        preset,
        enableAudio: false,
      );
      try {
        await controller.initialize();
        return controller;
      } catch (error) {
        lastError = error;
        try {
          await controller.dispose();
        } catch (_) {
          // Already released.
        }
      }
    }
    throw lastError is CameraException
        ? lastError
        : CameraException("CameraInitFailed", "相机打开失败");
  }

  Future<void> _switchLens() async {
    if (_lenses.length < 2 || _capturing || _openingCamera) return;
    _guidance.resetTracking();
    _zoomPolicy.reset();
    _openingCamera = true;
    final int epoch = ++_cameraEpoch;
    final int next = (_lensIndex + 1) % _lenses.length;
    final FlutterCameraController? old = _camera;
    setState(() => _camera = null);
    try {
      if (old != null) {
        if (old.value.isStreamingImages) await old.stopImageStream();
        await old.dispose();
      }
    } catch (_) {
      // The platform may already have released the camera.
    }
    if (!mounted || epoch != _cameraEpoch) {
      _openingCamera = false;
      if (mounted &&
          _camera == null &&
          WidgetsBinding.instance.lifecycleState == AppLifecycleState.resumed) {
        unawaited(_openCamera());
      }
      return;
    }
    _lensIndex = next;
    setState(() {});
    try {
      await _mountLens(_lenses[next]);
    } on CameraException catch (error) {
      _guidance.setError(_cameraErrorMessage(error));
    } finally {
      _openingCamera = false;
    }
  }

  /// Establish platform geometry before streaming. Display compensation is
  /// refreshed on each orientation transition by [_submitFrame].
  void _syncVisionRotation(CameraDescription camera) {
    final RealtimeVisionEngine engine = _guidance.visionEngine;
    if (engine is MediaPipeVisionEngine) {
      engine.rotationDegrees = cameraFrameRotation(
          ios: defaultTargetPlatform == TargetPlatform.iOS,
          front: camera.lensDirection == CameraLensDirection.front,
          sensorOrientation: camera.sensorOrientation,
          orientation: DeviceOrientation.portraitUp);
      engine.resetObservations();
    }
  }

  String _cameraErrorMessage(CameraException error) {
    if (error.code == "CameraAccessDenied") return "请允许使用相机后再试";
    if (error.code == "CameraAccessRestricted") return "当前设备限制了相机使用";
    return "相机打开失败，请稍后重试";
  }

  void _submitFrame(CameraImage frame) {
    final FlutterCameraController? camera = _camera;
    if (camera == null || !mounted) return;
    final DeviceOrientation orientation =
        camera.value.lockedCaptureOrientation ?? camera.value.deviceOrientation;
    if (_streamOrientation != orientation) {
      _streamOrientation = orientation;
      _guidance.resetTracking();
      _zoomPolicy.reset();
      _horizon.setOrientation(orientationDegrees(orientation) * math.pi / 180);
      final RealtimeVisionEngine engine = _guidance.visionEngine;
      if (engine is MediaPipeVisionEngine) {
        engine.rotationDegrees = cameraFrameRotation(
            ios: defaultTargetPlatform == TargetPlatform.iOS,
            front:
                camera.description.lensDirection == CameraLensDirection.front,
            sensorOrientation: camera.description.sensorOrientation,
            orientation: orientation);
        engine.resetObservations();
      }
    }
    _guidance.submitFrame(frame);
  }

  Future<void> _closeCamera() async {
    _cameraEpoch++;
    _autoCaptureTimer?.cancel();
    _autoCaptureTimer = null;
    _zoomPolicy.reset();
    _guidance.resetTracking();
    final FlutterCameraController? camera = _camera;
    _camera = null;
    if (camera == null) return;
    try {
      if (camera.value.isStreamingImages) await camera.stopImageStream();
      await camera.dispose();
    } catch (_) {
      // The platform may already have released the camera during a pause.
    }
    if (mounted) setState(() {});
  }

  /// Tap focuses; a vertical drag afterwards trims exposure. That gesture pair
  /// is what iOS and Android users already expect from a camera.
  Future<void> _focusAtPoint(Offset localPosition, Size surface) async {
    final FlutterCameraController? camera = _camera;
    if (camera == null || !camera.value.isInitialized) return;
    final double x = (localPosition.dx / surface.width).clamp(0.0, 1.0);
    final double y = (localPosition.dy / surface.height).clamp(0.0, 1.0);
    setState(() {
      _focusAt = Offset(x, y);
      _exposureOffset = 0;
    });
    _focusTimer?.cancel();
    _focusTimer = Timer(const Duration(seconds: 4), () {
      if (mounted) setState(() => _focusAt = null);
    });
    try {
      await camera.setFocusPoint(Offset(x, y));
      await camera.setExposurePoint(Offset(x, y));
      await camera.setExposureOffset(0);
    } catch (_) {
      // Fixed-focus cameras reject focus points; the tap stays harmless.
    }
  }

  Future<void> _nudgeExposure(double delta) async {
    final FlutterCameraController? camera = _camera;
    if (camera == null || !camera.value.isInitialized) return;
    final double next = (_exposureOffset + delta).clamp(-2.0, 2.0);
    if ((next - _exposureOffset).abs() < 0.01) return;
    setState(() => _exposureOffset = next);
    try {
      await camera.setExposureOffset(next);
    } catch (_) {
      // Not every platform implements exposure compensation.
    }
  }

  Future<void> _setZoom(double value) async {
    final FlutterCameraController? camera = _camera;
    if (camera == null || !camera.value.isInitialized || _capturing) {
      return;
    }
    if (_zoomBusy) return;
    final double next = value.clamp(_minZoom, _maxZoom);
    _zoomBusy = true;
    _zoomSettled = Completer<void>();
    _lastZoomAt = DateTime.now();
    _guidance.setZoomAdjusting(true);
    try {
      await camera.setZoomLevel(next);
      _lastZoomAt = DateTime.now();
      if (mounted && identical(camera, _camera)) {
        _zoom = next;
      }
    } catch (_) {
      _zoomPolicy.reset();
    } finally {
      _zoomBusy = false;
      _zoomSettled?.complete();
      _zoomSettled = null;
    }
  }

  Future<void> _tickAutoZoom() async {
    if (!mounted || _camera == null) return;
    final DateTime now = DateTime.now();
    if (_guidance.isActivelyGuiding &&
        _guidance.state.zoomAdjusting &&
        !_zoomBusy &&
        _lastZoomAt != null &&
        now.difference(_lastZoomAt!) > const Duration(milliseconds: 450)) {
      _guidance.setZoomAdjusting(false);
    }
    if (_zoomBusy) return;
    if (!_guidance.isActivelyGuiding ||
        !_canZoom ||
        _capturing ||
        !_guidance.state.trackingFresh ||
        _guidance.isDeviceMoving) {
      _zoomPolicy.reset();
      return;
    }
    final CameraGuidanceState state = _guidance.state;
    final double? next = _zoomPolicy.evaluate(
        subject: state.detection?.subjectRect,
        target: state.targetRect,
        scene: state.sceneType,
        current: _zoom,
        min: _minZoom,
        max: _maxZoom,
        now: now);
    if (next != null) await _setZoom(next);
  }

  /// The shutter is never gated by coaching. Shoot, grade, file; if grading
  /// fails the untouched original still reaches the library.
  Future<void> _takePhoto() async {
    final FlutterCameraController? camera = _camera;
    if (camera == null ||
        !camera.value.isInitialized ||
        _capturing ||
        !_guidance.state.canCapture) {
      return;
    }
    _capturing = true;
    _zoomPolicy.reset();
    setState(() => _flash = true);
    unawaited(HapticFeedback.mediumImpact());
    try {
      await _zoomSettled?.future;
      if (camera.value.isStreamingImages) {
        try {
          await camera.stopImageStream();
        } catch (_) {
          // Already stopped.
        }
      }
      final XFile capture = await camera.takePicture();
      _resumeAnalysis(camera);
      final Uint8List bytes = await capture.readAsBytes();
      if (bytes.isEmpty) return;
      if (mounted) setState(() => _processing = true);
      // Straightening uses the roll measured while the shutter was pressed:
      // a level horizon on screen maps to a correction of -roll on the image.
      final double tilt = _horizon.isAvailable ? -(_horizon.roll ?? 0) : 0;
      final GradedPhoto? graded = await gradePhotoBytes(
        bytes,
        preset: _preset,
        straightenRadians: tilt,
      );
      final Uint8List finalBytes = graded?.bytes ?? bytes;
      final Uint8List? thumb = await buildThumbnail(finalBytes);
      final PhotoSaveResult saved = await savePhoto(finalBytes);
      if (!mounted) return;
      // 台账只增不改、失败静默：相册的废片清理/连拍聚组靠它取数，
      // 但写失败绝不能影响拍照主链路。
      final CameraGuidanceState guided = _guidance.state;
      final SceneSignals? shotSignals = guided.detection?.sceneSignals;
      final PhotoScore shotScore = PhotoScorer.score(PhotoScoreInput(
        alignmentProgress: guided.alignment?.progress ?? 0,
        stabilityProgress: guided.stabilityProgress,
        horizonRadians: guided.horizonRadians,
        brightness: shotSignals?.brightness ?? 0.5,
        backlit: shotSignals?.backlit ?? false,
      ));
      unawaited(CaptureLedger.record(CaptureLedgerEntry(
        fileName: saved.fileName ?? "",
        takenAtMs: DateTime.now().millisecondsSinceEpoch,
        sessionId: _sessionId,
        score: shotScore.total,
        verdict: shotScore.verdict,
        compositionTitle:
            guided.selectedCandidate?.title ?? guided.compositionTitle,
        sceneType: guided.sceneType.name,
        preset: _preset.name,
        saveTarget: saved.target == PhotoSaveTarget.gallery
            ? "gallery"
            : "appFolder",
      )));
      setState(() {
        _shots.add(CameraShot(
          bytes: finalBytes,
          original: bytes,
          preset: _preset,
          thumbnail: thumb,
          summary: graded?.summary ?? "已按原样保存",
          saveTarget: saved.target,
          path: saved.path,
        ));
        _processing = false;
      });
      _showToast(
        saved.target == PhotoSaveTarget.gallery ? "已存入相册" : "已存入本地",
        graded?.summary,
      );
      _showLesson();
      unawaited(_loadGalleryThumb());
      await _guidance.recordCapture();
      // A multi-step plan keeps shooting on its own; only the final frame is
      // handed back to the caller. A free guided session never hands frames
      // back — the gallery copy is the whole deliverable (2026-12-07 定稿).
      if (_isAgentSession &&
          (_guidance.currentStep == null || _guidance.isLastStep)) {
        _scheduleDeliver();
      }
    } on CameraException catch (error) {
      _resumeAnalysis(camera);
      if (mounted) {
        setState(() => _processing = false);
        _guidance.setError(_cameraErrorMessage(error));
      }
    } catch (_) {
      _resumeAnalysis(camera);
      if (mounted) _showToast("照片处理失败，请重试", null);
    } finally {
      _capturing = false;
      if (mounted) setState(() => _processing = false);
      if (mounted) {
        await Future<void>.delayed(const Duration(milliseconds: 90));
        if (mounted) setState(() => _flash = false);
      }
    }
  }

  void _resumeAnalysis(FlutterCameraController camera) {
    if (!camera.value.isInitialized || camera.value.isStreamingImages) return;
    unawaited(() async {
      try {
        await camera.startImageStream(_submitFrame);
      } catch (_) {
        // Keep the preview usable even if the stream cannot restart.
      }
    }());
  }

  /// Photos exist to be handed back, so once a shot lands the page returns it
  /// automatically. There is no separate confirm step.
  void _scheduleDeliver() {
    if (_delivered) return;
    _delivered = true;
    Future<void>.delayed(const Duration(milliseconds: 850), () {
      if (mounted) unawaited(_deliver());
    });
  }

  void _showToast(String title, String? detail) {
    _toastTimer?.cancel();
    setState(() {
      _toast = title;
      _toastDetail = detail;
    });
    _toastTimer = Timer(const Duration(milliseconds: 1800), () {
      if (mounted) {
        setState(() {
          _toast = null;
          _toastDetail = null;
        });
      }
    });
  }

  Future<void> _openSheet() async {
    if (_shots.isEmpty) return;
    await CameraGuidanceShotsPage.show(
      context,
      shots: List<CameraShot>.unmodifiable(_shots),
    );
  }

  /// Bottom-left corner is the gallery. In an Agent-driven session it lets
  /// the user add more photos to the same request; in a free guided session
  /// nothing is handed to a chat, so it simply reviews this session's shots.
  Future<void> _openGallery() async {
    if (!_isAgentSession) {
      await _openSheet();
      return;
    }
    final List<PickedImage> picked = await pickGalleryImages();
    if (!mounted || picked.isEmpty) return;
    final List<CameraShot> added = <CameraShot>[];
    for (final PickedImage photo in picked) {
      final Uint8List bytes = Uint8List.fromList(photo.bytes);
      added.add(CameraShot(
        bytes: bytes,
        thumbnail: await buildThumbnail(bytes),
        summary: "来自手机相册",
        saveTarget: PhotoSaveTarget.gallery,
        sourceKind: "agent_attachment",
      ));
    }
    if (!mounted) return;
    setState(() => _shots.addAll(added));
    _showToast("已加入 ${added.length} 张相册照片", null);
    unawaited(_loadGalleryThumb());
    _scheduleDeliver();
  }

  Future<void> _deliver() async {
    if (_shots.isEmpty) return;
    final List<VisionWireFrame> frames = <VisionWireFrame>[];
    var index = 0;
    for (final CameraShot shot in _shots) {
      index += 1;
      final List<int> compressed = await compressVisionImageBytes(shot.bytes);
      frames.add(VisionWireFrame(
        sourceKind: shot.sourceKind,
        sourceId: "camera:${DateTime.now().microsecondsSinceEpoch}:$index",
        mimeType: sniffImageMimeType(compressed),
        bytes: compressed,
        capturedAt: DateTime.now().toUtc().toIso8601String(),
      ));
    }
    if (mounted) Navigator.of(context).pop(frames);
  }

  void _onGuidanceChanged() {
    if (!mounted) return;
    final bool ready = _guidance.state.guidanceReady;
    final DateTime now = DateTime.now();
    if (ready &&
        !_wasReady &&
        (_lastReadyHaptic == null ||
            now.difference(_lastReadyHaptic!) > const Duration(seconds: 3))) {
      unawaited(HapticFeedback.selectionClick());
      _lastReadyHaptic = now;
    }
    _wasReady = ready;
    _syncFilterBar();
    if (widget.autoCapture) _syncAutoCapture(ready);
  }

  /// Suggested looks appear once per scene, and only while the user has not
  /// chosen a look on purpose. Ignore them and they sink away.
  void _syncFilterBar() {
    final PhotoScene scene = _guidance.state.sceneType;
    if (scene == PhotoScene.unknown || scene == _filterScene) return;
    _filterScene = scene;
    if (_preset != PhotoPreset.auto) return;
    // The framing choice outranks a filter suggestion, and the two panels
    // would sit on top of each other, so the look waits this scene out.
    if (_showCompositions) return;
    _filterTimer?.cancel();
    setState(() => _showFilters = true);
    _filterTimer = Timer(const Duration(seconds: 8), () {
      if (mounted) setState(() => _showFilters = false);
    });
  }

  /// The whole point of the assistant is that the user can hold the phone up
  /// and let it finish the shot. Once recognition reports a stable, aligned
  /// frame the shutter fires by itself.
  void _syncAutoCapture(bool ready) {
    final FlutterCameraController? camera = _camera;
    final bool armed = ready &&
        !_delivered &&
        !_capturing &&
        !_processing &&
        !_zoomBusy &&
        camera != null &&
        camera.value.isInitialized;
    if (!armed) {
      _autoCaptureTimer?.cancel();
      _autoCaptureTimer = null;
      return;
    }
    if (_autoCaptureTimer != null) return;
    _autoCaptureTimer = Timer(const Duration(milliseconds: 420), () {
      _autoCaptureTimer = null;
      if (!mounted || !_guidance.state.guidanceReady) return;
      unawaited(_takePhoto());
    });
  }

  @override
  Widget build(BuildContext context) {
    final CameraGuidanceState state = _guidance.state;
    final FlutterCameraController? camera = _camera;
    return Scaffold(
      backgroundColor: Colors.black,
      body: Stack(
        fit: StackFit.expand,
        children: <Widget>[
          if (camera != null && camera.value.isInitialized)
            Positioned.fill(child: _buildPreview(camera, state))
          else
            ListenableBuilder(
                listenable: _guidance,
                builder: (_, __) => _buildCameraPlaceholder(_guidance.state)),
          IgnorePointer(
            child: AnimatedOpacity(
              opacity: _flash ? 0.72 : 0,
              duration: const Duration(milliseconds: 110),
              child: const ColoredBox(color: Colors.white),
            ),
          ),
          SafeArea(
            child: Stack(
              fit: StackFit.expand,
              children: <Widget>[
                // 自由辅助拍照拍完不再自动带回聊天，取景页需要自己的出口；
                // Agent 计划的会话同样允许用户中途取消（pop(null) 即取消）。
                Positioned(top: 10, left: 16, child: _buildBackButton()),
                Positioned(
                  top: 10,
                  left: 68,
                  right: 16,
                  child: Center(
                    child: ListenableBuilder(
                        listenable: _guidance,
                        builder: (_, __) => CameraCoachCard(
                            state: _guidance.state,
                            hint: _guidance.hintMessage,
                            step: _stepText(_guidance.state))),
                  ),
                ),
                _buildToast(),
                _buildCompositionSheet(),
                _buildCueCard(),
                _buildFilterBar(),
                _buildLessonCard(),
                ListenableBuilder(
                    listenable: _guidance,
                    builder: (_, __) => _buildBottom(_guidance.state)),
              ],
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildPreview(
    FlutterCameraController camera,
    CameraGuidanceState state,
  ) {
    final Size frame = _frameSize(camera);
    return LayoutBuilder(builder: (_, BoxConstraints constraints) {
      // Cover, not contain: the viewfinder always fills the phone. The frame
      // box keeps its real aspect ratio and simply overflows the screen.
      final Size fitted =
          applyBoxFit(BoxFit.cover, frame, constraints.biggest).destination;
      return Stack(
        fit: StackFit.expand,
        clipBehavior: Clip.hardEdge,
        children: <Widget>[
          Center(
            child: SizedBox(
              width: fitted.width,
              height: fitted.height,
              child: GestureDetector(
                behavior: HitTestBehavior.opaque,
                onTapDown: (TapDownDetails d) =>
                    unawaited(_focusAtPoint(d.localPosition, fitted)),
                onDoubleTap: () =>
                    setState(() => _showCompositions = !_showCompositions),
                onLongPress: () => setState(() => _showCues = !_showCues),
                onVerticalDragUpdate: (DragUpdateDetails d) {
                  if (_focusAt != null) {
                    unawaited(_nudgeExposure(-d.delta.dy / 120));
                  }
                },
                child: Stack(fit: StackFit.expand, children: <Widget>[
                  RepaintBoundary(child: camera.buildPreview()),
                  ListenableBuilder(
                      listenable: _guidance,
                      builder: (_, __) => CameraGuidanceOverlay(
                          state: _guidance.state,
                          referenceImageBytes: _referenceBytes,
                          template: _activeTemplate)),
                  _buildFocusIndicator(fitted),
                ]),
              ),
            ),
          ),
        ],
      );
    });
  }

  /// The camera reports its preview buffer in sensor order, which is landscape
  /// on nearly every phone. Normalizing to a short/long side pair keeps the
  /// surface undistorted whether the platform reports 1280x720 or 720x1280.
  Size _frameSize(FlutterCameraController camera) {
    final Size? raw = camera.value.previewSize;
    final double longSide =
        raw == null ? 16 : math.max(raw.width, raw.height).toDouble();
    final double shortSide =
        raw == null ? 9 : math.min(raw.width, raw.height).toDouble();
    final bool portrait =
        MediaQuery.orientationOf(context) == Orientation.portrait;
    if (longSide <= 0 || shortSide <= 0) {
      return portrait ? const Size(9, 16) : const Size(16, 9);
    }
    return portrait ? Size(shortSide, longSide) : Size(longSide, shortSide);
  }

  /// The agent's plan step, when the session is a scripted shot.
  String? _stepText(CameraGuidanceState state) {
    final CameraGuidanceStep? step = _guidance.currentStep;
    if (step == null) return null;
    return state.stepCount > 1
        ? "${state.stepIndex + 1}/${state.stepCount} · ${step.instruction}"
        : step.instruction;
  }

  Widget _buildFocusIndicator(Size surface) {
    final Offset? at = _focusAt;
    if (at == null) return const SizedBox.shrink();
    return Positioned(
      left: at.dx * surface.width - 34,
      top: at.dy * surface.height - 34,
      child: IgnorePointer(
        child: Column(
          children: <Widget>[
            Container(
              width: 68,
              height: 68,
              decoration: BoxDecoration(
                border: Border.all(color: const Color(0xFFFFD166), width: 1.4),
                borderRadius: BorderRadius.circular(6),
              ),
            ),
            const SizedBox(height: 6),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 3),
              decoration: BoxDecoration(
                color: Colors.black.withValues(alpha: 0.5),
                borderRadius: BorderRadius.circular(10),
              ),
              child: Text(
                _exposureOffset == 0
                    ? "上下拖调亮度"
                    : "${_exposureOffset > 0 ? "+" : ""}"
                        "${_exposureOffset.toStringAsFixed(1)}",
                style: const TextStyle(color: Colors.white70, fontSize: 10),
              ),
            ),
          ],
        ),
      ),
    );
  }

  /// Leave the viewfinder. Free sessions keep every already-saved photo; an
  /// Agent-driven session that exits here counts as cancelled upstream.
  Widget _buildBackButton() {
    return _glassButton(Icons.close, () => Navigator.of(context).maybePop());
  }

  Widget _buildToast() {
    final String? text = _toast;
    if (text == null) return const SizedBox.shrink();
    return Positioned(
      left: 24,
      right: 24,
      bottom: 188,
      child: IgnorePointer(
        child: Center(
          child: Container(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 9),
            decoration: BoxDecoration(
              color: Colors.black.withValues(alpha: 0.62),
              borderRadius: BorderRadius.circular(14),
            ),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                Text(
                  text,
                  style: const TextStyle(
                    color: Colors.white,
                    fontSize: 13,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                if (_toastDetail != null) ...<Widget>[
                  const SizedBox(height: 2),
                  Text(
                    _toastDetail!,
                    style: const TextStyle(color: Colors.white60, fontSize: 11),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }

  /// Framing choices, opened with a double tap on the viewfinder.
  Widget _buildCompositionSheet() {
    if (!_showCompositions) return const SizedBox.shrink();
    return Positioned(
      left: 16,
      right: 16,
      bottom: 104,
      child: ListenableBuilder(
        listenable: _guidance,
        builder: (_, __) {
          final List<CompositionCandidate> candidates =
              _guidance.compositionCandidates;
          if (candidates.isEmpty) return const SizedBox.shrink();
          // Template choices ride along in the same sheet: nothing new on
          // the viewfinder, one double tap reaches both.
          final List<CompositionTemplate> templates =
              <CompositionTemplate>[
            CompositionTemplate.auto,
            ...CompositionTemplates.forScene(_guidance.state.sceneType),
          ].toList();
          return CompositionSheet(
            candidates: candidates,
            selected: _guidance.selectedComposition,
            currentTitle: _guidance.selectedComposition == null
                ? _guidance.state.compositionTitle
                : null,
            templates: templates,
            activeTemplate: _activeTemplate,
            onTemplateSelected: (CompositionTemplate template) {
              setState(() {
                _templateOverride =
                    template == CompositionTemplate.auto ? null : template;
                _showCompositions = false;
              });
            },
            onSelected: (CompositionKind kind) {
              _guidance.selectComposition(kind);
              setState(() => _showCompositions = false);
            },
          );
        },
      ),
    );
  }

  /// Lines the photographer can say out loud, opened with a long press.
  Widget _buildCueCard() {
    if (!_showCues) return const SizedBox.shrink();
    return Positioned(
      left: 16,
      right: 16,
      bottom: 104,
      child: ListenableBuilder(
        listenable: _guidance,
        builder: (_, __) {
          final List<CoachingCue> cues =
              CoachingCues.forScene(_guidance.state.sceneType);
          if (cues.isEmpty) return const SizedBox.shrink();
          return CoachingCueCard(
            cues: cues,
            selfie: _lenses.isNotEmpty &&
                _lenses[_lensIndex].lensDirection == CameraLensDirection.front,
          );
        },
      ),
    );
  }

  /// Three suggested looks, shown once per scene and gone after eight
  /// seconds if nobody touches them.
  Widget _buildFilterBar() {
    if (!_showFilters) return const SizedBox.shrink();
    return Positioned(
      left: 0,
      right: 0,
      bottom: 100,
      child: Center(
        child: ListenableBuilder(
          listenable: _guidance,
          builder: (_, __) {
            final SceneSignals? signals =
                _guidance.state.detection?.sceneSignals;
            final List<FilterRecommendation> picks =
                FilterRecommender.recommend(
              _guidance.state.sceneType,
              brightness: signals?.brightness ?? 0.5,
              backlit: signals?.backlit ?? false,
            );
            return FilterRecommendationBar(
              recommendations: picks,
              current: _preset,
              onSelected: (PhotoPreset preset) {
                setState(() {
                  _preset = preset;
                  _showFilters = false;
                });
                unawaited(PhotoPresetStore.save(preset));
              },
            );
          },
        ),
      ),
    );
  }

  /// The after-shot lesson: what framing was used and why it works.
  Widget _buildLessonCard() {
    final CompositionCandidate? lesson = _lesson;
    if (lesson == null) return const SizedBox.shrink();
    return Positioned(
      left: 16,
      right: 16,
      top: 84,
      child: CompositionLessonCard(
        candidate: lesson,
        score: _lessonScore,
        onDismiss: () => setState(() => _lesson = null),
      ),
    );
  }

  void _showLesson() {
    final CameraGuidanceState state = _guidance.state;
    final CompositionCandidate? used = state.selectedCandidate ??
        (state.compositionCandidates.isEmpty
            ? null
            : state.compositionCandidates.first);
    if (used == null) return;
    final SceneSignals? signals = state.detection?.sceneSignals;
    final PhotoScore score = PhotoScorer.score(PhotoScoreInput(
      alignmentProgress: state.alignment?.progress ?? 0,
      stabilityProgress: state.stabilityProgress,
      horizonRadians: state.horizonRadians,
      brightness: signals?.brightness ?? 0.5,
      backlit: signals?.backlit ?? false,
    ));
    _lessonTimer?.cancel();
    setState(() {
      _lesson = used;
      _lessonScore = score.total;
    });
    _lessonTimer = Timer(const Duration(seconds: 6), () {
      if (mounted) setState(() => _lesson = null);
    });
  }

  Widget _buildBottom(CameraGuidanceState state) {
    return Positioned(
      left: 16,
      right: 16,
      bottom: 6,
      child: SizedBox(
        height: 84,
        child: Stack(
          children: <Widget>[
            Align(
              alignment: Alignment.centerLeft,
              child: _buildGalleryButton(),
            ),
            Align(alignment: Alignment.center, child: _buildShutter(state)),
            Align(
              alignment: Alignment.centerRight,
              child: _buildLensSwitch(),
            ),
          ],
        ),
      ),
    );
  }

  /// Flip-lens control, anchored bottom-right where a camera app keeps it.
  Widget _buildLensSwitch() {
    return _glassButton(
      Icons.cameraswitch_outlined,
      _lenses.length > 1 ? _switchLens : null,
      size: 48,
    );
  }

  Widget _buildGalleryButton() {
    final CameraShot? last = _shots.isEmpty ? null : _shots.last;
    final Uint8List? thumb = _galleryThumb ?? last?.thumbnail;
    return GestureDetector(
      onTap: () => unawaited(_openGallery()),
      onLongPress: _shots.isEmpty ? null : () => unawaited(_openSheet()),
      child: Container(
        width: 54,
        height: 54,
        clipBehavior: Clip.antiAlias,
        decoration: BoxDecoration(
          borderRadius: BorderRadius.circular(10),
          border: Border.all(color: Colors.white.withValues(alpha: 0.55)),
        ),
        child: Stack(
          fit: StackFit.expand,
          children: <Widget>[
            if (thumb != null)
              Image.memory(thumb, fit: BoxFit.cover, gaplessPlayback: true)
            else
              const Icon(Icons.photo_library_outlined,
                  color: Colors.white, size: 22),
            if (_processing)
              const ColoredBox(
                color: Color(0x88000000),
                child: Center(
                  child: SizedBox(
                    width: 16,
                    height: 16,
                    child: CircularProgressIndicator(
                      strokeWidth: 1.6,
                      color: Colors.white,
                    ),
                  ),
                ),
              ),
            if (_shots.isNotEmpty)
              Positioned(
                right: 3,
                bottom: 3,
                child: Container(
                  padding:
                      const EdgeInsets.symmetric(horizontal: 5, vertical: 1),
                  decoration: BoxDecoration(
                    color: Colors.black54,
                    borderRadius: BorderRadius.circular(8),
                  ),
                  child: Text(
                    "${_shots.length}",
                    style: const TextStyle(color: Colors.white, fontSize: 9),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }

  Widget _buildShutter(CameraGuidanceState state) {
    final bool enabled = state.canCapture && !_processing;
    final bool ready = state.guidanceReady;
    return GestureDetector(
      onTap: enabled ? () => unawaited(_takePhoto()) : null,
      behavior: HitTestBehavior.opaque,
      child: SizedBox(
        width: 84,
        height: 84,
        child: Center(
          child: AnimatedContainer(
            duration: const Duration(milliseconds: 160),
            width: 70,
            height: 70,
            decoration: BoxDecoration(
              shape: BoxShape.circle,
              color: enabled ? Colors.white : Colors.white24,
              border: Border.all(
                color: ready
                    ? _accent.withValues(alpha: 0.95)
                    : Colors.white.withValues(alpha: 0.92),
                width: ready ? 3 : 4,
              ),
            ),
            child: Icon(
              Icons.camera_alt,
              color: enabled ? Colors.black : Colors.white54,
              size: 24,
            ),
          ),
        ),
      ),
    );
  }

  Widget _glassButton(
    IconData icon,
    VoidCallback? onTap, {
    bool active = false,
    double size = 42,
  }) {
    return Material(
      color: active
          ? _accent.withValues(alpha: 0.9)
          : Colors.black.withValues(alpha: 0.38),
      shape: const CircleBorder(),
      child: InkWell(
        onTap: onTap,
        customBorder: const CircleBorder(),
        child: SizedBox(
          width: size,
          height: size,
          child: Icon(
            icon,
            color: active ? Colors.black : Colors.white,
            size: 20,
          ),
        ),
      ),
    );
  }

  Widget _buildCameraPlaceholder(CameraGuidanceState state) {
    final bool error = state.status == CameraGuidanceStatus.error ||
        state.status == CameraGuidanceStatus.permissionDenied;
    return Center(
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 40),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(
              error ? Icons.no_photography_outlined : Icons.camera_alt_outlined,
              color: Colors.white70,
              size: 40,
            ),
            const SizedBox(height: 14),
            Text(
              state.status == CameraGuidanceStatus.permissionDenied
                  ? "需要相机权限才能开始"
                  : state.errorMessage ?? "正在打开相机…",
              textAlign: TextAlign.center,
              style: const TextStyle(color: Colors.white, fontSize: 16),
            ),
            if (state.status ==
                CameraGuidanceStatus.permissionDenied) ...<Widget>[
              const SizedBox(height: 14),
              OutlinedButton(
                onPressed: () => unawaited(openAppSettings()),
                child: const Text("去设置开启"),
              ),
            ],
          ],
        ),
      ),
    );
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _focusTimer?.cancel();
    _toastTimer?.cancel();
    _zoomTimer?.cancel();
    _autoCaptureTimer?.cancel();
    _filterTimer?.cancel();
    _lessonTimer?.cancel();
    unawaited(_closeCamera());
    unawaited(_rollSubscription?.cancel());
    unawaited(_motionSubscription?.cancel());
    _horizon.dispose();
    _guidance
      ..removeListener(_onGuidanceChanged)
      ..dispose();
    super.dispose();
  }
}

typedef FlutterCameraController = CameraController;
