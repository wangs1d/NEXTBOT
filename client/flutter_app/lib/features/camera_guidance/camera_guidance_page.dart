import "dart:async";
import "dart:typed_data";

import "package:camera/camera.dart";
import "package:flutter/material.dart";
import "package:image_picker/image_picker.dart";
import "package:permission_handler/permission_handler.dart";

import "../../core/vision/vision_image_compress.dart";
import "../../core/vision/vision_wire_frame.dart";
import "camera_guidance_controller.dart";
import "camera_guidance_overlay.dart";
import "camera_guidance_plan.dart";
import "camera_guidance_review_page.dart";
import "camera_guidance_state.dart";
import "vision/mock_vision_engine.dart";
import "vision/realtime_vision_engine.dart";

/// Full-screen mobile camera experience for the guided capture flow.
class CameraGuidancePage extends StatefulWidget {
  const CameraGuidancePage({
    super.key,
    this.plan,
    this.visionEngine,
    this.referenceImageBytes,
    this.agentName = "Agent",
  });

  final CameraGuidancePlan? plan;
  final RealtimeVisionEngine? visionEngine;
  final Uint8List? referenceImageBytes;

  /// Display name chosen by the user for their assistant. `Agent` is only the
  /// fallback placeholder; it is not a product or model name.
  final String? agentName;

  static Future<List<VisionWireFrame>?> show(
    BuildContext context, {
    CameraGuidancePlan? plan,
    Uint8List? referenceImageBytes,
    String? agentName,
  }) {
    return Navigator.of(context).push<List<VisionWireFrame>>(
      MaterialPageRoute<List<VisionWireFrame>>(
        builder: (_) => CameraGuidancePage(
          plan: plan,
          referenceImageBytes: referenceImageBytes,
          agentName: agentName,
        ),
      ),
    );
  }

  @override
  State<CameraGuidancePage> createState() => _CameraGuidancePageState();
}

class _CameraGuidancePageState extends State<CameraGuidancePage>
    with WidgetsBindingObserver {
  late final CameraGuidanceController _guidance;
  FlutterCameraController? _camera;
  Uint8List? _referenceBytes;
  final List<XFile> _captures = <XFile>[];
  bool _referenceVisible = true;
  bool _openingCamera = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _referenceBytes = widget.referenceImageBytes;
    _guidance = CameraGuidanceController(
      plan: widget.plan,
      visionEngine: widget.visionEngine ?? MockVisionEngine(),
    )..addListener(_onGuidanceChanged);
    unawaited(_openCamera());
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
    try {
      final PermissionStatus permission = await Permission.camera.request();
      if (!permission.isGranted) {
        _guidance.setPermissionDenied();
        return;
      }
      final List<CameraDescription> cameras = await availableCameras();
      if (cameras.isEmpty) {
        _guidance.setError("暂时找不到可用摄像头");
        return;
      }
      final CameraDescription selected = cameras.firstWhere(
        (CameraDescription camera) =>
            camera.lensDirection == CameraLensDirection.back,
        orElse: () => cameras.first,
      );
      final FlutterCameraController camera = FlutterCameraController(
        selected,
        ResolutionPreset.medium,
        enableAudio: false,
      );
      await camera.initialize();
      if (!mounted) {
        await camera.dispose();
        return;
      }
      setState(() => _camera = camera);
      await _guidance.initialize();
      try {
        await camera.startImageStream(_guidance.submitFrame);
      } catch (_) {
        // Some desktop camera implementations expose preview but no image
        // stream. The page remains usable and can still take a picture.
      }
    } on CameraException catch (error) {
      _guidance.setError(_cameraErrorMessage(error));
    } catch (_) {
      _guidance.setError("相机打开失败，请稍后重试");
    } finally {
      _openingCamera = false;
    }
  }

  String _cameraErrorMessage(CameraException error) {
    if (error.code == "CameraAccessDenied") return "请允许使用相机后再试";
    if (error.code == "CameraAccessRestricted") return "当前设备限制了相机使用";
    return "相机打开失败，请稍后重试";
  }

  Future<void> _closeCamera() async {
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

  Future<void> _chooseReference() async {
    final XFile? file = await ImagePicker().pickImage(
      source: ImageSource.gallery,
      maxWidth: 1600,
      maxHeight: 1600,
      imageQuality: 88,
    );
    if (!mounted || file == null) return;
    final Uint8List bytes = await file.readAsBytes();
    if (bytes.isEmpty) return;
    setState(() {
      _referenceBytes = bytes;
      _referenceVisible = true;
    });
  }

  Future<void> _takePhoto() async {
    final FlutterCameraController? camera = _camera;
    if (camera == null || !_guidance.state.canCapture) return;
    try {
      if (camera.value.isStreamingImages) await camera.stopImageStream();
      final XFile capture = await camera.takePicture();
      _captures.add(capture);
      await _guidance.recordCapture();
      if (mounted && _guidance.state.status != CameraGuidanceStatus.completed) {
        await camera.startImageStream(_guidance.submitFrame);
      }
    } on CameraException catch (error) {
      if (mounted) {
        _guidance.setError(_cameraErrorMessage(error));
      }
    }
  }

  Future<void> _finish() async {
    final List<XFile>? reviewed = await CameraGuidanceReviewPage.show(
      context,
      captures: List<XFile>.unmodifiable(_captures),
      agentName: widget.agentName,
    );
    if (!mounted || reviewed == null || reviewed.isEmpty) return;
    final List<VisionWireFrame> frames = <VisionWireFrame>[];
    for (final XFile capture in reviewed) {
      final List<int> bytes = await capture.readAsBytes();
      if (bytes.isEmpty) continue;
      final List<int> compressed = await compressVisionImageBytes(bytes);
      frames.add(VisionWireFrame(
        sourceKind: "device_camera",
        sourceId: "guided-camera:${capture.path}",
        mimeType: sniffImageMimeType(compressed, pathHint: capture.path),
        bytes: compressed,
        capturedAt: DateTime.now().toUtc().toIso8601String(),
      ));
    }
    if (mounted) Navigator.of(context).pop(frames);
  }

  void _onGuidanceChanged() {
    if (mounted) setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    final CameraGuidanceState state = _guidance.state;
    final FlutterCameraController? camera = _camera;
    return Scaffold(
      backgroundColor: Colors.black,
      body: SafeArea(
        child: Stack(
          fit: StackFit.expand,
          children: <Widget>[
            if (camera != null && camera.value.isInitialized)
              _buildPreview(camera, state)
            else
              _buildCameraPlaceholder(state),
            _buildTopBar(state),
            _buildAgentCard(state),
            _buildBottomGuide(state),
            _buildControls(state),
          ],
        ),
      ),
    );
  }

  Widget _buildPreview(
    FlutterCameraController camera,
    CameraGuidanceState state,
  ) {
    return Stack(
      fit: StackFit.expand,
      children: <Widget>[
        Center(
          child: AspectRatio(
            aspectRatio: camera.value.aspectRatio,
            child: Stack(
              fit: StackFit.expand,
              children: <Widget>[
                CameraPreview(camera),
                if (_referenceBytes != null && _referenceVisible)
                  CameraGuidanceOverlay(
                    state: state,
                    referenceImageBytes: _referenceBytes,
                  )
                else
                  CameraGuidanceOverlay(state: state),
              ],
            ),
          ),
        ),
        _buildEdgeGradient(),
      ],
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

  Widget _buildTopBar(CameraGuidanceState state) {
    return Positioned(
      top: 0,
      left: 0,
      right: 0,
      child: Padding(
        padding: const EdgeInsets.fromLTRB(12, 8, 12, 0),
        child: Row(
          children: <Widget>[
            _circleButton(Icons.close, () => Navigator.of(context).pop()),
            const Spacer(),
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
              decoration: _pillDecoration(),
              child: Text(
                "第 ${state.stepIndex + 1} 张 · ${_guidance.currentStep.title}",
                style: const TextStyle(color: Colors.white, fontSize: 12),
              ),
            ),
            const Spacer(),
            _circleButton(
              _referenceBytes == null
                  ? Icons.image_outlined
                  : (_referenceVisible
                      ? Icons.layers_clear_outlined
                      : Icons.layers_outlined),
              _referenceBytes == null
                  ? _chooseReference
                  : () =>
                      setState(() => _referenceVisible = !_referenceVisible),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildAgentCard(CameraGuidanceState state) {
    return Positioned(
      top: 58,
      left: 16,
      right: 16,
      child: Row(
        children: <Widget>[
          Container(
            width: 34,
            height: 34,
            alignment: Alignment.center,
            decoration: const BoxDecoration(
              color: Color(0xDDFFFFFF),
              shape: BoxShape.circle,
            ),
            child: const Text(
              "A",
              style:
                  TextStyle(color: Colors.black, fontWeight: FontWeight.w700),
            ),
          ),
          const SizedBox(width: 9),
          Expanded(
            child: Text(
              _agentTitle(state),
              style: const TextStyle(
                color: Colors.white,
                fontSize: 13,
                fontWeight: FontWeight.w600,
                shadows: <Shadow>[Shadow(blurRadius: 5, color: Colors.black)],
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildBottomGuide(CameraGuidanceState state) {
    final Color stateColor = _statusColor(state.status);
    return Positioned(
      left: 16,
      right: 16,
      bottom: 112,
      child: Container(
        padding: const EdgeInsets.fromLTRB(16, 13, 16, 14),
        decoration: BoxDecoration(
          color: const Color(0xE8171719),
          borderRadius: BorderRadius.circular(18),
          border: Border.all(color: Colors.white.withValues(alpha: 0.10)),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                Icon(Icons.circle, size: 8, color: stateColor),
                const SizedBox(width: 7),
                Text(
                  _statusLabel(state.status),
                  style: TextStyle(color: stateColor, fontSize: 12),
                ),
                const Spacer(),
                Text(
                  "${state.stepIndex + 1} / ${state.stepCount}",
                  style: const TextStyle(color: Colors.white54, fontSize: 12),
                ),
              ],
            ),
            const SizedBox(height: 8),
            Text(
              _mainInstruction(state),
              style: const TextStyle(
                color: Colors.white,
                fontSize: 18,
                fontWeight: FontWeight.w600,
              ),
            ),
            const SizedBox(height: 4),
            Text(
              _subInstruction(state),
              style: const TextStyle(color: Colors.white60, fontSize: 12),
            ),
            if (state.status == CameraGuidanceStatus.aligned ||
                state.status == CameraGuidanceStatus.ready) ...<Widget>[
              const SizedBox(height: 10),
              ClipRRect(
                borderRadius: BorderRadius.circular(2),
                child: LinearProgressIndicator(
                  minHeight: 3,
                  value: state.stabilityProgress,
                  backgroundColor: Colors.white12,
                  valueColor: AlwaysStoppedAnimation<Color>(stateColor),
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }

  Widget _buildControls(CameraGuidanceState state) {
    final bool completed = state.status == CameraGuidanceStatus.completed;
    return Positioned(
      left: 20,
      right: 20,
      bottom: 20,
      child: Row(
        mainAxisAlignment: MainAxisAlignment.spaceBetween,
        children: <Widget>[
          _circleButton(Icons.photo_library_outlined, _chooseReference),
          GestureDetector(
            onTap: state.canCapture ? _takePhoto : null,
            child: AnimatedContainer(
              duration: const Duration(milliseconds: 180),
              width: 68,
              height: 68,
              decoration: BoxDecoration(
                color:
                    state.canCapture ? const Color(0xFF56E39F) : Colors.white24,
                shape: BoxShape.circle,
                border: Border.all(color: Colors.white, width: 4),
              ),
              child: Icon(
                completed ? Icons.check : Icons.camera_alt,
                color: state.canCapture || completed
                    ? Colors.black
                    : Colors.white70,
                size: 25,
              ),
            ),
          ),
          _circleButton(
            completed ? Icons.check : Icons.photo_camera_outlined,
            completed ? _finish : null,
            badge: _captures.isEmpty ? null : "${_captures.length}",
          ),
        ],
      ),
    );
  }

  Widget _circleButton(IconData icon, VoidCallback? onTap, {String? badge}) {
    return Stack(
      clipBehavior: Clip.none,
      children: <Widget>[
        Material(
          color: Colors.black.withValues(alpha: 0.38),
          shape: const CircleBorder(),
          child: InkWell(
            onTap: onTap,
            customBorder: const CircleBorder(),
            child: SizedBox(
              width: 42,
              height: 42,
              child: Icon(icon, color: Colors.white, size: 21),
            ),
          ),
        ),
        if (badge != null)
          Positioned(
            right: -3,
            top: -3,
            child: Container(
              padding: const EdgeInsets.all(3),
              decoration: const BoxDecoration(
                color: Color(0xFF56E39F),
                shape: BoxShape.circle,
              ),
              child: Text(
                badge,
                style: const TextStyle(color: Colors.black, fontSize: 9),
              ),
            ),
          ),
      ],
    );
  }

  Widget _buildEdgeGradient() {
    return IgnorePointer(
      child: DecoratedBox(
        decoration: BoxDecoration(
          gradient: LinearGradient(
            begin: Alignment.topCenter,
            end: Alignment.bottomCenter,
            colors: <Color>[
              Colors.black.withValues(alpha: 0.26),
              Colors.transparent,
              Colors.black.withValues(alpha: 0.48),
            ],
            stops: const <double>[0, .45, 1],
          ),
        ),
      ),
    );
  }

  BoxDecoration _pillDecoration() => BoxDecoration(
        color: Colors.black.withValues(alpha: 0.38),
        borderRadius: BorderRadius.circular(20),
      );

  String _agentTitle(CameraGuidanceState state) {
    final String name = _displayAgentName;
    return switch (state.status) {
      CameraGuidanceStatus.initializing => "$name 正在准备相机",
      CameraGuidanceStatus.recognizing => "$name 正在识别画面",
      CameraGuidanceStatus.moving => "$name 找到人物了",
      CameraGuidanceStatus.aligned => "构图已经对齐",
      CameraGuidanceStatus.ready => "画面准备好了",
      CameraGuidanceStatus.captured => "这一张拍好了",
      CameraGuidanceStatus.completed => "这组照片拍好了",
      CameraGuidanceStatus.permissionDenied => "需要相机权限",
      CameraGuidanceStatus.error => "相机暂时不可用",
    };
  }

  String _mainInstruction(CameraGuidanceState state) {
    return switch (state.status) {
      CameraGuidanceStatus.initializing => "正在打开相机",
      CameraGuidanceStatus.recognizing => "把人物放进画面，我来帮你构图",
      CameraGuidanceStatus.moving => state.scene?.message ??
          state.pose?.message ??
          state.alignment?.message ??
          "沿着小点慢慢移动",
      CameraGuidanceStatus.aligned => "保持不动，马上就好",
      CameraGuidanceStatus.ready => "可以拍摄了",
      CameraGuidanceStatus.captured => "拍得很好，准备下一张",
      CameraGuidanceStatus.completed => "全部完成，可以使用照片了",
      CameraGuidanceStatus.permissionDenied => "打开相机权限后再试",
      CameraGuidanceStatus.error => state.errorMessage ?? "请稍后重试",
    };
  }

  String _subInstruction(CameraGuidanceState state) {
    if (state.status == CameraGuidanceStatus.captured) {
      return _guidance.currentStep.nextInstruction.isEmpty
          ? "下一步会自动开始"
          : _guidance.currentStep.nextInstruction;
    }
    if (state.status == CameraGuidanceStatus.completed) {
      return "点击右下角的勾，发送给 $_displayAgentName 继续处理";
    }
    return switch (state.status) {
      CameraGuidanceStatus.ready => "按下快门记录这一刻",
      CameraGuidanceStatus.aligned => "保持手机稳定一会儿",
      _ => "只需要调整一个方向，其他先不用管",
    };
  }

  String get _displayAgentName {
    final String value = widget.agentName?.trim() ?? "";
    return value.isEmpty ? "Agent" : value;
  }

  String _statusLabel(CameraGuidanceStatus status) {
    return switch (status) {
      CameraGuidanceStatus.initializing => "正在准备",
      CameraGuidanceStatus.recognizing => "正在识别",
      CameraGuidanceStatus.moving => "正在调整",
      CameraGuidanceStatus.aligned => "保持稳定",
      CameraGuidanceStatus.ready => "可以拍摄",
      CameraGuidanceStatus.captured => "拍摄完成",
      CameraGuidanceStatus.completed => "全部完成",
      CameraGuidanceStatus.permissionDenied => "需要权限",
      CameraGuidanceStatus.error => "出了点问题",
    };
  }

  Color _statusColor(CameraGuidanceStatus status) {
    return switch (status) {
      CameraGuidanceStatus.ready ||
      CameraGuidanceStatus.completed =>
        const Color(0xFF56E39F),
      CameraGuidanceStatus.recognizing => const Color(0xFF65D9E8),
      CameraGuidanceStatus.error ||
      CameraGuidanceStatus.permissionDenied =>
        const Color(0xFFFF7676),
      _ => const Color(0xFFFFD166),
    };
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    unawaited(_closeCamera());
    _guidance
      ..removeListener(_onGuidanceChanged)
      ..dispose();
    super.dispose();
  }
}

typedef FlutterCameraController = CameraController;
