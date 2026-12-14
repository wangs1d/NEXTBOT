import "dart:async";
import "dart:math" as math;

import "package:camera/camera.dart";
import "package:flutter/foundation.dart"
    show defaultTargetPlatform, TargetPlatform;
import "package:flutter/material.dart";
import "package:flutter/services.dart";
import "package:permission_handler/permission_handler.dart";
import "package:photo_manager/photo_manager.dart";

import "../../core/vision/pick_gallery_vision.dart";
import "../../core/vision/vision_image_compress.dart";
import "../../core/vision/vision_wire_frame.dart";
import "../gallery/album_page.dart";
import "../gallery/device_album_cache.dart";
import "auto_composition.dart";
import "auto_frame.dart";
import "burst_controller.dart";
import "camera_coach_card.dart";
import "camera_guidance_controller.dart";
import "camera_guidance_overlay.dart";
import "camera_guidance_plan.dart";
import "camera_guidance_state.dart";
import "camera_tone_controller.dart";
import "camera_voice_coach.dart";
import "camera_zoom_control.dart";
import "camera_look_store.dart";
import "capture_pipeline.dart";
import "coaching_cue_card.dart";
import "coaching_cues.dart";
import "composition_candidates.dart";
import "composition_sheet.dart";
import "composition_templates.dart";
import "film_drawer.dart";
import "first_run_guide.dart";
import "horizon_sensor.dart";
import "look_hint_bubble.dart";
import "look_presets.dart";
import "low_light_enhance.dart";
import "photo_saver.dart";
import "photo_score.dart";
import "photographer_profile.dart";
import "preview_coordinates.dart";
import "scene_guidance.dart";
import "shot_strip_sheet.dart";
import "target_tracker.dart";
import "vision/mediapipe_vision_engine.dart";
import "vision/realtime_vision_engine.dart";

/// The camera surface.
///
/// Design rules taken from where camera apps have converged:
/// * The viewfinder is the interface. Nothing permanent sits on top of it.
/// * Advice appears only while a subject is actually being photographed, one
///   line at a time, and disappears once the problem is solved.
/// * Every shot is graded on device and saved to the phone's photo library.
///
/// 这一页只管相机本身、取景布局和接线。四件"按职责拆出去"的事各有自己的
/// 文件：变焦（[CameraZoomControl]）、色调（[CameraToneController]）、连拍
/// （[BurstController]）、口播（[VoiceCoach]）。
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

  /// 变焦、色调、连拍、口播四个按职责拆出去的部分。
  late final CameraZoomControl _zoom;
  late final CameraToneController _tone;
  late final BurstController _bursts;
  final VoiceCoach _voice = VoiceCoach();

  /// 自动焦段一次走完的取消令牌：换镜头、转屏、退出时 +1，正在走的那一份
  /// 自己退出，而不是把剩下的步数走完。
  int _zoomRun = 0;
  bool _zoomRunning = false;

  /// 焦段胶囊高亮用：倍率变化时只刷新胶囊，不整页重建。
  final ValueNotifier<double> _zoomNotifier = ValueNotifier<double>(1);

  /// 最近一帧的灰度预览与取帧节流：风景里点选目标时以它为模板。
  PatchImage? _grayFrame;
  DateTime? _grayRequestAt;
  bool _grayInFlight = false;
  Offset? _pendingPick;
  CameraImage? _latestStreamFrame;

  Timer? _recoveryTimer;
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
  Timer? _lessonTimer;

  /// 当前这一场景的胶卷推荐（气泡）。推荐本身由 [_tone] 给，页面只负责
  /// 5 秒后收起来。
  LookRecommendation? _recommendation;
  Timer? _bubbleTimer;
  bool _showFilmDrawer = false;
  PhotoScene _lookScene = PhotoScene.unknown;

  /// Switchable personality. It changes candidate order, frame tightness, the
  /// default stock and the coaching voice — not just the chip colour.
  PhotographerProfile _profile = PhotographerProfiles.documentary;

  /// The film strip of this session, opened from the corner thumbnail. It is
  /// a half sheet so the viewfinder and the shutter stay where they were.
  bool _showShotStrip = false;

  /// Three-step coaching, shown once and never again.
  bool _showGuide = false;

  /// Optional local portrait retouch. Default off: it is a deliberate choice,
  /// not something the camera does behind the user's back.
  bool _retouchOn = false;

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

  /// 按下快门那一刻冻结的补强计划。补强在保存之后才跑，读的是这一份。
  LightingPlan _shotLighting = LightingPlan.none;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _referenceBytes = widget.referenceImageBytes;
    _tone = CameraToneController(profile: _profile)
      ..addListener(_onToneChanged);
    // 上次主动选的胶卷优先于人设默认值：进相机不该每次都回到默认档。
    // 只读回记忆，不改 chosenByUser —— 恢复记忆不等于本次主动选择，推荐气泡照常。
    unawaited(CameraLookStore.load().then((String? id) {
      if (!mounted || id == null) return;
      final FilmLook look = FilmLooks.byId(id);
      if (look.id == _tone.look.id) return;
      _tone.apply(look, chosen: false);
    }));
    _guidance = CameraGuidanceController(
      plan: widget.plan,
      profile: _profile,
      visionEngine: widget.visionEngine ?? MediaPipeVisionEngine(),
    )..addListener(_onGuidanceChanged);
    _zoom = CameraZoomControl(
      camera: () => _camera,
      guidance: _guidance,
      busy: () => _capturing,
    );
    _bursts = BurstController(
      shoot: _takePhoto,
      canStart: () => _camera != null,
      isCapturing: () => _capturing,
      onStarted: () {
        if (mounted) setState(() {});
      },
    )..addListener(_onBurstChanged);
    _bursts.onFinished = (int total) {
      if (mounted) _showToast("连拍 $total 张", "已按顺序存入相册");
    };
    _horizon = HorizonSensor()..start();
    _rollSubscription = _horizon.rollRadians.listen(_guidance.submitDeviceRoll);
    _motionSubscription = _horizon.motion.listen(_guidance.submitMotion);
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

  void _onBurstChanged() {
    if (mounted) setState(() {});
  }

  /// 色调控制器只在胶卷抽屉、推荐气泡、人设这类离散事件时通知；预览矩阵
  /// 自己走 ValueNotifier，不经过这里。
  void _onToneChanged() {
    if (mounted) setState(() {});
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
    _cancelZoom();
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
      await _zoom.bindRange(camera);
      _guidance.submitZoomRange(min: _zoom.minZoom, max: _zoom.maxZoom);
      _guidance.submitZoomLevel(_zoom.zoom);
    } catch (_) {
      // 拿不到倍率区间就当这台设备没有变焦：画面照常，只是不推镜。
    }
    if (!mounted || epoch != _cameraEpoch) {
      await camera.dispose();
      return;
    }
    setState(() {
      _camera = camera;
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
    _cancelZoom();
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
    _latestStreamFrame = frame;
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
      _cancelZoom();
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
    _cancelZoom();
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

  /// 自动焦段：领一次目标档位，在 350ms 里分 12 步走完，然后停止。
  ///
  /// 这里没有轮询。一份取景只算一次、只走一次；重新计算只有两种情况——
  /// 主体丢失 1.5 秒后重新出现，或用户点"重新构图"。走完把结果回报给
  /// 控制器，阶段交给对准环。
  Future<void> _runAutoZoom() async {
    if (!mounted || _zoomRunning || _camera == null) return;
    final double? target = _guidance.takeZoomTarget();
    if (target == null) return;
    final int token = _guidance.zoomToken;
    final int run = _zoomRun;
    final double from = _zoom.zoom;
    if ((target - from).abs() < 0.02) {
      _guidance.onZoomApplied(token);
      return;
    }
    _zoomRunning = true;
    try {
      final List<double> steps = AutoFrame.zoomStepsBetween(from, target);
      final double stepMs =
          AutoFrame.zoomDuration.inMilliseconds / (steps.length + 1);
      for (final double step in steps) {
        if (!mounted || token != _guidance.zoomToken || run != _zoomRun) {
          return;
        }
        // 快门在手：变焦必须先落地，照片才和用户看到的一致。
        //
        // 每一步都有硬上限：平台的 setZoomLevel 在个别机型上可能长时间不
        // 回调，等它会让界面永远停在取景框上。DOKA 不会让界面卡住，所以
        // 超时就当这一步已经落地，继续（或结束）这一段。
        await _zoom
            .setZoom(step, automatic: true)
            .timeout(const Duration(milliseconds: 220), onTimeout: () {});
        _zoom.adopt(step);
        // 控制器要知道当前倍率：它用这个把人物大小换算成 1× 下的尺子。
        _guidance.submitZoomLevel(_zoom.zoom);
        if (step == steps.last) break;
        await Future<void>.delayed(
          Duration(milliseconds: stepMs.round().clamp(1, 60)),
        );
      }
    } finally {
      _zoomRunning = false;
      if (mounted) {
        // 倍率胶囊靠 _zoomNotifier 自己刷新，预览子树不跟着重建。
        _zoomNotifier.value = _zoom.zoom;
        _guidance.onZoomApplied(token);
      }
    }
  }

  /// 停掉正在走的自动变焦（换镜头、转屏、关相机）。
  void _cancelZoom() {
    _zoomRun += 1;
    _zoomRunning = false;
    _guidance.onManualZoom();
  }

  /// 用户自己定了焦段（捏合或点胶囊）：本次构图内自动焦段不再启用。
  void _takeZoomOver() {
    _guidance.onManualZoom();
  }

  void _recompose() {
    _guidance.recompose();
    unawaited(HapticFeedback.selectionClick());
    _showToast("重新构图", "镜头会重新算一次焦段");
  }

  /// 风景：点一下要拍的塔或亭子。[frame] 是这一帧灰度预览的引用，
  /// 为了在点击的瞬间就能取模板，画面里优先用刚投递的那一帧。
  void _pickSceneTarget(Offset local, Size surface) {
    final double x = (local.dx / surface.width).clamp(0.0, 1.0);
    final double y = (local.dy / surface.height).clamp(0.0, 1.0);
    final PatchImage? frame = _grayFrame;
    if (frame == null) {
      _pendingPick = Offset(x, y);
      _requestAnalysisFrame(force: true);
      return;
    }
    _guidance.pickSceneTarget(Offset(x, y), frame);
    unawaited(HapticFeedback.selectionClick());
    _showToast("已框住这块画面", "转动手机，让准星落到它上面");
  }

  /// 风景里持续把最近一帧缩成灰度小图，喂给目标跟踪器。其他模式什么都不做：
  /// 人像有骨架，不需要像素跟踪。
  void _requestAnalysisFrame({bool force = false}) {
    if (_grayInFlight && !force) return;
    final DateTime now = DateTime.now();
    if (!force &&
        _grayRequestAt != null &&
        now.difference(_grayRequestAt!) < const Duration(milliseconds: 90)) {
      return;
    }
    final FlutterCameraController? camera = _camera;
    if (camera == null ||
        !camera.value.isInitialized ||
        !camera.value.isStreamingImages ||
        _grayInFlight) {
      return;
    }
    _grayRequestAt = now;
    _grayInFlight = true;
    unawaited(() async {
      try {
        // 图像流本来就是开着的：把最近一帧交给像素跟踪。不能停流再拍，
        // 那会打断检测，而且平台不一定支持无快门取帧。
        final CameraImage? image = _latestStreamFrame;
        final PatchImage? frame =
            image == null ? null : grayPatchFromCameraImage(image);
        if (frame == null || !mounted) return;
        _grayFrame = frame;
        final Offset? pick = _pendingPick;
        _pendingPick = null;
        if (pick != null) _guidance.pickSceneTarget(pick, frame);
        _guidance.submitFrameImage(frame);
      } finally {
        _grayInFlight = false;
      }
    }());
  }

  /// The shutter is never gated by coaching. Shoot, grade, file; if grading
  /// fails the untouched original still reaches the library.
  Future<void> _takePhoto() async {
    final FlutterCameraController? camera = _camera;
    // 快门不是判断的一部分：模型只负责判断和引导，按不按、什么时候按
    // 由用户决定。这里只拦真正拍不了的情况（相机没开、正在拍上一张）。
    if (camera == null || !camera.value.isInitialized || _capturing) {
      return;
    }
    _capturing = true;
    // 这一次取景的自动焦段到此为止；下一次取景再重新算。
    // Deliberately do NOT reset the zoom budget here. It belongs to the
    // framing target, and taking a picture is not a new target: re-arming it
    // made the lens walk right after the shot, which read as the picture
    // jumping on its own.
    final CameraGuidanceState guided = _guidance.state;
    final SceneSignals? shotSignals = guided.detection?.sceneSignals;
    // Freeze the look now: the photo must match what the user saw at this
    // instant, even if the scene finishes changing while it is processed.
    final LookSnapshot look = _tone.freeze(shotSignals);
    final double tilt = _horizon.isAvailable ? -(_horizon.roll ?? 0) : 0;
    // 暗光补强计划也在这里冻结：后台处理时不再读一次场景。
    final LightingPlan lighting = LightingPlan.forFrame(
      brightness: shotSignals?.brightness,
      faceBrightness: shotSignals?.faceBrightness,
    );
    _shotLighting = lighting;
    // 分数来自四维评分器（主体 / 构图 / 完整度 / 美感）；连拍择优用同一套
    // 分，所以"这张多少分"和"连拍里哪张最好"是同一把尺子。
    final PhotoScore shotScore = PhotoScorer.score(PhotoScoreInput(
      alignmentProgress: guided.alignment?.progress ?? 0,
      stabilityProgress: guided.stabilityProgress,
      horizonRadians: guided.horizonRadians,
      brightness: shotSignals?.brightness ?? 0.5,
      backlit: shotSignals?.backlit ?? false,
      aesthetic: _guidance.aesthetic?.total,
    ));
    setState(() => _flash = true);
    unawaited(HapticFeedback.mediumImpact());
    XFile? capture;
    try {
      // 快门拍到的必须是静止后的焦段：等挂起中的那条倍率命令落地。
      await _zoom.settled;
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
      lighting: _shotLighting,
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
    _tone.setDrawerOpen(false);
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
    // 控制器算好了一份焦段：走一次，走完就停。这里不轮询、不重发。
    if (state.zoomAdjusting && !_zoomRunning) {
      unawaited(_runAutoZoom());
    }
    // 亮度基准只驱动预览子树，不经过整页 setState。
    _tone.syncPreview(state, now: now);
    _syncLookRecommendation(state);
    _maybeShowRecommendation(state);
    // 风景里持续喂跟踪帧（节流在 _requestAnalysisFrame 里）。
    if (state.mode == SceneMode.scenery) _requestAnalysisFrame();
  }

  /// One bubble per scene, only while the user has not picked a stock by hand.
  ///
  /// 顶部同一时间只留一条主提示（DOKA 的原则）：胶卷推荐推迟到"已经对准"
  /// 或者用户主动打开胶卷抽屉时才出现，不在取景中途抢注意力。
  void _syncLookRecommendation(CameraGuidanceState state) {
    final PhotoScene scene = state.sceneType;
    if (scene == PhotoScene.unknown || scene == _lookScene) return;
    _lookScene = scene;
    _bubbleTimer?.cancel();
    final LookRecommendation? pick = _tone.recommendFor(scene, state);
    _pendingRecommendation = pick;
    _maybeShowRecommendation(state);
  }

  LookRecommendation? _pendingRecommendation;

  void _maybeShowRecommendation(CameraGuidanceState state) {
    final LookRecommendation? pick = _pendingRecommendation;
    if (pick == null || _recommendation != null) return;
    // 只在"人身上有环、且已经对上"或者用户自己打开了胶卷时出现：
    // 风景落下时 ringAligned 也为真（端平），但那时主提示更重要。
    final bool calm =
        _showFilmDrawer || (state.ringAligned && state.mode == SceneMode.subject);
    if (!calm) return;
    _pendingRecommendation = null;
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
    _tone.apply(look, chosen: chosen);
    // 只有用户主动选的才记住（含接受推荐、选「原图」）；程序恢复的不回写。
    if (chosen) unawaited(CameraLookStore.save(look.id));
    _showToast(look.name, "已应用到画面");
  }

  /// Holding the shutter rolls frames. Every frame is kept: silently throwing
  /// away eight of nine photos is worse than no burst at all.
  Future<void> _stopBurst() async {
    await _bursts.stop();
  }

  Future<void> _startBurst() async {
    await _bursts.start();
  }

  /// Speech only exists for the person being photographed. Every phrase is
  /// short, and a failed request simply means silence — the screen always
  /// says the same thing.
  void _speak(String text) {
    unawaited(_voice.speak(text));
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
                        builder: (_, __) {
                          final String? raw = _guidance.hintMessage;
                          final String? shown =
                              raw == null ? null : _profile.copy(raw);
                          return CameraCoachCard(
                              state: _guidance.state,
                              hint: shown,
                              step: _stepText(_guidance.state));
                        }),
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
      // — that is [fitted], not the cropped viewport.
      _guidance.setViewport(fitted);
      // 可见区域 = 相机画面上不被裁掉、也不被底部面板盖住的那一块。
      final Rect visible = visibleViewfinder(
        canvas: Offset.zero & constraints.biggest,
        surface: fitted,
        bottomInset: _showFilmDrawer
            ? FilmDrawer.height
            : (_showShotStrip ? ShotStripSheet.height : 0),
      );
      _guidance.submitVisibleRect(visible);
      _requestAnalysisFrame();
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
                    _tone.setDrawerOpen(false);
                    return;
                  }
                  // 风景里点一下：以点击处那一小块画面为模板跟踪，它就成为
                  // 彩色目标环。人像里点的是对焦，和系统相机一致。
                  if (_guidance.state.mode == SceneMode.scenery) {
                    _pickSceneTarget(d.localPosition, fitted);
                    return;
                  }
                  unawaited(_focusAtPoint(d.localPosition, fitted));
                },
                onDoubleTap: () =>
                    setState(() => _showCompositions = !_showCompositions),
                onLongPress: () => setState(() => _showCues = !_showCues),
                onScaleStart: (ScaleStartDetails d) => _zoom.pinchStart(),
                onScaleUpdate: (ScaleUpdateDetails d) {
                  if (d.pointerCount < 2 || !_zoom.canZoom) return;
                  // 用户的捏合优先，而且一直优先：本次构图内自动焦段退出。
                  _takeZoomOver();
                  unawaited(_zoom.pinch(d).then((bool changed) {
                    if (changed && mounted) setState(() {});
                  }));
                },
                onVerticalDragUpdate: (DragUpdateDetails d) {
                  if (_focusAt != null) {
                    unawaited(_nudgeExposure(-d.delta.dy / 120));
                  }
                },
                child: Stack(fit: StackFit.expand, children: <Widget>[
                  // 相机纹理只在相机对象变化时重建；检测、变焦、提示都
                  // 不碰它（UI 测试用 previewBuilds 计数钉住这条）。
                  _PreviewLayer(
                    camera: camera,
                    tone: _tone,
                  ),
                  ListenableBuilder(
                      listenable: _guidance,
                      builder: (_, __) => CameraGuidanceOverlay(
                          state: _guidance.state,
                          referenceImageBytes: _referenceBytes,
                          template:
                              _templateOverride ?? CompositionTemplate.auto,
                          horizonY: _guidance.horizonLineY)),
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
        current: _tone.look,
        strength: _tone.strength,
        onSelected: (FilmLook look) => _applyLook(look, chosen: true),
        onStrength: _tone.setStrength,
        onClear: () => _applyLook(FilmLooks.original, chosen: true),
        onCollapse: () {
          setState(() => _showFilmDrawer = false);
          _tone.setDrawerOpen(false);
        },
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
      aesthetic: _guidance.aesthetic?.total,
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
          _zoom.buildCapsule(onManualPick: _takeZoomOver),
          // 自动焦段只调一次：给了用户一个"再来一次"的出口，否则一旦
          // 捏过、或者人物大小变了，本轮就再也等不到镜头动。
          if (state.mode == SceneMode.subject &&
              state.phase != GuidePhase.recognizing &&
              (_zoom.canZoom || state.zoomCapped)) ...<Widget>[
            const SizedBox(height: 6),
            _buildRecomposeChip(),
          ],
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

  /// "重新构图"：焦段重新算一次。它和"主体丢失 1.5 秒后重新出现"是仅有的
  /// 两个重新计算的机会——镜头不会自己来回找。
  Widget _buildRecomposeChip() {
    return GestureDetector(
      onTap: _recompose,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
        decoration: BoxDecoration(
          color: Colors.black.withValues(alpha: 0.34),
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: Colors.white.withValues(alpha: 0.22)),
        ),
        child: const Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Icon(Icons.crop_free_rounded, color: Colors.white70, size: 12),
            SizedBox(width: 5),
            Text(
              "重新构图",
              style: TextStyle(color: Colors.white70, fontSize: 11),
            ),
          ],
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
        onTap: () {
          final bool next = !_showFilmDrawer;
          setState(() {
            _showFilmDrawer = next;
            _showShotStrip = false;
          });
          _tone.setDrawerOpen(next);
        },
        customBorder: const CircleBorder(),
        child: SizedBox(
          width: 42,
          height: 42,
          child: Center(
            child: CustomPaint(
              size: const Size(20, 18),
              painter: FilterGlyphPainter(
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
    final PhotographerProfile next =
        PhotographerProfiles.all[(index + 1) % PhotographerProfiles.all.length];
    _applyProfile(next);
  }

  void _applyProfile(PhotographerProfile profile) {
    if (profile.id == _profile.id) return;
    _profile = profile;
    _recommendation = null;
    _bubbleTimer?.cancel();
    _tone.setProfile(profile);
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
          "修图：${_profile.retouch.label}\n"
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
        CompositionKind.sideBySide => "并排",
      };

  /// Spoken coaching, only meaningful when the phone is handed to someone
  /// else. Off by default and one tap away, never a surprise voice.
  Widget _buildVoiceButton() {
    if (!_isAgentSession) return const SizedBox.shrink();
    return _glassButton(
      _voice.isOn ? Icons.volume_up_rounded : Icons.volume_off_rounded,
      () {
        final bool next = !_voice.isOn;
        _voice.setEnabled(next);
        setState(() {});
        if (next) _speak("我在看着，按我说的摆就好");
      },
      active: _voice.isOn,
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
    final bool ready = state.guidanceReady;
    final bool holding = state.status == CameraGuidanceStatus.aligned;
    final double progress = (state.stabilityProgress).clamp(0.0, 1.0);
    // The inner ring fills while the frame settles; once it closes the button
    // lights up. The shot itself is always a tap: no camera fires on its own.
    final bool bursting = _bursts.isBursting;
    return GestureDetector(
      onTap: () => unawaited(_takePhoto()),
      onLongPressStart: (_) => unawaited(_startBurst()),
      onLongPressEnd: (_) => unawaited(_stopBurst()),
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
              width: bursting ? 58 : 66,
              height: bursting ? 58 : 66,
              decoration: BoxDecoration(
                shape: BoxShape.circle,
                // A hollow ring, like a camera, not a button with an icon.
                color: bursting
                    ? Colors.white.withValues(alpha: 0.82)
                    : Colors.transparent,
                border: Border.all(
                  color: Colors.white,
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
    _zoomRun += 1;
    _recoveryTimer?.cancel();
    _bubbleTimer?.cancel();
    _lessonTimer?.cancel();
    _pipeline.dispose();
    _bursts.dispose();
    unawaited(_closeCamera());
    unawaited(_rollSubscription?.cancel());
    unawaited(_motionSubscription?.cancel());
    _horizon.dispose();
    _tone
      ..removeListener(_onToneChanged)
      ..dispose();
    _guidance
      ..removeListener(_onGuidanceChanged)
      ..dispose();
    super.dispose();
  }
}

/// 取景面上真正看得见的那一块，坐标相对整幅相机画面 [surface]（0..1，
/// 左上原点）。相机画面对 [canvas] 按 cover 铺满，上下会被裁掉；底部还会
/// 被胶卷抽屉或底片条压住。准星画在这块可见区域的正中——不是整幅画面的
/// 正中，否则在长屏手机上和用户眼睛看到的中心差出好几十像素。
Rect visibleViewfinder({
  required Rect canvas,
  required Size surface,
  double bottomInset = 0,
}) {
  if (canvas.isEmpty || surface.width <= 0 || surface.height <= 0) {
    return const Rect.fromLTWH(0, 0, 1, 1);
  }
  final Rect placed = Rect.fromCenter(
    center: canvas.center,
    width: surface.width,
    height: surface.height,
  );
  final Rect shown = placed.intersect(canvas);
  if (shown.isEmpty) return const Rect.fromLTWH(0, 0, 1, 1);
  final double bottom = math
      .min(shown.bottom, canvas.bottom - bottomInset)
      .clamp(shown.top, shown.bottom);
  return Rect.fromLTRB(
    (shown.left - placed.left) / placed.width,
    (shown.top - placed.top) / placed.height,
    (shown.right - placed.left) / placed.width,
    (bottom - placed.top) / placed.height,
  );
}

typedef FlutterCameraController = CameraController;

/// 相机预览层。只在 [camera] 变化时重建相机纹理；检测结果、变焦、提示、
/// 卡片全部绕开它，靠各自的 ValueNotifier 重建自己那一小块。
class _PreviewLayer extends StatefulWidget {
  const _PreviewLayer({required this.camera, required this.tone});

  final FlutterCameraController camera;
  final CameraToneController tone;

  @override
  State<_PreviewLayer> createState() => _PreviewLayerState();
}

class _PreviewLayerState extends State<_PreviewLayer> {
  Widget? _built;

  @override
  void didUpdateWidget(covariant _PreviewLayer oldWidget) {
    super.didUpdateWidget(oldWidget);
    // 换了相机对象才重新取纹理；同一台相机的其它变化一律复用。
    if (!identical(oldWidget.camera, widget.camera)) _built = null;
  }

  @override
  Widget build(BuildContext context) {
    return _built ??= widget.tone.buildPreview(widget.camera.buildPreview());
  }
}
