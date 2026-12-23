import "dart:async";
import "dart:collection";
import "dart:convert";
import "dart:io";

import "package:crypto/crypto.dart" as crypto;
import "package:flutter/foundation.dart";
import "package:http/http.dart" as http;
import "package:path_provider/path_provider.dart";

import "../../core/config/api_config.dart";
import "../../core/services/nb_http.dart";

/// 资料库媒体「本地归档」——**第一事实源**（2026-12-01 用户定调）。
///
/// 口径：
///   - 搜图/生图的媒体字节**一定**落在手机本地，永久保存；
///   - 服务端 `data/images` 只是 7 天中转窗口（media-retention-service 到期就删）；
///   - 任何一处加载媒体，**先查本地归档**，命中即出图、零网络；
///   - 资料库清单合并本地归档：服务端已删的图仍能显示、能看原图。
///
/// 与 [MediaDiskCache] 的分工（关键，别混）：
///   - 本类 = 归档。按 actor 分区（`media_archive/<actor>/`），**不淘汰**，
///     卸载才会清；索引 `index.json` 记录「图片 → 哪次对话」以便重建卡片。
///   - MediaDiskCache = 缓存。300MB LRU，可淘汰，只服务临时展示与非图片字节。
///     `fileFor` 内部会先问本类，所以全链路自动获得「归档优先」。
///
/// 容量策略：超过 [softLimitBytes] 只告警不删除。用户要求「一定本地保存」，
/// 任何静默淘汰都等于把这条需求做废。
class MediaArchive {
  MediaArchive._();
  static final MediaArchive instance = MediaArchive._();

  /// 归档根目录（应用支持目录下）。
  static const String rootName = "media_archive";

  /// 单 actor 索引文件名。
  static const String indexName = "index.json";

  /// 软上限：只告警，不淘汰（见类注释）。
  static const int softLimitBytes = 2 * 1024 * 1024 * 1024;

  /// 单测注入点：替换真实取字节（默认 [NbHttp]）。
  @visibleForTesting
  static Future<http.Response> Function(Uri uri, Map<String, String>? headers)?
      debugFetch;

  /// 前台（屏幕正在等）并发。
  static const int _foregroundLane = 6;

  /// 后台（预取/归档）并发：压低，绝不挤占屏上正在等的图。
  static const int _prefetchLane = 4;

  static const Duration _downloadTimeout = Duration(seconds: 20);

  /// 归档目录（已就绪的 actor → Directory），供 [peek] 同步读取。
  final Map<String, Directory> _readyDirs = <String, Directory>{};
  final Map<String, Future<Directory?>> _dirFutures =
      <String, Future<Directory?>>{};

  /// actor → 索引（内存副本，落盘节流）。
  final Map<String, _ArchiveIndex> _indexes = <String, _ArchiveIndex>{};

  /// 会话内已解析的「稳定 URL → 归档文件」：翻页/重建首帧直出。
  final Map<String, File> _resolved = <String, File>{};

  /// 待补元数据的下载（sync 解析清单时登记，下载成功才进索引）。
  final Map<String, ArchiveEntry> _pendingMeta = <String, ArchiveEntry>{};

  final Map<String, Future<File?>> _inFlight = <String, Future<File?>>{};
  final _Lane _foreground = _Lane(_foregroundLane);
  final _Lane _prefetch = _Lane(_prefetchLane);

  Timer? _persistTimer;
  int _downloadCount = 0;
  int? _lastWarnedBytes;

  // ── URL 归一（唯一实现；MediaDiskCache 直接复用，避免两处漂移）─────────

  /// 缓存键里一律剔除的易变凭证参数：token 每轮续期都换，进键就等于整库作废。
  static const Set<String> _volatileParams = <String>{
    "token",
    "access_token",
    "nb_token",
    "auth",
    "userId",
  };

  /// 去掉易变凭证参数后的稳定形态（无此类参数时原样返回）。
  static String stableUrl(String url) {
    final Uri? uri = Uri.tryParse(url);
    if (uri == null || uri.queryParameters.isEmpty) return url;
    if (!uri.queryParameters.keys.any(_volatileParams.contains)) return url;
    final Map<String, String> kept = <String, String>{
      for (final MapEntry<String, String> e in uri.queryParameters.entries)
        if (!_volatileParams.contains(e.key)) e.key: e.value,
    };
    return Uri(
      scheme: uri.scheme,
      userInfo: uri.userInfo.isEmpty ? null : uri.userInfo,
      host: uri.host,
      port: uri.hasPort ? uri.port : null,
      path: uri.path,
      queryParameters: kept.isEmpty ? null : kept,
    ).toString();
  }

  /// URL → 归档键（内容无关的稳定键；同一张图恒同一键）。
  static String keyFor(String url) =>
      crypto.sha256.convert(const Utf8Encoder().convert(stableUrl(url))).toString();

  /// 哪些 URL 属于「要永久保存的媒体」。
  ///
  /// 只收资料库两类真实产物：
  ///   - `/agent/images/<actor>/` 生成图 / 图搜转存图（含 `?w=400` 缩略图）；
  ///   - `/agent/travel-media/` 行程封面。
  /// 头像、音视频、产出文件走 LRU 缓存即可，不占归档（它们不是"搜到的媒体"）。
  ///
  /// 2026-12-19：行程规划成稿里的景点实拍走 `/travel/media/assets/<poi>/`，
  /// 那是本轮 Agent 规划链路真正发给用户的图——不归档就只能吃 300MB LRU，
  /// 服务端资产清理/换机后整篇行程变裂图（「发出来过、重开就看不到了」）。
  /// 与资料库媒体同一语义：这是真实产物，进永久归档。
  static bool shouldArchive(String url) {
    final String t = url.trim();
    if (!(t.startsWith("http://") || t.startsWith("https://"))) return false;
    final Uri? uri = Uri.tryParse(t);
    final String path = uri?.path ?? "";
    // 语音条（2026-12-21）：`/agent/voice/messages/<actor>/<uuid>.mp3` 必须
    // 进永久归档。此前它只在服务端有文件、手机端纯流式播放——换设备或服务端
    // 文件异常后，历史里的语音条就点不动了。用户口径：语音也是要本地永久保存
    // 的媒体，与资料库图片同一待遇。
    return path.contains("/agent/images/") ||
        path.contains("/agent/user-images/") ||
        path.contains("/agent/travel-media/") ||
        path.contains("/travel/media/assets/") ||
        path.contains("/agent/voice/messages/");
  }

  /// 缩略图地址（服务端按需压 400px webp）。
  static String thumbUrlOf(String url) =>
      "$url${url.contains("?") ? "&" : "?"}w=400";

  /// 聊天卡片缩略图地址（2026-12-13）——预取端与消费端唯一拼接口径。
  ///
  /// 渲染侧（MediaThumbnail）与预热侧（warmMediaCards）必须共用本方法，
  /// 否则预热原图、渲染缩略图会因 stableUrl 键不同而白预热（首帧照样闪）。
  /// 只对服务端图片域（生成图 / 用户照片 / 旅行媒体）拼 ?w=400；外部图、
  /// 已带 w= 的地址原样返回。二维码由调用方跳过（缩略会糊到扫不出）。
  static String cardThumbUrl(String url) {
    final String t = url.trim();
    final Uri? uri = Uri.tryParse(t);
    if (uri == null) return t;
    final String path = uri.path;
    if (!path.contains("/agent/images/") &&
        !path.contains("/agent/user-images/") &&
        !path.contains("/agent/travel-media/")) {
      return t;
    }
    if (uri.queryParameters.containsKey("w")) return t;
    return thumbUrlOf(t);
  }

  // ── 读：归档优先 ──────────────────────────────────────────────────

  /// 同步查询已有归档文件（首帧直出用）。目录未就绪时返回 null，交由异步路径。
  File? peek(String url) {
    final String t = url.trim();
    if (!shouldArchive(t)) return null;
    final String stable = stableUrl(t);
    final File? known = _resolved[stable];
    if (known != null && _alive(known)) return known;
    if (known != null) _resolved.remove(stable);
    final Directory? dir = _readyDirs[_safeActor(ApiConfig.effectiveActorId)];
    if (dir == null) return null;
    final File candidate = File(
      "${dir.path}${Platform.pathSeparator}${_fileNameFor(keyFor(t), t)}",
    );
    if (!_alive(candidate)) return null;
    _resolved[stable] = candidate;
    return candidate;
  }

  /// 取本地归档文件；未命中则下载并**永久落归档**。失败返回 null（调用方回退）。
  Future<File?> fileFor(
    String url, {
    Map<String, String>? extraHeaders,
    Duration? timeout,
  }) =>
      _fileFor(
        url,
        prefetch: false,
        extraHeaders: extraHeaders,
        timeout: timeout,
      );

  /// 后台批量归档（启动/进资料库预热用），永不挤占前台通道。
  void warm(Iterable<String> urls) {
    final Set<String> seen = <String>{};
    for (final String raw in urls) {
      final String url = raw.trim();
      if (url.isEmpty || !seen.add(stableUrl(url))) continue;
      if (!shouldArchive(url)) continue;
      unawaited(_fileFor(url, prefetch: true));
    }
  }

  Future<File?> _fileFor(
    String url, {
    required bool prefetch,
    Map<String, String>? extraHeaders,
    Duration? timeout,
  }) {
    final String trimmed = url.trim();
    if (!shouldArchive(trimmed)) return Future<File?>.value(null);
    final String stable = stableUrl(trimmed);
    final Future<File?>? running = _inFlight[stable];
    if (running != null) return running;
    final Future<File?> fut = _fileForInner(
      trimmed,
      prefetch: prefetch,
      extraHeaders: extraHeaders,
      timeout: timeout,
    );
    _inFlight[stable] = fut;
    return fut.whenComplete(() => _inFlight.remove(stable));
  }

  Future<File?> _fileForInner(
    String url, {
    required bool prefetch,
    Map<String, String>? extraHeaders,
    Duration? timeout,
  }) async {
    final String actor = ApiConfig.effectiveActorId;
    final Directory? dir = await _dirFor(actor);
    if (dir == null) return null;
    final String stable = stableUrl(url);
    final File target = File(
      "${dir.path}${Platform.pathSeparator}${_fileNameFor(keyFor(url), url)}",
    );
    try {
      if (target.existsSync() && target.lengthSync() > 0) {
        _resolved[stable] = target;
        // 字节可能先于清单到达（聊天先渲染、清单后同步）：补写归属。
        _promoteMeta(url, actor, target);
        return target;
      }
    } catch (_) {}
    return _download(
      url,
      target,
      dir: dir,
      actor: actor,
      prefetch: prefetch,
      extraHeaders: extraHeaders,
      timeout: timeout,
    );
  }

  Future<File?> _download(
    String url,
    File target, {
    required Directory dir,
    required String actor,
    required bool prefetch,
    Map<String, String>? extraHeaders,
    Duration? timeout,
  }) async {
    final _Lane lane = prefetch ? _prefetch : _foreground;
    await lane.acquire();
    try {
      final Future<http.Response> Function(Uri, Map<String, String>?) fetch =
          debugFetch ??
              (Uri u, Map<String, String>? h) => NbHttp.get(u, headers: h);
      final http.Response resp = await fetch(Uri.parse(url), extraHeaders)
          .timeout(timeout ?? _downloadTimeout);
      if (resp.statusCode != 200 || resp.bodyBytes.isEmpty) return null;
      final File tmp = File("${target.path}.part");
      await tmp.writeAsBytes(resp.bodyBytes, flush: true);
      try {
        await tmp.rename(target.path);
      } catch (_) {
        await tmp.copy(target.path);
        try {
          await tmp.delete();
        } catch (_) {}
      }
      _resolved[stableUrl(url)] = target;
      _promoteMeta(url, actor, target);
      unawaited(_maybeWarnCapacity(dir));
      return target;
    } catch (e) {
      debugPrint("[MediaArchive] 归档下载失败(回退缓存/网络): $e");
      return null;
    } finally {
      lane.release();
    }
  }

  /// 下载成功后把「清单里登记过的元数据」提升为正式索引条目。
  /// 没有元数据的（聊天里直接渲染的工具图）只落字节，不进资料库索引。
  void _promoteMeta(String url, String actor, File file) {
    final String key = keyFor(url);
    final ArchiveEntry? meta = _pendingMeta[key];
    if (meta == null) return;
    final _ArchiveIndex? idx = _indexes[_safeActor(actor)];
    if (idx == null) return;
    int size = meta.size;
    try {
      size = file.lengthSync();
    } catch (_) {}
    idx.entries[key] = meta.copyWith(size: size);
    idx.dirty = true;
    _schedulePersist(actor);
  }

  // ── 清单同步（资料库 → 归档）──────────────────────────────────────

  /// 用 `/api/library/items` 的响应把图片全部归档，并登记「图 → 对话」归属。
  ///
  /// 只增不删：服务端清掉 7 天前的图后，本地索引仍保留条目，资料库照样能看到。
  /// 返回本次归档成功的张数（测试断言用）。
  Future<int> syncFromLibrary(
    Map<String, dynamic> body, {
    required String httpBase,
  }) async {
    final Object? rawGroups = body["groups"];
    if (rawGroups is! List) return 0;
    final String actor = ApiConfig.effectiveActorId;
    final Directory? dir = await _dirFor(actor);
    if (dir == null) return 0;
    final _ArchiveIndex idx = await _loadIndex(actor, dir);

    final List<String> originals = <String>[];
    final List<String> thumbs = <String>[];
    final Set<String> seen = <String>{};

    for (final dynamic g in rawGroups) {
      if (g is! Map) continue;
      final String groupKey = g["sessionId"]?.toString() ?? "";
      final String groupTitle = g["title"]?.toString() ?? "";
      final Object? items = g["items"];
      if (items is! Map) continue;
      final Object? images = items["images"];
      if (images is! List) continue;
      for (final dynamic img in images) {
        if (img is! Map) continue;
        final String rel = img["url"]?.toString().trim() ?? "";
        if (rel.isEmpty) continue;
        final String abs = rel.startsWith("http") ? rel : "$httpBase$rel";
        if (!shouldArchive(abs)) continue;
        final String name = img["name"]?.toString().trim() ?? _nameOf(abs);
        final DateTime at = DateTime.tryParse(
              img["updatedAt"]?.toString() ?? "",
            ) ??
            DateTime.now();
        final int size = (img["size"] as num?)?.toInt() ?? 0;
        final String key = keyFor(abs);
        final ArchiveEntry? existing = idx.entries[key];
        final ArchiveEntry meta = ArchiveEntry(
          url: rel,
          name: name,
          sessionId: groupKey,
          groupTitle: groupTitle,
          updatedAt: at,
          size: size > 0 ? size : (existing?.size ?? 0),
          original: existing?.original ?? _fileNameFor(key, abs),
          thumb: existing?.thumb ?? "",
        );
        _pendingMeta[key] = meta;
        // 字节可能早已落盘（聊天先渲染过）：直接登记，不必等下载。
        final File local =
            File("${dir.path}${Platform.pathSeparator}${meta.original}");
        if (_alive(local)) {
          idx.entries[key] = meta.copyWith(size: local.lengthSync());
          idx.dirty = true;
        }
        if (seen.add(stableUrl(abs))) originals.add(abs);
        final String thumb = thumbUrlOf(abs);
        if (seen.add(stableUrl(thumb))) thumbs.add(thumb);
      }
    }

    if (originals.isEmpty) return 0;
    // 先原图后缩略图；两批都走后台通道，不阻塞界面。
    await _runAll(originals, prefetch: true);
    await _runAll(thumbs, prefetch: true);

    // 缩略图文件名回填（缩略图条目单独下载，文件名按自身 key 算）。
    for (final String t in thumbs) {
      final String origKey = keyFor(t.replaceAll(RegExp(r"[?&]w=400$"), ""));
      final String thumbKey = keyFor(t);
      final ArchiveEntry? entry = idx.entries[origKey];
      if (entry == null) continue;
      final File f = File(
        "${dir.path}${Platform.pathSeparator}${_fileNameFor(thumbKey, t)}",
      );
      if (!f.existsSync()) continue;
      idx.entries[origKey] = entry.copyWith(thumb: _fileNameFor(thumbKey, t));
      idx.dirty = true;
    }
    if (idx.dirty) await _persist(actor);
    return idx.entries.length;
  }

  /// 一次性全部入队，由 [_Lane] 控并发（逐个 await 会把 4 路压成 1 路串行）。
  Future<void> _runAll(List<String> urls, {required bool prefetch}) async {
    await Future.wait(<Future<File?>>[
      for (final String u in urls) _fileFor(u, prefetch: prefetch),
    ]);
  }

  // ── 资料库重建 ────────────────────────────────────────────────────

  /// 本地归档按「对话」聚合（服务端已删的图靠这里补回资料库）。
  Future<List<ArchiveGroup>> groups() async {
    final String actor = ApiConfig.effectiveActorId;
    final Directory? dir = await _dirFor(actor);
    if (dir == null) return const <ArchiveGroup>[];
    final _ArchiveIndex idx = await _loadIndex(actor, dir);
    final Map<String, ArchiveGroup> map = <String, ArchiveGroup>{};
    for (final MapEntry<String, ArchiveEntry> e in idx.entries.entries) {
      final ArchiveEntry entry = e.value;
      if (!_entryAlive(dir, entry)) continue;
      final ArchiveGroup g = map.putIfAbsent(
        entry.sessionId,
        () => ArchiveGroup(
          sessionId: entry.sessionId,
          title: entry.groupTitle,
          updatedAt: entry.updatedAt,
        ),
      );
      if (g.title.isEmpty && entry.groupTitle.isNotEmpty) {
        g.title = entry.groupTitle;
      }
      if (entry.updatedAt.isAfter(g.updatedAt)) g.updatedAt = entry.updatedAt;
      g.images.add(entry);
    }
    final List<ArchiveGroup> out = map.values.toList();
    for (final ArchiveGroup g in out) {
      g.images.sort((a, b) => b.updatedAt.compareTo(a.updatedAt));
    }
    out.sort((a, b) {
      // 「历史记录」（sessionId 为空）永远排最后，与服务端口径一致。
      if (a.sessionId.isEmpty != b.sessionId.isEmpty) {
        return a.sessionId.isEmpty ? 1 : -1;
      }
      return b.updatedAt.compareTo(a.updatedAt);
    });
    return out;
  }

  /// 把本地归档并进服务端清单，返回可直接上屏的 body（纯数据，无 UI 依赖）。
  ///
  /// 规则：
  ///   - 同 `sessionId` 的组：图片按文件名并集，归档只补缺（服务端数据优先）；
  ///   - 服务端整组都没了（7 天清理后图片全灭）：用归档重建该组；
  ///   - 排序：非历史组按 updatedAt 新→旧，「历史记录」组永远最后。
  ///
  /// 传入空 body 即「只看本地归档」，供资料库首屏与离线态使用。
  Future<Map<String, dynamic>> mergedLibraryBody(
    Map<String, dynamic> serverBody,
  ) async {
    final List<ArchiveGroup> archived = await groups();
    final List<Map<String, dynamic>> merged = <Map<String, dynamic>>[];
    final Object? rawGroups = serverBody["groups"];
    if (rawGroups is List) {
      for (final dynamic g in rawGroups) {
        if (g is! Map) continue;
        try {
          merged.add(
            (jsonDecode(jsonEncode(g)) as Map).cast<String, dynamic>(),
          );
        } catch (_) {
          // 脏数据跳过，单组坏不挡整页
        }
      }
    }
    final Map<String, Map<String, dynamic>> byKey =
        <String, Map<String, dynamic>>{
      for (final Map<String, dynamic> g in merged)
        (g["sessionId"]?.toString() ?? ""): g,
    };
    for (final ArchiveGroup a in archived) {
      final Map<String, dynamic>? target = byKey[a.sessionId];
      if (target == null) {
        final Map<String, dynamic> created = <String, dynamic>{
          "sessionId": a.sessionId,
          "title": a.title,
          "updatedAt": a.updatedAt.toIso8601String(),
          "items": <String, dynamic>{
            "images": <dynamic>[
              for (final ArchiveEntry e in a.images) _imageJsonOf(e),
            ],
          },
        };
        byKey[a.sessionId] = created;
        merged.add(created);
        continue;
      }
      final Object? items = target["items"];
      if (items is! Map) continue;
      final List<dynamic> images =
          (items["images"] as List<dynamic>?) ?? <dynamic>[];
      final Set<String> have = <String>{
        for (final dynamic i in images)
          if (i is Map) i["name"]?.toString() ?? "",
      };
      for (final ArchiveEntry e in a.images) {
        if (e.name.isEmpty || have.contains(e.name)) continue;
        images.add(_imageJsonOf(e));
        have.add(e.name);
      }
      items["images"] = images;
      if (a.updatedAt.isAfter(_isoOf(target["updatedAt"]))) {
        target["updatedAt"] = a.updatedAt.toIso8601String();
      }
    }
    merged.sort((Map<String, dynamic> a, Map<String, dynamic> b) {
      final bool ah = (a["sessionId"]?.toString() ?? "").isEmpty;
      final bool bh = (b["sessionId"]?.toString() ?? "").isEmpty;
      if (ah != bh) return ah ? 1 : -1;
      return _isoOf(b["updatedAt"]).compareTo(_isoOf(a["updatedAt"]));
    });
    return <String, dynamic>{...serverBody, "groups": merged};
  }

  /// 归档条目 → 与服务端 `listImages` 同形的 JSON（客户端解析逻辑零改动）。
  static Map<String, dynamic> _imageJsonOf(ArchiveEntry e) => <String, dynamic>{
        "name": e.name,
        "url": e.url,
        "updatedAt": e.updatedAt.toIso8601String(),
        "size": e.size,
      };

  static DateTime _isoOf(Object? raw) =>
      DateTime.tryParse(raw?.toString() ?? "") ??
      DateTime.fromMillisecondsSinceEpoch(0);

  /// 某条归档是否已被下载到本地（文件存在且非空）。
  bool _entryAlive(Directory dir, ArchiveEntry entry) {
    if (entry.original.isEmpty) return false;
    final File f = File("${dir.path}${Platform.pathSeparator}${entry.original}");
    return _alive(f);
  }

  // ── 目录 / 索引 ───────────────────────────────────────────────────

  static String _safeActor(String actorId) =>
      actorId.replaceAll(RegExp(r"[^A-Za-z0-9_-]"), "_");

  Future<Directory?> _dirFor(String actorId) {
    final String safe = _safeActor(actorId);
    return _dirFutures[safe] ??= () async {
      try {
        final Directory? base = await _baseDir();
        if (base == null) return null;
        final Directory dir = Directory(
          "${base.path}${Platform.pathSeparator}$rootName"
          "${Platform.pathSeparator}$safe",
        );
        if (!dir.existsSync()) dir.createSync(recursive: true);
        _readyDirs[safe] = dir;
        return dir;
      } catch (e) {
        debugPrint("[MediaArchive] 归档目录不可用(降级缓存): $e");
        return null;
      }
    }();
  }

  /// 归档根目录（用户口径：要「本地文件夹」，不是系统相册）。
  ///
  /// Android 优先 `getExternalStorageDirectory()`：
  ///   `/storage/emulated/0/Android/data/com.nextbot.app/files/media_archive/`
  /// —— 属于应用外部私有目录，**不需要任何存储权限**，USB 连电脑 / 第三方
  /// 文件管理器可以翻到、拷出来；卸载即随应用清除。
  /// 私有沙盒（`/data/user/0/...`）在文件管理器里不可见，不作为首选；
  /// 外部存储不可用（未挂载/桌面端不支持）时回退到应用支持目录。
  Future<Directory?> _baseDir() async {
    try {
      final Directory? external = await getExternalStorageDirectory();
      if (external != null) return external;
    } catch (_) {
      // 桌面端 / iOS 不支持 → 回退
    }
    try {
      return await getApplicationSupportDirectory();
    } catch (_) {
      return null;
    }
  }

  Future<_ArchiveIndex> _loadIndex(String actor, Directory dir) async {
    final String safe = _safeActor(actor);
    final _ArchiveIndex? cached = _indexes[safe];
    if (cached != null && cached.loaded) return cached;
    final _ArchiveIndex idx = cached ?? _ArchiveIndex();
    final File file = File("${dir.path}${Platform.pathSeparator}$indexName");
    try {
      if (file.existsSync()) {
        final Object? decoded = jsonDecode(await file.readAsString());
        if (decoded is Map<String, dynamic>) {
          final Object? entries = decoded["entries"];
          if (entries is Map<String, dynamic>) {
            for (final MapEntry<String, dynamic> e in entries.entries) {
              final Object? raw = e.value;
              if (raw is Map<String, dynamic>) {
                final ArchiveEntry? entry = ArchiveEntry.fromJson(raw);
                if (entry != null) idx.entries[e.key] = entry;
              }
            }
          }
        }
      }
    } catch (e) {
      debugPrint("[MediaArchive] 索引读取失败(重建): $e");
    }
    idx.loaded = true;
    _indexes[safe] = idx;
    return idx;
  }

  void _schedulePersist(String actor) {
    _persistTimer?.cancel();
    _persistTimer = Timer(const Duration(milliseconds: 400), () {
      unawaited(_persist(actor));
    });
  }

  Future<void> _persist(String actor) async {
    final String safe = _safeActor(actor);
    final _ArchiveIndex? idx = _indexes[safe];
    final Directory? dir = _readyDirs[safe];
    if (idx == null || dir == null || !idx.dirty) return;
    idx.dirty = false;
    final File file = File("${dir.path}${Platform.pathSeparator}$indexName");
    final File tmp = File("${file.path}.tmp");
    try {
      final Map<String, dynamic> payload = <String, dynamic>{
        "version": 1,
        "updatedAt": DateTime.now().toIso8601String(),
        "entries": <String, dynamic>{
          for (final MapEntry<String, ArchiveEntry> e in idx.entries.entries)
            e.key: e.value.toJson(),
        },
      };
      await tmp.writeAsString(jsonEncode(payload), flush: true);
      await tmp.rename(file.path);
    } catch (e) {
      idx.dirty = true;
      debugPrint("[MediaArchive] 索引写入失败: $e");
    }
  }

  /// 单测/退出前强制落盘。
  Future<void> flush() async {
    _persistTimer?.cancel();
    if (_indexes.isEmpty) return;
    for (final String safe in _indexes.keys.toList()) {
      final _ArchiveIndex idx = _indexes[safe]!;
      if (!idx.dirty) continue;
      await _persist(safe);
    }
  }

  /// 单测：清空内存态并重置目录（切换临时目录后必须调用）。
  @visibleForTesting
  void resetForTest() {
    _persistTimer?.cancel();
    _readyDirs.clear();
    _dirFutures.clear();
    _indexes.clear();
    _resolved.clear();
    _pendingMeta.clear();
    _inFlight.clear();
    _downloadCount = 0;
    _lastWarnedBytes = null;
  }

  /// 归档目录当前占用（软上限告警 / 诊断用）。
  Future<int> usageBytes() async {
    final Directory? dir = await _dirFor(ApiConfig.effectiveActorId);
    if (dir == null) return 0;
    int total = 0;
    try {
      for (final FileSystemEntity e in dir.listSync()) {
        if (e is File && !e.path.endsWith(".part")) {
          try {
            total += e.lengthSync();
          } catch (_) {}
        }
      }
    } catch (_) {}
    return total;
  }

  Future<void> _maybeWarnCapacity(Directory dir) async {
    _downloadCount += 1;
    if (_downloadCount % 32 != 0) return;
    int total = 0;
    try {
      for (final FileSystemEntity e in dir.listSync()) {
        if (e is File && !e.path.endsWith(".part")) {
          try {
            total += e.lengthSync();
          } catch (_) {}
        }
      }
    } catch (_) {
      return;
    }
    if (total <= softLimitBytes) return;
    if (_lastWarnedBytes == total) return;
    _lastWarnedBytes = total;
    debugPrint(
      "[MediaArchive] 归档已超软上限（${(total / 1024 / 1024).toStringAsFixed(0)}MB）"
      "——按用户口径不淘汰，仅告警",
    );
  }

  // ── 小工具 ────────────────────────────────────────────────────────

  static const Set<String> _knownExt = <String>{
    "png",
    "jpg",
    "jpeg",
    "webp",
    "gif",
    "bmp",
    // 语音（2026-12-21）：归档文件保留真实扩展名，播放侧按扩展名给格式提示。
    "mp3",
    "m4a",
    "aac",
    "wav",
    "ogg",
  };

  static String _extOf(String url) {
    final Uri? uri = Uri.tryParse(url);
    final String path = uri?.path ?? url;
    final int dot = path.lastIndexOf(".");
    if (dot < 0 || dot < path.length - 6) return "";
    final String ext = path.substring(dot + 1).toLowerCase();
    return _knownExt.contains(ext) ? ".$ext" : "";
  }

  /// 缩略图 URL（服务端 `?w=400` sharp 输出，内容是 webp）。
  static bool _isThumbUrl(String url) => RegExp(r"[?&]w=\d+$").hasMatch(url);

  static String _fileNameFor(String key, String url) =>
      _isThumbUrl(url) ? "$key.webp" : "$key${_extOf(url)}";

  static String _nameOf(String url) {
    final Uri? uri = Uri.tryParse(url);
    final String path = uri?.path ?? url;
    final int slash = path.lastIndexOf("/");
    return slash >= 0 ? path.substring(slash + 1) : path;
  }

  static bool _alive(File f) {
    try {
      return f.existsSync() && f.lengthSync() > 0;
    } catch (_) {
      return false;
    }
  }
}

/// 一条归档记录（图片 → 归属对话 + 本地文件名）。
class ArchiveEntry {
  const ArchiveEntry({
    required this.url,
    required this.name,
    required this.sessionId,
    required this.groupTitle,
    required this.updatedAt,
    required this.size,
    required this.original,
    this.thumb = "",
  });

  /// 服务端清单里的相对地址（`/agent/images/<actor>/<name>`）。
  final String url;

  /// 原始文件名。
  final String name;

  /// 服务端 groups[].sessionId（可能含 `\u241E turn \u241E` 轮次后缀）。
  final String sessionId;

  /// 卡片标题（用户请求原文片段）。
  final String groupTitle;

  final DateTime updatedAt;
  final int size;

  /// 归档目录内的原图文件名。
  final String original;

  /// 归档目录内的缩略图文件名（可空）。
  final String thumb;

  ArchiveEntry copyWith({int? size, String? thumb, String? groupTitle}) =>
      ArchiveEntry(
        url: url,
        name: name,
        sessionId: sessionId,
        groupTitle: groupTitle ?? this.groupTitle,
        updatedAt: updatedAt,
        size: size ?? this.size,
        original: original,
        thumb: thumb ?? this.thumb,
      );

  Map<String, dynamic> toJson() => <String, dynamic>{
        "url": url,
        "name": name,
        "sessionId": sessionId,
        "groupTitle": groupTitle,
        "updatedAt": updatedAt.toIso8601String(),
        "size": size,
        "original": original,
        if (thumb.isNotEmpty) "thumb": thumb,
      };

  static ArchiveEntry? fromJson(Map<String, dynamic> json) {
    final String url = json["url"]?.toString() ?? "";
    final String original = json["original"]?.toString() ?? "";
    if (url.isEmpty || original.isEmpty) return null;
    return ArchiveEntry(
      url: url,
      name: json["name"]?.toString() ?? "",
      sessionId: json["sessionId"]?.toString() ?? "",
      groupTitle: json["groupTitle"]?.toString() ?? "",
      updatedAt:
          DateTime.tryParse(json["updatedAt"]?.toString() ?? "") ??
              DateTime.fromMillisecondsSinceEpoch(0),
      size: (json["size"] as num?)?.toInt() ?? 0,
      original: original,
      thumb: json["thumb"]?.toString() ?? "",
    );
  }
}

/// 本地归档按对话聚合出的一组（供资料库补位）。
class ArchiveGroup {
  ArchiveGroup({
    required this.sessionId,
    required this.title,
    required this.updatedAt,
  });

  final String sessionId;
  String title;
  DateTime updatedAt;
  final List<ArchiveEntry> images = <ArchiveEntry>[];
}

class _ArchiveIndex {
  bool loaded = false;
  bool dirty = false;
  final Map<String, ArchiveEntry> entries = <String, ArchiveEntry>{};
}

/// 与 MediaDiskCache 同款双通道闸门（本文件自带，避免循环依赖）。
class _Lane {
  _Lane(this.limit);

  final int limit;
  int _active = 0;
  final Queue<Completer<void>> _waiters = Queue<Completer<void>>();

  Future<void> acquire() async {
    if (_active < limit) {
      _active += 1;
      return;
    }
    final Completer<void> waiter = Completer<void>();
    _waiters.add(waiter);
    await waiter.future;
  }

  void release() {
    if (_waiters.isNotEmpty) {
      _waiters.removeFirst().complete();
    } else if (_active > 0) {
      _active -= 1;
    }
  }
}
