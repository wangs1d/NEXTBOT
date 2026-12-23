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

  /// 图库（资料库「图库」/ 相册页）：图片 + 视频共用一份枚举。
  /// 与 [_path] 分开缓存——「+」附件面板只收图片，不能把视频混进去。
  AssetPathEntity? _galleryPath;
  Future<AssetPathEntity?>? _galleryPathFuture;
  final List<AssetEntity> _galleryAssets = <AssetEntity>[];
  bool _galleryAllLoaded = false;
  Future<List<AssetEntity>>? _galleryAllFuture;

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

  /// 统一相册权限入口（「+」附件面板 / 资料库「图库」/ 相册页共用）：
  /// 已授权直接返回 true（命中缓存的 path，不重复走平台通道）；未授权时
  /// 走一次系统授权弹窗。返回 false 表示用户拒绝或未授予访问权限，
  /// 调用方负责给出「去设置」引导，不再各自重复写 requestPermissionExtend。
  Future<bool> ensureAccess() async {
    try {
      if (await path() != null || await galleryPath() != null) return true;
      final PermissionState state = await PhotoManager.requestPermissionExtend();
      if (!state.hasAccess && !state.isAuth) return false;
      return await path() != null || await galleryPath() != null;
    } catch (_) {
      return false;
    }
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

  /// 图库（图片 + 视频）的「所有」相册；权限被拒时返回 null。
  Future<AssetPathEntity?> galleryPath() {
    final AssetPathEntity? cached = _galleryPath;
    if (cached != null) return Future<AssetPathEntity?>.value(cached);
    final Future<AssetPathEntity?>? running = _galleryPathFuture;
    if (running != null) return running;
    final Future<AssetPathEntity?> future = _resolveGalleryPath();
    _galleryPathFuture = future;
    return future.whenComplete(() => _galleryPathFuture = null);
  }

  Future<AssetPathEntity?> _resolveGalleryPath() async {
    try {
      final PermissionState permission =
          await PhotoManager.requestPermissionExtend();
      if (!permission.hasAccess) return null;
      final List<AssetPathEntity> paths = await PhotoManager.getAssetPathList(
        type: RequestType.common,
        onlyAll: true,
        filterOption: FilterOptionGroup(
          orders: const <OrderOption>[
            OrderOption(type: OrderOptionType.createDate),
          ],
        ),
      );
      if (paths.isEmpty) return null;
      return _galleryPath = paths.first;
    } catch (_) {
      return null;
    }
  }

  /// 图库是否已经把全部资源枚举完（分类总览用）。
  bool get galleryAllLoaded => _galleryAllLoaded;

  /// 全量枚举图库（图片 + 视频）元数据，按拍摄时间倒序。
  ///
  /// 只取 AssetEntity 列表，不预热缩略图——分类总览先算数量与封面，
  /// 进入具体分类后再按可见格子取缩略图，避免一次把上千张图灌进平台通道。
  Future<List<AssetEntity>> galleryAll({bool force = false}) {
    if (!force && _galleryAllLoaded) {
      return Future<List<AssetEntity>>.value(
        List<AssetEntity>.unmodifiable(_galleryAssets),
      );
    }
    if (force) {
      _galleryAllLoaded = false;
      _galleryAssets.clear();
      _galleryAllFuture = null;
    }
    final Future<List<AssetEntity>>? running = _galleryAllFuture;
    if (running != null) return running;
    final Future<List<AssetEntity>> future = _loadGalleryAll();
    _galleryAllFuture = future;
    return future.whenComplete(() {
      if (identical(_galleryAllFuture, future)) _galleryAllFuture = null;
    });
  }

  Future<List<AssetEntity>> _loadGalleryAll() async {
    final AssetPathEntity? path = await galleryPath();
    if (path == null) return const <AssetEntity>[];
    const int chunk = 200;
    int total = 0;
    try {
      total = await path.assetCountAsync;
    } catch (_) {
      total = 0;
    }
    final List<AssetEntity> out = <AssetEntity>[];
    int start = 0;
    while (true) {
      final List<AssetEntity> page = await path.getAssetListRange(
        start: start,
        end: start + chunk,
      );
      if (page.isEmpty) break;
      out.addAll(page);
      start += page.length;
      if (page.length < chunk) break;
      if (total > 0 && out.length >= total) break;
      // 上限保护：异常平台返回值不能让循环无限跑。
      if (start > 200000) break;
    }
    _galleryAssets
      ..clear()
      ..addAll(out);
    _galleryAllLoaded = true;
    return List<AssetEntity>.unmodifiable(out);
  }

  /// 图库区间读取（分页 / 相册页用）：全量已加载时直接切片，否则向系统要区间。
  Future<List<AssetEntity>> galleryRange(int start, int end) async {
    if (end <= start) return const <AssetEntity>[];
    if (_galleryAllLoaded) {
      if (start >= _galleryAssets.length) return const <AssetEntity>[];
      final int stop =
          end > _galleryAssets.length ? _galleryAssets.length : end;
      return _galleryAssets.sublist(start, stop);
    }
    final AssetPathEntity? path = await galleryPath();
    if (path == null) return const <AssetEntity>[];
    final List<AssetEntity> page =
        await path.getAssetListRange(start: start, end: end);
    if (start == 0) {
      _galleryAssets
        ..clear()
        ..addAll(page);
    }
    return page;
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

  /// 同步读取已缓存的 [start,end) 区间；缓存不足返回空，调用方回退到
  /// 异步 [range]。附件面板用它秒显首屏，不再每次打开都等平台通道枚举。
  List<AssetEntity> cachedRange(int start, int end) {
    if (end <= start || start < 0 || start >= _assets.length) {
      return const <AssetEntity>[];
    }
    final int stop = end > _assets.length ? _assets.length : end;
    return _assets.sublist(start, stop);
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
  /// 一次预热同时灌两种尺寸：附件面板/辅助拍照角标的 [cellThumbSize] 与
  /// 相册页主网格的 [gridThumbSize]，各入口共用这一次，不重复走平台通道。
  /// 用户点开附件面板或相册页时 [thumbFor] 全部命中内存，网格直接出图，
  /// 不再一张张转圈。
  Future<void> preload({int count = 60}) {
    final String? headId = _assets.isEmpty ? null : _assets.first.id;
    if (headId != null && headId == _preloadedHeadId) {
      return Future<void>.value();
    }
    final Future<void>? running = _preloadFuture;
    if (running != null) return running;
    final Future<void> future =
        _preloadHead(count: count);
    _preloadFuture = future;
    return future.whenComplete(() => _preloadFuture = null);
  }

  /// 相册权限已授予时才静默预热；未授权/未询问时直接跳过，不弹系统弹窗。
  ///
  /// 供聊天页等前台页面在进入时提前备好附件面板首屏；真正需要相册的
  /// 入口（附件面板/相册页）再按现状申请权限。
  Future<void> preloadQuiet({int count = 60}) async {
    try {
      final PermissionState state = await PhotoManager.getPermissionState(
        requestOption: const PermissionRequestOption(),
      );
      if (!state.hasAccess && !state.isAuth) return;
    } catch (_) {
      return;
    }
    return preload(count: count);
  }

  Future<void> _preloadHead({required int count}) async {
    final List<AssetEntity> assets = await range(0, count);
    if (assets.isEmpty) return;
    // 附件面板(240)优先灌——点「+」是最先暴露卡顿的入口；相册页(340)随后。
    await warm(assets, size: cellThumbSize);
    await warm(assets, size: gridThumbSize);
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
    _galleryAssets.clear();
    _galleryAllLoaded = false;
    _galleryAllFuture = null;
    _preloadedHeadId = null;
  }

  /// 删除单张后只摘掉它，保留其余已缓存区间，翻页下标继续对齐。
  void removeAsset(String assetId) {
    _assets.removeWhere((AssetEntity asset) => asset.id == assetId);
    _galleryAssets.removeWhere((AssetEntity asset) => asset.id == assetId);
  }

  void forget(String assetId) {
    _thumbs.removeWhere((String key, Uint8List _) =>
        key.startsWith("$assetId@"));
  }
}
