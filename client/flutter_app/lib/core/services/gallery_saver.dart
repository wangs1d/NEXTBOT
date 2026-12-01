import "dart:io";

import "package:flutter/foundation.dart";
import "package:photo_manager/photo_manager.dart";

import "../../features/chat/media_archive.dart";
import "../../features/chat/media_disk_cache.dart";

/// 把媒体「另存到系统相册」——主流 App 的标配动作（微信/Telegram/豆包都是：
/// 平时缓存在应用目录，用户点保存才进相册的 App 专属专辑）。
///
/// 与归档层的关系（别搞反）：
///   - 归档（[MediaArchive]）= 自动、全量、永久，应用外部目录，资料库的数据源；
///   - 本类 = 用户主动点的「保存到相册」，落到 `Pictures/NextBot/`，
///     系统相册里以独立专辑出现，不混进相机胶卷。
///
/// 取字节永远走 [MediaDiskCache.fileFor]（内部归档优先），所以服务端已过
/// 7 天保留期、甚至完全离线，只要归档里有就能保存成功。
abstract final class GallerySaver {
  /// 相册专辑名（系统相册里显示为独立文件夹）。
  static const String album = "NextBot";

  /// 仅手机端有系统相册；桌面端直接去归档文件夹取文件即可。
  static bool get supported => !kIsWeb && (Platform.isAndroid || Platform.isIOS);

  /// 按 URL 保存（聊天/资料库传入的媒体地址）。
  static Future<bool> saveUrl(String url) async {
    if (!supported) return false;
    final File? file = await MediaDiskCache.instance.fileFor(url);
    if (file == null) return false;
    return saveFile(file.path, filename: _nameOf(url));
  }

  /// 按本地文件保存。
  static Future<bool> saveFile(String path, {String? filename}) async {
    if (!supported) return false;
    try {
      final PermissionState ps = await PhotoManager.requestPermissionExtend();
      if (!ps.hasAccess) return false;
      // photo_manager 3.x：title 即目标文件名（旧版叫 filename），返回值非空，
      // 失败直接抛异常（进 catch）——不要写成可空判断，那是旧签名。
      final AssetEntity entity = await PhotoManager.editor.saveImageWithPath(
        path,
        title: filename ?? _fallbackName(path),
        relativePath: "Pictures/$album",
      );
      return entity.id.isNotEmpty;
    } catch (e) {
      debugPrint("[GallerySaver] 保存到相册失败: $e");
      return false;
    }
  }

  static String _nameOf(String url) {
    final Uri? uri = Uri.tryParse(url);
    final String path = uri?.path ?? url;
    final int slash = path.lastIndexOf("/");
    final String name = slash >= 0 ? path.substring(slash + 1) : path;
    if (name.isEmpty) return _fallbackName(url);
    // 服务端文件名是 `<ts>-<uuid8>.png`，加前缀便于在相册里认出是 Agent 产出。
    return name.startsWith("nextbot_") ? name : "nextbot_$name";
  }

  static String _fallbackName(String path) =>
      "nextbot_${DateTime.now().millisecondsSinceEpoch}.png";
}
