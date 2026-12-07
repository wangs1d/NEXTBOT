import "dart:io";

import "package:flutter/foundation.dart";
import "package:image/image.dart" as img;
import "package:path_provider/path_provider.dart";
import "package:photo_manager/photo_manager.dart";

import "photo_auto_enhance.dart";
import "look_presets.dart";

/// A finished capture: graded bytes, a thumbnail for the shutter strip, and
/// where it actually ended up.
class CameraShot {
  const CameraShot({
    required this.bytes,
    required this.summary,
    required this.saveTarget,
    this.original,
    this.preset = PhotoPreset.auto,
    this.thumbnail,
    this.path,
    this.assetId,
    this.lookId = "natural",
    this.sourceKind = "device_camera",
  });

  /// Graded bytes, i.e. what was written to the library.
  final Uint8List bytes;

  /// Untouched camera output, kept so the user can try another look later.
  final Uint8List? original;
  final PhotoPreset preset;
  final Uint8List? thumbnail;
  final String summary;
  final PhotoSaveTarget saveTarget;

  /// Gallery asset id on mobile, file path in the app folder elsewhere.
  /// Keeping both is what lets "change the look" replace the photo in place
  /// instead of stacking a second copy next to it.
  final String? path;
  final String? assetId;

  /// Which film stock produced [bytes]. The review sheet re-renders from the
  /// stock id, so it must travel with the shot.
  final String lookId;

  String get presetId => lookId;
  String get presetCode => FilmLooks.byId(lookId).code;

  /// Vision frame kind reported upstream. Photos taken here are
  /// `device_camera`; ones picked from the phone library are
  /// `agent_attachment`.
  final String sourceKind;

  bool get inGallery => saveTarget == PhotoSaveTarget.gallery;
}

enum PhotoSaveTarget {
  /// Written into the system photo library and visible in the gallery app.
  gallery,

  /// The library was unavailable (desktop, denied permission). The file still
  /// exists in the app folder so nothing is lost.
  appFolder,

  failed,
}

class PhotoSaveResult {
  const PhotoSaveResult({
    required this.target,
    this.path,
    this.message,
    this.fileName,
  });

  final PhotoSaveTarget target;
  final String? path;
  final String? message;

  /// The file name the photo was written under (NEXTBOT_*.jpg). The album
  /// cleanup and burst grouping match against it, so the capture ledger can
  /// reconcile with the system library.
  final String? fileName;

  bool get isSaved => target != PhotoSaveTarget.failed;
}

/// Saves a finished capture where the user expects to find it: their phone's
/// photo library. Desktop and permission-denied cases fall back to the app
/// folder instead of failing, so a shot is never silently dropped.
Future<PhotoSaveResult> savePhoto(
  Uint8List bytes, {
  String? filename,
}) async {
  if (bytes.isEmpty) {
    return const PhotoSaveResult(
      target: PhotoSaveTarget.failed,
      message: "照片为空",
    );
  }
  final String name = filename ?? "NEXTBOT_${_stamp()}.jpg";
  try {
    final PermissionState permission =
        await PhotoManager.requestPermissionExtend();
    if (permission.hasAccess) {
      final AssetEntity asset = await PhotoManager.editor.saveImage(
        bytes,
        filename: name,
        title: name,
      );
      final File? file = await asset.file;
      return PhotoSaveResult(
        target: PhotoSaveTarget.gallery,
        path: file?.path,
        fileName: name,
      );
    }
  } catch (_) {
    // Fall through to the app folder.
  }
  try {
    final Directory root = await getApplicationDocumentsDirectory();
    final Directory dir =
        Directory("${root.path}${Platform.pathSeparator}NEXTBOT");
    if (!await dir.exists()) await dir.create(recursive: true);
    final File file = File("${dir.path}${Platform.pathSeparator}$name");
    await file.writeAsBytes(bytes, flush: true);
    return PhotoSaveResult(
      target: PhotoSaveTarget.appFolder,
      path: file.path,
      fileName: name,
    );
  } catch (error) {
    return PhotoSaveResult(
      target: PhotoSaveTarget.failed,
      message: "保存失败：$error",
      fileName: name,
    );
  }
}

String _stamp() {
  final DateTime now = DateTime.now();
  String two(int value) => value.toString().padLeft(2, "0");
  return "${now.year}${two(now.month)}${two(now.day)}_"
      "${two(now.hour)}${two(now.minute)}${two(now.second)}";
}

/// File name used for every saved shot. The album cleanup and burst grouping
/// reconcile on this prefix, so it stays stable.
String nextShotFileName({int sequence = 0}) {
  final String stamp = _stamp();
  final String millis =
      DateTime.now().millisecond.toString().padLeft(3, "0");
  return sequence <= 0
      ? "NEXTBOT_${stamp}_$millis.jpg"
      : "NEXTBOT_${stamp}_${millis}_$sequence.jpg";
}

/// A long-lived saver. Asking for the library permission on every shot added
/// hundreds of milliseconds and, on first run, a system dialog in the middle
/// of the capture burst; the answer cannot change while the page is open.
class PhotoSaver {
  bool? _hasAccess;

  Future<bool> ensurePermission() async {
    if (_hasAccess == true) return true;
    try {
      final PermissionState permission =
          await PhotoManager.requestPermissionExtend();
      _hasAccess = permission.hasAccess;
      return permission.hasAccess;
    } catch (_) {
      return false;
    }
  }

  /// Re-grades a photo that is already in the library **in place**.
  ///
  /// The user asked for one photo, so switching its stock must not leave the
  /// old version sitting beside it. The write happens first: if anything goes
  /// wrong there is still one good photo on the phone, never zero. Deleting
  /// the previous asset is the platform's own "save changes" flow and may
  /// raise a system confirmation on iOS — that is expected, not a bug.
  Future<bool> replace(
    Uint8List bytes, {
    String? assetId,
    String? path,
    String? filename,
  }) async {
    if (bytes.isEmpty) return false;
    // App-folder photos have a real path: overwrite it and nothing is left
    // behind, no permission prompt at all.
    if ((assetId == null || assetId.isEmpty) &&
        path != null &&
        path.contains("/")) {
      try {
        await File(path).writeAsBytes(bytes, flush: true);
        return true;
      } catch (_) {
        // Fall through to a normal save.
      }
    }
    final PhotoSaveResult saved =
        await save(bytes, filename: filename ?? nextShotFileName());
    if (!saved.isSaved) return false;
    final String? oldId = assetId;
    if (oldId == null || oldId.isEmpty) return true;
    try {
      await PhotoManager.editor.deleteWithIds(<String>[oldId]);
    } catch (_) {
      // Permission denied or the asset is gone: the new copy is already safe.
      return false;
    }
    return true;
  }

  /// Removes a shot from the library. Used by burst culling and by the review
  /// sheet's explicit delete.
  Future<bool> delete({String? assetId, String? path}) async {
    if (assetId != null && assetId.isNotEmpty) {
      try {
        final List<String> failed =
            await PhotoManager.editor.deleteWithIds(<String>[assetId]);
        return failed.isEmpty;
      } catch (_) {
        return false;
      }
    }
    if (path != null && path.contains("/")) {
      try {
        final File file = File(path);
        if (await file.exists()) await file.delete();
        return true;
      } catch (_) {
        return false;
      }
    }
    return false;
  }

  Future<PhotoSaveResult> save(Uint8List bytes, {String? filename}) async {
    if (bytes.isEmpty) {
      return const PhotoSaveResult(
        target: PhotoSaveTarget.failed,
        message: "照片为空",
      );
    }
    final String name = filename ?? nextShotFileName();
    if (await ensurePermission()) {
      try {
        final AssetEntity asset = await PhotoManager.editor.saveImage(
          bytes,
          filename: name,
          title: name,
        );
        return PhotoSaveResult(
          target: PhotoSaveTarget.gallery,
          path: asset.id,
          fileName: name,
        );
      } catch (_) {
        // Fall through to the app folder.
      }
    }
    try {
      final Directory root = await getApplicationDocumentsDirectory();
      final Directory dir =
          Directory("${root.path}${Platform.pathSeparator}NEXTBOT");
      if (!await dir.exists()) await dir.create(recursive: true);
      final File file = File("${dir.path}${Platform.pathSeparator}$name");
      await file.writeAsBytes(bytes, flush: true);
      return PhotoSaveResult(
        target: PhotoSaveTarget.appFolder,
        path: file.path,
        fileName: name,
      );
    } catch (error) {
      return PhotoSaveResult(
        target: PhotoSaveTarget.failed,
        message: "保存失败：$error",
        fileName: name,
      );
    }
  }
}

/// Small JPEG used for the gallery thumbnail button so the UI never decodes a
/// full resolution photo.
Future<Uint8List?> buildThumbnail(Uint8List bytes, {int width = 200}) {
  return compute(_thumbTask, _ThumbRequest(bytes, width));
}

class _ThumbRequest {
  const _ThumbRequest(this.bytes, this.width);

  final Uint8List bytes;
  final int width;
}

Uint8List? _thumbTask(_ThumbRequest request) {
  final img.Image? decoded = img.decodeImage(request.bytes);
  if (decoded == null) return request.bytes;
  final img.Image small = img.copyResize(
    decoded,
    width: request.width,
    interpolation: img.Interpolation.average,
  );
  return img.encodeJpg(small, quality: 80);
}
