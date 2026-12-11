import "dart:async";
import "dart:math" as math;
import "dart:ui" as ui;

import "package:camera/camera.dart";
import "package:flutter/material.dart";
import "package:flutter/foundation.dart"
    show defaultTargetPlatform, TargetPlatform;
import "package:flutter/services.dart";
import "package:permission_handler/permission_handler.dart";
import "package:photo_manager/photo_manager.dart";

import "../../core/services/briefing_tts_api.dart";
import "../../core/services/tts_player.dart";
import "../../core/vision/pick_gallery_vision.dart";
import "../../core/vision/vision_image_compress.dart";
import "../../core/vision/vision_wire_frame.dart";
import "../gallery/album_page.dart";
import "../gallery/device_album_cache.dart";
import "auto_frame.dart";
import "capture_pipeline.dart";
import "camera_guidance_controller.dart";
import "auto_composition.dart";
import "camera_coach_card.dart";
import "camera_guidance_overlay.dart";
import "camera_guidance_plan.dart";
import "camera_guidance_state.dart";
import "coaching_cue_card.dart";
import "coaching_cues.dart";
import "composition_candidates.dart";
import "composition_sheet.dart";
import "composition_templates.dart";
import "film_drawer.dart";
import "film_lut.dart";
import "first_run_guide.dart";
import "guide_geometry.dart";
import "horizon_sensor.dart";
import "look_hint_bubble.dart";
import "look_presets.dart";
import "photo_auto_enhance.dart";
import "photo_saver.dart";
import "photo_score.dart";
import "photographer_profile.dart";
import "preview_coordinates.dart";
import "scene_guidance.dart";
import "shot_strip_sheet.dart";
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
  });

  /// Agent-provided shooting plan (docs §8.1). Null opens a normal camera.
  final CameraGuidancePlan? plan;
  final RealtimeVisionEngine? visionEngine;

  /// Reference frame the agent wants the user to match (docs §9.3).
  final Uint8List? referenceImageBytes;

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
  FlutterCameraController? _camera;
  List<CameraDescription> _lenses = const <CameraDescription>[];
  int _lensIndex = 0;

  final List<CameraShot> _shots = <CameraShot>[];

  /// Shots travelling to the gallery. The newest one feeds the corner
  /// thumbnail before its file even exists, which is what makes the shutter
  /// feel instant.
  late final CapturePipeline _pipeline;
  final PhotoSaver _saver = PhotoSaver();
  final List<PendingShot> _pending = <PendingShot>[];

  /// One id per guided session: burst frames and multi-step plans share it,
  /// which is what album burst grouping reconciles on.
  late final String _sessionId = "s-${DateTime.now().millisecondsSinceEpoch}";

  Uint8List? _referenceBytes;

  bool _openingCamera = false;
  int _cameraEpoch = 0;
  DeviceOrientation? _streamOrientation;

  /// Rotation actually applied to the stream. Tracking is reset only when this
  /// number changes — the orientation value itself flickers while the phone is
  /// held near vertical, and resetting on each flip moved the ring by itself.
  int? _streamRotation;
  bool _capturing = false;
  bool _flash = false;
  bool _delivered = false;
  double _zoom = 1;
  bool _canZoom = true;
  double _minZoom = 1;
  double _maxZoom = 1;
  bool _zoomBusy = false;
  Completer<void>? _zoomSettled;
  final AutoZoomPolicy _zoomPolicy = AutoZoomPolicy();
  final ZoomConvergence _zoomConvergence = ZoomConvergence();

  /// Identity of the framing the current zoom budget belongs to. The budget is
  /// re-armed only when this changes; a dropped detection frame is not a new
  /// framing and must not let the camera walk the zoom again.
  String? _zoomKey;
  Timer? _zoomTimer;
  Timer? _recoveryTimer;
  DateTime? _lastReadyHaptic;
  bool _wasReady = false;

  /// Pinch zoom: the gesture every phone user tries first.
  double _pinchBase = 1;
  DateTime? _manualZoomAt;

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
  Timer? _lessonTimer;

  /// The film look applied to the live preview and baked into the shot.
  FilmLook _look = FilmLooks.natural;
  double _lookStrength = 0.75;
  /// 实时调色用的亮度基准。它每 200ms 左右就会变一次，但只影响预览的
  /// 颜色矩阵，所以放在 ValueNotifier 里，让预览子树自己重建，而不是整页
  /// setState（那会把相机预览、取景覆盖层一起卷进来重画）。
  final ValueNotifier<double> _lookPivot = ValueNotifier<double>(0.5);
  bool _lookChosen = false;
  LookRecommendation? _recommendation;
  Timer? _bubbleTimer;
  bool _showFilmDrawer = false;
  DateTime? _lastLookUpdate;
  PhotoScene _lookScene = PhotoScene.unknown;

  /// Switchable personality. It changes candidate order, frame tightness, the
  /// default stock and the coaching voice — not just the chip colour.
  PhotographerProfile _profile = PhotographerProfiles.documentary;

  /// The film strip of this session, opened from the corner thumbnail. It is
  /// a half sheet so the viewfinder and the shutter stay where they were.
  bool _showShotStrip = false;

  /// Three-step coaching, shown once and never again.
  bool _showGuide = false;

  /// Held shutter. A burst is a burst of photos, not a judge of which is best:
  /// every frame is kept and grouped by session, the way a camera rolls.
  bool _bursting = false;
  int _burstCount = 0;

  /// Spoken coaching for assisted shoots (someone else holds the phone).
  bool _voiceOn = false;
  DateTime? _lastVoiceAt;

  /// Optional local portrait retouch. Default off: it is a deliberate choice,
  /// not something the camera does behind the user's back.
  bool _retouchOn = false;

  /// A frame analysis good enough to drive the preview matrix. The numbers come
  /// from the same 384px frame the vision pipeline already converts.
  PhotoAnalysis get _liveAnalysis {
    final SceneSignals? signals = _guidance.state.detection?.sceneSignals;
    return PhotoAnalysis(
      brightness: _lookPivot.value,
      contrast: signals?.contrast ?? 0.2,
      saturation: signals?.saturation ?? 0.3,
      warmth: signals?.warmth ?? 0,
      clippedHighlights: 0,
    );
  }

  /// The numbers frozen when the shutter is pressed. Preview and saved bytes
  /// are produced from this one object, so they cannot disagree.
  LookSnapshot get _lookSnapshot {
    final PhotoAnalysis analysis = _liveAnalysis;
    final PhotoAdjustments raw = _look.adjustmentsFor(analysis);
    final double s = _lookStrength.clamp(0.0, 1.0);
    final PhotoAdjustments scaled = PhotoAdjustments(
      exposure: 1 + (raw.exposure - 1) * s,
      contrast: 1 + (raw.contrast - 1) * s,
      saturation: 1 + (raw.saturation - 1) * s,
      warmth: raw.warmth * s,
    );
    return LookSnapshot(
      look: _look,
      adjustments: scaled,
      pivot: _lookPivot.value,
      settings: FilmRenderSettings.fromLook(_look),
    );
  }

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
    _look = _profile.film;
    _guidance = CameraGuidanceController(
      plan: widget.plan,
      profile: _profile,
      visionEngine: widget.visionEngine ?? MediaPipeVisionEngine(),
    )..addListener(_onGuidanceChanged);
    _horizon = HorizonSensor()..start();
    _rollSubscription = _horizon.rollRadians.listen(_guidance.submitDeviceRoll);
    _motionSubscription = _horizon.motion.listen(_guidance.submitMotion);
    _zoomTimer = Timer.periodic(
        const Duration(milliseconds: 80), (_) => unawaited(_tickAutoZoom()));
    // The coach layer waits for the first frame, otherwise it covers the
    // permission dialog that is already on screen.
    unawaited(Future<void>.delayed(const Duration(milliseconds: 700), () async {
      if (!mounted) return;
      if (await FirstRunGuide.shouldShow()) {
        if (mounted) setState(() => _showGuide = true);
      }
    }));
    _pipeline = CapturePipeline(saver: _saver);
    // After the camera permission dialog, not during it: recovery asks for the
    // photo library, and two system dialogs at once is how users say no.
    _recoveryTimer = Timer(const Duration(seconds: 2), () {
      unawaited(_pipeline.recover());
    });
    // Let the camera permission dialog land first; the gallery permission then
    // follows once the viewfinder is up.
    unawaited(Future<void>.delayed(
      const Duration(milliseconds: 600),
      _loadGalleryThumb,
    ));
    unawaited(_openCamera());
  }

  /// Reads the latest photo straight from the system library so the corner
  /// button shows the user's real gallery instead of an empty placeholder.
  Future<void> _loadGalleryThumb() async {
    try {
      if (!await _saver.ensurePermission()) return;
      // 相册页的网格缩略图是 340px；趁用户在取景这段时间先把首页备好，
      // 点「打开相册」时直接命中内存，不再一张张加载出来。
      unawaited(DeviceAlbumCache.instance.preload());
      final AssetEntity? latest = await DeviceAlbumCache.instance.latest();
      if (latest == null) return;
      final Uint8List? thumb = await DeviceAlbumCache.instance.thumb(
        latest,
        size: DeviceAlbumCache.cellThumbSize,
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
    // Only a real pause releases the camera. `inactive` fires for the
    // permission dialog, the control centre and the photo picker; tearing the
    // camera down there meant a 1-2s black screen every time the user came
    // back.
    if (state == AppLifecycleState.paused) {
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
    _zoomConvergence.reset();
    _zoomKey = null;
    _guidance.mirrorPreview = defaultTargetPlatform != TargetPlatform.iOS &&
        description.lensDirection == CameraLensDirection.front;
    _streamOrientation = null;
    _streamRotation = null;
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
    _guidance.onLensChanged();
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
      _horizon.setOrientation(orientationDegrees(orientation) * math.pi / 180);
    }
    // Only a real rotation change invalidates the aim lock. The camera plugin
    // reports orientation values that flicker while a phone is held near
    // vertical; resetting tracking on each flip was moving the ring by itself.
    final int rotation = cameraFrameRotation(
      ios: defaultTargetPlatform == TargetPlatform.iOS,
      front: camera.description.lensDirection == CameraLensDirection.front,
      sensorOrientation: camera.description.sensorOrientation,
      orientation: orientation,
    );
    if (_streamRotation != rotation) {
      _streamRotation = rotation;
      _guidance.resetTracking();
      _zoomPolicy.reset();
      _zoomConvergence.reset();
      _zoomKey = null;
      final RealtimeVisionEngine engine = _guidance.visionEngine;
      if (engine is MediaPipeVisionEngine) {
        engine.rotationDegrees = rotation;
        engine.resetObservations();
      }
    }
    _guidance.submitFrame(frame);
  }

  Future<void> _closeCamera() async {
    _cameraEpoch++;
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

  Future<void> _setZoom(double value, {bool automatic = false}) async {
    final FlutterCameraController? camera = _camera;
    if (camera == null || !camera.value.isInitialized || _capturing) {
      return;
    }
    if (_zoomBusy) return;
    // The automatic loop never magnifies past 3x; manual taps keep whatever
    // the device actually supports.
    if (automatic && value > 3.0) return;
    final double next = value.clamp(_minZoom, _maxZoom);
    _zoomBusy = true;
    _zoomSettled = Completer<void>();
    _guidance.submitZoomBusy(true);
    try {
      await camera.setZoomLevel(next);
      if (mounted && identical(camera, _camera)) {
        _zoom = next;
      }
    } catch (_) {
      _zoomPolicy.reset();
    } finally {
      _zoomBusy = false;
      _zoomSettled?.complete();
      _zoomSettled = null;
      _guidance.submitZoomBusy(false);
    }
  }

  Future<void> _tickAutoZoom() async {
    if (!mounted || _camera == null || _capturing || _zoomBusy) return;
    final CameraGuidanceState state = _guidance.state;
    if (!_guidance.isActivelyGuiding || !_canZoom || _showFilmDrawer) {
      _guidance.setZoomAdjusting(false);
      return;
    }
    final GuideAnchor? anchor = state.anchor;
    if (anchor == null) {
      _guidance.setZoomAdjusting(false);
      return;
    }
    // The budget belongs to one framing target. It is re-armed exactly when
    // the scene, the step or the anchor epoch changes — never on a dropped
    // frame, a stale tick or a drawer open.
    final String key =
        "${state.sceneType.name}|${state.stepIndex}|${anchor.epoch}";
    if (key != _zoomKey) {
      _zoomKey = key;
      _zoomConvergence.reset();
      _guidance.setZoomCapped(false);
    }
    // A detection gap is not a new framing: stop nudging, keep the lock.
    if (!state.trackingFresh || state.stale) {
      _guidance.setZoomAdjusting(false);
      return;
    }
    // Once the shot is locked, the focal length stays where it is.
    if (state.phase == GuidePhase.locked ||
        state.phase == GuidePhase.recognizing) {
      _guidance.setZoomAdjusting(false);
      return;
    }
    // A deliberate pinch wins for a few seconds; the camera only takes the
    // zoom back once the user stops touching it.
    final DateTime now = DateTime.now();
    if (_manualZoomAt != null &&
        now.difference(_manualZoomAt!) < const Duration(seconds: 3)) {
      _guidance.setZoomAdjusting(false);
      return;
    }
    final Rect? subject = state.detection?.subjectRect;
    final double? fill = AutoFrame.fillRatio(subject, anchor.frameRect);
    // Feed the loop the measurement first: it decides whether the last
    // command has landed yet and whether the lens is finally settled.
    _zoomConvergence.observe(fill, now);
    if (_zoomConvergence.converged) {
      _guidance.setZoomAdjusting(false);
      return;
    }
    if (!_zoomConvergence.ready(now)) return;
    final double? next = AutoFrame.nextZoom(
      scene: state.sceneType,
      subject: subject,
      frame: anchor.frameRect,
      anchor: anchor.center,
      current: _zoom,
      min: _minZoom,
      max: _maxZoom,
    );
    if (next == null) {
      // 镜头已经推到自动变焦上限，框却还是空的：这一步变焦真的做不到，
      // 继续发命令只是让画面反复抽动，改为让用户自己走近。
      final double ceiling = math.min(_maxZoom, AutoFrame.maxAutoZoom);
      final bool capped = subject != null &&
          fill != null &&
          (subject.center - anchor.center).distance <= 0.30 &&
          (fill - 1).abs() > AutoFrame.deadbandRatio &&
          _zoom >= ceiling - 0.02;
      _guidance.setZoomAdjusting(false);
      _guidance.setZoomCapped(capped);
      return;
    }
    _zoomConvergence.markCommand(now);
    _guidance.setZoomCapped(false);
    _guidance.setZoomAdjusting(true);
    await _setZoom(next, automatic: true);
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
    // Deliberately do NOT reset the zoom budget here. It belongs to the
    // framing target, and taking a picture is not a new target: re-arming it
    // made the lens walk right after the shot, which read as the picture
    // jumping on its own. A real target change re-arms it via [_zoomKey].
    // Freeze the look now: the photo must match what the user saw at this
    // instant, even if the scene finishes changing while it is processed.
    final LookSnapshot look = _lookSnapshot;
    final double tilt = _horizon.isAvailable ? -(_horizon.roll ?? 0) : 0;
    final CameraGuidanceState guided = _guidance.state;
    final SceneSignals? shotSignals = guided.detection?.sceneSignals;
    final PhotoScore shotScore = PhotoScorer.score(PhotoScoreInput(
      alignmentProgress: guided.alignment?.progress ?? 0,
      stabilityProgress: guided.stabilityProgress,
      horizonRadians: guided.horizonRadians,
      brightness: shotSignals?.brightness ?? 0.5,
      backlit: shotSignals?.backlit ?? false,
    ));
    setState(() => _flash = true);
    unawaited(HapticFeedback.mediumImpact());
    XFile? capture;
    try {
      await _zoomSettled?.future;
      if (camera.value.isStreamingImages) {
        try {
          await camera.stopImageStream();
        } catch (_) {
          // Already stopped.
        }
      }
      capture = await camera.takePicture();
    } on CameraException catch (error) {
      if (mounted) _guidance.setError(_cameraErrorMessage(error));
      return;
    } finally {
      _capturing = false;
      // The white veil lives exactly as long as the shutter call. Anything
      // longer and the user is staring at a processing screen.
      if (mounted) setState(() => _flash = false);
    }
    _resumeAnalysis(camera);
    final Uint8List bytes = await capture.readAsBytes();
    if (bytes.isEmpty) return;

    final PendingShot shot = await _pipeline.submit(
      bytes: bytes,
      look: look,
      straightenRadians: tilt,
      sessionId: _sessionId,
      score: shotScore.total,
      verdict: shotScore.verdict,
      sceneType: guided.sceneType.name,
      compositionTitle:
          guided.selectedCandidate?.title ?? guided.compositionTitle,
      retouch: _retouchOn && guided.sceneType == PhotoScene.portrait,
    );
    if (!mounted) return;
    setState(() => _pending.add(shot));
    shot.phase.addListener(() => _onShotPhase(shot));
    // A tiny shot can finish before the listener is attached.
    if (shot.isSettled) _onShotPhase(shot);
    unawaited(_guidance.recordCapture());
    _showLesson();
  }

  void _onShotPhase(PendingShot shot) {
    if (!mounted) return;
    if (shot.phase.value == ShotPhase.failed) {
      _showToast("保存失败", shot.message);
      setState(() {});
      return;
    }
    if (shot.phase.value != ShotPhase.saved) {
      setState(() {});
      return;
    }
    setState(() {
      _shots.add(CameraShot(
        bytes: shot.output ?? shot.bytes,
        original: shot.bytes,
        thumbnail: null,
        summary: "已保存",
        saveTarget: shot.target,
        path: shot.path,
        assetId: shot.target == PhotoSaveTarget.gallery ? shot.path : null,
        lookId: shot.look.look.id,
      ));
    });
    unawaited(_loadGalleryThumb());
    if (_isAgentSession &&
        (_guidance.currentStep == null || _guidance.isLastStep)) {
      _scheduleDeliver();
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

  /// The strip of this session, opened as a half sheet over the viewfinder.
  Future<void> _openSheet() async {
    if (_shots.isEmpty) return;
    setState(() {
      _showShotStrip = true;
      _showFilmDrawer = false;
    });
  }

  /// Bottom-left corner is the library. In a free session it reviews this
  /// session first and the whole album one tap further. With nothing shot yet
  /// it goes straight to the album instead of doing nothing.
  Future<void> _openGallery() async {
    if (!_isAgentSession) {
      if (_shots.isEmpty) {
        await AlbumPage.show(context);
        return;
      }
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
    final CameraGuidanceState state = _guidance.state;
    final bool ready = state.guidanceReady;
    final DateTime now = DateTime.now();
    if (ready &&
        !_wasReady &&
        (_lastReadyHaptic == null ||
            now.difference(_lastReadyHaptic!) > const Duration(seconds: 3))) {
      unawaited(HapticFeedback.selectionClick());
      _lastReadyHaptic = now;
      _speak("就是现在，按快门");
    }
    _wasReady = ready;
    _syncLookPreview(state, now);
    _syncLookRecommendation(state);
  }

  /// The preview runs on the same numbers the shot will use. Recomputing the
  /// matrix at 4Hz is enough: colour does not need 60fps, and rebuilding the
  /// camera preview every frame would fight the image stream.
  void _syncLookPreview(CameraGuidanceState state, DateTime now) {
    final double brightness =
        state.detection?.sceneSignals?.brightness ?? _lookPivot.value;
    if ((brightness - _lookPivot.value).abs() < 0.02 &&
        (_lastLookUpdate == null ||
            now.difference(_lastLookUpdate!) <
                const Duration(milliseconds: 220))) {
      return;
    }
    if (_lastLookUpdate != null &&
        now.difference(_lastLookUpdate!) < const Duration(milliseconds: 220)) {
      return;
    }
    _lastLookUpdate = now;
    _lookPivot.value = brightness.clamp(0.05, 0.95);
  }

  /// One bubble per scene, only while the user has not picked a stock by hand.
  void _syncLookRecommendation(CameraGuidanceState state) {
    final PhotoScene scene = state.sceneType;
    if (scene == PhotoScene.unknown || scene == _lookScene) return;
    _lookScene = scene;
    _recommendation = null;
    _bubbleTimer?.cancel();
    if (_lookChosen || _showFilmDrawer) return;
    final SceneSignals? signals = state.detection?.sceneSignals;
    final LookRecommendation base = FilmRecommender.recommend(
      sceneLabel: scene.label,
      brightness: signals?.brightness ?? 0.5,
      backlit: signals?.backlit ?? false,
    );
    // A profile that cares about this scene loads its own stock; the sentence
    // is rewritten in that profile's voice.
    final FilmLook look = _profile.preferredFilm(scene, fallback: base.look);
    final LookRecommendation pick = LookRecommendation(
      look: look,
      reason: _profile.copy(
        base.reason,
        reason: look.id == _profile.filmId && look.id != base.look.id
            ? "这是${_profile.name}模式的默认胶卷"
            : null,
      ),
    );
    setState(() => _recommendation = pick);
    _bubbleTimer = Timer(const Duration(seconds: 5), () {
      if (mounted && _recommendation?.look.id == pick.look.id) {
        setState(() => _recommendation = null);
      }
    });
  }

  void _acceptRecommendation() {
    final LookRecommendation? pick = _recommendation;
    if (pick == null) return;
    _applyLook(pick.look, chosen: true);
    setState(() => _recommendation = null);
    _bubbleTimer?.cancel();
  }

  void _applyLook(FilmLook look, {required bool chosen}) {
    setState(() {
      _look = look;
      _lookChosen = _lookChosen || chosen;
    });
    _showToast(look.name, "已应用到画面");
  }

  /// Holding the shutter rolls frames. Every frame is kept: silently throwing
  /// away eight of nine photos is worse than no burst at all.
  Future<void> _stopBurst() async {
    _bursting = false;
  }

  Future<void> _startBurst() async {
    if (_bursting) return;
    _bursting = true;
    _burstCount = 0;
    if (mounted) setState(() {});
    while (_bursting && _burstCount < 10 && mounted) {
      while (_capturing && mounted) {
        await Future<void>.delayed(const Duration(milliseconds: 40));
      }
      if (!_bursting || !mounted) break;
      await _takePhoto();
      _burstCount += 1;
      await Future<void>.delayed(const Duration(milliseconds: 220));
    }
    final int total = _burstCount;
    _bursting = false;
    _burstCount = 0;
    if (!mounted) return;
    setState(() {});
    if (total > 1) _showToast("连拍 $total 张", "已按顺序存入相册");
  }

  /// Speech only exists for the person being photographed. Every phrase is
  /// short, and a failed request simply means silence — the screen always
  /// says the same thing.
  void _speak(String text) {
    if (!_voiceOn) return;
    final DateTime now = DateTime.now();
    if (_lastVoiceAt != null &&
        now.difference(_lastVoiceAt!) < const Duration(milliseconds: 2200)) {
      return;
    }
    _lastVoiceAt = now;
    unawaited(() async {
      try {
        final String? audio = await BriefingTtsApi.fetchSpeech(
          text,
          timeout: const Duration(seconds: 4),
        );
        if (audio == null || audio.isEmpty || !mounted) return;
        await TtsPlayer.instance.playFromBase64(audio);
      } catch (_) {
        // Silence is an acceptable outcome for a convenience feature.
      }
    }());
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
            Positioned.fill(
              child: AnimatedPadding(
                duration: const Duration(milliseconds: 200),
                curve: Curves.easeOutCubic,
                padding: EdgeInsets.only(
                  bottom: _showFilmDrawer ? FilmDrawer.height : 0,
                ),
                child: _buildPreview(camera, state),
              ),
            )
          else
            ListenableBuilder(
                listenable: _guidance,
                builder: (_, __) => _buildCameraPlaceholder(_guidance.state)),
          IgnorePointer(
            child: AnimatedOpacity(
              opacity: _flash ? 0.22 : 0,
              duration: const Duration(milliseconds: 80),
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
                  right: 16,
                  child: _buildVoiceButton(),
                ),
                Positioned(
                  top: 10,
                  left: 62,
                  right: 100,
                  child: Center(
                    child: ListenableBuilder(
                        listenable: _guidance,
                        builder: (_, __) => CameraCoachCard(
                            state: _guidance.state,
                            hint: _guidance.hintMessage == null
                                ? null
                                : _profile.copy(_guidance.hintMessage!),
                            step: _stepText(_guidance.state))),
                  ),
                ),
                _buildProfileChip(),
                _buildToast(),
                _buildCompositionSheet(),
                _buildCueCard(),
                _buildLessonCard(),
                _buildLookBubble(),
                _buildFilmDrawer(),
                _buildShotStrip(),
                ListenableBuilder(
                    listenable: _guidance,
                    builder: (_, __) => _buildBottom(_guidance.state)),
                if (_showGuide)
                  FirstRunGuide(
                      onDone: () => setState(() => _showGuide = false)),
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
      // The alignment test must measure the same surface the overlay paints on
      // — that is [fitted], not the cropped viewport. Passing the visible box
      // made the drawn ring and the judgement ring two different circles.
      _guidance.setViewport(fitted);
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
                onTapDown: (TapDownDetails d) {
                  if (_showFilmDrawer) {
                    setState(() => _showFilmDrawer = false);
                    return;
                  }
                  // A tap on the tracked subject locks it; an empty tap still
                  // focuses, exactly like a system camera.
                  if (_guidance.lockSubjectAt(d.localPosition, fitted)) {
                    return;
                  }
                  unawaited(_focusAtPoint(d.localPosition, fitted));
                },
                onDoubleTap: () =>
                    setState(() => _showCompositions = !_showCompositions),
                onLongPress: () => setState(() => _showCues = !_showCues),
                onScaleStart: (ScaleStartDetails d) {
                  _pinchBase = _zoom;
                },
                onScaleUpdate: (ScaleUpdateDetails d) {
                  if (d.pointerCount < 2 || !_canZoom) return;
                  _manualZoomAt = DateTime.now();
                  final double next =
                      (_pinchBase * d.scale).clamp(_minZoom, _maxZoom);
                  if ((next - _zoom).abs() > 0.01) {
                    unawaited(_setZoom(next));
                  }
                },
                onVerticalDragUpdate: (DragUpdateDetails d) {
                  if (_focusAt != null) {
                    unawaited(_nudgeExposure(-d.delta.dy / 120));
                  }
                },
                child: Stack(fit: StackFit.expand, children: <Widget>[
                  _buildFilteredPreview(camera),
                  ListenableBuilder(
                      listenable: _guidance,
                      builder: (_, __) => CameraGuidanceOverlay(
                          state: _guidance.state,
                          referenceImageBytes: _referenceBytes,
                          template:
                              _templateOverride ?? CompositionTemplate.auto)),
                  _buildFocusIndicator(fitted),
                ]),
              ),
            ),
          ),
        ],
      );
    });
  }

  /// The live film look. The matrix comes from the same [LookSnapshot] the
  /// capture pipeline will use, so the saved photo matches this frame.
  Widget _buildFilteredPreview(FlutterCameraController camera) {
    final Widget preview = RepaintBoundary(child: camera.buildPreview());
    // 只让这一小块跟着亮度基准重建：相机画面本身作为 child 原样复用。
    return ValueListenableBuilder<double>(
      valueListenable: _lookPivot,
      child: preview,
      builder: (_, __, Widget? child) {
        final Widget source = child ?? preview;
        final LookSnapshot snapshot = _lookSnapshot;
        if (snapshot.isIdentity) return source;
        final Widget graded = ColorFiltered(
          colorFilter: ColorFilter.matrix(snapshot.previewMatrix),
          child: source,
        );
        final FilmRenderSettings settings = snapshot.settings;
        if (settings.grain <= 0 && settings.vignette <= 0) return graded;
        return Stack(
          fit: StackFit.expand,
          children: <Widget>[
            graded,
            if (settings.grain > 0)
              _GrainOverlay(
                intensity: settings.grain,
                seed: _look.id.hashCode,
              ),
            if (settings.vignette > 0)
              _VignetteOverlay(strength: settings.vignette),
          ],
        );
      },
    );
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
          final List<CompositionTemplate> templates = <CompositionTemplate>[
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
  /// One bubble of film advice inside the viewfinder. It is the only piece of
  /// filter copy on screen; the stock itself is already in the picture.
  Widget _buildLookBubble() {
    final LookRecommendation? pick = _recommendation;
    if (pick == null) return const SizedBox.shrink();
    return Positioned(
      top: 96,
      left: 24,
      right: 24,
      child: Center(
        child: LookHintBubble(
          recommendation: pick,
          onAccept: _acceptRecommendation,
        ),
      ),
    );
  }

  /// The film drawer. It sits in the black strip and the preview shrinks above
  /// it, so no part of the picture is ever hidden.
  Widget _buildFilmDrawer() {
    if (!_showFilmDrawer) return const SizedBox.shrink();
    return Positioned(
      left: 0,
      right: 0,
      bottom: 0,
      child: FilmDrawer(
        looks: FilmLooks.all,
        current: _look,
        strength: _lookStrength,
        onSelected: (FilmLook look) => _applyLook(look, chosen: true),
        onStrength: (double value) {
          setState(() => _lookStrength = value.clamp(0.0, 1.0));
        },
        onClear: () => _applyLook(FilmLooks.original, chosen: true),
        onCollapse: () => setState(() => _showFilmDrawer = false),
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
      bottom: _showFilmDrawer
          ? FilmDrawer.height + 6
          : (_showShotStrip ? ShotStripSheet.height + 6 : 6),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          _buildZoomCapsule(),
          const SizedBox(height: 10),
          SizedBox(
            height: 84,
            child: Stack(
              children: <Widget>[
                Align(
                  alignment: Alignment.centerLeft,
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      _buildGalleryButton(),
                      if (state.sceneType == PhotoScene.portrait) ...<Widget>[
                        const SizedBox(width: 8),
                        _buildRetouchButton(),
                      ],
                    ],
                  ),
                ),
                Align(alignment: Alignment.center, child: _buildShutter(state)),
                Align(
                  alignment: Alignment.centerRight,
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      _buildFilmButton(),
                      const SizedBox(width: 8),
                      _buildLensSwitch(),
                    ],
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }

  /// The focal lengths the phone actually has, in the language phones use:
  /// one capsule holding `1× 2× 3×`, the active one in white. The taps are
  /// the labels themselves — three separate pills inside one pill reads as
  /// three buttons competing instead of one control.
  Widget _buildZoomCapsule() {
    if (!_canZoom || _maxZoom <= 1.05) return const SizedBox.shrink();
    final List<double> stops = <double>[
      if (_minZoom <= 0.65) 0.5,
      1,
      if (_maxZoom >= 1.9) 2,
      if (_maxZoom >= 2.9) 3,
    ];
    // Only an in-between value gets its own slot (the camera is mid-converge).
    // When the lens sits on a real stop, repeating it is noise.
    final bool between =
        stops.every((double stop) => (_zoom - stop).abs() > 0.12);
    // Frosted glass: the picture stays visible through the control, so the
    // chips read as an overlay on the scene rather than a sticker on top of
    // it. Same position phones converged on — centred just above the shutter.
    return ClipRRect(
      borderRadius: BorderRadius.circular(14),
      child: BackdropFilter(
        filter: ui.ImageFilter.blur(sigmaX: 14, sigmaY: 14),
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 3),
          decoration: BoxDecoration(
            color: Colors.white.withValues(alpha: 0.14),
            borderRadius: BorderRadius.circular(14),
            border: Border.all(
              color: Colors.white.withValues(alpha: 0.30),
              width: 0.8,
            ),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              for (final double stop in stops)
                _ZoomChip(
                  value: stop,
                  active: (_zoom - stop).abs() < 0.08,
                  onTap: () => unawaited(_setZoom(stop)),
                ),
              if (between) _ZoomChip(value: _zoom, active: true, onTap: () {}),
            ],
          ),
        ),
      ),
    );
  }

  /// Portrait-only retouch toggle. It only appears when a person is actually
  /// being photographed, so the viewfinder stays uncluttered otherwise.
  Widget _buildRetouchButton() {
    return _glassButton(
      Icons.face_retouching_natural,
      () {
        setState(() => _retouchOn = !_retouchOn);
        _showToast(
          _retouchOn ? "人像精修 开" : "人像精修 关",
          _retouchOn ? "拍完自动磨皮、提亮、轻虚化背景" : null,
        );
      },
      active: _retouchOn,
      size: 42,
    );
  }

  /// The stock picker. A camera's filter entry belongs with the capture
  /// controls, not in the top bar: it sits bottom-right next to the lens
  /// switch, where thumbs already are.
  Widget _buildFilmButton() {
    return Material(
      color: _showFilmDrawer
          ? _accent.withValues(alpha: 0.9)
          : Colors.black.withValues(alpha: 0.38),
      shape: const CircleBorder(),
      child: InkWell(
        onTap: () => setState(() {
          _showFilmDrawer = !_showFilmDrawer;
          _showShotStrip = false;
        }),
        customBorder: const CircleBorder(),
        child: SizedBox(
          width: 42,
          height: 42,
          child: Center(
            child: CustomPaint(
              size: const Size(20, 18),
              painter: _FilterGlyphPainter(
                color: _showFilmDrawer ? Colors.black : Colors.white,
              ),
            ),
          ),
        ),
      ),
    );
  }

  /// The personality chip. One tap cycles, long press explains what will
  /// change. It sits just under the top bar so the viewfinder keeps its centre
  /// clear.
  Widget _buildProfileChip() {
    return Positioned(
      top: 62,
      right: 16,
      child: GestureDetector(
        onTap: _cycleProfile,
        onLongPress: _showProfileIntro,
        child: Container(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
          decoration: BoxDecoration(
            color: Colors.black.withValues(alpha: 0.42),
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: _accent.withValues(alpha: 0.35)),
          ),
          child: Text(
            _profile.name,
            style: const TextStyle(
              color: Colors.white,
              fontSize: 11,
              fontWeight: FontWeight.w600,
              letterSpacing: 0.5,
            ),
          ),
        ),
      ),
    );
  }

  void _cycleProfile() {
    final int index = PhotographerProfiles.all.indexOf(_profile);
    final PhotographerProfile next = PhotographerProfiles
        .all[(index + 1) % PhotographerProfiles.all.length];
    _applyProfile(next);
  }

  void _applyProfile(PhotographerProfile profile) {
    if (profile.id == _profile.id) return;
    setState(() {
      _profile = profile;
      _look = profile.film;
      _lookChosen = true;
      _recommendation = null;
    });
    _bubbleTimer?.cancel();
    _guidance.setProfile(profile);
    _showToast("${profile.name}模式", profile.tagline);
  }

  void _showProfileIntro() {
    showDialog<void>(
      context: context,
      builder: (BuildContext dialogContext) => AlertDialog(
        title: Text("${_profile.name}模式"),
        content: Text(
          "${_profile.tagline}\n\n"
          "构图优先：${_profile.compositionBias.isEmpty ? "自动" : _profile.compositionBias.map(_compositionName).join(" → ")}\n"
          "默认胶卷：${_profile.film.name}\n"
          "取景松紧：${_profile.zoomBias < 1 ? "留白更多" : "更紧凑"}\n"
          "提示语气：${_profile.copyTone == CopyTone.teach ? "解释原因" : "只说怎么做"}",
        ),
        actions: <Widget>[
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(),
            child: const Text("知道了"),
          ),
        ],
      ),
    );
  }

  static String _compositionName(CompositionKind kind) => switch (kind) {
        CompositionKind.fullBody => "全身",
        CompositionKind.halfBody => "半身",
        CompositionKind.thirds => "三分",
        CompositionKind.center => "居中",
        CompositionKind.environment => "环境",
        CompositionKind.closeUp => "特写",
        CompositionKind.skyRoom => "天空留白",
        CompositionKind.symmetry => "对称",
        CompositionKind.topDown => "俯拍",
      };

  /// Spoken coaching, only meaningful when the phone is handed to someone
  /// else. Off by default and one tap away, never a surprise voice.
  Widget _buildVoiceButton() {
    if (!_isAgentSession) return const SizedBox.shrink();
    return _glassButton(
      _voiceOn ? Icons.volume_up_rounded : Icons.volume_off_rounded,
      () {
        setState(() => _voiceOn = !_voiceOn);
        if (_voiceOn) _speak("我在看着，按我说的摆就好");
      },
      active: _voiceOn,
      size: 42,
    );
  }

  /// Flip-lens control, anchored bottom-right where a camera app keeps it.
  Widget _buildLensSwitch() {
    return _glassButton(
      // The glyph every phone camera uses for this: two arcs and a camera.
      Icons.flip_camera_ios_outlined,
      _lenses.length > 1 ? _switchLens : null,
      size: 48,
    );
  }

  /// The session's shots as a half sheet. Everything the user needs to review
  /// or re-grade is here; the full album is one tap further out.
  Widget _buildShotStrip() {
    if (!_showShotStrip) return const SizedBox.shrink();
    if (_shots.isEmpty) return const SizedBox.shrink();
    return Positioned(
      left: 0,
      right: 0,
      bottom: 0,
      child: ShotStripSheet(
        shots: List<CameraShot>.unmodifiable(_shots),
        onOpen: (int index) => unawaited(_openShot(index)),
        onOpenAlbum: () {
          setState(() => _showShotStrip = false);
          unawaited(AlbumPage.show(context));
        },
        onCollapse: () => setState(() => _showShotStrip = false),
      ),
    );
  }

  Future<void> _openShot(int index) async {
    if (index < 0 || index >= _shots.length) return;
    final bool changed = await showModalBottomSheet<bool>(
          context: context,
          isScrollControlled: true,
          backgroundColor: Colors.transparent,
          barrierColor: Colors.black.withValues(alpha: 0.55),
          builder: (_) => ShotLookSheet(shot: _shots[index], saver: _saver),
        ) ??
        false;
    if (!mounted || !changed) return;
    // Re-read the library thumbnail: the photo was replaced, not added.
    unawaited(_loadGalleryThumb());
  }

  Widget _buildGalleryButton() {
    final PendingShot? pending = _pending.isEmpty ? null : _pending.last;
    final Uint8List? thumb = pending?.bytes ??
        (_shots.isEmpty ? null : _shots.last.bytes) ??
        _galleryThumb;
    final int count = _shots.length + _pending.length;
    final ShotPhase? phase = pending?.phase.value;
    final bool saving = phase == ShotPhase.queued ||
        phase == ShotPhase.grading ||
        phase == ShotPhase.saving;
    return GestureDetector(
      onTap: () => unawaited(_openGallery()),
      onLongPress: count == 0 ? null : () => unawaited(_openSheet()),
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
              // Decoded natively off the UI thread; no extra isolate decode.
              Image.memory(
                thumb,
                fit: BoxFit.cover,
                cacheWidth: DeviceAlbumCache.cellThumbSize,
                gaplessPlayback: true,
              )
            else
              const Icon(Icons.photo_library_outlined,
                  color: Colors.white, size: 22),
            if (saving)
              Positioned(
                top: 3,
                right: 3,
                child: SizedBox(
                  width: 14,
                  height: 14,
                  child: CircularProgressIndicator(
                    strokeWidth: 2,
                    color: Colors.white.withValues(alpha: 0.9),
                  ),
                ),
              ),
            if (count > 0)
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
                    "$count",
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
    // Never disabled: a photo already being processed must not take the
    // shutter away. Only the camera API itself can briefly hold a tap.
    final bool enabled = state.canCapture;
    final bool ready = state.guidanceReady;
    final bool holding = state.status == CameraGuidanceStatus.aligned;
    final double progress = (state.stabilityProgress).clamp(0.0, 1.0);
    // The inner ring fills while the frame settles; once it closes the button
    // lights up. The shot itself is always a tap: no camera fires on its own.
    return GestureDetector(
      onTap: enabled ? () => unawaited(_takePhoto()) : null,
      onLongPressStart: enabled
          ? (_) {
              unawaited(HapticFeedback.heavyImpact());
              unawaited(_startBurst());
            }
          : null,
      onLongPressEnd: enabled ? (_) => unawaited(_stopBurst()) : null,
      behavior: HitTestBehavior.opaque,
      child: SizedBox(
        width: 88,
        height: 88,
        child: Stack(
          alignment: Alignment.center,
          children: <Widget>[
            if (ready || holding)
              SizedBox(
                width: 78,
                height: 78,
                child: CircularProgressIndicator(
                  value: progress,
                  strokeWidth: 2.6,
                  strokeCap: StrokeCap.round,
                  backgroundColor: Colors.transparent,
                  color: _accent,
                ),
              ),
            AnimatedContainer(
              duration: const Duration(milliseconds: 160),
              width: _bursting ? 58 : 66,
              height: _bursting ? 58 : 66,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                // A hollow ring, like a camera, not a button with an icon.
                color: _bursting
                    ? Colors.white.withValues(alpha: 0.82)
                    : Colors.transparent,
                border: Border.all(
                  color: enabled
                      ? Colors.white
                      : Colors.white.withValues(alpha: 0.35),
                  width: ready ? 5 : 3.4,
                ),
              ),
            ),
            if (ready)
              Container(
                width: 54,
                height: 54,
                decoration: BoxDecoration(
                  shape: BoxShape.circle,
                  color: _accent.withValues(alpha: 0.16),
                ),
              ),
          ],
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
    _bursting = false;
    _recoveryTimer?.cancel();
    _bubbleTimer?.cancel();
    _lessonTimer?.cancel();
    _pipeline.dispose();
    unawaited(_closeCamera());
    unawaited(_rollSubscription?.cancel());
    unawaited(_motionSubscription?.cancel());
    _horizon.dispose();
    _lookPivot.dispose();
    _guidance
      ..removeListener(_onGuidanceChanged)
      ..dispose();
    super.dispose();
  }
}

typedef FlutterCameraController = CameraController;

/// One focal length inside the shared capsule: a label, not a button. The
/// active stop is white and bold; the others are dimmed. No per-item
/// background — the capsule around them is the only container.
class _ZoomChip extends StatelessWidget {
  const _ZoomChip({
    required this.value,
    required this.active,
    required this.onTap,
  });

  final double value;
  final bool active;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final String label = value == value.roundToDouble()
        ? "${value.toInt()}×"
        : "${value.toStringAsFixed(1)}×";
    return GestureDetector(
      onTap: onTap,
      behavior: HitTestBehavior.opaque,
      child: AnimatedContainer(
        duration: const Duration(milliseconds: 140),
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
        child: Text(
          label,
          style: TextStyle(
            color: active ? Colors.white : Colors.white.withValues(alpha: 0.55),
            fontSize: 12,
            fontWeight: active ? FontWeight.w700 : FontWeight.w500,
            letterSpacing: 0.2,
            shadows: const <Shadow>[
              Shadow(color: Color(0x73000000), blurRadius: 2),
            ],
          ),
        ),
      ),
    );
  }
}

/// Preview grain. Kept very light (≤6%) and deterministic, so it reads as film
/// texture instead of video noise.
class _GrainOverlay extends StatelessWidget {
  const _GrainOverlay({required this.intensity, required this.seed});

  final double intensity;
  final int seed;

  @override
  Widget build(BuildContext context) {
    return IgnorePointer(
      child: CustomPaint(
        painter: _GrainPainter(
          alpha: (intensity.clamp(0.0, 1.0) * 0.06),
          seed: seed,
        ),
        size: Size.infinite,
      ),
    );
  }
}

class _GrainPainter extends CustomPainter {
  const _GrainPainter({required this.alpha, required this.seed});

  final double alpha;
  final int seed;

  @override
  void paint(Canvas canvas, Size size) {
    if (size.isEmpty) return;
    final math.Random random = math.Random(seed);
    final Paint light = Paint()
      ..color = Colors.white.withValues(alpha: alpha);
    final Paint dark = Paint()
      ..color = Colors.black.withValues(alpha: alpha * 0.85);
    final int count = (size.width * size.height / 2400).clamp(300, 1600).toInt();
    for (int i = 0; i < count; i += 1) {
      final Offset point = Offset(
        random.nextDouble() * size.width,
        random.nextDouble() * size.height,
      );
      canvas.drawCircle(
        point,
        0.4 + random.nextDouble() * 0.8,
        i.isEven ? light : dark,
      );
    }
  }

  @override
  bool shouldRepaint(covariant _GrainPainter oldDelegate) =>
      oldDelegate.alpha != alpha || oldDelegate.seed != seed;
}

/// Corner falloff, capped at 12% like the captured vignette.
class _VignetteOverlay extends StatelessWidget {
  const _VignetteOverlay({required this.strength});

  final double strength;

  @override
  Widget build(BuildContext context) {
    return IgnorePointer(
      child: DecoratedBox(
        decoration: BoxDecoration(
          gradient: RadialGradient(
            radius: 0.78,
            stops: const <double>[0.55, 1.0],
            colors: <Color>[
              const Color(0x00000000),
              Colors.black.withValues(
                alpha: (strength.clamp(0.0, 1.0) * 0.12),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// The three overlapping circles every phone camera uses for "colour/filter".
/// Drawn instead of picked from an icon font: the Material icon for this is a
/// half-frame camera, which reads as "switch camera", not "choose a stock".
class _FilterGlyphPainter extends CustomPainter {
  const _FilterGlyphPainter({required this.color});

  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final Paint fill = Paint()..style = PaintingStyle.fill;
    // Three circles sharing a centre, the way iOS draws its filter button:
    // small enough to overlap, so the glyph reads as one mark, not a cluster.
    final double r = size.height * 0.27;
    final Offset center = Offset(size.width / 2, size.height / 2);
    final double orbit = r * 0.62;
    fill.color = color.withValues(alpha: 0.45);
    canvas.drawCircle(center + Offset(-orbit, -orbit * 0.72), r, fill);
    fill.color = color.withValues(alpha: 0.65);
    canvas.drawCircle(center + Offset(orbit, -orbit * 0.72), r, fill);
    fill.color = color.withValues(alpha: 0.98);
    canvas.drawCircle(center + Offset(0, orbit * 0.78), r, fill);
    final Paint edge = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.2
      ..color = color.withValues(alpha: 0.95);
    canvas.drawCircle(center + Offset(0, orbit * 0.78), r, edge);
  }

  @override
  bool shouldRepaint(covariant _FilterGlyphPainter oldDelegate) =>
      oldDelegate.color != color;
}
