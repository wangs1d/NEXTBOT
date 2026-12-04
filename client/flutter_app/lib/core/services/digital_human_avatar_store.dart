import "dart:async";
import "dart:io";

import "package:crypto/crypto.dart" show sha256;
import "package:flutter/foundation.dart" show ValueListenable, ValueNotifier;
import "package:path_provider/path_provider.dart";

/// 桌面端数字人形象的用户自定义头像（本地文件）。
///
/// 默认展示内置的 Muse 模型形象；用户点「换头像」后把图片落到 app support 目录，
/// 并通过 [path] 通知头像框与右侧面板即时重建。这样不依赖浏览器/WebView，
/// 也不依赖 8765 服务在线——用户选哪张就立刻显示哪张。
class DigitalHumanAvatarStore {
  DigitalHumanAvatarStore._() {
    unawaited(_loadExisting());
  }

  static final DigitalHumanAvatarStore instance = DigitalHumanAvatarStore._();

  static const String _fileName = "digital-human-avatar.png";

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

  final ValueNotifier<String?> _path = ValueNotifier<String?>(null);

  final ValueNotifier<String?> _cutoutPath = ValueNotifier<String?>(null);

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

  /// 当前 cutout 对应的服务端蒙版 rev（null = 未知/旧版落盘，需重拉）。
  int? get cutoutMaskRev => _cutoutMaskRev;

  /// 本地原图内容哈希；null = 没换过头像（内置形象本就是抠图，无需合成）。
  String? get sourceHash => _sourceHash;

  /// cutout 是否已存在且对应当前原图：抠过一次且原图没变 → 永不重抠。
  bool get cutoutUpToDate =>
      _cutoutPath.value != null &&
      _cutoutSourceHash != null &&
      _cutoutSourceHash == _sourceHash;

  Future<File> get _file async {
    final Directory dir = await getApplicationSupportDirectory();
    return File("${dir.path}${Platform.pathSeparator}$_fileName");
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
      if (await file.exists()) {
        _path.value = file.path;
        // 原图哈希只算这一次（启动期），之后全部走内存缓存。
        _sourceHash = _hashOf(await file.readAsBytes());
      }
      // 找回上次抠好的 cutout：文件名里带原图哈希，哈希对得上才认；
      // 对不上的（旧头像遗留）顺手清掉。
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
          if (embedded.length == _cutoutHashLen &&
              embedded == _sourceHash) {
            _cutoutSourceHash = _sourceHash;
            _cutoutPath.value = entity.path;
          } else {
            try {
              await entity.delete();
            } catch (_) {
              /* 清理失败无碍 */
            }
          }
        }
      }
    } catch (_) {
      // 测试环境/无目录权限：保持内置形象即可。
    } finally {
      if (!_ready.isCompleted) _ready.complete();
    }
  }

  static String _hashOf(List<int> bytes) =>
      sha256.convert(bytes).toString();

  /// 保存用户选择的图片并广播更新。
  Future<void> setBytes(List<int> bytes) async {
    final File file = await _file;
    await file.parent.create(recursive: true);
    await file.writeAsBytes(bytes, flush: true);
    _path.value = file.path;
    _sourceHash = _hashOf(bytes);
    // 旧 cutout 是旧形象的合成产物：立即作废，否则"换头像"后本地静态层
    // 还显示旧人透明版，违背「本地静态层即时换装」。原图变了（哈希不同），
    // 新 cutout 由实时流收到新蒙版后自动重新合成——每次换头像只抠一次。
    await invalidateCutout();
  }

  /// 落盘合成好的透明 cutout（PNG）。原图必须已存在（哈希是它的身份）。
  /// [maskRev]：合成该 cutout 用的服务端蒙版版本，供双条件判新。
  Future<void> setCutoutBytes(List<int> bytes, {int? maskRev}) async {
    final String? hash = _sourceHash;
    if (hash == null) return;
    final File file = await _cutoutFile;
    await file.parent.create(recursive: true);
    await file.writeAsBytes(bytes, flush: true);
    _cutoutSourceHash = hash;
    _cutoutMaskRev = maskRev;
    _cutoutPath.value = file.path;
  }

  /// 作废 cutout（文件删除 + 通知清空）。cutout 缺失时静态兜底回落原图。
  Future<void> invalidateCutout() async {
    _cutoutSourceHash = null;
    _cutoutMaskRev = null;
    _cutoutPath.value = null;
    try {
      final File file = await _file;
      final Directory dir = file.parent;
      if (!await dir.exists()) return;
      await for (final FileSystemEntity entity in dir.list()) {
        final String name = entity.uri.pathSegments.last;
        if (name.startsWith("$_cutoutFileStem-") && name.endsWith(".png")) {
          try {
            await entity.delete();
          } catch (_) {
            /* 删除失败不影响内存态回退 */
          }
        }
      }
    } catch (_) {
      // 删除失败不影响内存态回退。
    }
  }

  /// 恢复内置 Muse 形象。
  Future<void> reset() async {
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
