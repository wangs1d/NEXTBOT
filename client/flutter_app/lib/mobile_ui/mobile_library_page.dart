import "dart:async";
import "dart:convert";
import "dart:io" show File;
import "dart:typed_data";

import "package:flutter/foundation.dart" show SynchronousFuture;
import "package:flutter/material.dart";
import "package:http/http.dart" as http;
import "package:permission_handler/permission_handler.dart"
    show openAppSettings;

import "../core/config/api_config.dart";
import "../core/services/gallery_saver.dart";
import "../core/services/local_file_opener.dart";
import "../core/services/nb_http.dart";
import "../core/utils/link_utils.dart";
import "../features/chat/image_preview_panel.dart";
import "../features/chat/media_archive.dart";
import "../features/chat/media_disk_cache.dart";
import "../features/chat/travel_plan_mobile_page.dart";
import "../features/chat/travel_plan_models.dart";
import "../features/gallery/album_page.dart"
    show showAlbumViewer, formatVideoDuration;
import "../features/gallery/album_sources.dart";
import "../features/gallery/device_album_cache.dart";
import "mobile_page_cache.dart";
import "mobile_tab_top.dart";
import "mobile_theme.dart";
import "startup_media_prefetch.dart";

/// 手机端「资料库」页（2026-12-20 改版：卡片不再是「一次对话」的外壳，
/// 而是图片、文件、笔记、行程本身）。
///
/// - 顶部：大标题 + 副标题 + 搜索胶囊 + 类型 chips（全部/图库/图片/文件/笔记/行程，
///   计数按资料条目数统计，与卡面「N 张图片」口径一致；「图库」与「图片」互斥：
///   手机端「图库」= 手机原生相册（经 albumSources / DeviceAlbumCache 统一接口，
///   与主界面「+」附件面板同一套相册权限与缓存；桌面端回退到服务端保存的用户
///   照片），「图片」= 搜到 / 转存 / AI 生成等保存下来的图片）；
///   「图库」首页按主流相册分大类（全部 / 图片 / 视频 / 截图），点进某类再看按
///   日期分段的 3 列网格；图片分类走懒构建 SliverGrid + 缩略图磁盘 / 解码预热；
/// - 全部：按「今天 / 本周 / 更早」时间流混排四类资料，每类一步直达：
///   行程 = 封面大卡（看行程）；图片 = 相册卡（点缩略图直接全屏、点底栏进图集）；
///   文件 = 后缀字标行卡（打开）；笔记 = 便签卡（正文预览，点开看全文）；
/// - 图片：按日期分段的 3 列图库，右上「选择」进入多选，批量保存到相册；
/// - 全屏看图：顶部来源标题 + 张数，底部来源小字 + 保存到相册 / 分享 / 改图；
/// - 空态：插画 + 说明 + 2×2 示例指令 + 「去对话」主按钮（可预填指令）。
///
/// 数据源：GET /api/library/items（groups 字段由服务端按 sessionId / turnId 聚）。
class MobileLibraryPage extends StatefulWidget {
  const MobileLibraryPage({
    super.key,
    this.client,
    this.onGoToChat,
    this.onEditImage,
  });

  /// 注入 http client(测试用)。
  final http.Client? client;

  /// 空态示例指令 / 「去对话」入口：切到对话 tab 并把示例文案预填进输入框
  /// （空串 = 只切 tab）。
  final void Function(String prompt)? onGoToChat;

  /// 全屏看图「改图」：把当前图（url + 文件名）带回对话并预填改图指令。
  final Future<void> Function(String url, String fileName)? onEditImage;

  @override
  State<MobileLibraryPage> createState() => MobileLibraryPageState();
}

/// 资料条目类型。
enum _LibType { doc, table, image, note, travel }

/// 筛选维度（chip）：图库（只含用户自己拍 / 从相册选的照片）/ 图片（全部图片，
/// 含 AI 生成）/ 文件（文档 + 表格合为一类）/ 笔记 / 行程。
enum _LibFilter { gallery, image, file, note, travel }

/// 时间流分段。
enum _TimeBucket { today, week, earlier }

class MobileLibraryPageState extends State<MobileLibraryPage> {
  bool _loading = true;
  String? _error;
  List<_LibGroup> _groups = <_LibGroup>[];

  /// 平铺后的全部资料条目（每项带上所属来源对话信息）。
  List<_LibItem> _entries = <_LibItem>[];
  _LibFilter? _filter;
  final TextEditingController _search = TextEditingController();
  final ScrollController _scroll = ScrollController();

  /// 已排队做过「解码预热」的缩略图键（`cacheWidth|url`），避免重复 precache。
  final Set<String> _prewarmedDecoded = <String>{};

  /// 行程详情拉取中：防止连点重复推路由。
  bool _openingPlan = false;

  /// 图片图库多选态（批量保存到相册）。
  bool _selecting = false;
  final Set<String> _selectedUrls = <String>{};
  bool _savingSelection = false;

  /// 笔记正文预览缓存（noteId → 首行），来自预取落盘的 MobilePageCache。
  final Map<String, String> _notePreviews = <String, String>{};
  final Set<String> _previewRequested = <String>{};

  // ── 图库（手机原生相册）：经 albumSources 统一接口 + DeviceAlbumCache 接入 ──
  // 与主界面「+」附件面板同一套权限入口（DeviceAlbumCache.ensureAccess）与
  // 同一份相册缓存（预热过的首屏/缩略图直接复用，不重复走平台通道）。
  // 2026-12-21 改版：首页只列大类卡片（全部 / 图片 / 视频 / 截图），
  // 点进某一类再看按日期分段的 3 列网格（主流相册结构）。
  final List<AlbumItem> _deviceItems = <AlbumItem>[];
  final Map<String, Future<Uint8List?>> _deviceThumbFutures =
      <String, Future<Uint8List?>>{};
  bool _deviceLoading = false;
  bool _deviceDenied = false;
  bool _deviceFailed = false;
  bool _deviceInitialized = false;

  /// 当前钻入的大类；null = 图库大类总览。
  GalleryMediaCategory? _deviceCategory;

  /// 「图库」加载流程（授权 → 枚举全部图片+视频元数据）是否正在执行。
  /// 独立于 UI 的 [_deviceLoading]：chips 点击会预置 loading 态（避免先闪
  /// 一下「相册里还没有照片」），若拿 [_deviceLoading] 当重入锁，
  /// postFrame 触发的 [_ensureDeviceGallery] 就会被自己刚设置的 loading
  /// 挡在门外不执行，图库永远停留在转圈（2026-12-21 修复：授权后照片
  /// 加载不出来的根因）。
  bool _deviceEnsureInFlight = false;

  /// 手机端返回 `DeviceAlbumSource`（统一相册来源注册表条目）；桌面端/测试
  /// 环境没有 photo_manager，返回 null → 「图库」回退到服务端保存的用户照片。
  AlbumSource? get _deviceAlbumSource {
    for (final AlbumSource s in albumSources) {
      if (s.id == "device") return s;
    }
    return null;
  }

  bool get _deviceGalleryActive =>
      _filter == _LibFilter.gallery && _deviceAlbumSource != null;

  @override
  void initState() {
    super.initState();
    _search.addListener(() => setState(() {}));
    unawaited(_load());
  }

  @override
  void dispose() {
    _search.dispose();
    _scroll.dispose();
    super.dispose();
  }

  /// 主壳切到本 tab 时触发重拉。
  /// 已有数据时静默后台刷新（秒进不转圈），无数据才走完整加载。
  void refresh() {
    if (!_loading) unawaited(_load(silent: _groups.isNotEmpty));
    if (_deviceGalleryActive) unawaited(_ensureDeviceGallery());
  }

  // ── 图库：手机原生相册（统一 albumSources / DeviceAlbumCache 接口） ──

  /// 进入「图库」时调用：先经统一权限入口确认授权，再枚举全部图片+视频
  /// 元数据（不预热全部缩略图，按可见格子再取）。
  ///
  /// 重入保护用 [_deviceEnsureInFlight]，不能用 [_deviceLoading]：chips 点击
  /// 会先把 loading 置 true（防闪空态），若以它为闸门，本方法会在入口直接
  /// return，授权弹窗与相册枚举都不会发生，网格永远转圈。
  Future<void> _ensureDeviceGallery() async {
    final AlbumSource? source = _deviceAlbumSource;
    if (source == null || _deviceEnsureInFlight) return;
    _deviceEnsureInFlight = true;
    try {
      if (_deviceItems.isEmpty && mounted && !_deviceInitialized) {
        setState(() {
          _deviceInitialized = true;
          _deviceLoading = true;
          _deviceDenied = false;
          _deviceFailed = false;
        });
      }
      final bool ok = await source.ensureAccess();
      if (!mounted) return;
      if (!ok) {
        setState(() {
          _deviceLoading = false;
          _deviceDenied = _deviceItems.isEmpty;
        });
        return;
      }
      await _reloadDeviceGallery(force: true);
    } finally {
      _deviceEnsureInFlight = false;
    }
  }

  Future<void> _reloadDeviceGallery({bool force = false}) async {
    final AlbumSource? source = _deviceAlbumSource;
    if (source == null) return;
    if (force) source.invalidateCache();
    if (mounted) {
      setState(() {
        _deviceLoading = _deviceItems.isEmpty;
        _deviceDenied = false;
        _deviceFailed = false;
        _deviceInitialized = true;
      });
    }
    try {
      final List<AlbumItem> items = await source.loadAll();
      if (!mounted) return;
      items.sort((AlbumItem a, AlbumItem b) {
        final DateTime ta = a.takenAt ?? DateTime.fromMillisecondsSinceEpoch(0);
        final DateTime tb = b.takenAt ?? DateTime.fromMillisecondsSinceEpoch(0);
        return tb.compareTo(ta);
      });
      setState(() {
        _deviceItems
          ..clear()
          ..addAll(items);
        _deviceLoading = false;
        // 当前钻入的大类刷新后为空（例如刚把截图全删了）→ 退回大类总览。
        if (_deviceCategory != null &&
            !_deviceItems.any((AlbumItem it) => _deviceCategory!.matches(it))) {
          _deviceCategory = null;
        }
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _deviceLoading = false;
        _deviceFailed = _deviceItems.isEmpty;
      });
    }
  }

  /// 权限被拒后重新走一次统一授权入口（若系统不再弹窗，再引导去设置）。
  Future<void> _retryDeviceAccess() async {
    if (mounted) {
      setState(() {
        _deviceDenied = false;
        _deviceFailed = false;
        _deviceLoading = true;
      });
    }
    final bool ok = await _deviceAlbumSource?.ensureAccess() ?? false;
    if (!mounted) return;
    if (!ok) {
      setState(() {
        _deviceLoading = false;
        _deviceDenied = true;
      });
      return;
    }
    await _reloadDeviceGallery();
  }

  /// 取一张设备相册缩略图（340px 网格尺寸，经 DeviceAlbumCache 共享内存 LRU；
  /// 同图只请求一次，FutureBuilder 在字节回来时自行重建，无需页面级 setState）。
  Future<Uint8List?>? _deviceThumbFuture(AlbumItem item) {
    final Uint8List? hit = DeviceAlbumCache.instance
        .peek(item.id, size: DeviceAlbumCache.gridThumbSize);
    if (hit != null) return SynchronousFuture<Uint8List?>(hit);
    final Future<Uint8List?>? cached = _deviceThumbFutures[item.id];
    if (cached != null) return cached;
    final Future<Uint8List?> Function()? fetch = item.thumbBytes;
    if (fetch == null) return null;
    final Future<Uint8List?> future = fetch();
    _deviceThumbFutures[item.id] = future;
    return future;
  }

  Future<void> _openDevicePhoto(List<AlbumItem> visible, AlbumItem item) async {
    final AlbumSource? source = _deviceAlbumSource;
    if (source == null || visible.isEmpty) return;
    final int idx = visible.indexWhere((AlbumItem e) => e.id == item.id);
    if (idx < 0) return;
    // 查看器内部删除后直接从传入列表移除；这里传当前可见列表（当前大类 /
    // 搜索结果），左右滑动只在本大类内切换，和主流相册一致。
    final List<AlbumItem> viewerItems = List<AlbumItem>.of(visible);
    await showAlbumViewer(
      context,
      source: source,
      items: viewerItems,
      initialIndex: idx,
      onDeleted: (AlbumItem deleted) {
        viewerItems.removeWhere((AlbumItem e) => e.id == deleted.id);
        if (!mounted) return;
        setState(() {
          _deviceItems.removeWhere((AlbumItem e) => e.id == deleted.id);
          if (_deviceCategory != null &&
              !_deviceItems
                  .any((AlbumItem it) => _deviceCategory!.matches(it))) {
            _deviceCategory = null;
          }
        });
      },
    );
  }

  bool _deviceMatches(AlbumItem it, String q) {
    if (it.title.toLowerCase().contains(q)) return true;
    final DateTime? t = it.takenAt;
    if (t == null) return false;
    final String mm = t.month.toString().padLeft(2, "0");
    final String dd = t.day.toString().padLeft(2, "0");
    return "${t.year}-$mm-$dd".contains(q) ||
        "${t.year}年${t.month}月${t.day}日".contains(q) ||
        "${t.month}月${t.day}日".contains(q);
  }

  /// 磁盘缓存 key：上次成功响应体原样落盘（stale-while-revalidate 用）。
  static String get _cacheKey =>
      "library_items_${ApiConfig.effectiveActorId}";

  /// [silent]=true 时已有数据保持展示，成功换数据、失败不闪错误页。
  ///
  /// 2026-12-01 起**先本地归档、后服务端**：
  ///   1. 本地归档索引（磁盘，第一事实源）→ 命中即上屏，离线/服务端已清理都能看；
  ///   2. 页面缓存（上次服务端清单 + 归档补位）→ 秒进，网络后台静默刷新；
  ///   3. 网络 → 覆盖最新清单，并把新图同步归档。
  Future<void> _load({bool silent = false}) async {
    if (!silent && _groups.isEmpty && _error == null) {
      // 1) 纯本地归档：不依赖网络，服务端 7 天清理后这里仍有全部媒体。
      final Map<String, dynamic> archived =
          await MediaArchive.instance.mergedLibraryBody(<String, dynamic>{});
      if (!mounted) return;
      final bool hasArchive = _asList(archived["groups"]).isNotEmpty;
      if (hasArchive) _applyBody(archived);

      // 2) 页面缓存：上次服务端清单，再与归档合并后上屏。
      final Map<String, dynamic>? cached =
          await MobilePageCache.instance.read(_cacheKey);
      if (!mounted) return;
      if (cached != null) {
        _applyBody(await MediaArchive.instance.mergedLibraryBody(cached));
        if (!mounted) return;
        StartupMediaPrefetch.warmContent(cached);
        unawaited(_fetch(silent: true));
        return;
      }
      if (hasArchive) {
        unawaited(_fetch(silent: true));
        return;
      }
      setState(() {
        _loading = true;
        _error = null;
      });
    }
    await _fetch(silent: silent);
  }

  Future<void> _fetch({required bool silent}) async {
    try {
      final Uri uri = Uri.parse(
          "${ApiConfig.httpBase}/api/library/items?sessionId=${Uri.encodeQueryComponent(ApiConfig.effectiveActorId)}");
      final http.Response res = await (widget.client ?? NbClient())
          .get(uri)
          .timeout(const Duration(seconds: 20));
      if (res.statusCode != 200) {
        throw Exception("服务端返回 ${res.statusCode}");
      }
      final Map<String, dynamic> body =
          jsonDecode(res.body) as Map<String, dynamic>;
      if (body["ok"] != true) {
        throw Exception(body["error"]?.toString() ?? "未知错误");
      }
      MobilePageCache.instance.write(_cacheKey, body);
      // 服务端清单 + 本地归档合并：服务端已删的图靠归档补回。
      final Map<String, dynamic> merged =
          await MediaArchive.instance.mergedLibraryBody(body);
      if (!mounted) return;
      _applyBody(merged);
      // 数据一到就把四类内容（缩略图/原图/文件字节/笔记正文/行程详情）
      // 统一预热进本机缓存，点开详情时零等待。
      StartupMediaPrefetch.warmContent(body);
      // 媒体永久归档（第一事实源）：完成后把服务端已删的图补回列表。
      unawaited(_syncArchive(body));
    } catch (e) {
      debugPrint("[MobileLibrary] 拉取资料库失败: $e");
      if (!mounted) return;
      // 静默刷新失败：已有数据保持展示（不闪错误页）；无数据才落到错误态。
      if (silent && _groups.isNotEmpty) return;
      // 网络不可用但本地归档有数据 → 直接展示归档，不闪错误页。
      final Map<String, dynamic> archived =
          await MediaArchive.instance.mergedLibraryBody(<String, dynamic>{});
      if (!mounted) return;
      if (_asList(archived["groups"]).isNotEmpty) {
        _applyBody(archived);
        return;
      }
      setState(() {
        _error = e.toString();
        _loading = false;
      });
    }
  }

  /// 合并后的响应体 → 分组 + 平铺条目上屏。
  void _applyBody(Map<String, dynamic> body) {
    final List<Map<String, dynamic>> rawGroups = _asList(body["groups"]);
    final List<_LibGroup> groups = <_LibGroup>[];
    final List<_LibItem> entries = <_LibItem>[];
    for (int gi = 0; gi < rawGroups.length; gi++) {
      final _LibGroup g = _LibGroup.fromJson(rawGroups[gi]);
      groups.add(g);
      final String ownerKey = "$gi|${g.sessionId}|${g.displayTitle}";
      final String ownerTitle = g.displayTitle;
      for (final _LibItem it in g.items) {
        entries.add(it.withOwner(
          key: ownerKey,
          title: ownerTitle,
          isHistory: g.isHistory,
        ));
      }
    }
    _groups = groups;
    _entries = entries;
    _loading = false;
    _error = null;
    // 筛选/选择态自愈：筛选到没有条目的类型时回到全部；不在图库时退出多选。
    // 手机端「图库」来自原生相册（不依赖服务端条目），不参与此自愈。
    if (_filter != null &&
        _countOf(_filter!) == 0 &&
        !(_filter == _LibFilter.gallery && _deviceAlbumSource != null)) {
      _filter = null;
    }
    if (!_isGalleryFilter(_filter) && _selecting) {
      _selecting = false;
      _selectedUrls.clear();
    }
    unawaited(_loadNotePreviews(entries));
    _warmImageCache(entries);
    if (mounted) setState(() {});
  }

  // ── 预加载 / 缓存（流畅度） ─────────────────────────────────────────

  static bool _isGalleryFilter(_LibFilter? f) =>
      f == _LibFilter.image || f == _LibFilter.gallery;

  /// 数据到手后的两级预热（与启动期 StartupMediaPrefetch 互补，覆盖归档补位
  /// 的条目，并按「用户照片优先」排序）：
  /// 1. 磁盘层：用户实拍 / 相册照片缩略图排最前，其次其余图片缩略图；
  /// 2. 解码层：首屏相册卡的缩略图按渲染同款 cacheWidth 预解码进内存。
  void _warmImageCache(List<_LibItem> entries) {
    final List<_LibItem> images = entries
        .where((_LibItem e) => e.type == _LibType.image && e.fileName.isNotEmpty)
        .toList(growable: false)
      ..sort((_LibItem a, _LibItem b) => b.time.compareTo(a.time));
    if (images.isEmpty) return;
    final List<String> userThumbs = <String>[
      for (final _LibItem e in images)
        if (e.isUserPhoto) e.thumbUrl,
    ];
    final List<String> otherThumbs = <String>[
      for (final _LibItem e in images)
        if (!e.isUserPhoto) e.thumbUrl,
    ];
    if (userThumbs.isNotEmpty) MediaDiskCache.instance.warm(userThumbs);
    if (otherThumbs.isNotEmpty) MediaDiskCache.instance.warm(otherThumbs);
    // 首屏（时间倒序前 12 张）按相册卡 240px 解码宽度预热内存。
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _prewarmDecodedImages(images,
          cacheWidth: _cardThumbCacheWidth, limit: 12);
    });
  }

  /// 解码预热：把即将上屏的缩略图按 [CachedMediaImage] 渲染时同一把缓存键
  /// （`ResizeImage.resizeIfNeeded(cacheWidth, null, FileImage)`）解码进
  /// Flutter ImageCache；逐张让出帧，切分类 / 滚动时首帧直接出图，
  /// 不在滚动帧里临时解码造成掉帧。交给磁盘缓存命中后才解码，绝不重复下载。
  void _prewarmDecodedImages(
    List<_LibItem> photos, {
    required int cacheWidth,
    required int limit,
  }) {
    if (!mounted || photos.isEmpty) return;
    final List<_LibItem> targets = <_LibItem>[];
    final List<String> missingWarm = <String>[];
    for (final _LibItem ph in photos) {
      if (targets.length >= limit) break;
      if (ph.fileName.isEmpty) continue;
      final String key = "$cacheWidth|${ph.thumbUrl}";
      if (!_prewarmedDecoded.add(key)) continue;
      targets.add(ph);
      missingWarm.add(ph.thumbUrl);
    }
    if (targets.isEmpty) return;
    MediaDiskCache.instance.warm(missingWarm);
    unawaited(() async {
      for (final _LibItem ph in targets) {
        if (!mounted) return;
        try {
          final File? file =
              await MediaDiskCache.instance.fileFor(ph.thumbUrl);
          if (file == null || !mounted) continue;
          final ImageProvider provider = ResizeImage.resizeIfNeeded(
            cacheWidth,
            null,
            FileImage(file, scale: 1.0),
          );
          await precacheImage(
            provider,
            context,
            onError: (Object e, StackTrace? s) {},
          );
          // 每解一张让出一帧，避免连续解码抢走滚动帧预算。
          await Future<void>.delayed(const Duration(milliseconds: 16));
        } catch (_) {
          // 单张预热失败无所谓：真正上屏时 CachedMediaImage 照常按需加载。
        }
      }
    }());
  }

  /// 切到图库 / 图片分类时：预解码首屏 + 下一屏的网格缩略图（400px）。
  void _prewarmFilterImages(_LibFilter filter) {
    final List<_LibItem> imgs = _entries
        .where((_LibItem e) => _matchesFilter(e, filter))
        .toList(growable: false)
      ..sort((_LibItem a, _LibItem b) => b.time.compareTo(a.time));
    _prewarmDecodedImages(imgs,
        cacheWidth: _gridThumbCacheWidth, limit: 24);
  }

  /// 笔记正文预览：从预取缓存里取正文首行（未命中就等预取/打开详情时再说，不额外拉网络）。
  Future<void> _loadNotePreviews(List<_LibItem> entries) async {
    for (final _LibItem e in entries) {
      if (e.type != _LibType.note || e.noteId.isEmpty) continue;
      if (e.notePreview.isNotEmpty) continue;
      if (!_previewRequested.add(e.noteId)) continue;
      try {
        final Map<String, dynamic>? cached =
            await MobilePageCache.instance.read(
                StartupMediaPrefetch.noteCacheKey(e.noteId));
        final Object? note = cached?["note"];
        if (note is! Map<String, dynamic>) continue;
        final String line = _noteFirstLine(note["content"]?.toString() ?? "");
        if (line.isEmpty || !mounted) continue;
        setState(() => _notePreviews[e.noteId] = line);
      } catch (_) {
        // 预览拿不到就省略这一行，不影响卡片本身。
      }
    }
  }

  static String _noteFirstLine(String content) {
    for (final String raw in content.split("\n")) {
      String line = raw.trim();
      if (line.isEmpty) continue;
      line = line
          .replaceFirst(RegExp(r"^#{1,6}\s*"), "")
          .replaceFirst(RegExp(r"^([-*+>]|\d+[.、)])\s*"), "")
          .replaceAll("**", "")
          .replaceAll("__", "")
          .replaceAll(RegExp(r"\s+"), " ")
          .trim();
      if (line.isNotEmpty) return line;
    }
    return "";
  }

  /// 拉完清单后把媒体字节永久归档，再把补位条目合并上屏。
  Future<void> _syncArchive(Map<String, dynamic> body) async {
    try {
      await MediaArchive.instance.syncFromLibrary(
        body,
        httpBase: ApiConfig.httpBase,
      );
      if (!mounted) return;
      _applyBody(await MediaArchive.instance.mergedLibraryBody(body));
    } catch (e) {
      debugPrint("[MobileLibrary] 归档同步失败(忽略): $e");
    }
  }

  static List<Map<String, dynamic>> _asList(Object? raw) {
    return ((raw as List<dynamic>?) ?? const <dynamic>[])
        .whereType<Map<String, dynamic>>()
        .toList(growable: false);
  }

  /// 卡面相册缩略图解码宽度（物理像素）。
  static const int _cardThumbCacheWidth = 240;

  /// 图库 / 网格解码宽度（物理像素）。
  static const int _gridThumbCacheWidth = 400;

  /// 打开已完成行程：先读预热缓存（启动/进页已拉过详情），命中即秒开；
  /// 同时后台静默刷新写回缓存，下一次点开就是最新。未命中才走网络并等待。
  Future<void> _openTravelPlan(_LibItem item) async {
    if (item.planId.isEmpty || _openingPlan) return;
    if (ApiConfig.isOssEdition) return;
    _openingPlan = true;
    try {
      final String key = StartupMediaPrefetch.planCacheKey(item.planId);
      final Map<String, dynamic>? cached =
          await MobilePageCache.instance.read(key);
      final Object? cachedPlan = cached?["plan"];
      if (cachedPlan is Map<String, dynamic>) {
        if (!mounted) return;
        // 先用预热数据秒开，网络刷新只更新缓存，不替换已打开的页面。
        unawaited(_refreshPlan(item.planId, key));
        await TravelPlanMobilePage.show(
          context,
          plan: TravelPlanData.fromPlanJson(cachedPlan),
        );
        return;
      }
      final Map<String, dynamic> body = await _fetchPlan(item.planId, key);
      final Object? rawPlan = body["plan"];
      if (rawPlan is! Map<String, dynamic>) {
        throw Exception("行程数据缺失");
      }
      if (!mounted) return;
      await TravelPlanMobilePage.show(
        context,
        plan: TravelPlanData.fromPlanJson(rawPlan),
      );
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text("行程加载失败：$e", style: const TextStyle(fontSize: 12)),
          behavior: SnackBarBehavior.floating,
          duration: const Duration(seconds: 2),
        ),
      );
    } finally {
      _openingPlan = false;
    }
  }

  /// 拉完整行程详情并回写缓存；[throwOnFailure]=false 用于后台静默刷新。
  Future<Map<String, dynamic>> _fetchPlan(String planId, String cacheKey,
      {bool throwOnFailure = true}) async {
    try {
      final Uri uri = Uri.parse(
        "${ApiConfig.httpBase}/travel/plans/${Uri.encodeComponent(planId)}"
        "?sessionId=${Uri.encodeQueryComponent(ApiConfig.effectiveActorId)}",
      );
      final http.Response res = await (widget.client ?? NbClient())
          .get(uri)
          .timeout(const Duration(seconds: 20));
      if (res.statusCode != 200) {
        throw Exception("服务端返回 ${res.statusCode}");
      }
      final Object? decoded = jsonDecode(res.body);
      if (decoded is Map<String, dynamic> && decoded["ok"] == true) {
        MobilePageCache.instance.write(cacheKey, decoded);
        return decoded;
      }
      throw Exception("行程数据缺失");
    } catch (e) {
      if (throwOnFailure) rethrow;
      debugPrint("[MobileLibrary] 行程后台刷新失败($planId): $e");
      return <String, dynamic>{};
    }
  }

  Future<void> _refreshPlan(String planId, String cacheKey) =>
      _fetchPlan(planId, cacheKey, throwOnFailure: false);

  /// 打开笔记正文：先读预热缓存，命中即展示 + 后台静默刷新；未命中拉网络。
  Future<void> _openNote(_LibItem item) async {
    if (item.noteId.isEmpty) return;
    final String key = StartupMediaPrefetch.noteCacheKey(item.noteId);
    Map<String, dynamic>? cached = await MobilePageCache.instance.read(key);
    final Object? cachedNote = cached?["note"];
    if (cachedNote is! Map<String, dynamic>) {
      try {
        cached = await _fetchNote(item.noteId, key);
      } catch (e) {
        if (!mounted) return;
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text("笔记加载失败：$e", style: const TextStyle(fontSize: 12)),
            behavior: SnackBarBehavior.floating,
            duration: const Duration(seconds: 2),
          ),
        );
        return;
      }
    } else {
      unawaited(_fetchNote(item.noteId, key, throwOnFailure: false));
    }
    final Object? note = cached?["note"];
    if (note is! Map<String, dynamic> || !mounted) return;
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (BuildContext context) => _NoteDetailPage(note: note),
      ),
    );
  }

  Future<Map<String, dynamic>> _fetchNote(String noteId, String cacheKey,
      {bool throwOnFailure = true}) async {
    try {
      final Uri uri = Uri.parse(StartupMediaPrefetch.noteUrlFor(noteId));
      final http.Response res = await (widget.client ?? NbClient())
          .get(uri)
          .timeout(const Duration(seconds: 20));
      if (res.statusCode != 200) {
        throw Exception("服务端返回 ${res.statusCode}");
      }
      final Object? decoded = jsonDecode(res.body);
      if (decoded is Map<String, dynamic> && decoded["ok"] == true) {
        MobilePageCache.instance.write(cacheKey, decoded);
        return decoded;
      }
      throw Exception("笔记正文缺失");
    } catch (e) {
      if (throwOnFailure) rethrow;
      debugPrint("[MobileLibrary] 笔记后台刷新失败($noteId): $e");
      return <String, dynamic>{};
    }
  }

  /// 打开文件：字节已由预热落进 MediaDiskCache，先从本地读；命中即用系统
  /// 应用打开本地文件（离线可用），未命中/原生不支持再回退在线浏览器。
  Future<void> _openFile(_LibItem item) async {
    final String url = item.fileUrl;
    try {
      final File? local = await MediaDiskCache.instance.fileFor(url);
      if (local != null && await LocalFileOpener.open(local.path, item.fileName)) {
        return;
      }
    } catch (e) {
      debugPrint("[MobileLibrary] 本地打开文件失败，回退在线: $e");
    }
    await LinkUtils.launchExternal(url);
  }

  // ── 筛选 / 计数 ─────────────────────────────────────────────────────

  static String _filterLabel(_LibFilter f) {
    switch (f) {
      case _LibFilter.gallery:
        return "图库";
      case _LibFilter.image:
        return "图片";
      case _LibFilter.file:
        return "文件";
      case _LibFilter.note:
        return "笔记";
      case _LibFilter.travel:
        return "行程";
    }
  }

  /// 「图库」= 用户原生手机相册 / 相机来的照片（`source` 为 camera / gallery）；
  /// 「图片」= 搜到 / 转存 / AI 生成等保存进资料库的图片（**不含**图库照片，
  /// 与「图库」互斥，两者相加 = 全部图片）；「文件」= 文档 + 表格；
  /// 其余两类与条目类型一一对应。
  static bool _matchFilter(_LibType type, _LibFilter filter) {
    switch (filter) {
      case _LibFilter.gallery:
      case _LibFilter.image:
        return type == _LibType.image;
      case _LibFilter.file:
        return type == _LibType.doc || type == _LibType.table;
      case _LibFilter.note:
        return type == _LibType.note;
      case _LibFilter.travel:
        return type == _LibType.travel;
    }
  }

  /// 条目级筛选：在类型匹配基础上，图片按来源二分——
  /// 「图库」只收用户实拍 / 相册照片（原生手机相册接入），
  /// 「图片」只收其余保存进资料库的图片（图搜转存 / AI 生成等）。
  static bool _matchesFilter(_LibItem e, _LibFilter filter) {
    if (!_matchFilter(e.type, filter)) return false;
    if (filter == _LibFilter.gallery) return e.isUserPhoto;
    if (filter == _LibFilter.image) return !e.isUserPhoto;
    return true;
  }

  /// 计数口径（2026-12-20 设计稿确认）：按资料条目数统计，与卡面数字一致
  /// （卡面「8 张图片」= chips「图片 8」）。
  int _countOf(_LibFilter filter) {
    int n = 0;
    for (final _LibItem e in _entries) {
      if (_matchesFilter(e, filter)) n += 1;
    }
    return n;
  }

  bool _matches(_LibItem e, _LibFilter? f, String q) {
    if (f != null && !_matchesFilter(e, f)) return false;
    if (q.isEmpty) return true;
    return e.title.toLowerCase().contains(q) ||
        e.fileName.toLowerCase().contains(q) ||
        e.ownerTitle.toLowerCase().contains(q) ||
        e.source.toLowerCase().contains(q) ||
        e.notePreview.toLowerCase().contains(q) ||
        _notePreviews[e.noteId]?.toLowerCase().contains(q) == true;
  }

  // ── 图片查看 / 批量保存 ─────────────────────────────────────────────

  String _photoCaption(_LibItem e) {
    final List<String> parts = <String>[
      e.imageSourceLabel,
      if (e.fromText.isNotEmpty) e.fromText,
      e.timeShort,
    ];
    return parts.join(" · ");
  }

  void _openPhotos({
    required List<_LibItem> photos,
    required int index,
    required String title,
  }) {
    final List<String> urls =
        photos.map((_LibItem e) => e.fileUrl).toList(growable: false);
    if (urls.isEmpty) return;
    final List<String> captions =
        photos.map(_photoCaption).toList(growable: false);
    unawaited(showImagePreviewFullScreenFromUrls(
      context,
      urls: urls,
      index: index.clamp(0, urls.length - 1),
      source: title,
      captions: captions,
      onEdit: widget.onEditImage == null
          ? null
          : (int i, String url) =>
              widget.onEditImage!(url, photos[i].fileName),
    ));
  }

  Future<void> _saveSelected() async {
    if (_savingSelection || _selectedUrls.isEmpty) return;
    final List<String> urls = _selectedUrls.toList(growable: false);
    setState(() => _savingSelection = true);
    int ok = 0;
    for (final String url in urls) {
      try {
        if (await GallerySaver.saveUrl(url)) ok += 1;
      } catch (_) {
        // 单张失败不中断其余
      }
    }
    if (!mounted) return;
    setState(() {
      _savingSelection = false;
      _selecting = false;
      _selectedUrls.clear();
    });
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(
        content: Text(
          ok == urls.length
              ? "已保存 $ok 张到相册 · ${GallerySaver.album}"
              : "已保存 $ok / ${urls.length} 张，请检查相册权限",
          style: const TextStyle(fontSize: 12),
        ),
        behavior: SnackBarBehavior.floating,
        duration: const Duration(seconds: 2),
      ),
    );
  }

  // ── 构建 ────────────────────────────────────────────────────────────

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return Scaffold(
      backgroundColor: p.background,
      // 2026-12-20 顶部与主界面对齐：去掉「资料库」实色 AppBar，整页从物理
      // 屏幕顶端铺满；悬浮顶栏（菜单 + 数字人头像/名字胶囊）由主壳统一叠加
      // （MobileTabTopBar）。这里只给可滚动内容包上同款顶部渐隐；刷新仍走
      // 列表下拉（RefreshIndicator）。
      body: MobileTabFade(
        child: _loading
            ? const Center(child: CircularProgressIndicator(strokeWidth: 2))
            : _error != null
                ? _buildError(p)
                : RefreshIndicator(
                    onRefresh: () => _deviceGalleryActive
                        ? _reloadDeviceGallery(force: true)
                        : _load(silent: true),
                    child: _buildBody(p),
                  ),
      ),
    );
  }

  Widget _buildError(MobilePalette p) {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(32),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(Icons.cloud_off_outlined, size: 40, color: p.textMuted),
            const SizedBox(height: 12),
            Text(
              "资料库获取失败\n请确认已连接服务器(${ApiConfig.httpBase})",
              textAlign: TextAlign.center,
              style: TextStyle(color: p.textSecondary, fontSize: 14),
            ),
            const SizedBox(height: 16),
            OutlinedButton(
                onPressed: () => unawaited(_load()), child: const Text("重试")),
          ],
        ),
      ),
    );
  }

  Widget _buildBody(MobilePalette p) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final String q = _search.text.trim().toLowerCase();
    final List<_LibItem> matched =
        _entries.where((_LibItem e) => _matches(e, _filter, q)).toList();
    // 顶部留白 = 状态栏 + 悬浮顶栏（128）+ 12：默认内容起点在头像/名字
    // 胶囊下方一点；向上滚动穿过顶栏下方由 MobileTabFade 渐隐。
    final EdgeInsets pad = EdgeInsets.only(
      top: MediaQuery.paddingOf(context).top +
          kMobileTopBarHeight +
          kMobileTopContentGap,
      bottom: 28 + MediaQuery.paddingOf(context).bottom,
    );
    // 手机端「图库」= 原生相册：经统一 albumSources / DeviceAlbumCache 接口
    // 直接列设备照片（与主界面「+」附件面板同一套权限与缓存），不依赖服务端
    // 资料清单，所以放在服务端数据分支之前。
    if (_deviceGalleryActive) {
      return _buildDeviceGalleryScroll(p, dark, pad);
    }
    // 图库（桌面端回退）/ 图片分类：整页用 CustomScrollView + SliverGrid，
    // 网格按视口懒构建（只挂载可见的格子、滑出视口即回收）。
    if (_entries.isNotEmpty && matched.isNotEmpty && _isGalleryFilter(_filter)) {
      return _buildGalleryScroll(p, dark, pad, matched);
    }
    final List<Widget> children = <Widget>[
      _buildHeader(p),
      _buildSearch(p),
      _buildChips(p, dark),
    ];
    if (_entries.isEmpty) {
      children.addAll(_buildEmpty(p, dark));
    } else if (matched.isEmpty) {
      children.add(_buildNoMatch(p, dark));
    } else {
      children.addAll(_buildFeed(p, dark, matched));
    }
    return ListView(
      controller: _scroll,
      physics: const AlwaysScrollableScrollPhysics(),
      padding: pad,
      children: children,
    );
  }

  Widget _buildHeader(MobilePalette p) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(20, 0, 20, 0),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            "资料库",
            style: TextStyle(
              color: p.textPrimary,
              fontSize: 28,
              fontWeight: FontWeight.w700,
              height: 33 / 28,
              letterSpacing: 0.4,
            ),
          ),
          const SizedBox(height: 2),
          Text(
            "你拍的照片和 AI 生成的图片、文件、笔记、行程都在这里",
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              color: p.textSecondary,
              fontSize: 12.5,
              height: 17 / 12.5,
              letterSpacing: 0.1,
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildSearch(MobilePalette p) {
    return Padding(
      padding: const EdgeInsets.fromLTRB(20, 10, 20, 0),
      child: Container(
        height: 41,
        padding: const EdgeInsets.symmetric(horizontal: 14),
        decoration: BoxDecoration(
          color: p.innerFieldBackground,
          borderRadius: BorderRadius.circular(21),
        ),
        child: Row(
          children: <Widget>[
            Icon(Icons.search_rounded, size: 18, color: p.textMuted),
            const SizedBox(width: 8),
            Expanded(
              child: TextField(
                controller: _search,
                style: TextStyle(color: p.textPrimary, fontSize: 14),
                cursorColor: p.textPrimary,
                textAlignVertical: TextAlignVertical.center,
                decoration: InputDecoration(
                  isCollapsed: true,
                  border: InputBorder.none,
                  hintText: "搜索文件名、标题或对话",
                  hintStyle: TextStyle(color: p.textMuted, fontSize: 14),
                ),
              ),
            ),
            if (_search.text.isNotEmpty)
              GestureDetector(
                behavior: HitTestBehavior.opaque,
                onTap: () => _search.clear(),
                child: Padding(
                  padding: const EdgeInsets.only(left: 6),
                  child: Icon(Icons.cancel_rounded,
                      size: 17, color: p.textMuted),
                ),
              ),
          ],
        ),
      ),
    );
  }

  Widget _buildChips(MobilePalette p, bool dark) {
    final Color borderStrong = _borderStrong(dark);
    return SizedBox(
      height: 46,
      child: ListView(
        scrollDirection: Axis.horizontal,
        padding: const EdgeInsets.fromLTRB(20, 11, 20, 5),
        children: <Widget>[
          _chip(p, borderStrong, "全部", null, _entries.length),
          for (final _LibFilter f in _LibFilter.values)
            _chip(p, borderStrong, _filterLabel(f), f, _chipCount(f)),
        ],
      ),
    );
  }

  /// chip 计数：手机端「图库」来自原生相册（总数由系统相册分页给出，
  /// 不拿服务端保存数冒充），不显示数字；其余按资料条目数。
  int? _chipCount(_LibFilter f) {
    if (f == _LibFilter.gallery && _deviceAlbumSource != null) return null;
    return _countOf(f);
  }

  Widget _chip(MobilePalette p, Color borderStrong, String label,
      _LibFilter? filter, int? count) {
    final bool selected = _filter == filter;
    return Padding(
      padding: const EdgeInsets.only(right: 7),
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: () {
          final bool changed = _filter != filter;
          setState(() {
            _filter = filter;
            // 切到图库 / 图片：退出多选并由用户再点「选择」；切走任一分类同理。
            if (filter != _LibFilter.image) {
              _selecting = false;
              _selectedUrls.clear();
            }
            if (filter == _LibFilter.image) {
              _selecting = false;
              _selectedUrls.clear();
            }
            if (filter == _LibFilter.gallery) {
              // 从别的分类切回图库：回到大类总览。
              _deviceCategory = null;
            }
            // 切到手机端「图库」：若还没数据，立刻进入加载态（避免先闪一下
            // 「相册里还没有照片」再转圈）。
            if (filter == _LibFilter.gallery &&
                _deviceAlbumSource != null &&
                _deviceItems.isEmpty) {
              _deviceInitialized = true;
              _deviceLoading = true;
              _deviceDenied = false;
              _deviceFailed = false;
            }
          });
          if (changed) {
            // 换筛选回到顶部（新分类从头看），并预热该分类首屏缩略图。
            if (_scroll.hasClients) _scroll.jumpTo(0);
            if (_isGalleryFilter(filter)) {
              if (filter == _LibFilter.gallery && _deviceAlbumSource != null) {
                // 手机端图库 = 原生相册：走统一相册接口/权限，数据来自设备相册。
                WidgetsBinding.instance.addPostFrameCallback((_) {
                  unawaited(_ensureDeviceGallery());
                });
              } else {
                WidgetsBinding.instance.addPostFrameCallback((_) {
                  _prewarmFilterImages(filter!);
                });
              }
            }
          }
        },
        child: Container(
          height: 30,
          padding: const EdgeInsets.symmetric(horizontal: 11),
          decoration: BoxDecoration(
            color: selected ? p.accent : Colors.transparent,
            borderRadius: BorderRadius.circular(16),
            border: selected ? null : Border.all(color: borderStrong),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Text(
                label,
                style: TextStyle(
                  color: selected ? p.onAccent : p.textSecondary,
                  fontSize: 13,
                  fontWeight: selected ? FontWeight.w600 : FontWeight.w500,
                  letterSpacing: 0.1,
                ),
              ),
              if (count != null) ...<Widget>[
                const SizedBox(width: 5),
                Text(
                  "$count",
                  style: TextStyle(
                    color: selected
                        ? p.onAccent.withValues(alpha: 0.55)
                        : p.textMuted,
                    fontSize: 11.5,
                    fontWeight: FontWeight.w500,
                    fontFeatures: const <FontFeature>[
                      FontFeature.tabularFigures()
                    ],
                  ),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }

  // ── 时间流（全部 / 文件 / 笔记 / 行程） ───────────────────────────────

  List<Widget> _buildFeed(MobilePalette p, bool dark, List<_LibItem> matched) {
    final List<_FeedBlock> blocks = _buildBlocks(matched);
    final DateTime now = DateTime.now();
    final List<Widget> out = <Widget>[];
    _TimeBucket? lastBucket;
    for (int i = 0; i < blocks.length; i++) {
      final _FeedBlock b = blocks[i];
      final _TimeBucket bucket = _bucketOf(b.time, now);
      if (bucket != lastBucket) {
        lastBucket = bucket;
        out.add(Padding(
          padding: EdgeInsets.fromLTRB(22, i == 0 ? 2 : 14, 22, 7),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.baseline,
            textBaseline: TextBaseline.alphabetic,
            children: <Widget>[
              Text(
                _bucketLabel(bucket),
                style: TextStyle(
                  color: p.textPrimary,
                  fontSize: 14,
                  fontWeight: FontWeight.w700,
                  letterSpacing: 0.2,
                ),
              ),
              const Spacer(),
              if (bucket == _TimeBucket.today)
                Text(
                  "${now.month}月${now.day}日 · ${_weekdayName(now)}",
                  style: TextStyle(color: p.textMuted, fontSize: 11.5),
                ),
            ],
          ),
        ));
      }
      out.add(Padding(
        padding: const EdgeInsets.fromLTRB(20, 0, 20, 8),
        child: _buildBlock(p, dark, b),
      ));
    }
    return out;
  }

  /// 条目 → 卡片块：图片按来源组合并为相册卡；其余一条一卡。全部按时间倒序。
  List<_FeedBlock> _buildBlocks(List<_LibItem> matched) {
    final List<_FeedBlock> blocks = <_FeedBlock>[];
    final Map<String, List<_LibItem>> albums = <String, List<_LibItem>>{};
    for (final _LibItem e in matched) {
      if (e.type == _LibType.image) {
        albums.putIfAbsent(e.ownerKey, () => <_LibItem>[]).add(e);
      } else if (e.type == _LibType.travel) {
        blocks.add(_FeedBlock(kind: _BlockKind.travel, item: e, time: e.time));
      } else if (e.type == _LibType.note) {
        blocks.add(_FeedBlock(kind: _BlockKind.note, item: e, time: e.time));
      } else {
        blocks.add(_FeedBlock(kind: _BlockKind.file, item: e, time: e.time));
      }
    }
    albums.forEach((String key, List<_LibItem> photos) {
      photos.sort((_LibItem a, _LibItem b) => b.time.compareTo(a.time));
      DateTime newest = photos.first.time;
      for (final _LibItem ph in photos) {
        if (ph.time.isAfter(newest)) newest = ph.time;
      }
      blocks.add(_FeedBlock(
        kind: _BlockKind.album,
        photos: photos,
        title: photos.first.albumTitle,
        time: newest,
      ));
    });
    blocks.sort((_FeedBlock a, _FeedBlock b) => b.time.compareTo(a.time));
    return blocks;
  }

  Widget _buildBlock(MobilePalette p, bool dark, _FeedBlock b) {
    switch (b.kind) {
      case _BlockKind.travel:
        return _TravelCard(
          p: p,
          dark: dark,
          item: b.item!,
          onOpen: () => unawaited(_openTravelPlan(b.item!)),
        );
      case _BlockKind.file:
        return _FileCard(
          p: p,
          dark: dark,
          item: b.item!,
          onOpen: () => unawaited(_openFile(b.item!)),
        );
      case _BlockKind.note:
        final _LibItem n = b.item!;
        return _NoteCard(
          p: p,
          dark: dark,
          item: n,
          preview: n.notePreview.isNotEmpty
              ? n.notePreview
              : (_notePreviews[n.noteId] ?? ""),
          onOpen: n.noteId.isEmpty ? null : () => unawaited(_openNote(n)),
        );
      case _BlockKind.album:
        final List<_LibItem> photos = b.photos;
        return _AlbumCard(
          p: p,
          dark: dark,
          photos: photos,
          title: b.title,
          onOpenPhoto: (int i) =>
              _openPhotos(photos: photos, index: i, title: b.title),
          onOpenAll: () =>
              _openPhotos(photos: photos, index: 0, title: b.title),
        );
    }
  }

  // ── 图片图库（按日期分段 + 多选批量保存） ─────────────────────────────

  // ── 图库：手机原生相册（与主界面「+」面板统一接口 / 权限 / 缓存） ────────

  /// 手机端「图库」：直接用 albumSources 的统一接口（DeviceAlbumSource →
  /// DeviceAlbumCache，与「+」附件面板同一套 PhotoManager 权限与缩略图缓存）
  /// 列出手机相册照片；沿用设计稿按日期分段 3 列 SliverGrid + 懒加载续页。
  Widget _buildDeviceGalleryScroll(
      MobilePalette p, bool dark, EdgeInsets pad) {
    final String q = _search.text.trim().toLowerCase();
    final List<Widget> slivers = <Widget>[
      SliverToBoxAdapter(child: SizedBox(height: pad.top)),
      SliverToBoxAdapter(
        child: Column(
          children: <Widget>[
            _buildHeader(p),
            _buildSearch(p),
            _buildChips(p, dark),
          ],
        ),
      ),
    ];

    // 权限 / 加载失败 / 首次加载 / 空相册：都在 chips 下方给出明确状态。
    if (_deviceDenied) {
      slivers.add(SliverToBoxAdapter(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(20, 40, 20, 0),
          child: Column(
            children: <Widget>[
              Icon(Icons.photo_library_outlined, size: 40, color: p.textMuted),
              const SizedBox(height: 12),
              Text(
                "需要相册权限才能显示手机里的照片",
                textAlign: TextAlign.center,
                style: TextStyle(
                  color: p.textPrimary,
                  fontSize: 14.5,
                  fontWeight: FontWeight.w600,
                ),
              ),
              const SizedBox(height: 6),
              Text(
                "与「+」面板使用同一相册权限，授权后这里直接显示你手机相册里的照片",
                textAlign: TextAlign.center,
                style:
                    TextStyle(color: p.textSecondary, fontSize: 12.5, height: 1.5),
              ),
              const SizedBox(height: 14),
              Row(
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  _actionPill(
                    p,
                    dark,
                    "允许访问相册",
                    filled: true,
                    onTap: () => unawaited(_retryDeviceAccess()),
                  ),
                  const SizedBox(width: 8),
                  _actionPill(
                    p,
                    dark,
                    "去设置",
                    filled: false,
                    onTap: () => unawaited(openAppSettings()),
                  ),
                ],
              ),
            ],
          ),
        ),
      ));
    } else if (_deviceFailed) {
      slivers.add(SliverToBoxAdapter(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(20, 44, 20, 0),
          child: Column(
            children: <Widget>[
              Icon(Icons.photo_library_outlined, size: 40, color: p.textMuted),
              const SizedBox(height: 12),
              Text(
                "相册加载失败，请重试",
                style: TextStyle(color: p.textSecondary, fontSize: 13.5),
              ),
              const SizedBox(height: 12),
              _actionPill(
                p,
                dark,
                "重新加载",
                filled: false,
                onTap: () => unawaited(_reloadDeviceGallery(force: true)),
              ),
            ],
          ),
        ),
      ));
    } else if (_deviceLoading && _deviceItems.isEmpty) {
      slivers.add(const SliverToBoxAdapter(
        child: Padding(
          padding: EdgeInsets.only(top: 72),
          child: Center(child: CircularProgressIndicator(strokeWidth: 2)),
        ),
      ));
    } else if (_deviceItems.isEmpty) {
      slivers.add(SliverToBoxAdapter(
        child: Padding(
          padding: const EdgeInsets.fromLTRB(20, 44, 20, 0),
          child: Column(
            children: <Widget>[
              Icon(Icons.photo_library_outlined, size: 40, color: p.textMuted),
              const SizedBox(height: 12),
              Text(
                "相册里还没有照片",
                style: TextStyle(color: p.textSecondary, fontSize: 13.5),
              ),
            ],
          ),
        ),
      ));
    } else {
      final GalleryMediaCategory? cat = _deviceCategory;
      final Iterable<AlbumItem> base =
          cat == null ? _deviceItems : _deviceItems.where(cat.matches);
      final List<AlbumItem> visible = q.isEmpty
          ? base.toList(growable: false)
          : base.where((AlbumItem it) => _deviceMatches(it, q)).toList();
      if (cat == null && q.isEmpty) {
        // 大类总览（主流相册结构）：全部 / 图片 / 视频 / 截图 四张大卡，
        // 点进某一类再看按日期分段的网格，不再把每张图直接平铺在最外层。
        slivers.add(SliverPadding(
          padding: const EdgeInsets.fromLTRB(20, 4, 20, 0),
          sliver: SliverGrid(
            gridDelegate: const SliverGridDelegateWithFixedCrossAxisCount(
              crossAxisCount: 2,
              mainAxisSpacing: 12,
              crossAxisSpacing: 12,
              childAspectRatio: 1.0,
            ),
            delegate: SliverChildBuilderDelegate(
              (BuildContext context, int i) {
                final GalleryMediaCategory c = GalleryMediaCategory.values[i];
                final List<AlbumItem> list = _deviceItems
                    .where(c.matches)
                    .toList(growable: false);
                return _deviceCategoryCard(
                  p,
                  dark,
                  category: c,
                  count: list.length,
                  cover: list.isEmpty ? null : list.first,
                  onTap: list.isEmpty
                      ? null
                      : () {
                          setState(() => _deviceCategory = c);
                          if (_scroll.hasClients) _scroll.jumpTo(0);
                        },
                );
              },
              childCount: GalleryMediaCategory.values.length,
              addAutomaticKeepAlives: false,
            ),
          ),
        ));
        slivers.add(SliverToBoxAdapter(
          child: Padding(
            padding: const EdgeInsets.only(top: 18),
            child: Text(
              "点分类查看 · 图片、视频、截图分别归档",
              textAlign: TextAlign.center,
              style: TextStyle(
                color: p.textMuted,
                fontSize: 11.5,
                letterSpacing: 0.2,
              ),
            ),
          ),
        ));
      } else if (visible.isEmpty) {
        slivers.add(SliverToBoxAdapter(
          child: Padding(
            padding: const EdgeInsets.fromLTRB(20, 44, 20, 0),
            child: Column(
              children: <Widget>[
                Icon(Icons.search_off_rounded, size: 40, color: p.textMuted),
                const SizedBox(height: 12),
                Text(
                  "没有找到和「${_search.text.trim()}」相关的照片",
                  textAlign: TextAlign.center,
                  style:
                      TextStyle(color: p.textSecondary, fontSize: 14, height: 1.5),
                ),
                const SizedBox(height: 12),
                _actionPill(
                  p,
                  dark,
                  "清除搜索",
                  filled: false,
                  onTap: () => _search.clear(),
                ),
              ],
            ),
          ),
        ));
      } else {
        visible.sort((AlbumItem a, AlbumItem b) {
          final DateTime ta = a.takenAt ?? DateTime.fromMillisecondsSinceEpoch(0);
          final DateTime tb = b.takenAt ?? DateTime.fromMillisecondsSinceEpoch(0);
          return tb.compareTo(ta);
        });
        // 分类详情 / 搜索结果标题行：分类详情带「返回图库」与分类名、数量。
        slivers.add(SliverToBoxAdapter(
          child: Padding(
            padding: EdgeInsets.fromLTRB(cat == null ? 22 : 12, 2, 20, 8),
            child: Row(
              children: <Widget>[
                if (cat != null)
                  GestureDetector(
                    behavior: HitTestBehavior.opaque,
                    onTap: () {
                      setState(() => _deviceCategory = null);
                      if (_scroll.hasClients) _scroll.jumpTo(0);
                    },
                    child: Padding(
                      padding: const EdgeInsets.fromLTRB(4, 4, 6, 4),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: <Widget>[
                          Icon(Icons.arrow_back_ios_new_rounded,
                              size: 13, color: p.textPrimary),
                          const SizedBox(width: 2),
                          Text(
                            "图库",
                            style: TextStyle(
                              color: p.textPrimary,
                              fontSize: 13.5,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                if (cat != null)
                  Icon(cat.icon, size: 16, color: p.textPrimary),
                if (cat != null) const SizedBox(width: 5),
                Text(
                  cat != null ? cat.label : "搜索结果",
                  style: TextStyle(
                    color: p.textPrimary,
                    fontSize: 15.5,
                    fontWeight: FontWeight.w700,
                    letterSpacing: 0.2,
                  ),
                ),
                const SizedBox(width: 6),
                Text(
                  cat == GalleryMediaCategory.video
                      ? "${visible.length} 个视频"
                      : "${visible.length} 张",
                  style: TextStyle(
                    color: p.textMuted,
                    fontSize: 11.5,
                    fontWeight: FontWeight.w500,
                  ),
                ),
              ],
            ),
          ),
        ));
        final DateTime now = DateTime.now();
        final Map<String, List<AlbumItem>> sections =
            <String, List<AlbumItem>>{};
        for (final AlbumItem it in visible) {
          sections
              .putIfAbsent(_dateKey(it.takenAt ?? now), () => <AlbumItem>[])
              .add(it);
        }
        final double screenW = MediaQuery.sizeOf(context).width;
        final double cell = ((screenW - 40 - 8) / 3).clamp(60.0, 160.0);
        int sectionIndex = 0;
        sections.forEach((String key, List<AlbumItem> list) {
          final DateTime t = list.first.takenAt ?? now;
          final bool isToday = _sameDay(t, now);
          final String title = isToday
              ? "今天"
              : (t.year == now.year
                  ? "${t.month}月${t.day}日"
                  : "${t.year}年${t.month}月${t.day}日");
          final bool isFirst = sectionIndex == 0;
          slivers.add(SliverToBoxAdapter(
            child: Padding(
              padding: EdgeInsets.fromLTRB(22, isFirst ? 0 : 14, 20, 8),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.center,
                children: <Widget>[
                  Text(
                    title,
                    style: TextStyle(
                      color: p.textPrimary,
                      fontSize: 14,
                      fontWeight: FontWeight.w700,
                      letterSpacing: 0.2,
                    ),
                  ),
                  const SizedBox(width: 6),
                  Text(
                    cat == GalleryMediaCategory.video
                        ? "${list.length} 个"
                        : "${list.length} 张",
                    style: TextStyle(
                      color: p.textMuted,
                      fontSize: 11.5,
                      fontWeight: FontWeight.w500,
                    ),
                  ),
                ],
              ),
            ),
          ));
          slivers.add(SliverPadding(
            padding: const EdgeInsets.symmetric(horizontal: 20),
            sliver: SliverGrid(
              gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
                crossAxisCount: 3,
                mainAxisSpacing: 4,
                crossAxisSpacing: 4,
                mainAxisExtent: cell,
              ),
              delegate: SliverChildBuilderDelegate(
                (BuildContext context, int i) => _deviceGalleryCell(
                  p,
                  list[i],
                  () => unawaited(_openDevicePhoto(visible, list[i])),
                ),
                childCount: list.length,
                addAutomaticKeepAlives: false,
              ),
            ),
          ));
          sectionIndex++;
        });
        slivers.add(SliverToBoxAdapter(
          child: Padding(
            padding: const EdgeInsets.only(top: 18),
            child: Text(
              cat == GalleryMediaCategory.video
                  ? "点视频播放 · 左右滑动切换 · 可删除（进系统回收站）"
                  : "点图片直接看大图 · 左右滑动切换 · 可删除（进系统回收站）",
              textAlign: TextAlign.center,
              style: TextStyle(
                color: p.textMuted,
                fontSize: 11.5,
                letterSpacing: 0.2,
              ),
            ),
          ),
        ));
      }
    }
    slivers.add(SliverToBoxAdapter(child: SizedBox(height: pad.bottom)));
    return CustomScrollView(
      controller: _scroll,
      physics: const AlwaysScrollableScrollPhysics(),
      slivers: slivers,
    );
  }

  Widget _deviceCategoryCard(
    MobilePalette p,
    bool dark, {
    required GalleryMediaCategory category,
    required int count,
    required AlbumItem? cover,
    VoidCallback? onTap,
  }) {
    if (cover == null) {
      return GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: onTap,
        child: Container(
          decoration: BoxDecoration(
            color: p.surface,
            borderRadius: BorderRadius.circular(18),
            border: Border.all(color: _borderStrong(dark)),
          ),
          child: Column(
            mainAxisAlignment: MainAxisAlignment.center,
            children: <Widget>[
              Icon(category.icon, size: 34, color: p.textMuted),
              const SizedBox(height: 10),
              Text(
                category.label,
                style: TextStyle(
                  color: p.textPrimary,
                  fontSize: 15.5,
                  fontWeight: FontWeight.w700,
                ),
              ),
              const SizedBox(height: 3),
              Text(
                "暂无",
                style: TextStyle(color: p.textMuted, fontSize: 12),
              ),
            ],
          ),
        ),
      );
    }
    final Future<Uint8List?>? thumbFuture = _deviceThumbFuture(cover);
    final String countText = category == GalleryMediaCategory.video
        ? "$count 个视频"
        : (category == GalleryMediaCategory.all ? "$count 项" : "$count 张");
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: ClipRRect(
        borderRadius: BorderRadius.circular(18),
        child: Stack(
          fit: StackFit.expand,
          children: <Widget>[
            if (thumbFuture == null)
              ColoredBox(color: p.innerFieldBackground)
            else
              FutureBuilder<Uint8List?>(
                future: thumbFuture,
                builder: (BuildContext context,
                    AsyncSnapshot<Uint8List?> snapshot) {
                  final Uint8List? bytes = snapshot.data;
                  if (bytes == null) {
                    return ColoredBox(color: p.innerFieldBackground);
                  }
                  return Image.memory(
                    bytes,
                    fit: BoxFit.cover,
                    gaplessPlayback: true,
                    filterQuality: FilterQuality.low,
                  );
                },
              ),
            const DecoratedBox(
              decoration: BoxDecoration(
                gradient: LinearGradient(
                  begin: Alignment.topCenter,
                  end: Alignment.bottomCenter,
                  stops: <double>[0.45, 1.0],
                  colors: <Color>[Color(0x00000000), Color(0xB3000000)],
                ),
              ),
            ),
            Positioned(
              left: 14,
              right: 14,
              bottom: 12,
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Row(
                    children: <Widget>[
                      Icon(category.icon, size: 16, color: Colors.white),
                      const SizedBox(width: 5),
                      Text(
                        category.label,
                        style: const TextStyle(
                          color: Colors.white,
                          fontSize: 16,
                          fontWeight: FontWeight.w700,
                          letterSpacing: 0.2,
                        ),
                      ),
                    ],
                  ),
                  const SizedBox(height: 2),
                  Text(
                    countText,
                    style: const TextStyle(
                      color: Colors.white70,
                      fontSize: 12,
                      fontWeight: FontWeight.w500,
                    ),
                  ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _deviceGalleryCell(MobilePalette p, AlbumItem item, VoidCallback onTap) {
    final Future<Uint8List?>? thumbFuture = _deviceThumbFuture(item);
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: ClipRRect(
        borderRadius: BorderRadius.circular(12),
        child: Stack(
          fit: StackFit.expand,
          children: <Widget>[
            if (thumbFuture == null)
              ColoredBox(color: p.innerFieldBackground)
            else
              FutureBuilder<Uint8List?>(
                future: thumbFuture,
                builder: (BuildContext context,
                    AsyncSnapshot<Uint8List?> snapshot) {
                  final Uint8List? bytes = snapshot.data;
                  if (bytes == null) {
                    return ColoredBox(color: p.innerFieldBackground);
                  }
                  return Image.memory(
                    bytes,
                    fit: BoxFit.cover,
                    gaplessPlayback: true,
                    filterQuality: FilterQuality.low,
                  );
                },
              ),
            if (item.isVideo) ...<Widget>[
              const Center(
                child: Icon(
                  Icons.play_circle_fill_rounded,
                  color: Colors.white70,
                  size: 26,
                ),
              ),
              if (item.duration != null)
                Positioned(
                  right: 5,
                  bottom: 5,
                  child: Container(
                    padding:
                        const EdgeInsets.symmetric(horizontal: 5, vertical: 1.5),
                    decoration: BoxDecoration(
                      color: Colors.black.withValues(alpha: 0.55),
                      borderRadius: BorderRadius.circular(5),
                    ),
                    child: Text(
                      formatVideoDuration(item.duration!),
                      style: const TextStyle(
                        color: Colors.white,
                        fontSize: 10,
                        fontWeight: FontWeight.w500,
                      ),
                    ),
                  ),
                ),
            ],
          ],
        ),
      ),
    );
  }

  /// 图库 / 图片分类：CustomScrollView + SliverGrid 按视口懒构建网格。
  /// 顶部（标题 / 搜索 / chips）与底部提示或批量操作条跟随滚动；每个日期分段
  /// 一张 SliverGrid，滚出视口的缩略图立即回收，图片量大时内存占用恒定。
  Widget _buildGalleryScroll(
    MobilePalette p,
    bool dark,
    EdgeInsets pad,
    List<_LibItem> imagesUnsorted,
  ) {
    final List<_LibItem> images = List<_LibItem>.of(imagesUnsorted)
      ..sort((_LibItem a, _LibItem b) => b.time.compareTo(a.time));
    final DateTime now = DateTime.now();
    final Map<String, List<_LibItem>> sections = <String, List<_LibItem>>{};
    for (final _LibItem img in images) {
      sections.putIfAbsent(_dateKey(img.time), () => <_LibItem>[]).add(img);
    }
    // 网格单元边长与设计稿一致：左右 20 边距、3 列、列距 4。
    final double screenW = MediaQuery.sizeOf(context).width;
    final double cell = ((screenW - 40 - 8) / 3).clamp(60.0, 160.0);
    final List<Widget> slivers = <Widget>[
      // 与 ListView.padding 同口径：顶部留白用 sliver 垫高，滚动时内容仍可
      // 穿过顶栏下方由 MobileTabFade 渐隐。
      SliverToBoxAdapter(child: SizedBox(height: pad.top)),
      SliverToBoxAdapter(
        child: Column(
          children: <Widget>[
            _buildHeader(p),
            _buildSearch(p),
            _buildChips(p, dark),
          ],
        ),
      ),
    ];
    int sectionIndex = 0;
    sections.forEach((String key, List<_LibItem> list) {
      final DateTime t = list.first.time;
      final bool isToday = _sameDay(t, now);
      final String title = isToday
          ? "今天"
          : (t.year == now.year
              ? "${t.month}月${t.day}日"
              : "${t.year}年${t.month}月${t.day}日");
      final bool isFirst = sectionIndex == 0;
      slivers.add(SliverToBoxAdapter(
        child: Padding(
          padding: EdgeInsets.fromLTRB(22, isFirst ? 2 : 16, 20, 8),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.center,
            children: <Widget>[
              Text(
                title,
                style: TextStyle(
                  color: p.textPrimary,
                  fontSize: 14,
                  fontWeight: FontWeight.w700,
                  letterSpacing: 0.2,
                ),
              ),
              if (isFirst) ...<Widget>[
                const SizedBox(width: 6),
                Text(
                  "${list.length} 张",
                  style: TextStyle(
                    color: p.textMuted,
                    fontSize: 11.5,
                    fontWeight: FontWeight.w500,
                  ),
                ),
              ],
              const Spacer(),
              if (isFirst)
                GestureDetector(
                  behavior: HitTestBehavior.opaque,
                  onTap: () => setState(() {
                    _selecting = !_selecting;
                    if (!_selecting) _selectedUrls.clear();
                  }),
                  child: Padding(
                    padding:
                        const EdgeInsets.symmetric(vertical: 4, horizontal: 2),
                    child: Text(
                      _selecting ? "完成" : "选择",
                      style: TextStyle(
                        color: p.textPrimary,
                        fontSize: 12.5,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                  ),
                )
              else
                Text(
                  "${list.length} 张",
                  style: TextStyle(color: p.textMuted, fontSize: 11.5),
                ),
            ],
          ),
        ),
      ));
      slivers.add(SliverPadding(
        padding: const EdgeInsets.symmetric(horizontal: 20),
        sliver: SliverGrid(
          gridDelegate: SliverGridDelegateWithFixedCrossAxisCount(
            crossAxisCount: 3,
            mainAxisSpacing: 4,
            crossAxisSpacing: 4,
            mainAxisExtent: cell,
          ),
          delegate: SliverChildBuilderDelegate(
            (BuildContext context, int i) => _galleryCell(p, list[i], images),
            childCount: list.length,
            addAutomaticKeepAlives: false,
          ),
        ),
      ));
      sectionIndex++;
    });
    final Widget footer;
    if (_selecting) {
      footer = Padding(
        padding: const EdgeInsets.fromLTRB(20, 16, 20, 0),
        child: Row(
          children: <Widget>[
            Expanded(
              child: Text(
                "已选 ${_selectedUrls.length} 张",
                style: TextStyle(
                  color: p.textPrimary,
                  fontSize: 13,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
            _actionPill(
              p,
              dark,
              "取消",
              filled: false,
              onTap: _savingSelection
                  ? null
                  : () => setState(() {
                        _selecting = false;
                        _selectedUrls.clear();
                      }),
            ),
            const SizedBox(width: 8),
            _actionPill(
              p,
              dark,
              _savingSelection ? "保存中…" : "保存到相册",
              filled: true,
              onTap: _selectedUrls.isEmpty || _savingSelection
                  ? null
                  : () => unawaited(_saveSelected()),
            ),
          ],
        ),
      );
    } else {
      footer = Padding(
        padding: const EdgeInsets.only(top: 18),
        child: Text(
          "点图片直接看大图 · 点「选择」可批量保存到相册",
          textAlign: TextAlign.center,
          style: TextStyle(
            color: p.textMuted,
            fontSize: 11.5,
            letterSpacing: 0.2,
          ),
        ),
      );
    }
    slivers.add(SliverToBoxAdapter(child: footer));
    slivers.add(SliverToBoxAdapter(child: SizedBox(height: pad.bottom)));
    return CustomScrollView(
      controller: _scroll,
      physics: const AlwaysScrollableScrollPhysics(),
      slivers: slivers,
    );
  }

  Widget _galleryCell(MobilePalette p, _LibItem img, List<_LibItem> allImages) {
    final bool selected = _selectedUrls.contains(img.fileUrl);
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: () {
        if (_selecting) {
          setState(() {
            if (selected) {
              _selectedUrls.remove(img.fileUrl);
            } else {
              _selectedUrls.add(img.fileUrl);
            }
          });
          return;
        }
        final int idx =
            allImages.indexWhere((_LibItem e) => e.fileUrl == img.fileUrl);
        _openPhotos(
          photos: allImages,
          index: idx < 0 ? 0 : idx,
          title: img.albumTitle,
        );
      },
      child: ClipRRect(
        borderRadius: BorderRadius.circular(12),
        child: Stack(
          fit: StackFit.expand,
          children: <Widget>[
            CachedMediaImage(
              url: img.thumbUrl,
              fit: BoxFit.cover,
              cacheWidth: _gridThumbCacheWidth,
              // 占位底色与卡片同色，磁盘/解码命中前不闪白块。
              loadingBuilder: (_) =>
                  ColoredBox(color: p.innerFieldBackground),
              errorBuilder: (_, __, ___) => Container(
                color: p.innerFieldBackground,
                alignment: Alignment.center,
                child:
                    Icon(Icons.broken_image_outlined, size: 22, color: p.textMuted),
              ),
            ),
            if (img.isUserPhoto && !_selecting)
              Positioned(
                left: 6,
                bottom: 6,
                child: _SrcBadge(text: img.imageSourceLabel),
              ),
            if (_selecting)
              Positioned(
                top: 6,
                right: 6,
                child: Container(
                  width: 22,
                  height: 22,
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    color: selected
                        ? p.accent
                        : Colors.black.withValues(alpha: 0.28),
                    border: Border.all(
                      color: selected
                          ? p.accent
                          : Colors.white.withValues(alpha: 0.92),
                      width: 1.5,
                    ),
                  ),
                  alignment: Alignment.center,
                  child: selected
                      ? Icon(Icons.check_rounded, size: 14, color: p.onAccent)
                      : null,
                ),
              ),
          ],
        ),
      ),
    );
  }

  Widget _actionPill(
    MobilePalette p,
    bool dark,
    String label, {
    required bool filled,
    VoidCallback? onTap,
  }) {
    final bool disabled = onTap == null;
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: Opacity(
        opacity: disabled ? 0.45 : 1,
        child: Container(
          height: 34,
          padding: const EdgeInsets.symmetric(horizontal: 14),
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: filled ? p.accent : Colors.transparent,
            borderRadius: BorderRadius.circular(17),
            border: filled ? null : Border.all(color: _borderStrong(dark)),
          ),
          child: Text(
            label,
            style: TextStyle(
              color: filled ? p.onAccent : p.textPrimary,
              fontSize: 12.5,
              fontWeight: FontWeight.w600,
            ),
          ),
        ),
      ),
    );
  }

  // ── 空态 / 无结果 ───────────────────────────────────────────────────

  static const List<List<String>> _emptyPrompts = <List<String>>[
    <String>["画一张露营主题海报", "table"],
    <String>["把装备清单做成表格", "table_chart"],
    <String>["记一下露营要带的东西", "note"],
    <String>["规划黔西南 5 天行程", "place"],
  ];

  static IconData _promptIcon(String key) {
    switch (key) {
      case "table":
        return Icons.image_outlined;
      case "table_chart":
        return Icons.table_chart_outlined;
      case "note":
        return Icons.sticky_note_2_outlined;
      case "place":
        return Icons.place_outlined;
      default:
        return Icons.auto_awesome_outlined;
    }
  }

  List<Widget> _buildEmpty(MobilePalette p, bool dark) {
    return <Widget>[
      const SizedBox(height: 14),
      Padding(
        padding: const EdgeInsets.symmetric(horizontal: 20),
        child: Column(
          children: <Widget>[
            _EmptyArt(p: p, dark: dark),
            const SizedBox(height: 18),
            Text(
              "这里会收好你的每一份产出",
              textAlign: TextAlign.center,
              style: TextStyle(
                color: p.textPrimary,
                fontSize: 20,
                fontWeight: FontWeight.w700,
                letterSpacing: 0.3,
                height: 27 / 20,
              ),
            ),
            const SizedBox(height: 9),
            Text(
              "在对话里让 AI 帮你画图、写文档、记笔记或规划行程，\n做完的东西会自动出现在这里。",
              textAlign: TextAlign.center,
              style: TextStyle(
                color: p.textSecondary,
                fontSize: 13,
                height: 21 / 13,
                letterSpacing: 0.1,
              ),
            ),
            const SizedBox(height: 22),
            Row(
              children: <Widget>[
                Expanded(child: Divider(height: 1, color: _borderStrong(dark))),
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 10),
                  child: Text(
                    "试试这样对它说",
                    style: TextStyle(
                      color: p.textMuted,
                      fontSize: 11.5,
                      fontWeight: FontWeight.w600,
                      letterSpacing: 1.4,
                    ),
                  ),
                ),
                Expanded(child: Divider(height: 1, color: _borderStrong(dark))),
              ],
            ),
            const SizedBox(height: 12),
            for (int r = 0; r < _emptyPrompts.length; r += 2) ...<Widget>[
              Row(
                children: <Widget>[
                  Expanded(
                    child: _promptCard(p, dark, _emptyPrompts[r][0],
                        _promptIcon(_emptyPrompts[r][1])),
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: r + 1 < _emptyPrompts.length
                        ? _promptCard(p, dark, _emptyPrompts[r + 1][0],
                            _promptIcon(_emptyPrompts[r + 1][1]))
                        : const SizedBox.shrink(),
                  ),
                ],
              ),
              if (r + 2 < _emptyPrompts.length) const SizedBox(height: 8),
            ],
            const SizedBox(height: 18),
            GestureDetector(
              behavior: HitTestBehavior.opaque,
              onTap: () => widget.onGoToChat?.call(""),
              child: Container(
                height: 48,
                width: double.infinity,
                decoration: BoxDecoration(
                  color: p.accent,
                  borderRadius: BorderRadius.circular(24),
                ),
                alignment: Alignment.center,
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    Text(
                      "去对话，让它帮你做点什么",
                      style: TextStyle(
                        color: p.onAccent,
                        fontSize: 14,
                        fontWeight: FontWeight.w600,
                        letterSpacing: 0.2,
                      ),
                    ),
                    const SizedBox(width: 4),
                    Icon(Icons.chevron_right_rounded,
                        size: 18, color: p.onAccent),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    ];
  }

  Widget _promptCard(
      MobilePalette p, bool dark, String text, IconData icon) {
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: () => widget.onGoToChat?.call(text),
      child: Container(
        height: 76,
        padding: const EdgeInsets.fromLTRB(12, 11, 12, 10),
        decoration: BoxDecoration(
          color: p.surface,
          borderRadius: BorderRadius.circular(16),
          border: Border.all(color: _hairline(dark)),
          boxShadow: _cardShadow(dark),
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          mainAxisAlignment: MainAxisAlignment.spaceBetween,
          children: <Widget>[
            Row(
              children: <Widget>[
                Icon(icon, size: 16, color: p.textPrimary),
                const Spacer(),
                Icon(Icons.north_east_rounded, size: 12, color: p.textMuted),
              ],
            ),
            Text(
              text,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                color: p.textPrimary,
                fontSize: 12.5,
                fontWeight: FontWeight.w500,
                height: 17 / 12.5,
                letterSpacing: 0.1,
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildNoMatch(MobilePalette p, bool dark) {
    final String q = _search.text.trim();
    // 「图库」空态（无搜索词）：不是在现有资料里没搜到，而是还没收进过用户的
    // 实拍 / 相册照片 —— 说明来源并给一个直达对话发照片的入口。
    if (q.isEmpty && _filter == _LibFilter.gallery) {
      return Padding(
        padding: const EdgeInsets.fromLTRB(20, 40, 20, 0),
        child: Column(
          children: <Widget>[
            Icon(Icons.photo_library_outlined, size: 40, color: p.textMuted),
            const SizedBox(height: 12),
            Text(
              "图库里还没有你拍的照片",
              style: TextStyle(color: p.textPrimary, fontSize: 14.5, fontWeight: FontWeight.w600),
            ),
            const SizedBox(height: 6),
            Text(
              "在对话里发一张照片或拍一张，会自动收进图库；\n搜到的图片、AI 生成的图片在「图片」分类里查看",
              textAlign: TextAlign.center,
              style: TextStyle(color: p.textSecondary, fontSize: 12.5, height: 1.5),
            ),
            const SizedBox(height: 14),
            Row(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                if (widget.onGoToChat != null) ...<Widget>[
                  _actionPill(
                    p,
                    dark,
                    "去对话发照片",
                    filled: true,
                    onTap: () => widget.onGoToChat?.call(""),
                  ),
                  const SizedBox(width: 8),
                ],
                _actionPill(
                  p,
                  dark,
                  "查看全部图片",
                  filled: false,
                  onTap: () => setState(() {
                    _filter = _LibFilter.image;
                    if (_scroll.hasClients) _scroll.jumpTo(0);
                  }),
                ),
              ],
            ),
          ],
        ),
      );
    }
    return Padding(
      padding: const EdgeInsets.fromLTRB(20, 40, 20, 0),
      child: Column(
        children: <Widget>[
          Icon(Icons.search_off_rounded, size: 40, color: p.textMuted),
          const SizedBox(height: 12),
          Text(
            q.isNotEmpty
                ? "没有找到和「$q」相关的资料"
                : "这个分类下还没有资料",
            textAlign: TextAlign.center,
            style: TextStyle(color: p.textSecondary, fontSize: 14, height: 1.5),
          ),
          const SizedBox(height: 12),
          _actionPill(
            p,
            dark,
            "清除搜索与筛选",
            filled: false,
            onTap: () => setState(() {
              _search.clear();
              _filter = null;
            }),
          ),
        ],
      ),
    );
  }
}

// ── 数据模型 ─────────────────────────────────────────────────────────────

/// 一次对话 / 一轮生成的产出集合（服务端 groups[] 的一项）。
class _LibGroup {
  _LibGroup({
    required this.sessionId,
    required this.title,
    required this.updatedAt,
    required this.items,
  });

  final String sessionId;
  final String title;
  final DateTime updatedAt;
  final List<_LibItem> items;

  bool get isHistory => sessionId.isEmpty;

  /// 卡面标题：旁聊用注册表标题；主对话/历史按时间兜底。
  String get displayTitle {
    if (title.trim().isNotEmpty) return title.trim();
    if (isHistory) return "历史记录";
    return "对话 · ${_LibItem._fmt(updatedAt)}";
  }

  static _LibGroup fromJson(Map<String, dynamic> json) {
    final Map<String, dynamic> items =
        (json["items"] as Map<String, dynamic>?) ?? const <String, dynamic>{};
    final DateTime t =
        DateTime.tryParse(json["updatedAt"]?.toString() ?? "") ?? DateTime.now();
    return _LibGroup(
      sessionId: json["sessionId"]?.toString() ?? "",
      title: json["title"]?.toString() ?? "",
      updatedAt: t,
      items: <_LibItem>[
        for (final Map<String, dynamic> f
            in MobileLibraryPageState._asList(items["files"]))
          _LibItem.fromFile(f),
        for (final Map<String, dynamic> img
            in MobileLibraryPageState._asList(items["images"]))
          _LibItem.fromImage(img),
        for (final Map<String, dynamic> n
            in MobileLibraryPageState._asList(items["notes"]))
          _LibItem.fromNote(n),
        for (final Map<String, dynamic> p
            in MobileLibraryPageState._asList(items["travelPlans"]))
          _LibItem.fromTravel(p),
      ],
    );
  }
}

class _LibItem {
  const _LibItem({
    required this.type,
    required this.title,
    required this.time,
    required this.source,
    this.fileName = "",
    this.size = 0,
    this.urlOverride = "",
    this.planId = "",
    this.noteId = "",
    this.coverUrl = "",
    this.destination = "",
    this.imageSource = "",
    this.notePreview = "",
    this.ownerKey = "",
    this.ownerTitle = "",
    this.ownerIsHistory = false,
  });

  factory _LibItem.fromFile(Map<String, dynamic> f) {
    final String name = f["name"]?.toString() ?? "";
    final DateTime t =
        DateTime.tryParse(f["updatedAt"]?.toString() ?? "") ?? DateTime.now();
    return _LibItem(
      type: _typeOfFileName(name),
      title: name,
      time: t,
      source: "对话产出",
      fileName: name,
      size: _toInt(f["size"]),
    );
  }

  /// 生成图 / 图搜转存图 / 用户实拍与相册照片（`data/images/<actor>/`，
  /// 服务端给出可拉流 URL 与 `source` 来源标记）。
  factory _LibItem.fromImage(Map<String, dynamic> img) {
    final String name = img["name"]?.toString() ?? "";
    final DateTime t =
        DateTime.tryParse(img["updatedAt"]?.toString() ?? "") ?? DateTime.now();
    return _LibItem(
      type: _LibType.image,
      title: "图片 ${_fmt(t)}",
      time: t,
      source: "图片",
      fileName: name,
      size: _toInt(img["size"]),
      urlOverride: img["url"]?.toString() ?? "",
      imageSource: img["source"]?.toString() ?? "",
    );
  }

  factory _LibItem.fromNote(Map<String, dynamic> n) {
    final DateTime t =
        DateTime.tryParse(n["updatedAt"]?.toString() ?? "") ?? DateTime.now();
    return _LibItem(
      type: _LibType.note,
      title: n["title"]?.toString() ?? "",
      time: t,
      source: n["category"]?.toString() ?? "笔记",
      // 笔记点开查看正文：id 是取 /notes/:id 缓存的钥匙，清单里没它就没法秒开。
      noteId: n["id"]?.toString() ?? "",
      notePreview: MobileLibraryPageState._noteFirstLine(
          (n["preview"] ?? n["content"] ?? "").toString()),
    );
  }

  /// 已完成行程（服务端来自 travelPlanStore，与桌面端「行程」归档同一数据源）。
  factory _LibItem.fromTravel(Map<String, dynamic> t) {
    final int ms = _toMs(t["createdAt"]);
    final String title = (t["title"]?.toString() ?? "").trim();
    final String dest = (t["destination"]?.toString() ?? "").trim();
    final int days = _toInt(t["dayCount"]);
    final int stops = _toInt(t["stopCount"]);
    final String start = t["startDate"]?.toString() ?? "";
    final String end = t["endDate"]?.toString() ?? "";
    final List<String> bits = <String>[
      if (days > 0) "$days 天",
      if (stops > 0) "$stops 站",
      if (start.isNotEmpty && end.isNotEmpty) "$start ~ $end",
    ];
    return _LibItem(
      type: _LibType.travel,
      title: title.isNotEmpty ? title : (dest.isNotEmpty ? dest : "未命名行程"),
      time: ms > 0 ? DateTime.fromMillisecondsSinceEpoch(ms) : DateTime.now(),
      source: bits.isEmpty ? "行程规划" : bits.join(" · "),
      planId: t["planId"]?.toString() ?? "",
      coverUrl: t["coverImage"]?.toString() ?? "",
      destination: dest,
    );
  }

  final _LibType type;
  final String title;
  final DateTime time;
  final String source;
  final String fileName;
  final int size;

  /// 服务端已给的可拉流地址（图片类使用）；空则按产出文件路由拼。
  final String urlOverride;

  /// 已完成行程 id（非空表示点按可打开原生行程页）。
  final String planId;

  /// 笔记 id（非空表示点按可打开正文）。
  final String noteId;

  /// 行程封面（可为 `/agent/travel-media/...` 相对地址）。
  final String coverUrl;

  /// 行程目的地（封面缺失时按目的地活取景点图）。
  final String destination;

  /// 图片来源（服务端 `source`）：camera / gallery（用户实拍、相册）/
  /// generated / search；空按 generated 处理。
  final String imageSource;

  /// 笔记正文预览（列表/缓存里的首行）。
  final String notePreview;

  /// 所属来源组（相册卡合并、来源小字用）。
  final String ownerKey;
  final String ownerTitle;
  final bool ownerIsHistory;

  _LibItem withOwner({
    required String key,
    required String title,
    required bool isHistory,
  }) {
    return _LibItem(
      type: type,
      title: this.title,
      time: time,
      source: source,
      fileName: fileName,
      size: size,
      urlOverride: urlOverride,
      planId: planId,
      noteId: noteId,
      coverUrl: coverUrl,
      destination: destination,
      imageSource: imageSource,
      notePreview: notePreview,
      ownerKey: key,
      ownerTitle: title,
      ownerIsHistory: isHistory,
    );
  }

  /// 用户原生手机来的照片：自己拍（camera）/ 从系统相册选（gallery）。
  bool get isUserPhoto => imageSource == "camera" || imageSource == "gallery";

  String get imageSourceLabel {
    switch (imageSource) {
      case "camera":
        return "实拍";
      case "gallery":
        return "相册";
      case "search":
        return "图搜转存";
      default:
        return "AI 生成";
    }
  }

  /// 来源小字：「来自 周末露营计划」；对话标题缺失时给「早期记录」。
  String get fromText {
    final String t = ownerTitle.trim();
    if (t.isEmpty) return ownerIsHistory ? "早期记录" : "";
    if (t.startsWith("对话 · ")) return ownerIsHistory ? "早期记录" : "";
    return "来自 $t";
  }

  /// 相册卡 / 图库的来源标题：「周末露营计划」；无标题时退化为「图片 · 时间」。
  String get albumTitle {
    final String t = ownerTitle.trim();
    if (t.isEmpty || t.startsWith("对话 · ")) {
      return ownerIsHistory ? "历史记录" : "图片 · ${_fmt(time)}";
    }
    return t;
  }

  static String _fmt(DateTime t) {
    final String mm = t.month.toString().padLeft(2, "0");
    final String dd = t.day.toString().padLeft(2, "0");
    final String hh = t.hour.toString().padLeft(2, "0");
    final String mi = t.minute.toString().padLeft(2, "0");
    return "$mm-$dd $hh:$mi";
  }

  /// 今天只显示时分，其余显示月-日 时:分。
  String get timeShort {
    if (_sameDay(time, DateTime.now())) {
      final String hh = time.hour.toString().padLeft(2, "0");
      final String mi = time.minute.toString().padLeft(2, "0");
      return "$hh:$mi";
    }
    return _fmt(time);
  }

  /// 类型轴隔离（2026-11-13）：四个筛选 chip 与服务端四个产物桶一一对应——
  /// 文件←files、图片←images、笔记←notes、行程←travelPlans。
  static _LibType _typeOfFileName(String name) {
    final String ext = name.contains(".")
        ? name.substring(name.lastIndexOf(".") + 1).toLowerCase()
        : "";
    const tables = {"xlsx", "xls", "csv", "tsv"};
    if (tables.contains(ext)) return _LibType.table;
    return _LibType.doc;
  }

  String get typeLabel {
    switch (type) {
      case _LibType.doc:
        return "文档";
      case _LibType.table:
        return "表格";
      case _LibType.image:
        return "图片";
      case _LibType.note:
        return "笔记";
      case _LibType.travel:
        return "行程";
    }
  }

  /// 文件行卡左侧的后缀字标（PDF / DOCX / XLSX / CSV…）。
  String get extLabel {
    final String name = fileName;
    if (name.contains(".")) {
      final String ext = name.substring(name.lastIndexOf(".") + 1).trim();
      if (ext.isNotEmpty && ext.length <= 5) return ext.toUpperCase();
    }
    return typeLabel;
  }

  String get sizeLabel {
    if (size <= 0) return "";
    if (size < 1024) return "$size B";
    if (size < 1024 * 1024) return "${(size / 1024).toStringAsFixed(1)} KB";
    return "${(size / 1024 / 1024).toStringAsFixed(1)} MB";
  }

  /// 文件行卡的第二行：大小 · 时间 · 来自 xx（时间在前，长对话名不再把时间挤掉）。
  String get fileMeta => <String>[
        sizeLabel,
        timeShort,
        fromText,
      ].where((String s) => s.isNotEmpty).join(" · ");

  /// 笔记卡来源行：优先来源对话，否则退回分类。
  String get noteMeta {
    final String f = fromText;
    if (f.isNotEmpty) return f;
    return source.trim().isEmpty ? "" : source.trim();
  }

  String get fileUrl => urlOverride.isNotEmpty
      ? "${ApiConfig.httpBase}$urlOverride"
      : StartupMediaPrefetch.fileUrlFor(fileName);

  /// 缩略图地址：图片条目让服务端按需压成 400px 宽的 webp。全屏查看仍用
  /// [fileUrl] 原图。
  String get thumbUrl {
    if (type != _LibType.image) return fileUrl;
    return "$fileUrl${fileUrl.contains("?") ? "&" : "?"}w=400";
  }
}

enum _BlockKind { travel, album, file, note }

class _FeedBlock {
  _FeedBlock({
    required this.kind,
    required this.time,
    this.item,
    this.photos = const <_LibItem>[],
    this.title = "",
  });

  final _BlockKind kind;
  final _LibItem? item;
  final List<_LibItem> photos;
  final String title;
  final DateTime time;
}

// ── 时间 / 样式小工具 ─────────────────────────────────────────────────

/// 宽松数字解析：服务端字段偶尔是数字字符串 / 缺省，单项脏数据不应让整页
/// 落进错误态（此前 `as num?` 强转遇到字符串会整页「资料库获取失败」）。
int _toInt(Object? v) {
  if (v is num) return v.toInt();
  if (v is String) return int.tryParse(v.trim()) ?? 0;
  return 0;
}

int _toMs(Object? v) {
  if (v is num) return v.toInt();
  if (v is String) {
    final int? n = int.tryParse(v.trim());
    if (n != null) return n;
    return DateTime.tryParse(v)?.millisecondsSinceEpoch ?? 0;
  }
  return 0;
}

bool _sameDay(DateTime a, DateTime b) =>
    a.year == b.year && a.month == b.month && a.day == b.day;

String _dateKey(DateTime t) =>
    "${t.year}-${t.month.toString().padLeft(2, "0")}-${t.day.toString().padLeft(2, "0")}";

_TimeBucket _bucketOf(DateTime t, DateTime now) {
  if (_sameDay(t, now)) return _TimeBucket.today;
  if (!t.isBefore(now.subtract(const Duration(days: 7)))) {
    return _TimeBucket.week;
  }
  return _TimeBucket.earlier;
}

String _bucketLabel(_TimeBucket b) {
  switch (b) {
    case _TimeBucket.today:
      return "今天";
    case _TimeBucket.week:
      return "本周";
    case _TimeBucket.earlier:
      return "更早";
  }
}

String _weekdayName(DateTime t) {
  const List<String> names = <String>["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
  return names[(t.weekday - 1).clamp(0, 6)];
}

Color _hairline(bool dark) =>
    dark ? Colors.white.withValues(alpha: 0.075) : const Color(0xFFECECEF);

Color _borderStrong(bool dark) =>
    dark ? Colors.white.withValues(alpha: 0.14) : const Color(0xFFE0E0E5);

List<BoxShadow>? _cardShadow(bool dark) => dark
    ? null
    : const <BoxShadow>[
        BoxShadow(
            color: Color(0x0B111112), blurRadius: 22, offset: Offset(0, 8)),
        BoxShadow(
            color: Color(0x08111112), blurRadius: 2, offset: Offset(0, 1)),
      ];

BoxDecoration _cardDeco(bool dark, MobilePalette p, {double radius = 18}) =>
    BoxDecoration(
      color: p.surface,
      borderRadius: BorderRadius.circular(radius),
      border: Border.all(color: _hairline(dark)),
      boxShadow: _cardShadow(dark),
    );

/// 图片角标（实拍 / 相册）：压在缩略图角落的半透明小签。
class _SrcBadge extends StatelessWidget {
  const _SrcBadge({required this.text});

  final String text;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 5, vertical: 2),
      decoration: BoxDecoration(
        color: Colors.black.withValues(alpha: 0.5),
        borderRadius: BorderRadius.circular(6),
      ),
      child: Text(
        text,
        style: const TextStyle(
          color: Colors.white,
          fontSize: 9.5,
          fontWeight: FontWeight.w600,
          height: 1.2,
        ),
      ),
    );
  }
}

// ── 四类卡片 ───────────────────────────────────────────────────────────

/// 行程大卡：封面大图 + 渐变 + 「行程」角标 + 标题/概览 + 「看行程 ›」。
class _TravelCard extends StatelessWidget {
  const _TravelCard({
    required this.p,
    required this.dark,
    required this.item,
    required this.onOpen,
  });

  final MobilePalette p;
  final bool dark;
  final _LibItem item;
  final VoidCallback onOpen;

  @override
  Widget build(BuildContext context) {
    return Material(
      color: const Color(0xFF1C1C1C),
      borderRadius: BorderRadius.circular(22),
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: onOpen,
        child: SizedBox(
          height: 144,
          child: Stack(
            fit: StackFit.expand,
            children: <Widget>[
              _TravelCoverTile(
                coverUrl: item.coverUrl,
                destination: item.destination,
                borderRadius: 0,
                cacheWidth: 720,
                fallback: const ColoredBox(
                  color: Color(0xFF1C1C1C),
                  child: Center(
                    child: Icon(Icons.luggage_outlined,
                        size: 34, color: Colors.white24),
                  ),
                ),
              ),
              DecoratedBox(
                decoration: BoxDecoration(
                  gradient: LinearGradient(
                    begin: Alignment.topCenter,
                    end: Alignment.bottomCenter,
                    colors: <Color>[
                      Colors.transparent,
                      Colors.black.withValues(alpha: 0.74),
                    ],
                    stops: const <double>[0.28, 1.0],
                  ),
                ),
              ),
              Positioned(
                left: 12,
                top: 12,
                child: Container(
                  padding:
                      const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
                  decoration: BoxDecoration(
                    color: Colors.black.withValues(alpha: 0.46),
                    borderRadius: BorderRadius.circular(12),
                    border:
                        Border.all(color: Colors.white.withValues(alpha: 0.18)),
                  ),
                  child: const Row(
                    mainAxisSize: MainAxisSize.min,
                    children: <Widget>[
                      Icon(Icons.place_outlined, size: 11, color: Colors.white),
                      SizedBox(width: 4),
                      Text(
                        "行程",
                        style: TextStyle(
                          color: Colors.white,
                          fontSize: 11,
                          fontWeight: FontWeight.w600,
                          letterSpacing: 0.3,
                          height: 1.2,
                        ),
                      ),
                    ],
                  ),
                ),
              ),
              Positioned(
                left: 16,
                right: 14,
                bottom: 13,
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.end,
                  children: <Widget>[
                    Expanded(
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: <Widget>[
                          Text(
                            item.title,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              color: Colors.white,
                              fontSize: 18,
                              fontWeight: FontWeight.w700,
                              height: 24 / 18,
                              letterSpacing: 0.2,
                              shadows: <Shadow>[
                                Shadow(
                                  color: Color(0x59000000),
                                  blurRadius: 10,
                                  offset: Offset(0, 1),
                                ),
                              ],
                            ),
                          ),
                          if (item.source.trim().isNotEmpty) ...<Widget>[
                            const SizedBox(height: 3),
                            Text(
                              item.source,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: TextStyle(
                                color: Colors.white.withValues(alpha: 0.82),
                                fontSize: 12,
                                height: 16 / 12,
                                letterSpacing: 0.1,
                              ),
                            ),
                          ],
                        ],
                      ),
                    ),
                    const SizedBox(width: 10),
                    Container(
                      height: 32,
                      padding: const EdgeInsets.only(left: 13, right: 10),
                      decoration: BoxDecoration(
                        color: Colors.white,
                        borderRadius: BorderRadius.circular(16),
                        boxShadow: <BoxShadow>[
                          BoxShadow(
                            color: Colors.black.withValues(alpha: 0.25),
                            blurRadius: 14,
                            offset: const Offset(0, 4),
                          ),
                        ],
                      ),
                      child: const Row(
                        mainAxisSize: MainAxisSize.min,
                        children: <Widget>[
                          Text(
                            "看行程",
                            style: TextStyle(
                              color: Color(0xFF111111),
                              fontSize: 12.5,
                              fontWeight: FontWeight.w600,
                              letterSpacing: 0.1,
                            ),
                          ),
                          SizedBox(width: 2),
                          Icon(Icons.chevron_right_rounded,
                              size: 16, color: Color(0xFF111111)),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// 图片相册卡：3 列图墙（最多 6 格，第 6 格放不下时暗化「+N」），
/// 点任意缩略图直接全屏看那一张，点底栏进该组图集。
class _AlbumCard extends StatelessWidget {
  const _AlbumCard({
    required this.p,
    required this.dark,
    required this.photos,
    required this.title,
    required this.onOpenPhoto,
    required this.onOpenAll,
  });

  final MobilePalette p;
  final bool dark;
  final List<_LibItem> photos;
  final String title;
  final void Function(int index) onOpenPhoto;
  final VoidCallback onOpenAll;

  @override
  Widget build(BuildContext context) {
    final int total = photos.length;
    final int cells = total > 6 ? 6 : total;
    final int rows = (cells + 2) ~/ 3;
    return Container(
      padding: const EdgeInsets.all(6),
      decoration: _cardDeco(dark, p, radius: 22),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          ClipRRect(
            borderRadius: BorderRadius.circular(16),
            child: LayoutBuilder(
              builder: (BuildContext context, BoxConstraints c) {
                const double gap = 4;
                final double cellW = (c.maxWidth - gap * 2) / 3;
                return Column(
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    for (int r = 0; r < rows; r++) ...<Widget>[
                      if (r > 0) const SizedBox(height: gap),
                      Row(
                        children: <Widget>[
                          for (int k = 0; k < 3; k++) ...<Widget>[
                            if (k > 0) const SizedBox(width: gap),
                            _cell(cellW, r * 3 + k, cells, total),
                          ],
                        ],
                      ),
                    ],
                  ],
                );
              },
            ),
          ),
          GestureDetector(
            behavior: HitTestBehavior.opaque,
            onTap: onOpenAll,
            child: SizedBox(
              height: 36,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(8, 4, 8, 0),
                child: Row(
                  children: <Widget>[
                    Expanded(
                      child: Text(
                        title,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          color: p.textPrimary,
                          fontSize: 13.5,
                          fontWeight: FontWeight.w600,
                          letterSpacing: 0.15,
                        ),
                      ),
                    ),
                    const SizedBox(width: 10),
                    Text(
                      "$total 张图片",
                      style: TextStyle(color: p.textSecondary, fontSize: 12),
                    ),
                    const SizedBox(width: 2),
                    Icon(Icons.chevron_right_rounded,
                        size: 15, color: p.textMuted),
                  ],
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _cell(double w, int idx, int cells, int total) {
    if (idx >= cells) return SizedBox(width: w, height: 84);
    final _LibItem photo = photos[idx];
    final bool isMore = total > 6 && idx == cells - 1;
    return SizedBox(
      width: w,
      height: 84,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: () => onOpenPhoto(idx),
        child: Stack(
          fit: StackFit.expand,
          children: <Widget>[
            CachedMediaImage(
              url: photo.thumbUrl,
              fit: BoxFit.cover,
              cacheWidth: MobileLibraryPageState._cardThumbCacheWidth,
              loadingBuilder: (_) =>
                  ColoredBox(color: p.innerFieldBackground),
              errorBuilder: (_, __, ___) => Container(
                color: p.innerFieldBackground,
                alignment: Alignment.center,
                child: Icon(Icons.image_outlined, size: 22, color: p.textMuted),
              ),
            ),
            if (isMore)
              Container(
                color: Colors.black.withValues(alpha: 0.58),
                alignment: Alignment.center,
                child: Text(
                  "+${total - 5}",
                  style: const TextStyle(
                    color: Colors.white,
                    fontSize: 20,
                    fontWeight: FontWeight.w700,
                    letterSpacing: 0.3,
                  ),
                ),
              ),
            if (photo.isUserPhoto && !isMore)
              Positioned(
                left: 5,
                bottom: 5,
                child: _SrcBadge(text: photo.imageSourceLabel),
              ),
          ],
        ),
      ),
    );
  }
}

/// 文件行卡：后缀字标 + 文件名 + 大小/来源/时间 + 「打开 ↗」。
class _FileCard extends StatelessWidget {
  const _FileCard({
    required this.p,
    required this.dark,
    required this.item,
    required this.onOpen,
  });

  final MobilePalette p;
  final bool dark;
  final _LibItem item;
  final VoidCallback onOpen;

  @override
  Widget build(BuildContext context) {
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onOpen,
      child: Container(
        height: 62,
        padding: const EdgeInsets.fromLTRB(11, 0, 10, 0),
        decoration: _cardDeco(dark, p, radius: 18),
        child: Row(
          children: <Widget>[
            Container(
              width: 40,
              height: 40,
              decoration: BoxDecoration(
                color: p.accent,
                borderRadius: BorderRadius.circular(11),
              ),
              alignment: Alignment.center,
              child: Text(
                item.extLabel,
                maxLines: 1,
                style: TextStyle(
                  color: p.onAccent,
                  fontSize: 10.5,
                  fontWeight: FontWeight.w700,
                  letterSpacing: 0.4,
                ),
              ),
            ),
            const SizedBox(width: 11),
            Expanded(
              child: Column(
                mainAxisAlignment: MainAxisAlignment.center,
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    item.title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      color: p.textPrimary,
                      fontSize: 14,
                      fontWeight: FontWeight.w600,
                      height: 19 / 14,
                      letterSpacing: 0.1,
                    ),
                  ),
                  const SizedBox(height: 2),
                  Text(
                    item.fileMeta,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      color: p.textSecondary,
                      fontSize: 11.5,
                      height: 15 / 11.5,
                    ),
                  ),
                ],
              ),
            ),
            const SizedBox(width: 8),
            Container(
              height: 30,
              padding: const EdgeInsets.only(left: 11, right: 8),
              decoration: BoxDecoration(
                borderRadius: BorderRadius.circular(15),
                border: Border.all(color: _borderStrong(dark)),
              ),
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Text(
                    "打开",
                    style: TextStyle(
                      color: p.textPrimary,
                      fontSize: 12,
                      fontWeight: FontWeight.w600,
                      letterSpacing: 0.1,
                    ),
                  ),
                  const SizedBox(width: 2),
                  Icon(Icons.north_east_rounded,
                      size: 12, color: p.textPrimary.withValues(alpha: 0.7)),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// 笔记卡：便签图标块 + 标题/时间 + 正文预览一行 + 来源。
class _NoteCard extends StatelessWidget {
  const _NoteCard({
    required this.p,
    required this.dark,
    required this.item,
    required this.preview,
    required this.onOpen,
  });

  final MobilePalette p;
  final bool dark;
  final _LibItem item;
  final String preview;
  final VoidCallback? onOpen;

  @override
  Widget build(BuildContext context) {
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onOpen,
      child: Container(
        padding: const EdgeInsets.fromLTRB(12, 11, 12, 11),
        decoration: _cardDeco(dark, p, radius: 18),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Container(
              width: 38,
              height: 38,
              decoration: BoxDecoration(
                color: p.innerFieldBackground,
                borderRadius: BorderRadius.circular(11),
              ),
              alignment: Alignment.center,
              child: Icon(Icons.sticky_note_2_outlined,
                  size: 19, color: p.textPrimary),
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Row(
                    children: <Widget>[
                      Expanded(
                        child: Text(
                          item.title.isEmpty ? "未命名笔记" : item.title,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: TextStyle(
                            color: p.textPrimary,
                            fontSize: 14,
                            fontWeight: FontWeight.w600,
                            height: 19 / 14,
                            letterSpacing: 0.1,
                          ),
                        ),
                      ),
                      const SizedBox(width: 8),
                      Text(
                        item.timeShort,
                        style: TextStyle(color: p.textMuted, fontSize: 11),
                      ),
                    ],
                  ),
                  if (preview.isNotEmpty) ...<Widget>[
                    const SizedBox(height: 2),
                    Text(
                      preview,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        color: p.textSecondary,
                        fontSize: 12,
                        height: 17 / 12,
                      ),
                    ),
                  ],
                  if (item.noteMeta.isNotEmpty) ...<Widget>[
                    const SizedBox(height: 3),
                    Text(
                      item.noteMeta,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: TextStyle(
                        color: p.textMuted,
                        fontSize: 11,
                        height: 14 / 11,
                      ),
                    ),
                  ],
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// 行程卡卡面：展示目的地代表性景点照（服务端视觉终审选出的真实景区图）。
///
/// 优先用行程上烤入的封面（经升级映射自动换新）；封面缺失时按目的地向
/// 服务端活取当前封面。都拿不到才退回调用方给的占位。
class _TravelCoverTile extends StatefulWidget {
  const _TravelCoverTile({
    required this.coverUrl,
    required this.destination,
    required this.fallback,
    this.borderRadius = 10,
    this.cacheWidth = 480,
  });

  final String coverUrl;
  final String destination;
  final Widget fallback;
  final double borderRadius;
  final int cacheWidth;

  @override
  State<_TravelCoverTile> createState() => _TravelCoverTileState();
}

class _TravelCoverTileState extends State<_TravelCoverTile> {
  String _url = "";

  @override
  void initState() {
    super.initState();
    _resolve();
  }

  @override
  void didUpdateWidget(covariant _TravelCoverTile oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.coverUrl != widget.coverUrl ||
        oldWidget.destination != widget.destination) {
      _resolve();
    }
  }

  void _resolve() {
    final String raw = widget.coverUrl.trim();
    _url = raw.isEmpty ? "" : resolveTravelMediaUrl(raw);
    if (_url.isEmpty && widget.destination.trim().isNotEmpty) {
      unawaited(_loadLiveCover());
    }
  }

  /// 封面缺失（早期行程）：按目的地取服务端封面库当前值。
  Future<void> _loadLiveCover() async {
    final String? live = await TravelLiveCover.fetch(widget.destination);
    if (!mounted || live == null || live.isEmpty) return;
    setState(() => _url = live);
  }

  @override
  Widget build(BuildContext context) {
    if (_url.isEmpty) return widget.fallback;
    final Widget img = CachedMediaImage(
      url: _url,
      fit: BoxFit.cover,
      width: double.infinity,
      height: double.infinity,
      cacheWidth: widget.cacheWidth,
      filterQuality: FilterQuality.high,
      errorBuilder: (_, __, ___) => widget.fallback,
    );
    if (widget.borderRadius <= 0) return img;
    return ClipRRect(
      borderRadius: BorderRadius.circular(widget.borderRadius),
      child: img,
    );
  }
}

/// 空态插画：叠放的两张资料卡 + 图片占位 + 右下角星光圆标（纯组件绘制，
/// 跟随主题黑白灰，不依赖图片资源）。
class _EmptyArt extends StatelessWidget {
  const _EmptyArt({required this.p, required this.dark});

  final MobilePalette p;
  final bool dark;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: 132,
      height: 132,
      child: Stack(
        children: <Widget>[
          Positioned(
            left: 14,
            top: 26,
            child: Transform.rotate(
              angle: -8 * 3.141592653589793 / 180,
              child: Container(
                width: 76,
                height: 84,
                decoration: BoxDecoration(
                  color: p.innerFieldBackground,
                  borderRadius: BorderRadius.circular(16),
                ),
              ),
            ),
          ),
          Positioned(
            left: 32,
            top: 20,
            child: Container(
              width: 80,
              height: 90,
              decoration: BoxDecoration(
                color: p.surface,
                borderRadius: BorderRadius.circular(18),
                border: Border.all(color: _borderStrong(dark), width: 1.5),
              ),
              child: Column(
                mainAxisAlignment: MainAxisAlignment.center,
                children: <Widget>[
                  Icon(Icons.image_outlined, size: 32, color: p.textPrimary),
                  const SizedBox(height: 10),
                  Container(
                    width: 38,
                    height: 2.4,
                    decoration: BoxDecoration(
                      color: p.textMuted,
                      borderRadius: BorderRadius.circular(2),
                    ),
                  ),
                  const SizedBox(height: 7),
                  Container(
                    width: 26,
                    height: 2.4,
                    decoration: BoxDecoration(
                      color: p.textMuted.withValues(alpha: 0.7),
                      borderRadius: BorderRadius.circular(2),
                    ),
                  ),
                ],
              ),
            ),
          ),
          Positioned(
            right: 6,
            bottom: 6,
            child: Container(
              width: 36,
              height: 36,
              decoration: BoxDecoration(
                color: p.accent,
                shape: BoxShape.circle,
              ),
              alignment: Alignment.center,
              child: Icon(Icons.auto_awesome, size: 17, color: p.onAccent),
            ),
          ),
        ],
      ),
    );
  }
}

/// 笔记正文查看页（2026-11-23）：清单里的笔记条目此前点不动，正文也从未
/// 预载。现在正文随启动/进页预取落进 MobilePageCache，点开即从缓存秒开。
/// content 是 markdown 纯文本，用 SelectableText 直接展示（可长按复制）。
class _NoteDetailPage extends StatelessWidget {
  const _NoteDetailPage({required this.note});

  final Map<String, dynamic> note;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final String title = note["title"]?.toString().trim().isNotEmpty == true
        ? note["title"]!.toString()
        : "笔记";
    final String content = note["content"]?.toString() ?? "";
    final List<dynamic> tags =
        (note["tags"] as List<dynamic>?) ?? const <dynamic>[];
    final String category = note["category"]?.toString() ?? "";
    final String updatedAt = note["updatedAt"]?.toString() ?? "";

    return Scaffold(
      backgroundColor: p.background,
      appBar: AppBar(title: Text(title, maxLines: 1, overflow: TextOverflow.ellipsis)),
      body: ListView(
        padding: EdgeInsets.fromLTRB(
          18,
          16,
          18,
          28 + MediaQuery.paddingOf(context).bottom,
        ),
        children: [
          if (category.isNotEmpty || updatedAt.isNotEmpty)
            Text(
              <String>[
                if (category.isNotEmpty) category,
                if (updatedAt.isNotEmpty)
                  (updatedAt.length > 16 ? updatedAt.substring(0, 16) : updatedAt),
              ].join(" · "),
              style: TextStyle(color: p.textMuted, fontSize: 12),
            ),
          if (tags.isNotEmpty) ...[
            const SizedBox(height: 10),
            Wrap(
              spacing: 6,
              children: [
                for (final dynamic tag in tags)
                  Chip(
                    label: Text(tag.toString(), style: const TextStyle(fontSize: 11)),
                    visualDensity: VisualDensity.compact,
                    materialTapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  ),
              ],
            ),
          ],
          const SizedBox(height: 18),
          SelectableText(
            content.isEmpty ? "暂无正文" : content,
            style: TextStyle(
              color: p.textPrimary,
              fontSize: 14,
              height: 1.7,
            ),
          ),
        ],
      ),
    );
  }
}