import "dart:async";

import "package:camera/camera.dart";
import "package:flutter/foundation.dart";
import "package:flutter/painting.dart";
import "package:mediapipe_vision/mediapipe_vision.dart";

import "../auto_composition.dart";
import "../scene_guidance.dart";
import "frame_pixels.dart";
import "mediapipe_landmark_mapper.dart";
import "realtime_vision_engine.dart";
import "vision_detection.dart";

/// Local fast subject detection and slower scene classification. Pixel
/// conversion and SDK inference run off the UI isolate. Never queue frames.
class MediaPipeVisionEngine implements RealtimeVisionEngine {
  MediaPipeVisionEngine({this.rotationDegrees = 0});

  int rotationDegrees;
  PoseLandmarker? _landmarker;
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
  PhotoScene _scene = PhotoScene.unknown;
  double _sceneConfidence = 0;
  int? _lastRotation;
  int _generation = 0;
  Future<void>? _sceneTask;

  void resetObservations() {
    _generation++;
    _object = null;
    _primary = null;
    _lastObjectAt = null;
    _lastSceneAt = null;
    _lastPoseAt = null;
    _hadPerson = false;
    _scene = PhotoScene.unknown;
    _sceneConfidence = 0;
  }

  bool get isUsingFallback => _usingFallback;
  Object? get lastError => _lastError;

  @override
  Future<void> initialize() => _initializing ??= _initialize();

  Future<void> _initialize() async {
    // One task failing must not prevent the others from opening.
    await Future.wait(<Future<void>>[
      () async {
        try {
          _landmarker = await PoseLandmarker.create(PoseLandmarkerOptions(
              model: VisionModels.poseLandmarker,
              numPoses: 1,
              minPoseDetectionConfidence: 0.5,
              minPosePresenceConfidence: 0.5));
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

  @override
  Future<VisionDetection?> analyze(CameraImage frame) async {
    if (!_initialized || _disposed) return VisionDetection.lost;
    final int rotation = ((rotationDegrees % 360 + 360) % 360) ~/ 90 * 90;
    if (_lastRotation != rotation) {
      _lastRotation = rotation;
      resetObservations();
    }
    final int generation = _generation;
    final FramePixels? pixels = await compute(
        convertCameraFrame,
        FrameInput(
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
      try {
        final PoseLandmarkerResult result = await _landmarker!.detect(image);
        if (result.poseLandmarks.isNotEmpty) {
          final VisionDetection candidate = MediaPipeLandmarkMapper.toDetection(
              result.poseLandmarks.first,
              brightness: pixels.brightness);
          if (candidate.hasSubject) person = candidate;
        }
      } catch (e) {
        _lastError = e;
      }
      _hadPerson = person != null;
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
    if (primary?.pose != null) return primary;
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
    return VisionDetection(
      subjectRect: primary?.subjectRect,
      hasSubject: primary != null,
      scene: primary?.scene ?? _scene,
      label: primary?.label ?? "",
      confidence: primary?.confidence ?? _sceneConfidence,
      sceneSignals: SceneSignals(
        brightness: pixels.brightness,
        contrast: pixels.contrast,
        saturation: pixels.saturation,
        warmth: pixels.warmth,
      ),
    );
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
