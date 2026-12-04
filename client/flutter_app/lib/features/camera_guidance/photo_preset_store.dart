import "dart:io";

import "package:path_provider/path_provider.dart";

import "photo_auto_enhance.dart";

/// Remembers which look the user last picked.
///
/// Guessing a style from the scene is worse than remembering a choice: a
/// deliberately wrong filter is more annoying than no filter.
abstract final class PhotoPresetStore {
  static const String _fileName = "camera_preset.txt";
  static PhotoPreset _cached = PhotoPreset.auto;

  static PhotoPreset get current => _cached;

  static Future<PhotoPreset> load() async {
    try {
      final File file = await _file();
      if (!await file.exists()) return _cached;
      final String name = (await file.readAsString()).trim();
      for (final PhotoPreset preset in PhotoPreset.values) {
        if (preset.name == name) {
          _cached = preset;
          return preset;
        }
      }
    } catch (_) {
      // A missing or unreadable preference just means "auto".
    }
    return _cached;
  }

  static Future<void> save(PhotoPreset preset) async {
    _cached = preset;
    try {
      final File file = await _file();
      await file.writeAsString(preset.name, flush: true);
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
