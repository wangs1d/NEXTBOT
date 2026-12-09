import "dart:async";
import "dart:io";

import "package:flutter/foundation.dart";
import "package:path_provider/path_provider.dart";

import "look_presets.dart";
import "photo_auto_enhance.dart";
import "photo_capture_ledger.dart";
import "photo_saver.dart";

enum ShotPhase { queued, grading, saving, saved, failed }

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

  final ValueNotifier<ShotPhase> phase =
      ValueNotifier<ShotPhase>(ShotPhase.queued);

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
  CapturePipeline({PhotoSaver? saver}) : _saver = saver ?? PhotoSaver();

  final PhotoSaver _saver;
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
      } else {
        shot.phase.value = ShotPhase.failed;
      }
    } catch (error) {
      shot
        ..message = "$error"
        ..phase.value = ShotPhase.failed;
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
