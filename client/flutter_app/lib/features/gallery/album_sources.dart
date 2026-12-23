import "dart:async";
import "dart:convert" show jsonDecode;
import "dart:io" show Platform;
import "dart:typed_data";

import "package:flutter/material.dart";
import "package:http/http.dart" as http;
import "package:photo_manager/photo_manager.dart";

import "../../core/config/api_config.dart";
import "../../core/services/nb_http.dart";
import "../chat/media_disk_cache.dart";
import "device_album_cache.dart";

/// 相册来源注册表（2026-12-08）。
///
/// 手机端只有「手机相册」；桌面端没有 photo_manager，保留「云端图库」。
/// 之后要加「AI 拍照」「收藏」「回忆」等来源，往注册表补实例即可。
///
/// 每个来源自带分页（[AlbumSourcePage.nextPageToken]），相册页只负责
/// 滚动到底时向当前来源要下一页。
abstract class AlbumSource {
  const AlbumSource();

  String get id;
  String get label;
  IconData get icon;

  /// 是否支持在相册页删除。
  bool get canDelete => false;

  /// 删除确认弹窗里的说明文案（各来源的回收站语义不同）。
  String get deleteHint => "";

  /// 首页 / 下一页。[pageToken] 为 null 表示从头开始。
  Future<AlbumSourcePage> load({String? pageToken});

  /// 访问授权入口：默认无需授权；设备相册覆写为统一相册权限入口。
  Future<bool> ensureAccess() async => true;

  /// 一次取回全部条目（图库大类总览用来算各分类数量与封面）。
  /// 默认逐页拉完；设备相册走 [DeviceAlbumCache.galleryAll] 一次枚举元数据。
  Future<List<AlbumItem>> loadAll() async {
    final List<AlbumItem> out = <AlbumItem>[];
    String? token;
    for (int guard = 0; guard < 500; guard++) {
      final AlbumSourcePage page = await load(pageToken: token);
      out.addAll(page.items);
      token = page.nextPageToken;
      if (token == null || page.items.isEmpty) break;
    }
    return out;
  }

  /// 下拉刷新时清掉来源缓存，强制重新枚举。
  void invalidateCache() {}

  /// 删除一张。失败时抛异常，由页面统一提示；成功即已进回收站。
  Future<void> delete(AlbumItem item) async {
    throw UnsupportedError("$label 不支持删除");
  }
}

class AlbumSourcePage {
  const AlbumSourcePage({
    required this.items,
    this.nextPageToken,
  });

  final List<AlbumItem> items;

  /// null = 没有更多了。
  final String? nextPageToken;
}

/// 图库大类（对齐主流相册的分类口径）：全部 / 图片 / 视频 / 截图。
/// 图片与截图互斥，四类相加 = 全部。
enum GalleryMediaCategory { all, image, video, screenshot }

extension GalleryMediaCategoryInfo on GalleryMediaCategory {
  String get label => switch (this) {
        GalleryMediaCategory.all => "全部",
        GalleryMediaCategory.image => "图片",
        GalleryMediaCategory.video => "视频",
        GalleryMediaCategory.screenshot => "截图",
      };

  IconData get icon => switch (this) {
        GalleryMediaCategory.all => Icons.photo_library_outlined,
        GalleryMediaCategory.image => Icons.photo_outlined,
        GalleryMediaCategory.video => Icons.videocam_outlined,
        GalleryMediaCategory.screenshot => Icons.screenshot_outlined,
      };

  bool matches(AlbumItem item) {
    switch (this) {
      case GalleryMediaCategory.all:
        return true;
      case GalleryMediaCategory.image:
        return !item.isVideo && !item.isScreenshot;
      case GalleryMediaCategory.video:
        return item.isVideo;
      case GalleryMediaCategory.screenshot:
        return !item.isVideo && item.isScreenshot;
    }
  }
}

/// 文件名 / 路径像不像系统截图（Android 常见 Screenshot_*.png / 截屏、截圖；
/// iOS 通过 PHAssetMediaSubtypePhotoScreenshot=1<<2 判断，见 [albumItemFromAsset]）。
bool looksLikeScreenshotName({String? title, String? relativePath}) {
  String norm(String? value) => (value ?? "").toLowerCase();
  final String name = norm(title);
  final String path = norm(relativePath);
  if (name.contains("screenshot") ||
      name.contains("screen_shot") ||
      name.contains("screen-shot") ||
      name.contains("screencap") ||
      name.contains("screen_capture")) {
    return true;
  }
  for (final String zh in const <String>["截屏", "截图", "截圖", "屏幕截图", "屏幕截圖"]) {
    if (name.contains(zh) || path.contains(zh)) return true;
  }
  return path.contains("screenshot") || path.contains("screenshots");
}

/// 相册网格里的一张。设备来源走缩略图字节；保留 URL 字段是为了以后接入
/// 其他来源（收藏、AI 拍照等）时无需改相册页。
class AlbumItem {
  const AlbumItem({
    required this.id,
    this.title = "",
    this.takenAt,
    this.thumbBytes,
    this.thumbUrl,
    this.fullBytes,
    this.fullUrl,
    this.isVideo = false,
    this.isScreenshot = false,
    this.duration,
    this.videoPath,
  });

  final String id;

  /// 文件名（设备相册资源 title，如 IMG_1234.jpg；搜索与无障碍用）。
  final String title;
  final DateTime? takenAt;

  final Future<Uint8List?> Function()? thumbBytes;
  final String? thumbUrl;

  final Future<Uint8List?> Function()? fullBytes;
  final String? fullUrl;

  /// 是否视频（缩略图仍是封面帧字节，播放在查看器里走 [videoPath]）。
  final bool isVideo;

  /// 是否系统截图（仅图片；与视频互斥）。
  final bool isScreenshot;

  /// 视频时长（图片为 null）。
  final Duration? duration;

  /// 视频本地文件路径（仅设备视频；null = 暂不可播放）。
  final Future<String?> Function()? videoPath;
}

/// 设备相册资源 → 相册网格项（[DeviceAlbumSource.load] 与资料库「图库」首屏
/// 秒显共用同一构造口径，避免两处字段漂移）。
AlbumItem albumItemFromAsset(AssetEntity a) {
  final bool isVideo = a.type == AssetType.video;
  // iOS Photokit：PHAssetMediaSubtypePhotoScreenshot = 1 << 2。
  final bool iosScreenshot = Platform.isIOS && (a.subtype & (1 << 2)) != 0;
  final bool screenshot = !isVideo &&
      (iosScreenshot ||
          looksLikeScreenshotName(
            title: a.title,
            relativePath: a.relativePath,
          ));
  return AlbumItem(
    id: a.id,
    title: a.title ?? "",
    takenAt: a.createDateTime,
    isVideo: isVideo,
    isScreenshot: screenshot,
    duration: isVideo ? Duration(seconds: a.duration) : null,
    videoPath: isVideo ? () async => (await a.file)?.path : null,
    thumbBytes: () => DeviceAlbumCache.instance.thumbFor(a),
    // 查看器按屏幕尺寸取 2048 预览：12MP 原图整张解码会占几十 MB，
    // 放大 4 倍也看不出差别。需要原图时仍可按 id 从系统相册取。
    fullBytes: () => a.thumbnailDataWithSize(
      const ThumbnailSize(
        DeviceAlbumCache.previewSize,
        DeviceAlbumCache.previewSize,
      ),
      quality: DeviceAlbumCache.previewQuality,
    ),
  );
}

/// 同步读取附件面板 / 启动预热灌好的设备相册首页（[start, end) → AlbumItem）。
/// 未预热或非手机平台返回空列表；资料库「图库」用它同步铺首屏，不等平台通道。
List<AlbumItem> cachedDeviceAlbumItems({int start = 0, int end = 60}) {
  if (!(Platform.isAndroid || Platform.isIOS)) return const <AlbumItem>[];
  return <AlbumItem>[
    for (final AssetEntity a in DeviceAlbumCache.instance.cachedRange(start, end))
      albumItemFromAsset(a),
  ];
}

/// 测试 / 设计预览注入用：非 null 时覆盖 [albumSources]。
List<AlbumSource>? debugAlbumSourcesOverride;

/// 手机端只保留本地相册（云端图库已从手机相册页移除）；
/// 桌面端没有 photo_manager，继续用云端图库。
List<AlbumSource> get albumSources {
  final List<AlbumSource>? override = debugAlbumSourcesOverride;
  if (override != null) return override;
  if (Platform.isAndroid || Platform.isIOS) {
    return const <AlbumSource>[DeviceAlbumSource()];
  }
  return const <AlbumSource>[ServerAlbumSource()];
}

// ──────────────────────────── 手机相册 ────────────────────────────

/// 系统相册（photo_manager）。按拍摄时间倒序分页拉取，
/// 缩略图 340px（网格 ≤112px，3 倍密度足够）。
class DeviceAlbumSource extends AlbumSource {
  const DeviceAlbumSource();

  static const int _pageSize = 60;

  @override
  String get id => "device";

  @override
  String get label => "手机相册";

  @override
  IconData get icon => Icons.smartphone_outlined;

  @override
  bool get canDelete => true;

  @override
  String get deleteHint => "删除后进入系统回收站，可恢复。";

  @override
  Future<bool> ensureAccess() => DeviceAlbumCache.instance.ensureAccess();

  @override
  Future<AlbumSourcePage> load({String? pageToken}) async {
    final int start = int.tryParse(pageToken ?? "") ?? 0;
    final List<AssetEntity> assets = await DeviceAlbumCache.instance
        .galleryRange(start, start + _pageSize);
    // 与云端来源同一约定：本页一返回就把缩略图灌进共享缓存，
    // 滚动到这一页时直接命中，不再逐张转圈。
    unawaited(DeviceAlbumCache.instance.warm(assets));
    return AlbumSourcePage(
      items: <AlbumItem>[
        for (final AssetEntity a in assets) albumItemFromAsset(a),
      ],
      nextPageToken:
          assets.length < _pageSize ? null : (start + _pageSize).toString(),
    );
  }

  @override
  Future<List<AlbumItem>> loadAll() async {
    final List<AssetEntity> assets =
        await DeviceAlbumCache.instance.galleryAll();
    return <AlbumItem>[
      for (final AssetEntity a in assets) albumItemFromAsset(a),
    ];
  }

  @override
  void invalidateCache() {
    DeviceAlbumCache.instance.invalidateAssets();
  }

  @override
  Future<void> delete(AlbumItem item) async {
    // Android 11+ 会弹系统删除确认；用户取消时返回空列表。
    final List<String> deleted =
        await PhotoManager.editor.deleteWithIds(<String>[item.id]);
    if (!deleted.contains(item.id)) {
      throw StateError("系统未完成删除（可能取消了授权）");
    }
    DeviceAlbumCache.instance.forget(item.id);
    DeviceAlbumCache.instance.removeAsset(item.id);
  }
}

// ──────────────────────────── 云端图库（仅桌面端） ────────────────────────────

/// 服务端 `/picture/assets`（@nextbot/picture 套件）。桌面端没有
/// photo_manager，相册页继续走这条只读链路；删除/上传仍在图库管理视图。
class ServerAlbumSource extends AlbumSource {
  const ServerAlbumSource();

  static const int _pageSize = 30;

  @override
  String get id => "server";

  @override
  String get label => "云端图库";

  @override
  IconData get icon => Icons.cloud_outlined;

  @override
  Future<AlbumSourcePage> load({String? pageToken}) async {
    final int page = int.tryParse(pageToken ?? "") ?? 1;
    final Uri uri = Uri.parse("${ApiConfig.httpBase}/picture/assets")
        .replace(queryParameters: <String, String>{
      ...ApiConfig.accountAuthQuery,
      "page": "$page",
      "pageSize": "$_pageSize",
    });
    final http.Response response =
        await NbHttp.get(uri).timeout(const Duration(seconds: 10));
    final dynamic decoded = jsonDecode(response.body);
    if (decoded is! Map<String, dynamic> || decoded["ok"] != true) {
      throw StateError("云端图库加载失败");
    }
    final List<dynamic> photos =
        (decoded["photos"] as List<dynamic>?) ?? const <dynamic>[];
    final List<AlbumItem> items = <AlbumItem>[];
    for (final dynamic raw in photos) {
      if (raw is! Map<String, dynamic>) continue;
      items.add(AlbumItem(
        id: (raw["id"] as String?) ?? "",
        takenAt: DateTime.tryParse((raw["takenAt"] as String?) ?? ""),
        thumbUrl: (raw["thumbnailUrl"] as String?) ?? "",
        fullUrl: (raw["imageUrl"] as String?) ?? "",
      ));
    }
    // 预热本页缩略图（与图库管理视图同一约定：列表一返回就丢磁盘缓存）。
    MediaDiskCache.instance.warm(<String>[
      for (final AlbumItem item in items)
        if ((item.thumbUrl ?? "").isNotEmpty)
          item.thumbUrl!.startsWith("http")
              ? item.thumbUrl!
              : "${ApiConfig.httpBase}${item.thumbUrl}",
    ]);
    final int total = (decoded["total"] as num?)?.toInt() ?? 0;
    final int loaded = page * _pageSize;
    return AlbumSourcePage(
      items: items,
      nextPageToken: loaded < total && photos.isNotEmpty
          ? "${page + 1}"
          : null,
    );
  }
}
