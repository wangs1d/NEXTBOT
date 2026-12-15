import "dart:async";
import "dart:io";
import "dart:isolate";

import "package:crypto/crypto.dart";
import "package:flutter/foundation.dart"
    show ChangeNotifier, debugPrint, visibleForTesting;
import "package:http/http.dart" as http;
import "package:package_info_plus/package_info_plus.dart";
import "package:path_provider/path_provider.dart";
import "./android_apk_installer.dart";
import "./apk_delta_patcher.dart";
import "./client_update_checker.dart";
import "./nb_http.dart";

/// 应用内下载与安装编排（桌面 Windows / 安卓自分发 APK）。
///
/// 流程：点「立即升级」→ 流式下载安装包（.part 落盘、完成后原子改名；目录里
/// 已有同尺寸成品直接复用不重下）→
/// - Windows：写 apply_update.cmd（等当前进程退出 → 安装器 /VERYSILENT 覆盖
///   安装 → 拉起新版）→ spawn 分离进程执行 → 本应用 exit(0)；
/// - Android：把 APK 交系统安装器（FileProvider content:// URI），本应用不退出。
///
/// 安卓差量更新（2026-12-08）：清单带 `patches[当前版本]` 且本机留有当前版本
/// 的安装包时，只下载补丁（日常十几 MB，全量 156MB），本地合成出新包再交系统
/// 安装器；补丁缺失/校验失败/旧包被清理都自动回落全量，不影响升级可达性。
/// 下载全程支持 Range 断点续传——移动网络中断后从断点继续，不再从 0 重来。
///
/// Windows 安装器侧职责（installer/nextbot.iss 已预埋，勿在客户端重复做）：
/// `PrepareToInstall` 按路径限定 kill 残留 runtime/node 进程（本地 runtime
/// 常驻复用、应用退出不杀，其文件锁由安装器清）；`[Run] skipifsilent`
/// 保证静默安装不会自动拉起造成双开，重启由 cmd 脚本负责。
enum ClientUpdatePhase {
  idle,
  downloading,
  /// 补丁已下完，正在本地合成完整安装包（安卓差量路径）
  applying,
  downloaded,
  /// 安卓：APK 已下好/合成好，但缺「安装未知应用」权限，已跳系统设置页。
  /// 用户授权返回后从这个态直接续装（重新拉起安装器），绝不重新下载。
  awaitingPermission,
  launching,
  failed,
}

class ClientUpdateFlowController extends ChangeNotifier {
  ClientUpdateFlowController({
    required String downloadUrl,
    required String version,
    http.Client? httpClient,
    Directory? storageDir,
    Map<String, ClientDeltaPatch> patches = const <String, ClientDeltaPatch>{},
    String fullSha256 = "",
  }) : _downloadUrl = downloadUrl,
       _version = version,
       _httpClient = httpClient ?? NbClient(),
       _storageDirOverride = storageDir,
       _patches = patches,
       _fullSha256 = fullSha256;

  final String _downloadUrl;
  final String _version;
  final http.Client _httpClient;
  final Directory? _storageDirOverride;

  /// 差量补丁表（键 = 客户端当前版本）；空表 = 只走全量
  final Map<String, ClientDeltaPatch> _patches;

  /// 最新安装包 sha256（空 = 不校验）
  final String _fullSha256;

  ClientUpdatePhase _phase = ClientUpdatePhase.idle;
  int _received = 0;
  int? _total;
  String? _error;
  String? _installerPath;
  /// 本次下载实际使用的目录（安卓在 begin 时异步解析应用支持目录）
  String? _resolvedDirPath;
  StreamSubscription<List<int>>? _bodySub;
  Completer<void>? _bodyDone;
  IOSink? _sink;
  bool _cancelRequested = false;
  DateTime _lastNotify = DateTime.fromMillisecondsSinceEpoch(0);

  ClientUpdatePhase get phase => _phase;
  int get received => _received;
  int? get total => _total;
  String? get error => _error;

  /// 0.0~1.0；total 未知（chunked）时为 null
  double? get progress =>
      _total == null || _total == 0 ? null : _received / _total!;

  /// 安卓路径判定（单测注入 [debugForceAndroidDelta] 后可在桌面上跑差量链路）
  bool get _android => Platform.isAndroid || debugForceAndroidDelta;

  /// 更新包暂存目录（测试可注入临时目录）
  Directory get _updateDir {
    if (_storageDirOverride != null) return _storageDirOverride;
    final String? resolved = _resolvedDirPath;
    if (resolved != null) return Directory(resolved);
    return resolveUpdateDirectory();
  }

  /// 解析落盘目录：安卓用应用支持目录（filesDir，FileProvider 已声明 update/），
  /// 桌面沿用 %LOCALAPPDATA%\Nextbot\update。
  Future<Directory> _resolveUpdateDir() async {
    final Directory? override = _storageDirOverride;
    if (override != null) return override;
    if (Platform.isAndroid) {
      final Directory base = await getApplicationSupportDirectory();
      return Directory("${base.path}${Platform.pathSeparator}update");
    }
    return resolveUpdateDirectory();
  }

  /// 开始/重试下载。downloading/applying/launching 中忽略重复触发。
  Future<void> begin() async {
    if (_phase == ClientUpdatePhase.downloading ||
        _phase == ClientUpdatePhase.applying ||
        _phase == ClientUpdatePhase.launching ||
        // 待授权态：包已下好，用户该点「继续安装」而非重新开始下载
        _phase == ClientUpdatePhase.awaitingPermission) {
      return;
    }
    if (!Platform.isWindows && !Platform.isAndroid) {
      _fail("仅在 Windows / Android 上支持应用内更新");
      return;
    }
    _cancelRequested = false;
    _error = null;
    _received = 0;
    _total = null;
    _phase = ClientUpdatePhase.downloading;
    _notifyNow();
    try {
      _resolvedDirPath = (await _resolveUpdateDir()).path;
      // 差量优先：拿得到基线 + 对应补丁就走补丁，任何不满足都回落全量
      _installerPath = await _tryDelta() ?? await _downloadFull();
      _phase = ClientUpdatePhase.downloaded;
      _notifyNow();
    } catch (e) {
      if (_cancelRequested) {
        _phase = ClientUpdatePhase.idle;
        _notifyNow();
      } else {
        debugPrint("[update-flow] download failed: $e");
        _fail("下载失败：网络异常或服务不可用");
      }
    }
  }

  /// 用户取消（下载中→回到待升级；已下载→放弃成品回 idle）。
  /// 已下部分**保留**：下次 begin 走 Range 从断点继续（移动网络下不重复消耗）。
  Future<void> cancel() async {
    if (_phase != ClientUpdatePhase.downloading &&
        _phase != ClientUpdatePhase.downloaded) {
      return;
    }
    _cancelRequested = true;
    await _bodySub?.cancel();
    // 唤醒还挂在流结束上的 begin()，否则取消后永远停在 downloading
    final Completer<void>? done = _bodyDone;
    if (done != null && !done.isCompleted) {
      done.completeError(const _CancelledUpdateException());
    }
    _bodyDone = null;
    await _closeSink();
    _phase = ClientUpdatePhase.idle;
    _received = 0;
    _total = null;
    _notifyNow();
  }

  /// 「重启完成更新」（Windows）/「安装新版本」（Android）：
  /// - Windows：写 cmd → 静默覆盖安装 → 拉起新版 → 本应用退出；
  /// - Android：把已下载 APK 交系统安装器（FileProvider content:// URI），
  ///   本应用不退出——用户可取消安装返回后再点一次。
  Future<void> restartToUpdate() async {
    final String? installer = _installerPath;
    // awaitingPermission：用户从系统设置页授权返回后点「继续安装」，APK 已在
    // 本地，直接重走安装器；不再经过 begin()，所以绝不重新下载补丁/全量包。
    if (installer == null ||
        (_phase != ClientUpdatePhase.downloaded &&
            _phase != ClientUpdatePhase.awaitingPermission)) {
      return;
    }
    if (Platform.isAndroid || debugForceAndroidDelta) {
      await _installAndroidApk(installer);
      return;
    }
    if (!Platform.isWindows) return;
    _phase = ClientUpdatePhase.launching;
    _notifyNow();
    try {
      final Directory dir = _updateDir;
      final File script = File(
        "${dir.path}${Platform.pathSeparator}apply_update.cmd",
      );
      script.writeAsStringSync(kApplyUpdateScript, flush: true);
      final String appExe = Platform.resolvedExecutable;
      // detach：本进程 exit(0) 不得带走脚本；脚本再负责拉起新版
      await Process.start("cmd.exe", <String>[
        "/c",
        script.path,
        pid.toString(),
        installer,
        appExe,
      ], mode: ProcessStartMode.detached);
      // 给 spawn 留出落盘/调度时间再退
      await Future<void>.delayed(const Duration(milliseconds: 400));
      exit(0);
    } catch (e) {
      debugPrint("[update-flow] restart-to-update failed: $e");
      _fail("启动安装失败，请重试");
    }
  }

  /// 安卓拉起系统安装器。未授予「安装未知应用」时插件会跳系统设置页并回
  /// need_permission——这里转成可见错误 + 重试按钮，用户授权返回后可直接再点。
  Future<void> _installAndroidApk(String installer) async {
    _phase = ClientUpdatePhase.launching;
    _notifyNow();
    final AndroidApkInstallResult result =
        await AndroidApkInstaller.install(installer);
    switch (result) {
      case AndroidApkInstallResult.started:
        // 安装器接管后本应用可能被覆盖；回到已下载态，取消安装返回时还能再点
        _phase = ClientUpdatePhase.downloaded;
        _error = null;
      case AndroidApkInstallResult.needPermission:
        // 关键修复：APK 已在 _installerPath，只差权限。进入「待授权」态，
        // 界面给「授权完成，继续安装」按钮 → restartToUpdate 直接续装。
        // 旧实现走 _fail→failed，按钮绑 begin()→重新下载 30MB 补丁，是 bug。
        _phase = ClientUpdatePhase.awaitingPermission;
        _error = "请在系统设置里允许「安装未知应用」，完成后点继续安装";
      case AndroidApkInstallResult.failed:
        _fail("无法启动安装器，请重试");
    }
    _notifyNow();
  }

  @override
  void dispose() {
    _cancelRequested = true;
    _bodySub?.cancel();
    _closeSink();
    super.dispose();
  }

  void _fail(String message) {
    _phase = ClientUpdatePhase.failed;
    _error = message;
    _notifyNow();
  }

  /// 安卓包统一按版本号命名：本次目标即下次差量更新的基线（安装器装的就是
  /// 这份字节，本机留着它才敢只下补丁）。桌面沿用安装包直链里的文件名。
  String? _targetFileName() {
    if (_android) return "NEXTBOT-$_version.apk";
    final Uri? uri = Uri.tryParse(_downloadUrl);
    final String? last = uri?.pathSegments.isNotEmpty == true
        ? uri!.pathSegments.last
        : null;
    final String? lower = last?.toLowerCase();
    if (last != null &&
        (lower!.endsWith(".exe") || lower.endsWith(".apk"))) {
      return Uri.decodeComponent(last);
    }
    return "Nextbot-Setup-$_version.exe";
  }

  /// 差量路径：本机有「已安装版本」的安装包、清单给了对应补丁 → 只下补丁。
  /// 基线候选（按序）：①上一轮应用内更新留存的 NEXTBOT-<版本>.apk；
  /// ②已安装包本体（sourceDir，与安装时分发文件逐字节一致）——手动安装/直装
  /// 用户没有①也能走差量（2026-12-13）。返回 null 表示无法走差量（调用方
  /// 回落全量）；用户取消则抛出终止整轮下载。
  Future<String?> _tryDelta() async {
    if (!_android || _patches.isEmpty) return null;
    final String installed;
    try {
      installed = (await PackageInfo.fromPlatform()).version;
    } catch (e) {
      debugPrint("[update-flow] read installed version failed: $e");
      return null;
    }
    final ClientDeltaPatch? patch = _patches[installed];
    if (patch == null) return null;
    final Directory dir = _updateDir..createSync(recursive: true);
    final String sep = Platform.pathSeparator;
    File base = File("${dir.path}${sep}NEXTBOT-$installed.apk");
    if (!base.existsSync() ||
        (patch.baseSize > 0 && base.lengthSync() != patch.baseSize)) {
      // 没有留存基线（或大小与补丁基线不符）：退而用已安装包本体。大小校验
      // 不过仍回落全量——宁可多下一次，也不能拿不匹配的基线合成出坏包。
      final String? installedPath = await AndroidApkInstaller.installedApkPath();
      if (installedPath == null) return null;
      final File installedApk = File(installedPath);
      if (!installedApk.existsSync()) return null;
      if (patch.baseSize > 0 && installedApk.lengthSync() != patch.baseSize) {
        debugPrint(
          "[update-flow] installed apk size ${installedApk.lengthSync()} "
          "!= patch baseSize ${patch.baseSize}, fallback to full",
        );
        return null;
      }
      base = installedApk;
    }

    final File patchFile = File("${dir.path}$sep$installed-to-$_version.patch");
    final String targetName = _targetFileName()!;
    final File target = File("${dir.path}$sep$targetName");
    try {
      await _downloadTo(
        patchFile,
        patch.url,
        expectedSize: patch.size,
        expectedSha: patch.sha256,
      );
      _phase = ClientUpdatePhase.applying;
      _notifyNow();
      // 合成失败/校验不过都回落全量：宁可多下一次，也不能拿不完整的包装上去
      await ApkDeltaPatcher.apply(
        base: base,
        patch: patchFile,
        target: target,
        expectedSha256: _fullSha256,
      );
      try {
        patchFile.deleteSync();
      } catch (_) {}
      _purgeOtherInstallers(dir, keepName: targetName);
      return target.path;
    } catch (e) {
      try {
        if (target.existsSync()) target.deleteSync();
      } catch (_) {}
      if (e is _CancelledUpdateException || _cancelRequested) rethrow;
      debugPrint("[update-flow] delta failed, fallback to full: $e");
      // 合成阶段失败会停在 applying：回落全量前把界面拉回下载态
      _phase = ClientUpdatePhase.downloading;
      _notifyNow();
      return null;
    }
  }

  Future<String> _downloadFull() async {
    final Directory dir = _updateDir..createSync(recursive: true);
    final String name = _targetFileName()!;
    final File finalFile = File("${dir.path}${Platform.pathSeparator}$name");
    await _downloadTo(
      finalFile,
      _downloadUrl,
      expectedSha: _fullSha256.isEmpty ? null : _fullSha256,
      useHeadForSize: true,
    );
    _purgeOtherInstallers(dir, keepName: name);
    return finalFile.path;
  }

  /// 通用下载：成品复用 → Range 断点续传 → 尺寸/sha256 校验 → 原子改名。
  /// [expectedSize] 已知（差量补丁）直接用；未知且 [useHeadForSize] 时先 HEAD
  /// 一次拿长度（桌面旧行为：升级失败重开应用再点不重复消耗流量）。
  Future<void> _downloadTo(
    File dest,
    String url, {
    int? expectedSize,
    String? expectedSha,
    bool useHeadForSize = false,
  }) async {
    final File part = File("${dest.path}.part");
    int? total = expectedSize;
    if (total == null && useHeadForSize) {
      total = await _headContentLength(Uri.parse(url));
    }
    if (dest.existsSync() && total != null && dest.lengthSync() == total) {
      if (expectedSha == null || await _fileSha256(dest) == expectedSha) {
        return;
      }
      // 成品校验不过（换包/损坏）：删掉重下
      try {
        dest.deleteSync();
      } catch (_) {}
    }
    int resumeFrom = 0;
    if (part.existsSync()) {
      resumeFrom = part.lengthSync();
      if (total != null && resumeFrom >= total) {
        try {
          part.deleteSync();
        } catch (_) {}
        resumeFrom = 0;
      }
    }
    _received = resumeFrom;
    _total = total;
    _notifyNow();

    final http.Request request = http.Request("GET", Uri.parse(url));
    if (resumeFrom > 0) request.headers["range"] = "bytes=$resumeFrom-";
    final http.StreamedResponse res = await _httpClient
        .send(request)
        .timeout(const Duration(seconds: 30));
    bool append = false;
    if (res.statusCode == 206) {
      append = true;
      total ??= _totalFromContentRange(res.headers["content-range"]);
    } else if (res.statusCode == 200) {
      // 服务端不支持 Range（或对象已变）：整包重来
      resumeFrom = 0;
      _received = 0;
      total ??= res.contentLength;
      try {
        if (part.existsSync()) part.deleteSync();
      } catch (_) {}
    } else {
      throw HttpException("HTTP ${res.statusCode}");
    }
    _total = total;

    final IOSink sink = part.openWrite(
      mode: append ? FileMode.append : FileMode.write,
    );
    _sink = sink;
    final Completer<void> done = Completer<void>();
    _bodyDone = done;
    _bodySub = res.stream.listen(
      (List<int> chunk) {
        sink.add(chunk);
        _received += chunk.length;
        _notifyThrottled();
      },
      onDone: () {
        if (!done.isCompleted) done.complete();
      },
      onError: (Object e) {
        if (!done.isCompleted) done.completeError(e);
      },
      cancelOnError: true,
    );
    try {
      await done.future;
      _bodyDone = null;
      await _closeSink();
    } catch (e) {
      _bodyDone = null;
      await _closeSink();
      // 中断/取消都保留 .part：下次 begin 走 Range 从断点继续
      rethrow;
    }
    final int actual = part.lengthSync();
    if (total != null && actual != total) {
      throw HttpException("下载不完整：$actual/$total");
    }
    if (expectedSha != null && await _fileSha256(part) != expectedSha) {
      try {
        part.deleteSync();
      } catch (_) {}
      throw HttpException("下载内容校验失败");
    }
    part.renameSync(dest.path);
  }

  Future<int?> _headContentLength(Uri uri) async {
    try {
      final http.Response head = await _httpClient
          .head(uri)
          .timeout(const Duration(seconds: 10));
      return int.tryParse(head.headers["content-length"] ?? "");
    } catch (_) {
      return null; // HEAD 失败不阻塞下载
    }
  }

  /// `bytes 100-999/1000` → 1000（Range 响应的完整长度）
  static int? _totalFromContentRange(String? value) {
    if (value == null) return null;
    final int slash = value.lastIndexOf("/");
    if (slash < 0) return null;
    return int.tryParse(value.substring(slash + 1).trim());
  }

  /// 大文件哈希放独立 isolate：160MB 级计算压在主 isolate 会卡住动画与手势
  Future<String> _fileSha256(File file) {
    final String path = file.path;
    return Isolate.run(
      () async => (await sha256.bind(File(path).openRead()).first).toString(),
    );
  }

  Future<void> _closeSink() async {
    final IOSink? sink = _sink;
    _sink = null;
    try {
      await sink?.close();
    } catch (_) {}
  }

  /// 清掉旧版本安装包，只留本次目标（防止 update 目录无限膨胀）
  void _purgeOtherInstallers(Directory dir, {required String keepName}) {
    try {
      for (final FileSystemEntity e in dir.listSync()) {
        final String base = e.path.split(Platform.pathSeparator).last;
        if (base == keepName || base == "apply_update.cmd") continue;
        final String lower = base.toLowerCase();
        if (lower.endsWith(".exe") ||
            lower.endsWith(".apk") ||
            lower.endsWith(".patch") ||
            lower.endsWith(".part")) {
          e.deleteSync();
        }
      }
    } catch (_) {}
  }

  /// 进度回调高频，节流到 ~100ms 一次；起止两态强制即时刷
  void _notifyThrottled() {
    final DateTime now = DateTime.now();
    if (now.difference(_lastNotify).inMilliseconds < 100) return;
    _notifyAt(now);
  }

  void _notifyNow() => _notifyAt(DateTime.now());

  void _notifyAt(DateTime now) {
    _lastNotify = now;
    notifyListeners();
  }

  /// apply_update.cmd 内容：参数经 %1~%3 传入（当前 PID / 安装包 / 应用 exe），
  /// 避免把带空格路径拼进脚本体的转义坑。等退出的轮询用 ping 而非 timeout
  /// ——detached 无控制台时 timeout 会因读不到输入立即失败、循环空转。
  @visibleForTesting
  static final String kApplyUpdateScript = <String>[
    "@echo off",
    "rem Nextbot 静默更新：等应用退出 → 覆盖安装 → 拉起新版",
    ":waitloop",
    "tasklist /FI \"PID eq %1\" 2>NUL | find \"%1\" >NUL",
    "if not errorlevel 1 (",
    "  ping -n 2 127.0.0.1 >NUL",
    "  goto waitloop",
    ")",
    "\"%2\" /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CLOSEAPPLICATIONS",
    "start \"\" \"%3\"",
    "",
  ].join("\r\n");
}

/// cancel() 唤醒挂起的 begin() 用；begin 捕获后按 _cancelRequested 分流
class _CancelledUpdateException implements Exception {
  const _CancelledUpdateException();
}

/// 更新包暂存目录：%LOCALAPPDATA%\Nextbot\update（按用户装、免 UAC 可写）
Directory resolveUpdateDirectory() {
  final String? localAppData = Platform.environment["LOCALAPPDATA"];
  final String root = (localAppData != null && localAppData.isNotEmpty)
      ? localAppData
      : Directory.systemTemp.path;
  return Directory("$root${Platform.pathSeparator}Nextbot"
      "${Platform.pathSeparator}update");
}

/// ═══ 共享下载流（单飞，2026-10-28）═══
///
/// 主流式更新语义（VS Code / Chrome）：发现新版本即后台静默预下载，
/// 任何 UI 入口（升级弹窗 / 检查更新浮卡 / 左下角胶囊）展示与触发的都是
/// **同一条** ClientUpdateFlowController——进度互通、按钮态一致，并从根上
/// 杜绝多入口各自 new 控制器并发写同一个 .part 文件的冲突。
ClientUpdateFlowController? _sharedFlow;
String? _sharedFlowKey;

/// 测试注入点：非 null 时共享流用它创建 http.Client（否则走真实网络栈）
@visibleForTesting
http.Client Function()? debugUpdateHttpClientFactory;

/// 测试注入点：非 null 时共享流的安装包落盘用该目录（否则真实 update 目录）
@visibleForTesting
Directory? debugUpdateStorageDirOverride;

/// 测试注入点：单测跑在桌面上，置真后按安卓差量路径走（读版本 + 补丁合成）
@visibleForTesting
bool debugForceAndroidDelta = false;

/// 取（或建）当前版本对应的共享下载流。同版本重复调用幂等返回同一实例；
/// 版本/地址变了才换新流（旧流取消收尾）。[manifest] 提供差量补丁与全量包
/// 校验值（不传 = 只走全量、不校验）。
ClientUpdateFlowController sharedUpdateFlow({
  required String downloadUrl,
  required String version,
  ClientManifest? manifest,
}) {
  final String key = "$version\u241F$downloadUrl";
  final ClientUpdateFlowController? existing = _sharedFlow;
  if (existing != null && _sharedFlowKey == key) return existing;
  if (existing != null) _teardownFlow(existing);
  _sharedFlow = ClientUpdateFlowController(
    downloadUrl: downloadUrl,
    version: version,
    httpClient: debugUpdateHttpClientFactory?.call(),
    storageDir: debugUpdateStorageDirOverride,
    patches: manifest?.patches ?? const <String, ClientDeltaPatch>{},
    fullSha256: manifest?.sha256 ?? "",
  );
  _sharedFlowKey = key;
  return _sharedFlow!;
}

/// 当前共享下载流（null = 尚未创建）；UI 侧只读状态/挂监听用
ClientUpdateFlowController? get activeSharedUpdateFlow => _sharedFlow;

/// 后台预下载：共享流处于待启动/失败态才 begin（下载中/启动中不重复触发）
void ensureSharedUpdateDownloading() {
  final ClientUpdateFlowController? flow = _sharedFlow;
  if (flow == null) return;
  if (flow.phase == ClientUpdatePhase.idle ||
      flow.phase == ClientUpdatePhase.failed) {
    unawaited(flow.begin());
  }
}

/// 终止并丢弃共享下载流（已最新撤下提示时调用）
void disposeSharedUpdateFlow() {
  final ClientUpdateFlowController? flow = _sharedFlow;
  if (flow == null) return;
  _sharedFlow = null;
  _sharedFlowKey = null;
  _teardownFlow(flow);
}

/// 下载流收尾：下载中先 cancel（异步停流 + 清 .part，尾部还有一次
/// notifyListeners）完成后再 dispose——同步连调两个会撞「dispose 后使用」
/// 断言；其余相位可直接 dispose。
void _teardownFlow(ClientUpdateFlowController flow) {
  if (flow.phase == ClientUpdatePhase.downloading) {
    unawaited(flow.cancel().whenComplete(flow.dispose));
  } else {
    flow.dispose();
  }
}
