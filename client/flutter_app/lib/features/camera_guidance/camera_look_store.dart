import "dart:io";

import "package:path_provider/path_provider.dart";

/// Remembers the film look the user last picked.
///
/// [FilmLook.id] is documented as stable across sessions for exactly this
/// purpose. Guessing a stock from the scene is worse than remembering a
/// deliberate choice, so a session opens on the last look the user applied
/// instead of dropping back to the photographer profile's default.
///
/// A missing or unreadable file is not an error: it only means "no choice
/// yet", and the caller keeps its own default.
abstract final class CameraLookStore {
  static const String _fileName = "camera_look.txt";

  static String? _cached;

  /// The last chosen look id, or null when the user never picked one.
  static String? get lastLookId => _cached;

  static Future<String?> load() async {
    try {
      final File file = await _file();
      if (!await file.exists()) return _cached;
      final String id = (await file.readAsString()).trim();
      if (id.isEmpty) return _cached;
      _cached = id;
    } catch (_) {
      // Preference is a convenience; failing to read it is not an error.
    }
    return _cached;
  }

  static Future<void> save(String lookId) async {
    if (lookId.trim().isEmpty) return;
    _cached = lookId.trim();
    try {
      final File file = await _file();
      await file.writeAsString(_cached!, flush: true);
    } catch (_) {
      // Preference is a convenience; failing to persist it is not an error.
    }
  }

  static Future<File> _file() async {
    final Directory dir = await getApplicationSupportDirectory();
    if (!await dir.exists()) await dir.create(recursive: true);
    return File("${dir.path}${Platform.pathSeparator}$_fileName");
  }
}
