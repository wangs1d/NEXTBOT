import "dart:io";

import "package:flutter/foundation.dart";
import "package:image/image.dart" as img;
import "package:path_provider/path_provider.dart";
import "package:photo_manager/photo_manager.dart";

import "photo_auto_enhance.dart";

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
  final String? path;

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
