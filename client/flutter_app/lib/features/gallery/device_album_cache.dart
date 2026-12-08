import "dart:collection";
import "dart:typed_data";

import "package:photo_manager/photo_manager.dart";

/// 手机相册共享缓存（2026-12-08）。
///
/// 相册页、附件面板、辅助拍照角标共用同一份数据：
/// - 权限与「所有照片」相册目录只解析一次，翻页/重进不再重复请求；
/// - 缩略图按 assetId+尺寸做内存 LRU，同图并发只走一次平台通道；
/// - 已取到的资源列表按区间缓存，二次进入直接命中。
class DeviceAlbumCache {
  DeviceAlbumCache._();
  static final DeviceAlbumCache instance = DeviceAlbumCache._();

  static const int _thumbLimit = 400;

  AssetPathEntity? _path;
  Future<AssetPathEntity?>? _pathFuture;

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

  Uint8List? peek(String assetId, {int size = 340}) {
    return _thumbs["$assetId@$size"];
  }

  /// 缩略图：内存命中直接返回；否则同图并发只发一次平台请求。
  Future<Uint8List?> thumb(
    AssetEntity asset, {
    int size = 340,
    int quality = 80,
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
