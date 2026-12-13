import "dart:async";
import "dart:convert" show utf8;
import "dart:io";

import "package:crypto/crypto.dart" show sha256;
import "package:flutter/foundation.dart" show ValueListenable, ValueNotifier;
import "package:flutter/painting.dart" show FileImage;
import "package:path_provider/path_provider.dart";

import "../config/api_config.dart";

/// 数字人形象的用户自定义头像（本地文件）。
///
/// 默认展示内置的 Muse 模型形象；用户点「换头像」后把图片落到 app support 目录，
/// 并通过 [path] 通知头像框与右侧面板即时重建。这样不依赖浏览器/WebView，
/// 也不依赖 8765 服务在线——用户选哪张就立刻显示哪张。
///
/// **User ID 隔离（2026-12-08）**：本地素材按 actor 分目录存放
/// （`digital-human-avatars/<sha256(actorId) 前 16 位>/`），原图、cutout、
/// 更换历史全部在该目录内。切换账号/登出只扫描当前 actor 的目录——A 账号的
/// 头像不会出现在 B 账号下，也不会被当成 B 的本地素材补推上云端。
class DigitalHumanAvatarStore {
  DigitalHumanAvatarStore._() {
    _loadedActor = ApiConfig.effectiveActorId;
    unawaited(_loadExisting());
  }

  static final DigitalHumanAvatarStore instance = DigitalHumanAvatarStore._();

  static const String _fileName = "digital-human-avatar.png";

  /// 本地素材当前归属的 actor（User ID）。所有文件路径都由它派生；
  /// 登录/登出/换账号后由 [switchActor] 切换并重扫。
  String _loadedActor = "";

  /// 每个 actor 一个子目录（app support 下），目录名 = sha256(actor) 前 16 位。
  static const String _rootDirName = "digital-human-avatars";

  /// 正在进行的身份切换（并发调用共用同一份，避免两次重扫交错）。
  Future<void>? _switchInFlight;

  /// 抠好背景的静态兜底图（渲染帧 × alpha 蒙版合成，与实时层同构图）。
  ///
  /// 为什么需要：`_fileName` 存的是用户上传**原图**（白底/原背景），面板刚
  /// 打开、实时流还没出第一帧时会先显示它——看起来像"刚抠完没处理"。
  /// cutout 与实时帧同坐标系（都是服务端渲染帧），显示效果零跳变。
  ///
  /// 只抠一次（2026-12-01 用户定调）：抠图是按原图内容哈希持久化的——
  /// 文件名 `digital-human-avatar-cutout-<hash16>.png`。原图字节不变
  /// （App 重启、数字人服务重启、蒙版 rev 重排都不影响）就永远命中已落盘
  /// 的 cutout，绝不重抠；换头像（原图变了）才作废重抠。唯一写入方是
  /// DigitalHumanLiveView 收到帧+蒙版后的离屏合成。
  static const String _cutoutFileStem = "digital-human-avatar-cutout";
  static const int _cutoutHashLen = 16;

  /// 端上高清抠图文件后缀（2026-12-07）：与 [setCutoutBytes] 的服务端 512
  /// 渲染帧抠图**分开落盘**。此前两版共用同一个文件，服务端同步一到位就
  /// 覆盖端上版（1024 全图）——服务没开时静态层只能显示 512 版，电脑端
  /// 大面板放大后很糊（用户反馈）。现在端上版存 `-local.png` 永不被覆盖：
  /// 服务没开（实时层不存在、无同构图诉求）时静态层优先显示它。
  static const String _localCutoutSuffix = "-local";

  /// 端上抠图配方版本（2026-12-13）：羽化/引导滤波参数在
  /// DigitalHumanLocalMatte 里调整后，这里必须 +1——文件名带上版本号，旧
  /// 产物自然不再命中 hasLocalCutoutForSource，从而按新参数重抠。
  /// 否则用户设备上已有的 -local 抠图会永远命中，改了参数也看不到效果。
  static const int _localCutoutRecipe = 2;

  static String _localCutoutNameFor(String hash) =>
      "$_cutoutFileStem-${hash.substring(0, _cutoutHashLen)}"
      "$_localCutoutSuffix-r$_localCutoutRecipe.png";

  /// 更换历史目录（2026-12-04 用户定调）：每次换头像前，上一代原图归档到
  /// 这里（`<时间戳>-<hash16>.png`）。抠图素材按原图哈希内容寻址、常驻
  /// app support 根目录，永不因换头像被删——静态展示直接按情况从本地
  /// 历史拉取，不依赖数字人服务在线。
  static const String _historyDirName = "avatar-history";

  final ValueNotifier<String?> _path = ValueNotifier<String?>(null);

  final ValueNotifier<String?> _cutoutPath = ValueNotifier<String?>(null);

  /// 端上高清抠图（全图 1024 长边）路径，对应当前头像原图哈希。
  /// 与 [_cutoutPath]（服务端 512 渲染帧抠图）互不覆盖，见 [_localCutoutSuffix]。
  final ValueNotifier<String?> _localCutoutPath = ValueNotifier<String?>(null);

  /// cutout 文件内容版本（2026-12-06；2026-12-07 起端上/服务端两版分文件）。
  ///
  /// 同一个路径的文件被重写（服务端 cutout 重拉覆盖 / 端上高清版落盘）时，
  /// `_cutoutPath` / `_localCutoutPath` 值不变、Flutter 图片缓存也仍命中旧
  /// 解码，静态层会一直显示旧内容。每次写盘后自增版本，静态层把它拼进
  /// Image key（配合缓存 evict）才会真正换成新版。
  final ValueNotifier<int> _cutoutVersion = ValueNotifier<int>(0);

  /// 更换历史里最新一张抠好的静态素材（任意一代头像，按文件修改时间取最新）。
  ///
  /// 用途：当前头像还没抠好（比如服务离线时换的头像）时，静态层显示这一
  /// 张，保证「该抠图的一样抠图、该展现的一样展现出来」——服务开不开都
  /// 一样。**只指向真正的透明 cutout**：历史原图未抠时这里为 null，静态层
  /// 宁可不显示也不把白底原图糊上屏。
  final ValueNotifier<String?> _fallbackCutoutPath =
      ValueNotifier<String?>(null);

  /// 更换历史里最新一张原图（`avatar-history/<时间戳>-<hash16>.png`）。
  ///
  /// 优先级低于 [fallbackCutoutPath]：历史原图还没抠图时先显示它，
  /// 端上抠图完成后再切到 [fallbackCutoutPath]。只在本地没有任何当前头像
  /// 时才会用到（例如换机后 App 数据清空、服务又离线）。
  final ValueNotifier<String?> _fallbackSourcePath =
      ValueNotifier<String?>(null);

  /// 本地原图内容的 sha256（内存缓存，避免逐帧读盘哈希）。
  String? _sourceHash;

  /// 当前 cutout 是用哪一版原图抠的（与 [_sourceHash] 相同即命中）。
  String? _cutoutSourceHash;

  /// 当前 cutout 是按服务端哪一版蒙版（mask_rev）合成的。
  ///
  /// 2026-12-04：抠图管线升级（v3 去黑影）时同一张原图会重新注册，
  /// 原图哈希不变 → 只按哈希判「已最新」会让客户端永远用旧黑环抠图。
  /// cutout 必须同时按（原图哈希 + 蒙版 rev）双条件判新，rev 对不上
  /// 就重拉。内存态：冷启动为 null，首个 ready 就会触发一次重拉。
  int? _cutoutMaskRev;

  /// 首次扫描本地头像完成：冷启动同步头像时必须先等它，否则
  /// [currentPath] 还是 null，会误判为「没换过头像」而跳过上传。
  final Completer<void> _ready = Completer<void>();

  Future<void> get ready => _ready.future;

  ValueListenable<String?> get path => _path;

  String? get currentPath => _path.value;

  ValueListenable<String?> get cutoutPath => _cutoutPath;

  /// 端上高清抠图路径（当前头像；null = 还没端上抠过）。
  ValueListenable<String?> get localCutoutPath => _localCutoutPath;

  /// cutout 文件内容版本（同一路径被重写时递增，供静态层强制重载）。
  ValueListenable<int> get cutoutVersion => _cutoutVersion;

  /// 当前 cutout 内容版本号（拼进 Image key，内容重写后强制重新解码）。
  int get cutoutRevision => _cutoutVersion.value;

  /// 更换历史里最新的抠图素材路径（可能属于上一代头像）。
  ValueListenable<String?> get fallbackCutoutPath => _fallbackCutoutPath;

  /// 更换历史里最新的原图路径（没有当前头像时用于静态兜底）。
  ValueListenable<String?> get fallbackSourcePath => _fallbackSourcePath;

  /// 端上抠图的目标：当前头像优先，没有当前头像时取最近一张历史原图。
  String? get matteTargetPath => _path.value ?? _fallbackSourcePath.value;

  /// 最近一张历史原图（供端上抠图 / 静态兜底使用）。
  String? get latestHistoryPath => _fallbackSourcePath.value;

  /// 当前 cutout 对应的服务端蒙版 rev（null = 未知/旧版落盘，需重拉）。
  int? get cutoutMaskRev => _cutoutMaskRev;

  /// 本地原图内容哈希；null = 没换过头像（内置形象本就是抠图，无需合成）。
  String? get sourceHash => _sourceHash;

  /// cutout 是否已存在且对应当前原图：抠过一次且原图没变 → 永不重抠。
  bool get cutoutUpToDate =>
      _cutoutPath.value != null &&
      _cutoutSourceHash != null &&
      _cutoutSourceHash == _sourceHash;

  /// 当前 actor 的素材目录（原图、cutout、更换历史都在里面）。
  Future<Directory> get _actorDir async {
    final Directory base = await getApplicationSupportDirectory();
    final String hash = sha256.convert(utf8.encode(_loadedActor)).toString();
    return Directory(
      "${base.path}${Platform.pathSeparator}$_rootDirName"
      "${Platform.pathSeparator}${hash.substring(0, _cutoutHashLen)}",
    );
  }

  Future<File> get _file async {
    final Directory dir = await _actorDir;
    return File("${dir.path}${Platform.pathSeparator}$_fileName");
  }

  /// 身份切换对账：当前身份与内存中素材归属不一致时，重扫新 actor 的目录。
  ///
  /// 登录成功、退出登录、切换账号后都必须调用（[_ready] 完成后才生效）。
  /// 重扫会清空全部指针再按新目录重建，保证上一账号的头像既不被显示，
  /// 也不被当作本账号的本地素材参与云端补推。
  Future<void> switchActor() async {
    await _ready.future;
    final String actor = ApiConfig.effectiveActorId;
    if (actor == _loadedActor) return;
    final Future<void>? running = _switchInFlight;
    if (running != null) return running;
    final Future<void> task = _reload(actor);
    _switchInFlight = task;
    try {
      await task;
    } finally {
      _switchInFlight = null;
    }
  }

  Future<void> _reload(String actor) async {
    _loadedActor = actor;
    _sourceHash = null;
    _cutoutSourceHash = null;
    _cutoutMaskRev = null;
    _path.value = null;
    _cutoutPath.value = null;
    _localCutoutPath.value = null;
    _fallbackCutoutPath.value = null;
    _fallbackSourcePath.value = null;
    await _loadExisting();
  }

  static String _cutoutNameFor(String hash) =>
      "$_cutoutFileStem-${hash.substring(0, _cutoutHashLen)}.png";

  Future<File> get _cutoutFile async {
    final String? hash = _sourceHash;
    if (hash == null) throw StateError("未设置自定义头像，无法定位 cutout");
    final Directory dir = (await _file).parent;
    return File("${dir.path}${Platform.pathSeparator}${_cutoutNameFor(hash)}");
  }

  Future<void> _loadExisting() async {
    try {
      final File file = await _file;
      final bool exists = await file.exists();
      if (exists) {
        // 原图哈希只算这一次（启动期），之后全部走内存缓存。
        final String sourceHash = _hashOf(await file.readAsBytes());
        _sourceHash = sourceHash;
        // cutout 文件名只带哈希前 [_cutoutHashLen] 位（见 _cutoutNameFor），
        // 比对必须用同长度前缀——此前拿 16 位文件名片段比 64 位完整 sha256，
        // 永远不相等，导致每次冷启动都误判「没抠过」而重抠一遍。
        final String hash16 = sourceHash.substring(0, _cutoutHashLen);
        // 找回上次抠好的 cutout：文件名里带原图哈希，哈希对得上才认。
        // 对不上的（旧头像遗留）不再删除（2026-12-04 更换历史定调）——
        // 它们是历史素材，静态层在当前头像没抠好时按修改时间取最新一张兜底。
        final Directory dir = file.parent;
        if (await dir.exists()) {
          await for (final FileSystemEntity entity in dir.list()) {
            final String name = entity.uri.pathSegments.last;
            if (!name.startsWith("$_cutoutFileStem-") ||
                !name.endsWith(".png")) {
              continue;
            }
            final String embedded = name.substring(
              "$_cutoutFileStem-".length,
              name.length - ".png".length,
            );
            if (embedded == hash16) {
              _cutoutSourceHash = sourceHash;
              _cutoutPath.value = entity.path;
            }
          }
        }
        // 端上高清版按哈希独立找回（-local 文件不会命中上面的精确匹配）。
        final File localCutout = File(
          "${dir.path}${Platform.pathSeparator}${_localCutoutNameFor(sourceHash)}",
        );
        if (await localCutout.exists()) _localCutoutPath.value = localCutout.path;
      }
      // 顺序关键：cutout 指针先就位、再发布 path。ValueNotifier 是同步通知，
      // 先发 path 再异步扫 cutout 会让头像框先渲染一帧未抠原图（白底），
      // 冷启动那一下白闪就是这么来的——两边都设好再发，监听方一次到位。
      if (exists) _path.value = file.path;
      unawaited(_refreshFallbackCutout());
    } catch (_) {
      // 测试环境/无目录权限：保持内置形象即可。
    } finally {
      if (!_ready.isCompleted) _ready.complete();
    }
  }

  static String _hashOf(List<int> bytes) =>
      sha256.convert(bytes).toString();

  /// 服务端当前头像同步（2026-12-05 用户定调：手机/电脑双端自动同步）。
  ///
  /// - 字节与本机当前原图一致 → 什么都不做（避免重复归档历史）；
  /// - 不一致 → 落盘为新当前头像，上一代原图归档进 `avatar-history/`。
  ///
  /// 返回是否真的换了头像。
  ///
  /// [expectedActor]：这批字节归属的 actor（云端拉取时传入）。扫描/切换后
  /// 当前身份已不是它，就丢弃——网络回来的数据绝不能写进另一个账号目录。
  Future<bool> adoptIfChanged(List<int> bytes, {String? expectedActor}) async {
    if (bytes.isEmpty) return false;
    await switchActor();
    if (expectedActor != null && _loadedActor != expectedActor) return false;
    if (_hashOf(bytes) == _sourceHash) return false;
    return setBytes(bytes, expectedActor: expectedActor);
  }

  /// 保存用户选择的图片并广播更新（2026-12-04 更换历史版）。
  ///
  /// - 上一代原图归档进 `avatar-history/`，其抠图素材按哈希常驻不删；
  /// - 新原图落盘后，若历史上抠过同一张（哈希命中）直接复用，不等服务。
  Future<bool> setBytes(List<int> bytes, {String? expectedActor}) async {
    // 写之前先对账身份：本地素材按 User ID 分目录，身份变了先切目录。
    await switchActor();
    if (expectedActor != null && _loadedActor != expectedActor) return false;
    final File file = await _file;
    await file.parent.create(recursive: true);
    await _archiveCurrent();
    await file.writeAsBytes(bytes, flush: true);
    _sourceHash = _hashOf(bytes);
    // 旧抠图不再作废删除：抠图按原图哈希内容寻址，是更换历史的素材，
    // 留着给静态层兜底。这里只把「当前头像的抠图」指针清掉。
    _cutoutSourceHash = null;
    _cutoutMaskRev = null;
    // 同一张原图历史上抠过（比如换回来）：直接命中已落盘的抠图。
    String? hitCutout;
    try {
      final File candidate = await _cutoutFile;
      if (await candidate.exists()) {
        _cutoutSourceHash = _sourceHash;
        hitCutout = candidate.path;
      }
    } catch (_) {
      /* 无自定义头像哈希：忽略 */
    }
    // 与 _loadExisting 同理：cutout 指针和 path 在同一个同步段里发布，
    // 中间不 await，监听方不会先看到「有原图没抠图」的中间态。
    _cutoutPath.value = hitCutout;
    // 端上高清版按新原图哈希重定位（换图后旧 -local 文件按哈希常驻）。
    String? localHit;
    try {
      final File candidate = File(
        "${(await _file).parent.path}${Platform.pathSeparator}"
        "${_localCutoutNameFor(_sourceHash!)}",
      );
      if (await candidate.exists()) localHit = candidate.path;
    } catch (_) {
      /* 无自定义头像哈希：忽略 */
    }
    _localCutoutPath.value = localHit;
    _path.value = file.path;
    await _refreshFallbackCutout();
    return true;
  }

  /// 上一代素材归档：当前原图复制进 `avatar-history/<时间戳>-<hash16>.png`。
  /// 抠图不复制——它本身就按哈希常驻在 app support 根目录，属历史素材。
  Future<void> _archiveCurrent() async {
    final String? path = _path.value;
    final String? hash = _sourceHash;
    if (path == null || hash == null) return;
    try {
      final File source = File(path);
      if (!await source.exists()) return;
      final Directory history =
          Directory("${(await _file).parent.path}${Platform.pathSeparator}$_historyDirName");
      await history.create(recursive: true);
      final String stamp = DateTime.now().millisecondsSinceEpoch.toString();
      await source.copy(
        "${history.path}${Platform.pathSeparator}$stamp-${hash.substring(0, _cutoutHashLen)}.png",
      );
    } catch (_) {
      // 归档失败不阻塞换头像：抠图素材（真正用于静态兜底的）按哈希常驻。
    }
  }

  /// 扫描本地素材，刷新静态兜底：
  /// - [fallbackCutoutPath]：最近一张历史头像的静态素材（有 cutout 用 cutout，
  ///   没有就用历史原图）；
  /// - [fallbackSourcePath]：`avatar-history/` 里最新一张原图（端上抠图目标）。
  Future<void> _refreshFallbackCutout() async {
    try {
      final Directory dir = (await _file).parent;
      if (!await dir.exists()) return;
      File? latestCutout;
      DateTime latestCutoutTime = DateTime.fromMillisecondsSinceEpoch(0);
      await for (final FileSystemEntity entity in dir.list()) {
        if (entity is! File) continue;
        final String name = entity.uri.pathSegments.last;
        if (!name.startsWith("$_cutoutFileStem-") ||
            !name.endsWith(".png")) {
          continue;
        }
        final DateTime modified = await entity.lastModified();
        if (modified.isAfter(latestCutoutTime)) {
          latestCutout = entity;
          latestCutoutTime = modified;
        }
      }
      File? latestSource;
      DateTime latestSourceTime = DateTime.fromMillisecondsSinceEpoch(0);
      final Directory history =
          Directory("${dir.path}${Platform.pathSeparator}$_historyDirName");
      if (await history.exists()) {
        await for (final FileSystemEntity entity in history.list()) {
          if (entity is! File || !entity.path.endsWith(".png")) continue;
          final DateTime modified = await entity.lastModified();
          if (modified.isAfter(latestSourceTime)) {
            latestSource = entity;
            latestSourceTime = modified;
          }
        }
      }
      _fallbackSourcePath.value = latestSource?.path;
      if (latestSource != null) {
        // 历史素材按「原图哈希」找对应 cutout：只把**真正抠好的透明图**
        // 发布出去；还没抠就留空（静态层不许拿历史原图白底顶替，端上
        // 抠图完成后这里会自动补上）。
        final String name = latestSource.uri.pathSegments.last;
        final int dash = name.indexOf("-");
        final String hash16 = dash >= 0 && name.length > 4
            ? name.substring(dash + 1, name.length - 4)
            : "";
        // 端上高清版优先（服务没开时大面板显示高清版），没有再退服务端
        // 512 版；都没有留空（静态层不许拿历史原图白底顶替，端上抠图
        // 完成后这里会自动补上）。
        final File localCutout = File(
          "${dir.path}${Platform.pathSeparator}${_localCutoutNameFor(hash16)}",
        );
        if (await localCutout.exists()) {
          _fallbackCutoutPath.value = localCutout.path;
        } else {
          final File cutout = File(
            "${dir.path}${Platform.pathSeparator}$_cutoutFileStem-$hash16.png",
          );
          _fallbackCutoutPath.value = await cutout.exists() ? cutout.path : null;
        }
      } else {
        _fallbackCutoutPath.value = latestCutout?.path;
      }
    } catch (_) {
      // 扫描失败：保持现状，静态层继续走原图/内置兜底。
    }
  }

  /// 任意本地原图的 sha256（历史原图也适用）。
  Future<String?> hashOfSource(String path) async {
    try {
      return _hashOf(await File(path).readAsBytes());
    } catch (_) {
      return null;
    }
  }

  /// 该原图是否已经有按哈希落盘的 cutout。
  Future<bool> hasCutoutForSource(String path) async {
    final String? hash = await hashOfSource(path);
    if (hash == null) return false;
    final Directory dir = (await _file).parent;
    return File(
      "${dir.path}${Platform.pathSeparator}${_cutoutNameFor(hash)}",
    ).exists();
  }

  /// 该原图是否已经有端上高清抠图（`-local.png`）落盘。
  /// 端上抠图的判新只看这个，不看服务端 512 版是否存在。
  Future<bool> hasLocalCutoutForSource(String path) async {
    final String? hash = await hashOfSource(path);
    if (hash == null) return false;
    final Directory dir = (await _file).parent;
    return File(
      "${dir.path}${Platform.pathSeparator}${_localCutoutNameFor(hash)}",
    ).exists();
  }

  /// 端上抠图落盘（2026-12-04 更换历史定调；2026-12-07 改独立文件）。
  ///
  /// 与 [setCutoutBytes]（服务端 512 版）分开落盘到 `-local.png`，按原图
  /// 哈希命名、服务离线时静态层仍能拿到抠好的素材。端上抠图跑的过程中
  /// 服务端抠图到位也互不干扰——两版各有文件，静态层按服务开关状态选用。
  Future<void> saveCutoutForSource(String sourcePath, List<int> bytes) async {
    // 切换账号后，上一账号的端上抠图可能才刚跑完：源图不在当前 actor 目录
    // 下就直接丢弃，绝不写进新账号的素材目录。
    await switchActor();
    final Directory dir = await _actorDir;
    if (!sourcePath.startsWith("${dir.path}${Platform.pathSeparator}")) return;
    final String? hash = await hashOfSource(sourcePath);
    if (hash == null) return;
    await dir.create(recursive: true);
    final File out = File(
      "${dir.path}${Platform.pathSeparator}${_localCutoutNameFor(hash)}",
    );
    await out.writeAsBytes(bytes, flush: true);
    await _publishCutout(out);
    if (_sourceHash == hash) _localCutoutPath.value = out.path;
    await _refreshFallbackCutout();
  }

  /// 落盘合成好的透明 cutout（PNG）。原图必须已存在（哈希是它的身份）。
  /// [maskRev]：合成该 cutout 用的服务端蒙版版本，供双条件判新。
  Future<void> setCutoutBytes(List<int> bytes, {int? maskRev}) async {
    // 先对账身份：切换账号后 _sourceHash 会归零，旧账号的 cutout 不会写进
    // 新账号目录。
    await switchActor();
    final String? hash = _sourceHash;
    if (hash == null) return;
    final File file = await _cutoutFile;
    await file.parent.create(recursive: true);
    await file.writeAsBytes(bytes, flush: true);
    await _publishCutout(file);
    _cutoutSourceHash = hash;
    _cutoutMaskRev = maskRev;
    _cutoutPath.value = file.path;
    await _refreshFallbackCutout();
  }

  /// 同一路径的文件内容变了：清掉 Flutter 图片缓存并递增版本，静态层才会
  /// 真正重新解码（FileImage 相等时不会自动重读文件）。
  Future<void> _publishCutout(File file) async {
    await FileImage(file).evict();
    _cutoutVersion.value++;
  }

  /// 作废「当前头像的抠图」指针（2026-12-04 更换历史版：只清指针，不再删
  /// 文件——历史抠图按哈希常驻，是静态层的本地兜底素材）。
  Future<void> invalidateCutout() async {
    _cutoutSourceHash = null;
    _cutoutMaskRev = null;
    _cutoutPath.value = null;
    // 端上高清版指针一并清（文件按哈希常驻，重新设置同一张图还能命中）。
    _localCutoutPath.value = null;
    await _refreshFallbackCutout();
  }

  /// 恢复内置 Muse 形象。
  ///
  /// 只清当前选择，不删更换历史（历史抠图按哈希寻址，换回来还能命中）。
  /// 内置形象模式下静态层直接用内置素材，历史抠图不会越权显示。
  Future<void> reset() async {
    await switchActor();
    try {
      final File file = await _file;
      if (await file.exists()) await file.delete();
    } catch (_) {
      // 删除失败不影响内存态回退。
    }
    await invalidateCutout();
    _path.value = null;
  }
}
