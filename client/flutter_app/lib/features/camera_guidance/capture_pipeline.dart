import "dart:async";
import "dart:io";

import "package:flutter/foundation.dart";
import "package:image/image.dart" as img;
import "package:path_provider/path_provider.dart";

import "look_presets.dart";
import "low_light_enhance.dart";
import "photo_auto_enhance.dart";
import "photo_capture_ledger.dart";
import "photo_saver.dart";

enum ShotPhase { queued, grading, saving, saved, failed }

/// 暗光补强的进度。它发生在照片**已经保存之后**，所以它永远不会让保存
/// 失败，也不会让用户多等一秒。
enum EnhancePhase { none, running, done, skipped, failed }

/// One shutter press travelling from "bytes in memory" to "photo in the
/// gallery". The UI renders the thumbnail from [bytes] immediately; every
/// later step is background work.
class PendingShot {
  PendingShot({
    required this.id,
    required this.bytes,
    required this.look,
    required this.straightenRadians,
    required this.sessionId,
    required this.score,
    required this.verdict,
    required this.sceneType,
    required this.compositionTitle,
    this.retouch = false,
    this.lighting = LightingPlan.none,
  });

  final String id;
  final Uint8List bytes;
  final LookSnapshot look;
  final double straightenRadians;
  final String sessionId;
  final int score;
  final String verdict;
  final String sceneType;
  final String compositionTitle;

  /// Optional local portrait retouch, frozen with the shutter.
  final bool retouch;

  /// 快门时冻结的暗光补强计划。只有画面偏暗时才 needsLift。
  final LightingPlan lighting;

  final ValueNotifier<ShotPhase> phase =
      ValueNotifier<ShotPhase>(ShotPhase.queued);

  /// 保存之后才开始的暗光补强进度。
  final ValueNotifier<EnhancePhase> enhance =
      ValueNotifier<EnhancePhase>(EnhancePhase.none);

  /// 补强出的版本（PNG）；用户可以在底片条里决定用不用。
  Uint8List? enhanced;
  String? enhancedPath;

  PhotoSaveTarget target = PhotoSaveTarget.failed;
  String? path;
  String? message;

  /// Bytes that were actually written (graded, straightened). Null until the
  /// grading step finishes.
  Uint8List? output;

  bool get isSettled => phase.value == ShotPhase.saved ||
      phase.value == ShotPhase.failed;
}

/// Serial capture queue.
///
/// Why serial: decoding three 12MP frames at once on a mid-range phone triggers
/// the low-memory killer. Why a queue at all: the shutter must never wait for
/// grading, so a burst of taps becomes a list of shots, not a blocked UI.
class CapturePipeline {
  CapturePipeline({PhotoSaver? saver, this.lowLight = LowLightSettings.off})
      : _saver = saver ?? PhotoSaver();

  final PhotoSaver _saver;

  /// 暗光补强开关。默认关闭（见 [LowLightEnhance.enabledByDefault]）。
  final LowLightSettings lowLight;
  final List<PendingShot> _queue = <PendingShot>[];
  final Map<String, File> _staged = <String, File>{};
  bool _busy = false;
  int _sequence = 0;
  bool _disposed = false;

  /// Serialises the decoder even across pages in one process.
  static Future<void>? _gradeGate;

  Future<File?> _stagingFile(String fileName) async {
    try {
      final Directory root = await getTemporaryDirectory();
      final Directory dir =
          Directory("${root.path}${Platform.pathSeparator}camera_pending");
      if (!await dir.exists()) await dir.create(recursive: true);
      return File("${dir.path}${Platform.pathSeparator}$fileName");
    } catch (_) {
      return null;
    }
  }

  /// Writes the bytes to a temporary file (so a process kill cannot lose the
  /// shot), then queues the expensive work. Returns immediately.
  Future<PendingShot> submit({
    required Uint8List bytes,
    required LookSnapshot look,
    required double straightenRadians,
    required String sessionId,
    required int score,
    required String verdict,
    required String sceneType,
    required String compositionTitle,
    bool retouch = false,
    LightingPlan lighting = LightingPlan.none,
  }) async {
    _sequence += 1;
    final String fileName = nextShotFileName(sequence: _sequence);
    final PendingShot shot = PendingShot(
      id: fileName,
      bytes: bytes,
      look: look,
      straightenRadians: straightenRadians,
      sessionId: sessionId,
      score: score,
      verdict: verdict,
      sceneType: sceneType,
      compositionTitle: compositionTitle,
      retouch: retouch,
      lighting: lighting,
    );
    final File? staged = await _stagingFile(fileName);
    if (staged != null) {
      try {
        await staged.writeAsBytes(bytes, flush: true);
        _staged[shot.id] = staged;
      } catch (_) {
        // Staging is a safety net, not a requirement.
      }
    }
    _queue.add(shot);
    unawaited(_drain());
    return shot;
  }

  Future<void> _drain() async {
    if (_busy || _disposed) return;
    _busy = true;
    try {
      while (_queue.isNotEmpty && !_disposed) {
        final PendingShot shot = _queue.removeAt(0);
        await _finalize(shot);
      }
    } finally {
      _busy = false;
    }
  }

  Future<void> _finalize(PendingShot shot) async {
    try {
      shot.phase.value = ShotPhase.grading;
      Uint8List output = shot.bytes;
      if (!shot.look.isIdentity || shot.retouch) {
        // One 12MP decode at a time, process-wide.
        final Future<void> previous = _gradeGate ?? Future<void>.value();
        final Completer<void> gate = Completer<void>();
        _gradeGate = gate.future;
        await previous;
        try {
          final GradedPhoto? graded = await gradePhotoWithLook(
            shot.bytes,
            adjustments: shot.look.adjustments,
            pivot: shot.look.pivot,
            straightenRadians: shot.straightenRadians,
            film: shot.look.settings,
            retouch: shot.retouch,
          );
          if (graded != null) output = graded.bytes;
        } finally {
          gate.complete();
        }
      } else if (shot.straightenRadians.abs() > 0.008) {
        final GradedPhoto? graded = await gradePhotoBytes(
          shot.bytes,
          preset: PhotoPreset.natural,
          straightenRadians: shot.straightenRadians,
        );
        if (graded != null) output = graded.bytes;
      }
      if (_disposed) return;
      shot.output = output;
      shot.phase.value = ShotPhase.saving;
      final PhotoSaveResult result =
          await _saver.save(output, filename: shot.id);
      shot
        ..target = result.target
        ..path = result.path
        ..message = result.message;
      if (result.isSaved) {
        shot.phase.value = ShotPhase.saved;
        final File? staged = _staged.remove(shot.id);
        if (staged != null) {
          try {
            await staged.delete();
          } catch (_) {
            // Leftover temp files are swept on next launch.
          }
        }
        // Ledger is an archive aid; it must never block or fail the shot.
        unawaited(CaptureLedger.record(CaptureLedgerEntry(
          fileName: result.fileName ?? shot.id,
          takenAtMs: DateTime.now().millisecondsSinceEpoch,
          sessionId: shot.sessionId,
          score: shot.score,
          verdict: shot.verdict,
          compositionTitle: shot.compositionTitle,
          sceneType: shot.sceneType,
          preset: shot.look.look.id,
          saveTarget: result.target == PhotoSaveTarget.gallery
              ? "gallery"
              : "appFolder",
        )));
        // 照片已经入库。暗光补强从这一刻开始，在后台跑，不阻塞保存，
        // 也不会让这张照片的保存失败。
        _enhanceAfterSave(shot);
      } else {
        shot.phase.value = ShotPhase.failed;
      }
    } catch (error) {
      shot
        ..message = "$error"
        ..phase.value = ShotPhase.failed;
    }
  }

  /// 保存之后的暗光补强：只在偏暗、开关打开时跑一次，结果换成 PNG 写进
  /// 应用目录。它不影响 [PendingShot.phase]——那一张已经存好了。
  void _enhanceAfterSave(PendingShot shot) {
    if (!lowLight.enabled || !shot.lighting.needsLift) {
      shot.enhance.value = EnhancePhase.skipped;
      return;
    }
    if (_disposed) return;
    shot.enhance.value = EnhancePhase.running;
    unawaited(_runEnhance(shot));
  }

  Future<void> _runEnhance(PendingShot shot) async {
    try {
      final Uint8List source = shot.output ?? shot.bytes;
      final LowLightResult? result = await compute(
        _enhanceTask,
        _EnhanceRequest(source, shot.lighting.strength),
      );
      if (_disposed) return;
      if (result == null) {
        shot.enhance.value = EnhancePhase.skipped;
        return;
      }
      shot
        ..enhanced = result.bytes
        ..enhance.value = EnhancePhase.done;
      // 补强版本先落在应用目录里；要不要替换相册那张由用户决定
      // （[LowLightSettings.allowReplaceSaved] 为 true 时自动替换）。
      try {
        final Directory root = await getApplicationDocumentsDirectory();
        final Directory dir = Directory(
            "${root.path}${Platform.pathSeparator}enhanced");
        if (!await dir.exists()) await dir.create(recursive: true);
        final File file = File(
            "${dir.path}${Platform.pathSeparator}${shot.id}.png");
        await file.writeAsBytes(result.bytes, flush: true);
        shot.enhancedPath = file.path;
      } catch (_) {
        // 落盘失败不影响内存里的补强版本。
      }
      if (lowLight.allowReplaceSaved && result.replacesSaved) {
        try {
          await _saver.save(result.bytes, filename: shot.id);
        } catch (_) {
          // 替换失败保持原片：相册里已经有了一张能看的。
        }
      }
    } catch (_) {
      shot.enhance.value = EnhancePhase.failed;
    }
  }

  /// Re-saves shots that were written to staging but never reached the
  /// library (app killed mid-processing). Runs once when the camera opens.
  Future<int> recover() async {
    int recovered = 0;
    try {
      final Directory root = await getTemporaryDirectory();
      final Directory dir =
          Directory("${root.path}${Platform.pathSeparator}camera_pending");
      if (!await dir.exists()) return 0;
      await for (final FileSystemEntity entity in dir.list()) {
        if (entity is! File) continue;
        try {
          final Uint8List bytes = await entity.readAsBytes();
          if (bytes.isEmpty) continue;
          final String name = entity.uri.pathSegments.last;
          final PhotoSaveResult result = await _saver.save(bytes, filename: name);
          if (result.isSaved) {
            await entity.delete();
            recovered += 1;
          }
        } catch (_) {
          // Keep the file for the next attempt.
        }
      }
    } catch (_) {
      // Recovery is best effort.
    }
    return recovered;
  }

  void dispose() {
    _disposed = true;
    _queue.clear();
  }
}

class _EnhanceRequest {
  const _EnhanceRequest(this.bytes, this.strength);

  final Uint8List bytes;
  final double strength;
}

/// 后台 isolate 里跑：解码 → 降噪 → 2 倍超分 → 轻锐化 → 重编码。
LowLightResult? _enhanceTask(_EnhanceRequest request) {
  final img.Image? decoded = img.decodeImage(request.bytes);
  if (decoded == null) return null;
  return LowLightEnhance.apply(decoded, strength: request.strength);
}
