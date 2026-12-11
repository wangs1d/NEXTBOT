import "dart:async";

import "package:camera/camera.dart";
import "package:flutter/foundation.dart" show debugPrint;
import "package:flutter/painting.dart";
import "package:mediapipe_vision/mediapipe_vision.dart";

import "../auto_composition.dart";
import "../horizon_guide.dart";
import "../scene_guidance.dart";
import "frame_pixels.dart";
import "mediapipe_landmark_mapper.dart";
import "occlusion_detector.dart";
import "realtime_vision_engine.dart";
import "vision_detection.dart";

/// Local fast subject detection and slower scene classification. Pixel
/// conversion and SDK inference run off the UI isolate. Never queue frames.
class MediaPipeVisionEngine implements RealtimeVisionEngine {
  MediaPipeVisionEngine({this.rotationDegrees = 0});

  /// 单人时姿态模型只找一个人（快）。一旦画面里出现第二个人，就提到 3 人，
  /// 之后的检测都保留；连续 [groupHold] 没再看到第二个人才降回 1 人，
  /// 避免两人站位时模型在两个上限之间来回重建。
  static const int singlePersonLimit = 1;
  static const int groupPersonLimit = 3;
  static const Duration groupHold = Duration(seconds: 4);

  int rotationDegrees;
  PoseLandmarker? _landmarker;
  int _poseLimit = singlePersonLimit;
  DateTime? _groupSeenAt;
  ObjectDetector? _objectDetector;
  ImageClassifier? _classifier;
  Future<void>? _initializing;
  bool _initialized = false;
  bool _disposed = false;
  bool _usingFallback = false;
  Object? _lastError;
  DateTime? _lastPoseAt;
  DateTime? _lastObjectAt;
  DateTime? _lastSceneAt;
  bool _hadPerson = false;
  VisionDetection? _object;
  VisionDetection? _primary;

  /// 最近一次的骨骼量（鼻尖→髋部、两眼中点）。Pose Landmarker 每 300ms 才
  /// 跑一次，而且丢了人也不清空：推镜要的不是这一帧的人，而是这个人有多大。
  double? _span;
  Offset? _aim;
  DateTime? _lastPoseLostAt;

  /// 最近一次看到的人数。姿态模型 300ms 才跑一次，夹在两次之间的帧也要按
  /// 上一次的人数处理，否则"并排/对称"候选会一闪一闪。
  int _peopleCount = 1;
  PhotoScene _scene = PhotoScene.unknown;
  double _sceneConfidence = 0;
  int? _lastRotation;
  int _generation = 0;
  Future<void>? _sceneTask;

  /// 逆光判定的阈值。和控制器用的是同一套规则。
  static const SceneGuidanceEngine _sceneEngine = SceneGuidanceEngine();

  /// 肩/髋突然看不见 → 遮挡。
  final OcclusionDetector _occlusion = OcclusionDetector();

  /// 风景的地平线三分提示。只在没有主体的帧里更新。
  final HorizonGuide _horizon = HorizonGuide();

  void resetObservations() {
    _generation++;
    _object = null;
    _primary = null;
    _span = null;
    _aim = null;
    _lastPoseLostAt = null;
    _lastObjectAt = null;
    _lastSceneAt = null;
    _lastPoseAt = null;
    _hadPerson = false;
    _scene = PhotoScene.unknown;
    _sceneConfidence = 0;
  }

  bool get isUsingFallback => _usingFallback;
  Object? get lastError => _lastError;

  /// 姿态模型当前的人数上限，便于排查与测试。
  int get poseLimit => _poseLimit;

  @override
  Future<void> initialize() => _initializing ??= _initialize();

  Future<void> _initialize() async {
    // One task failing must not prevent the others from opening.
    await Future.wait(<Future<void>>[
      () async {
        try {
          _landmarker = await _createLandmarker(_poseLimit);
        } catch (e) {
          _lastError = e;
        }
      }(),
      () async {
        try {
          _objectDetector = await ObjectDetector.create(ObjectDetectorOptions(
              model: VisionModels.objectDetector,
              maxResults: 6,
              scoreThreshold: 0.45));
        } catch (e) {
          _lastError = e;
        }
      }(),
      () async {
        try {
          _classifier = await ImageClassifier.create(ImageClassifierOptions(
              model: VisionModels.imageClassifier,
              maxResults: 5,
              scoreThreshold: 0.12));
        } catch (e) {
          _lastError = e;
        }
      }(),
    ]);
    _initialized = true;
    _usingFallback =
        _landmarker == null && _objectDetector == null && _classifier == null;
  }

  Future<PoseLandmarker> _createLandmarker(int numPoses) =>
      PoseLandmarker.create(PoseLandmarkerOptions(
          model: VisionModels.poseLandmarker,
          numPoses: numPoses,
          minPoseDetectionConfidence: 0.5,
          minPosePresenceConfidence: 0.5));

  /// 人数上限变化后，下一次跑姿态前重建模型。重建失败就保留旧模型：合影
  /// 识别不上，单人引导照常可用。
  Future<PoseLandmarker?> _landmarkerFor(int limit) async {
    if (_landmarker == null || limit == _poseLimit) return _landmarker;
    _poseLimit = limit;
    try {
      final PoseLandmarker next = await _createLandmarker(limit);
      final PoseLandmarker? old = _landmarker;
      _landmarker = next;
      if (!_disposed) unawaited(old?.dispose());
      debugPrint("[vision] pose limit -> $limit");
    } catch (e) {
      _lastError = e;
    }
    return _landmarker;
  }

  /// 姿态模型一次结果里有几个人。渲染层一个都没认出来、但物体检测看到了
  /// 一个人时，也要把人数提到 3：两人合照如果能被姿态模型认出来，下一帧
  /// 就自动按合影处理；认不出来也不会有额外开销。
  int _resolveLimit(
    int posePeople,
    VisionDetection? object,
    DateTime now,
  ) {
    final bool groupRecent = _groupSeenAt != null &&
        now.difference(_groupSeenAt!) < groupHold;
    final bool objectSecondPerson =
        object != null && object.scene == PhotoScene.portrait;
    if (posePeople >= 2 || objectSecondPerson) {
      _groupSeenAt = now;
      return groupPersonLimit;
    }
    if (!groupRecent) {
      _groupSeenAt = null;
      return singlePersonLimit;
    }
    return groupPersonLimit;
  }

  @override
  Future<VisionDetection?> analyze(CameraImage frame) async {
    if (!_initialized || _disposed) return VisionDetection.lost;
    final int rotation = ((rotationDegrees % 360 + 360) % 360) ~/ 90 * 90;
    if (_lastRotation != rotation) {
      _lastRotation = rotation;
      resetObservations();
    }
    final int generation = _generation;
    final FramePixels? pixels =
        await FramePixelsWorker.instance.convert(FrameInput(
      width: frame.width,
      height: frame.height,
      rotation: rotation,
      planes: frame.planes.map((Plane p) => p.bytes).toList(),
      rowStrides: frame.planes.map((Plane p) => p.bytesPerRow).toList(),
      pixelStrides: frame.planes
          .map((Plane p) =>
              p.bytesPerPixel ?? (frame.planes.length == 1 ? 4 : 1))
          .toList(),
    ));
    if (pixels == null || _disposed || generation != _generation) {
      return VisionDetection.lost;
    }
    final VisionImage image = VisionImage.fromPixels(
        pixels: pixels.rgba,
        width: pixels.width,
        height: pixels.height,
        format: VisionPixelFormat.rgba);
    final DateTime now = DateTime.now();
    VisionDetection? person;
    if (_landmarker != null &&
        (_hadPerson ||
            _lastPoseAt == null ||
            now.difference(_lastPoseAt!) >=
                const Duration(milliseconds: 300))) {
      _lastPoseAt = now;
      // 已经看到过两个人，就保持 3 人上限；降回 1 人之前还得有一段时间
      // 确认第二个人真的走了。物体检测这一帧看到一个人也算证据：身体互相
      // 挡住时姿态模型可能只认出一个。
      final int limit = _resolveLimit(_peopleCount, _object, now);
      final PoseLandmarker? landmarker = await _landmarkerFor(limit);
      if (_disposed || generation != _generation) {
        return VisionDetection.lost;
      }
      try {
        final PoseLandmarkerResult result = await landmarker!.detect(image);
        final List<List<NormalizedLandmark>> found = result.poseLandmarks
            .where((List<NormalizedLandmark> l) => l.isNotEmpty)
            .toList();
        if (found.isNotEmpty) {
          if (found.length >= 2) _groupSeenAt = now;
          final VisionDetection candidate =
              MediaPipeLandmarkMapper.toGroupDetection(
            found,
            brightness: pixels.brightness,
          );
          if (candidate.hasSubject) person = candidate;
        }
      } catch (e) {
        _lastError = e;
      }
      _hadPerson = person != null;
      final VisionDetection? found = person;
      if (found != null) {
        _peopleCount = found.peopleCount;
        if (found.subjectSpan != null) _span = found.subjectSpan;
        if (found.aimPoint != null) _aim = found.aimPoint;
        _lastPoseLostAt = null;
      } else {
        // 人丢了，骨骼量先留着（最多 1.5 秒）：一次漏检不该让焦距重算。
        _lastPoseLostAt ??= now;
        if (now.difference(_lastPoseLostAt!) > const Duration(milliseconds: 1500)) {
          _span = null;
          _aim = null;
          _peopleCount = 1;
        }
      }
    }
    if (_disposed || generation != _generation) return VisionDetection.lost;
    if (_objectDetector != null &&
        (_lastObjectAt == null ||
            now.difference(_lastObjectAt!) >=
                const Duration(milliseconds: 300))) {
      _lastObjectAt = now;
      try {
        final ObjectDetectorResult result =
            await _objectDetector!.detect(image);
        _object = _pickSubject(result);
      } catch (e) {
        _lastError = e;
        _object = null;
      }
    }
    if (_disposed || generation != _generation) return VisionDetection.lost;
    final VisionDetection? object = _object;
    final VisionDetection? primary = selectPrimarySubject(<VisionDetection>[
      if (person != null) person,
      if (object != null &&
          (person == null || object.scene != PhotoScene.portrait))
        object,
    ], previous: _primary);
    _primary = primary;
    final SceneSignals signals = _signals(pixels, primary);
    final HorizonNudge horizonNudge = _horizonNudge(pixels, primary);
    if (primary?.pose != null) {
      return VisionDetection(
        subjectRect: primary!.subjectRect,
        hasSubject: primary.hasSubject,
        scene: primary.scene,
        label: primary.label,
        confidence: primary.confidence,
        subjectSpan: primary.subjectSpan,
        aimPoint: primary.aimPoint,
        peopleCount: primary.peopleCount,
        personRects: primary.personRects,
        otherPersonRects: primary.otherPersonRects,
        pose: primary.pose,
        sceneSignals: signals,
        horizonNudge: horizonNudge,
      );
    }
    if (_classifier != null &&
        _sceneTask == null &&
        (_lastSceneAt == null ||
            now.difference(_lastSceneAt!) >=
                const Duration(milliseconds: 1400))) {
      _lastSceneAt = now;
      _sceneTask = _refreshScene(image, generation)
          .whenComplete(() => _sceneTask = null);
      unawaited(_sceneTask);
    }
    // 安静的画面（没有主体的人像模型结果、没有前景物体）也要把骨骼量带出去：
    // 人没被识别成主体不代表画面里没有脸，准星仍应落在两眼之间。
    // 人数同理：合影里两个人的姿态模型结果直接给出并集框，其余帧沿用上一次
    // 的人数，候选不会在"并排"和"三等分"之间闪。
    return VisionDetection(
      subjectRect: primary?.subjectRect,
      hasSubject: primary != null,
      scene: primary?.scene ?? _scene,
      label: primary?.label ?? "",
      confidence: primary?.confidence ?? _sceneConfidence,
      subjectSpan: primary?.subjectSpan ?? _span,
      aimPoint: primary?.aimPoint ?? _aim,
      peopleCount: primary?.peopleCount ?? _peopleCount,
      personRects: primary?.personRects ?? const <Rect>[],
      otherPersonRects: primary?.otherPersonRects ?? const <Rect>[],
      sceneSignals: signals,
      horizonNudge: horizonNudge,
    );
  }

  /// 一帧的灯光与遮挡信号。
  ///
  /// 这三个字段以前一直是默认值，所以"她逆光了""把遮挡移开"永远不会出现：
  /// * 逆光：帧转换顺带算出的脸/四周亮度比。
  /// * 遮挡：肩或髋在这一帧突然看不见（见 [OcclusionDetector]）。
  /// * 运动：手机抖动由控制器从陀螺仪直接填，这里不覆盖。
  SceneSignals _signals(FramePixels pixels, VisionDetection? primary) {
    final bool backlit = _sceneEngine.isBacklit(
      faceBrightness: pixels.faceBrightness,
      surroundBrightness: pixels.surroundBrightness,
    );
    final bool subjectCentric = primary == null ||
        primary.scene == PhotoScene.unknown ||
        primary.scene == PhotoScene.portrait;
    final bool occluded = subjectCentric &&
        _occlusion.update(primary?.pose, detectionLost: primary == null);
    return SceneSignals(
      brightness: pixels.brightness,
      contrast: pixels.contrast,
      saturation: pixels.saturation,
      warmth: pixels.warmth,
      backlit: subjectCentric && backlit,
      subjectOccluded: occluded,
      faceBrightness: pixels.faceBrightness,
      surroundBrightness: pixels.surroundBrightness,
    );
  }

  /// 这一帧的风景提示。只在确认是风景/建筑、且画面里没有主体时更新：
  /// 人站在湖边时"往上一点"说的是人像构图，不是地平线。
  HorizonNudge _horizonNudge(FramePixels pixels, VisionDetection? primary) {
    final bool scenery = primary?.scene == PhotoScene.landscape ||
        primary?.scene == PhotoScene.architecture ||
        _scene == PhotoScene.landscape ||
        _scene == PhotoScene.architecture;
    if (!scenery || (primary != null && primary.hasSubject)) {
      _horizon.reset();
      return HorizonNudge.none;
    }
    return _horizon.update(pixels.rowLuminance);
  }

  Future<void> _refreshScene(VisionImage image, int generation) async {
    try {
      final ImageClassifierResult result = await _classifier!.classify(image);
      if (_disposed || generation != _generation) return;
      PhotoScene scene = PhotoScene.unknown;
      double confidence = 0;
      for (final head in result.classifications) {
        for (final category in head.categories) {
          final PhotoScene candidate =
              PhotoSceneLabels.fromLabel(category.categoryName ?? "");
          if (candidate != PhotoScene.unknown &&
              category.score >= 0.25 &&
              category.score > confidence) {
            scene = candidate;
            confidence = category.score;
          }
        }
      }
      _scene = scene;
      _sceneConfidence = confidence;
    } catch (e) {
      _lastError = e;
    }
  }

  VisionDetection? _pickSubject(ObjectDetectorResult result) {
    VisionDetection? best;
    double bestRank = 0;
    for (final Detection detection in result.detections) {
      if (detection.categories.isEmpty) continue;
      final category = detection.categories.first;
      final Rect rect = Rect.fromLTRB(
          (detection.boundingBox.left / result.imageWidth).clamp(0.0, 1.0),
          (detection.boundingBox.top / result.imageHeight).clamp(0.0, 1.0),
          (detection.boundingBox.right / result.imageWidth).clamp(0.0, 1.0),
          (detection.boundingBox.bottom / result.imageHeight).clamp(0.0, 1.0));
      final double area = rect.width * rect.height;
      if (area < 0.015 || category.score < 0.45) continue;
      final String label = category.categoryName ?? "";
      final PhotoScene type = PhotoSceneLabels.fromLabel(label);
      final double overlap =
          _object?.subjectRect == null ? 0 : _iou(rect, _object!.subjectRect!);
      final double centrality =
          (1 - (rect.center - const Offset(0.5, 0.5)).distance).clamp(0.0, 1.0);
      // Continuity prevents similarly-sized cups or pets swapping each frame.
      final double rank =
          area * (0.5 + centrality * 0.5) * category.score + overlap * 0.22;
      if (rank > bestRank) {
        bestRank = rank;
        best = VisionDetection(
            subjectRect: rect,
            scene: type == PhotoScene.unknown ? PhotoScene.object : type,
            label: label,
            confidence: category.score);
      }
    }
    return best;
  }

  double _iou(Rect a, Rect b) {
    final Rect overlap = a.intersect(b);
    if (overlap.isEmpty) return 0;
    final double area = overlap.width * overlap.height;
    return area / (a.width * a.height + b.width * b.height - area);
  }

  @override
  Future<void> dispose() async {
    _disposed = true;
    await _initializing;
    await _sceneTask;
    await Future.wait(<Future<void>>[
      if (_landmarker != null) _landmarker!.dispose(),
      if (_objectDetector != null) _objectDetector!.dispose(),
      if (_classifier != null) _classifier!.dispose(),
    ]);
  }
}
