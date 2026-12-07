import "dart:convert" show jsonDecode;
import "dart:typed_data";

import "package:flutter/material.dart";
import "package:http/http.dart" as http;
import "package:photo_manager/photo_manager.dart";

import "../../core/config/api_config.dart";
import "../../core/services/nb_http.dart";
import "../chat/media_disk_cache.dart";

/// 相册来源注册表（2026-12-06）。
///
/// 相册页不认识任何具体来源：它只认识 [AlbumSource]。「手机相册」「云端
/// 图库」是 v1 注册的两个来源；之后要加「AI 拍照」「收藏」「回忆」
/// 「travel-media」，往 [albumSources] 里补一个实例即可，相册页零改动。
///
/// 每个来源自带分页（[AlbumSourcePage.nextPageToken]），相册页只负责
/// 滚动到底时向当前来源要下一页。
abstract class AlbumSource {
  const AlbumSource();

  String get id;
  String get label;
  IconData get icon;

  /// 首页 / 下一页。[pageToken] 为 null 表示从头开始。
  Future<AlbumSourcePage> load({String? pageToken});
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

/// 相册网格里的一张。设备来源走缩略图字节（photo_manager 内部有缓存），
/// 服务端来源走 URL（MediaDiskCache 统一预热），两者互斥至少一个。
class AlbumItem {
  const AlbumItem({
    required this.id,
    this.takenAt,
    this.thumbBytes,
    this.thumbUrl,
    this.fullBytes,
    this.fullUrl,
  });

  final String id;
  final DateTime? takenAt;

  final Future<Uint8List?> Function()? thumbBytes;
  final String? thumbUrl;

  final Future<Uint8List?> Function()? fullBytes;
  final String? fullUrl;
}

/// v1 注册表：顺序即相册页上的来源顺序。
const List<AlbumSource> albumSources = <AlbumSource>[
  DeviceAlbumSource(),
  ServerAlbumSource(),
];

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
  Future<AlbumSourcePage> load({String? pageToken}) async {
    final PermissionState permission =
        await PhotoManager.requestPermissionExtend();
    if (!permission.hasAccess) {
      return const AlbumSourcePage(items: <AlbumItem>[]);
    }
    final List<AssetPathEntity> paths = await PhotoManager.getAssetPathList(
      type: RequestType.image,
      filterOption: FilterOptionGroup(
        orders: const <OrderOption>[OrderOption(type: OrderOptionType.createDate)],
      ),
    );
    if (paths.isEmpty) {
      return const AlbumSourcePage(items: <AlbumItem>[]);
    }
    final AssetPathEntity path = paths.first;
    final int start = int.tryParse(pageToken ?? "") ?? 0;
    final List<AssetEntity> assets =
        await path.getAssetListRange(start: start, end: start + _pageSize);
    return AlbumSourcePage(
      items: <AlbumItem>[
        for (final AssetEntity a in assets)
          AlbumItem(
            id: a.id,
            takenAt: a.createDateTime,
            thumbBytes: () => a.thumbnailDataWithSize(
              const ThumbnailSize(340, 340),
            ),
            fullBytes: () async => (await a.originFile)?.readAsBytes(),
          ),
      ],
      nextPageToken:
          assets.length < _pageSize ? null : (start + _pageSize).toString(),
    );
  }
}

// ──────────────────────────── 云端图库 ────────────────────────────

/// 服务端 `/picture/assets`（@nextbot/picture 套件）。与图库工作台
/// 「管理」视图同一条数据链路；这里只读，删除/上传仍在管理视图。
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
      final String thumb = (raw["thumbnailUrl"] as String?) ?? "";
      final String full = (raw["imageUrl"] as String?) ?? "";
      items.add(AlbumItem(
        id: (raw["id"] as String?) ?? "",
        takenAt: DateTime.tryParse((raw["takenAt"] as String?) ?? ""),
        thumbUrl: thumb,
        fullUrl: full,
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
