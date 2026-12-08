import "dart:collection";
import "dart:typed_data";

import "package:flutter/foundation.dart" show SynchronousFuture;
import "package:photo_manager/photo_manager.dart";

/// 手机相册共享缓存（2026-12-08）。
///
/// 相册页、附件面板、辅助拍照角标、整理页共用同一份数据与同一套预加载：
/// - 权限与「所有照片」相册目录只解析一次，翻页/重进不再重复请求；
/// - 缩略图按 assetId+尺寸做内存 LRU，同图并发只走一次平台通道；
/// - 已取到的资源列表按区间缓存，二次进入直接命中；
/// - [preload] / [warm] 是唯一的预热入口，尺寸只认这里的常量。
class DeviceAlbumCache {
  DeviceAlbumCache._();
  static final DeviceAlbumCache instance = DeviceAlbumCache._();

  /// 缩略图规格（全项目唯一来源，不要再在各页面写死 px）。
  /// 相册主网格：格子 ≤112dp，3 倍密度取 340。
  static const int gridThumbSize = 340;

  /// 附件面板九宫格 / 辅助拍照角标这类小格子取 240。
  static const int cellThumbSize = 240;

  static const int thumbQuality = 80;

  /// 大图查看器：2048 预览。12MP 原图整张解码会占几十 MB，
  /// 放大 4 倍也看不出差别。
  static const int previewSize = 2048;
  static const int previewQuality = 92;

  static const int _thumbLimit = 400;

  /// 预热并发：缩略图解码在平台通道里基本串行，一次铺几十个只会排队更久，
  /// 还会和网格构建时的请求抢通道。
  static const int _warmConcurrency = 4;

  AssetPathEntity? _path;
  Future<AssetPathEntity?>? _pathFuture;

  /// 已预热首页的首图 id，用来跳过重复预热。
  String? _preloadedHeadId;
  Future<void>? _preloadFuture;

  final List<AssetEntity> _assets = <AssetEntity>[];
  final LinkedHashMap<String, Uint8List> _thumbs =
      LinkedHashMap<String, Uint8List>();
  final Map<String, Future<Uint8List?>> _thumbInFlight =
      <String, Future<Uint8List?>>{};

  /// 系统「所有照片」相册；权限被拒或平台不支持时返回 null。
  Future<AssetPathEntity?> path() {
    final AssetPathEntity? cached = _path;
    if (cached != null) return Future<AssetPathEntity?>.value(cached);
    final Future<AssetPathEntity?>? running = _pathFuture;
    if (running != null) return running;
    final Future<AssetPathEntity?> future = _resolvePath();
    _pathFuture = future;
    return future.whenComplete(() => _pathFuture = null);
  }

  Future<AssetPathEntity?> _resolvePath() async {
    try {
      final PermissionState permission =
          await PhotoManager.requestPermissionExtend();
      if (!permission.hasAccess) return null;
      final List<AssetPathEntity> paths = await PhotoManager.getAssetPathList(
        type: RequestType.image,
        onlyAll: true,
        filterOption: FilterOptionGroup(
          orders: const <OrderOption>[
            OrderOption(type: OrderOptionType.createDate),
          ],
        ),
      );
      if (paths.isEmpty) return null;
      return _path = paths.first;
    } catch (_) {
      return null;
    }
  }

  /// 按拍摄时间倒序取 [start, end) 区间的资源。
  ///
  /// 首页永远向系统要最新数据（不取缓存），保证新拍的照片立刻出现；
  /// 后续分页命中区间缓存，翻页不再重复走平台通道。
  Future<List<AssetEntity>> range(int start, int end) async {
    if (end <= start) return const <AssetEntity>[];
    final AssetPathEntity? path = await this.path();
    if (path == null) return const <AssetEntity>[];
    if (start > 0 && end <= _assets.length) {
      return _assets.sublist(start, end);
    }
    final List<AssetEntity> page =
        await path.getAssetListRange(start: start, end: end);
    if (start == 0) {
      _assets
        ..clear()
        ..addAll(page);
    } else if (start <= _assets.length) {
      if (start < _assets.length) _assets.removeRange(start, _assets.length);
      _assets.addAll(page);
    }
    return page;
  }

  Future<AssetEntity?> latest() async {
    final AssetPathEntity? path = await this.path();
    if (path == null) return null;
    final List<AssetEntity> page =
        await path.getAssetListPaged(page: 0, size: 1);
    return page.isEmpty ? null : page.first;
  }

  Uint8List? peek(String assetId, {int size = gridThumbSize}) {
    return _thumbs["$assetId@$size"];
  }

  /// 网格渲染入口：内存命中时同步出图（首帧不闪转圈），未命中时同图共享
  /// 同一个平台请求。各页面都走这里，不要在 build 里直接碰 photo_manager。
  Future<Uint8List?> thumbFor(
    AssetEntity asset, {
    int size = gridThumbSize,
    int quality = thumbQuality,
  }) {
    final Uint8List? hit = peek(asset.id, size: size);
    if (hit != null) return SynchronousFuture<Uint8List?>(hit);
    return thumb(asset, size: size, quality: quality);
  }

  /// 预热相册首页：枚举第一页资源，并把缩略图灌进内存 LRU。
  ///
  /// 相册页网格要的是 [gridThumbSize]，角标/附件面板缓存的 [cellThumbSize]
  /// 命中不了，必须按同一尺寸提前备好。用户点开相册时 [thumbFor] 全部
  /// 命中内存，网格直接出图，不再一张张转圈。
  Future<void> preload({
    int count = 60,
    int size = gridThumbSize,
    int quality = thumbQuality,
  }) {
    final String? headId = _assets.isEmpty ? null : _assets.first.id;
    if (headId != null && headId == _preloadedHeadId) {
      return Future<void>.value();
    }
    final Future<void>? running = _preloadFuture;
    if (running != null) return running;
    final Future<void> future =
        _preloadHead(count: count, size: size, quality: quality);
    _preloadFuture = future;
    return future.whenComplete(() => _preloadFuture = null);
  }

  Future<void> _preloadHead({
    required int count,
    required int size,
    required int quality,
  }) async {
    final List<AssetEntity> assets = await range(0, count);
    if (assets.isEmpty) return;
    await warm(assets, size: size, quality: quality);
    _preloadedHeadId = assets.first.id;
  }

  /// 把一批资源的缩略图按 [_warmConcurrency] 路并发灌进内存 LRU。
  /// 单张失败只丢这一张，不影响其余预热。
  Future<void> warm(
    Iterable<AssetEntity> assets, {
    int size = gridThumbSize,
    int quality = thumbQuality,
  }) async {
    final List<AssetEntity> list = assets.toList(growable: false);
    for (int i = 0; i < list.length; i += _warmConcurrency) {
      final int end = i + _warmConcurrency <= list.length
          ? i + _warmConcurrency
          : list.length;
      await Future.wait(<Future<Uint8List?>>[
        for (final AssetEntity asset in list.sublist(i, end))
          thumb(asset, size: size, quality: quality)
              .catchError((Object _) => null),
      ]);
    }
  }

  /// 缩略图：内存命中直接返回；否则同图并发只发一次平台请求。
  Future<Uint8List?> thumb(
    AssetEntity asset, {
    int size = gridThumbSize,
    int quality = thumbQuality,
  }) {
    final String key = "${asset.id}@$size";
    final Uint8List? hit = _thumbs[key];
    if (hit != null) return Future<Uint8List?>.value(hit);
    final Future<Uint8List?>? running = _thumbInFlight[key];
    if (running != null) return running;
    final Future<Uint8List?> future = asset
        .thumbnailDataWithSize(ThumbnailSize(size, size), quality: quality)
        .then((Uint8List? bytes) {
      if (bytes != null) {
        _thumbs[key] = bytes;
        if (_thumbs.length > _thumbLimit) {
          _thumbs.remove(_thumbs.keys.first);
        }
      }
      return bytes;
    });
    _thumbInFlight[key] = future;
    return future.whenComplete(() => _thumbInFlight.remove(key));
  }

  /// 删除后资源下标整体前移，旧区间缓存必须作废。
  void invalidateAssets() {
    _assets.clear();
    _preloadedHeadId = null;
  }

  /// 删除单张后只摘掉它，保留其余已缓存区间，翻页下标继续对齐。
  void removeAsset(String assetId) {
    _assets.removeWhere((AssetEntity asset) => asset.id == assetId);
  }

  void forget(String assetId) {
    _thumbs.removeWhere((String key, Uint8List _) =>
        key.startsWith("$assetId@"));
  }
}
