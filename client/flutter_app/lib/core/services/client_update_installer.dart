import "dart:async";
import "dart:io";
import "dart:isolate";
import "dart:typed_data";

import "package:crypto/crypto.dart";
import "package:flutter/foundation.dart"
    show ChangeNotifier, debugPrint, visibleForTesting;
import "package:http/http.dart" as http;
import "package:package_info_plus/package_info_plus.dart";
import "package:path_provider/path_provider.dart";
import "./android_apk_installer.dart";
import "./apk_blockmap_patcher.dart";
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
/// 安卓块级差分（2026-12-18）：清单带 `blockmap` 时，只下载 ~0.3MB 块哈希表，
/// 扫描本机已装旧 APK（任意旧版本均可，不依赖版本号），命中的块本地拷贝、
/// 缺失区间用 Range 向新包地址拉取（跨多少版本都行，实测 157MB 包只需 ~38MB），
/// 本地拼出新包整包 sha256 校验后再交系统安装器；blockmap 缺失/旧包不可用/
/// 校验失败都自动回落全量，不影响升级可达性。
/// 下载全程支持 Range 断点续传——移动网络中断后从断点继续，不再从 0 重来。
///
/// Windows 安装器侧职责（installer/nextbot.iss 已预埋，勿在客户端重复做）：
/// `PrepareToInstall` 按路径限定 kill 残留 runtime/node 进程（本地 runtime
/// 常驻复用、应用退出不杀，其文件锁由安装器清）；`[Run] skipifsilent`
/// 保证静默安装不会自动拉起造成双开，重启由 cmd 脚本负责。
/// 块级差分并发下载参数：每个 Range 分段不超过 8MB、最多 4 路并行、单段失败
/// 最多重试 3 次（断流续拉另算）。与 electron-updater / Char 的并发 Range 实践
/// 同思路：大段切小后多路同时在飞，缩短弱网下的总耗时。
const int kBlockmapChunkBytes = 8 * 1024 * 1024;
const int kBlockmapParallelism = 4;
const int kBlockmapChunkRetries = 3;

/// 测试注入点：缩小分段大小以覆盖切段/并发/续传逻辑
@visibleForTesting
int debugBlockmapChunkBytes = kBlockmapChunkBytes;

/// 测试注入点：并发路数
@visibleForTesting
int debugBlockmapParallelism = kBlockmapParallelism;

/// 一个 Range 分段任务：目标偏移 [offset]、长度 [length]、落盘文件 [file]
class _BlockmapPartTask {
  const _BlockmapPartTask({
    required this.offset,
    required this.length,
    required this.file,
  });

  final int offset;
  final int length;
  final File file;
}

/// 兄弟分段失败后主动放弃当前分段（不算失败，不重试）
class _RangeAbortedException implements Exception {
  const _RangeAbortedException();
}

enum ClientUpdatePhase {
  idle,
  downloading,
  /// 正在扫描旧包/合成完整安装包并校验（安卓块级差分 / 全量包 sha256 校验）。
  /// [ClientUpdateFlowController.progress] 在此阶段返回真实校验进度 0~1。
  applying,
  downloaded,
  /// 安卓：APK 已下好/合成好，但缺「安装未知应用」权限，已跳系统设置页。
  /// 等待期间无按钮：用户授权返回后自动校验安装包并续装，绝不重新下载。
  awaitingPermission,
  launching,
  /// 安卓：系统安装器已装成目标版本（回到应用后发现版本号已是新版）
  completed,
  failed,
}

class ClientUpdateFlowController extends ChangeNotifier {
  ClientUpdateFlowController({
    required String downloadUrl,
    required String version,
    http.Client? httpClient,
    Directory? storageDir,
    ClientBlockmap? blockmap,
    String fullSha256 = "",
  }) : _downloadUrl = downloadUrl,
       _version = version,
       _httpClient = httpClient ?? NbClient(),
       _storageDirOverride = storageDir,
       _blockmap = blockmap,
       _fullSha256 = fullSha256;

  final String _downloadUrl;
  final String _version;
  final http.Client _httpClient;
  final Directory? _storageDirOverride;

  /// 块级差分索引（任意旧版直达最新）；空 = 不走块级差量
  final ClientBlockmap? _blockmap;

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

  /// 当前流程是否走块级差量（UI 文案「差量更新」/「下载安装包」）
  bool _delta = false;

  /// 差量分析阶段（拉 blockmap + 扫描本机旧包）：无字节进度，UI 走不定格动效
  bool _preparing = false;

  /// applying 阶段的真实进度 0~1（组装 0~0.7 + 整包 sha256 校验 0.7~1.0）
  double? _applyingProgress;

  /// 附加提示（如「安装未完成」）；进入正常阶段时清空
  String? _hint;

  /// 权限页返回后的自动续装防重入
  bool _handlingResume = false;
  bool _installRequested = false;
  Timer? _permissionPollTimer;

  ClientUpdatePhase get phase => _phase;
  int get received => _received;
  int? get total => _total;
  String? get error => _error;

  /// 当前版本（展示「已更新到 vX」用）
  String get version => _version;

  /// 附加提示（可空）
  String? get hint => _hint;

  /// 是否块级差量路径
  bool get isDelta => _delta;

  /// 是否处于差量分析（无字节进度）
  bool get isPreparing => _preparing;

  /// UI 是否按安卓形态展示（单测注入 debugForceAndroidDelta 后在桌面上也走安卓 UI）
  bool get usesAndroidUi => isAndroidUpdateUi();

  /// 当前阶段进度 0.0~1.0：
  /// - downloading：真实字节进度（差量分析阶段 / total 未知时为 null → 不定格动画）
  /// - applying：组装 + 校验的真实进度
  /// - downloaded / completed：1.0
  /// - launching / awaitingPermission：null（由 UI 走不定格动效）
  double? get progress {
    switch (_phase) {
      case ClientUpdatePhase.downloading:
        if (_preparing || _total == null || _total! <= 0) return null;
        return (_received / _total!).clamp(0.0, 1.0);
      case ClientUpdatePhase.applying:
        return (_applyingProgress ?? 0.0).clamp(0.0, 1.0);
      case ClientUpdatePhase.downloaded:
      case ClientUpdatePhase.completed:
        return 1.0;
      default:
        return null;
    }
  }

  /// 等待授权/安装期间禁止关闭弹窗（避免授权页返回后没有宿主接收自动续装）
  bool get blocksDismissal =>
      _phase == ClientUpdatePhase.awaitingPermission ||
      _phase == ClientUpdatePhase.launching;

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
    _hint = null;
    _received = 0;
    _total = null;
    _delta = false;
    _preparing = false;
    _applyingProgress = null;
    _installRequested = false;
    _phase = ClientUpdatePhase.downloading;
    _notifyNow();
    try {
      _resolvedDirPath = (await _resolveUpdateDir()).path;
      // 块级差量优先：拿不到 blockmap/旧包/合成校验失败都回落全量
      _installerPath = await _tryBlockmap() ?? await _downloadFull();
      _preparing = false;
      _phase = ClientUpdatePhase.downloaded;
      _notifyNow();
    } catch (e) {
      _preparing = false;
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
    _delta = false;
    _preparing = false;
    _applyingProgress = null;
    _hint = null;
    _notifyNow();
  }

  /// 「重启完成更新」（Windows）/「安装新版本」（Android）：
  /// - Windows：写 cmd → 静默覆盖安装 → 拉起新版 → 本应用退出；
  /// - Android：把已下载 APK 交系统安装器（FileProvider content:// URI），
  ///   随后进入 launching 等待系统安装结果（返回后 [handleAppResumed] 判定
  ///   装成 → completed；取消 → downloaded 可重装）。
  Future<void> restartToUpdate() async {
    final String? installer = _installerPath;
    // awaitingPermission：用户授权返回后自动续装走这里，APK 已在本地，
    // 绝不重新下载补丁/全量包。
    if (installer == null ||
        (_phase != ClientUpdatePhase.downloaded &&
            _phase != ClientUpdatePhase.awaitingPermission)) {
      return;
    }
    if (_android) {
      // 授权返回后的续装要先过「校验安装包」阶段（真实 sha256 校验，带进度）
      await _installAndroidApk(
        installer,
        verifyFirst: _phase == ClientUpdatePhase.awaitingPermission,
      );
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

  /// 应用回到前台（系统设置授权页 / 系统安装器返回）时由 UI 生命周期回调触发：
  /// - awaitingPermission：查询权限，已勾选 → 自动校验安装包并拉起安装器；
  /// - launching：查询已安装版本，已是目标版本 → completed；否则视为取消安装，
  ///   回到 downloaded 供再次安装（不重新下载）。
  Future<void> handleAppResumed() async {
    if (!_android || _handlingResume) return;
    _handlingResume = true;
    try {
      if (_phase == ClientUpdatePhase.awaitingPermission) {
        final bool granted = await AndroidApkInstaller.hasInstallPermission();
        if (granted && _phase == ClientUpdatePhase.awaitingPermission) {
          _permissionPollTimer?.cancel();
          final String? installer = _installerPath;
          if (installer != null) {
            await _installAndroidApk(installer, verifyFirst: true);
          }
        }
      } else if (_phase == ClientUpdatePhase.launching) {
        final String? installed = await AndroidApkInstaller.installedVersion();
        if (_phase != ClientUpdatePhase.launching) return;
        if (installed != null &&
            installed.isNotEmpty &&
            compareVersions(installed, _version) >= 0) {
          _clearPendingInstallMarker();
          _hint = null;
          _phase = ClientUpdatePhase.completed;
          _notifyNow();
        } else {
          // 从系统安装界面返回但未装成（用户取消/安装失败）：可再次安装
          _hint = "安装未完成，可重新安装";
          _phase = ClientUpdatePhase.downloaded;
          _notifyNow();
        }
      }
    } finally {
      _handlingResume = false;
    }
  }

  /// 安卓拉起系统安装器。未授予「安装未知应用」时插件会跳系统设置页并回
  /// need_permission——进入 awaitingPermission 静默等待，UI 不出现按钮：
  /// 应用回到前台（或轮询发现权限已开）即自动继续。
  Future<void> _installAndroidApk(
    String installer, {
    bool verifyFirst = false,
  }) async {
    if (_installRequested) return;
    _installRequested = true;
    try {
      if (verifyFirst) {
        final bool ok = await _verifyInstallerFile(installer);
        if (!ok) {
          _fail("安装包校验失败，请重新下载");
          return;
        }
      }
      _permissionPollTimer?.cancel();
      _phase = ClientUpdatePhase.launching;
      _error = null;
      _hint = null;
      _notifyNow();
      final AndroidApkInstallResult result =
          await AndroidApkInstaller.install(installer);
      switch (result) {
        case AndroidApkInstallResult.started:
          // 标记「待安装完成」：应用若被系统安装替换重启，下次启动核对版本后
          // 弹出「安装完成」；当前进程留在 launching，等系统安装器返回再判定。
          _writePendingInstallMarker();
          _phase = ClientUpdatePhase.launching;
          _notifyNow();
        case AndroidApkInstallResult.needPermission:
          _phase = ClientUpdatePhase.awaitingPermission;
          _error = "请在系统设置中开启「允许安装未知应用」";
          _notifyNow();
          _startPermissionWatcher();
        case AndroidApkInstallResult.failed:
          _fail("无法启动安装器，请重试");
      }
    } finally {
      _installRequested = false;
    }
  }

  /// 授权返回后的「校验安装包」：文件存在性 + 大小 + 整包 sha256（带进度）。
  /// 校验期间 phase=applying，progress 走真实进度，UI 展示校验动画。
  Future<bool> _verifyInstallerFile(String installer) async {
    final File file = File(installer);
    if (!file.existsSync() || file.lengthSync() == 0) return false;
    _phase = ClientUpdatePhase.applying;
    _applyingProgress = 0;
    _notifyNow();
    if (_fullSha256.isEmpty) {
      _applyingProgress = 1;
      _notifyNow();
      return true;
    }
    final String actual = await _sha256FileWithProgress(file, (double p) {
      _applyingProgress = p;
      _notifyThrottled();
    });
    _applyingProgress = 1;
    _notifyNow();
    return actual == _fullSha256;
  }

  /// 等待授权期间轮询权限（部分机型从设置页返回不一定掉 onResume，轮询兜底）
  void _startPermissionWatcher() {
    _permissionPollTimer?.cancel();
    _permissionPollTimer = Timer.periodic(
      const Duration(milliseconds: 600),
      (_) async {
        if (_phase != ClientUpdatePhase.awaitingPermission) {
          _permissionPollTimer?.cancel();
          return;
        }
        if (_handlingResume) return;
        _handlingResume = true;
        try {
          final bool granted = await AndroidApkInstaller.hasInstallPermission();
          if (granted && _phase == ClientUpdatePhase.awaitingPermission) {
            _permissionPollTimer?.cancel();
            final String? installer = _installerPath;
            if (installer != null) {
              await _installAndroidApk(installer, verifyFirst: true);
            }
          }
        } finally {
          _handlingResume = false;
        }
      },
    );
  }

  @override
  void dispose() {
    _cancelRequested = true;
    _permissionPollTimer?.cancel();
    _permissionPollTimer = null;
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

  /// 块级差量（blockmap）：清单带 blockmap 时，下载 ~0.3MB 块哈希表并扫描
  /// 本机已装 APK（任意旧版本均可，不依赖版本号），命中的块本地拷贝、缺失
  /// 区间用 HTTP Range 向新包地址拉取，顺序拼出新包后整包 sha256 校验。
  /// 返回 null 表示无法走块级差量（调用方回落全量）；用户取消抛出终止整轮。
  ///
  /// 缺失区间按 [kBlockmapChunkBytes] 切成小段、最多 [kBlockmapParallelism]
  /// 路并发下载到独立 part 文件，再把 part 文件按目标偏移顺序写回；每段失败
  /// 单独重试（不轻易回落全量），已完整落盘的 part 会跨取消/进程被杀复用。
  Future<String?> _tryBlockmap() async {
    final ClientBlockmap? blockmap = _blockmap;
    if (!_android || blockmap == null) return null;
    final Directory dir = _updateDir..createSync(recursive: true);
    final String sep = Platform.pathSeparator;

    // 进入差量准备阶段：拉 blockmap + 扫描旧包（无字节进度 → UI 不定格动效）
    _delta = true;
    _preparing = true;
    _received = 0;
    _total = null;
    _applyingProgress = null;
    _notifyNow();

    // 基线：优先系统里的已安装包本体（与安装时逐字节一致）；读不到路径时
    // 退回上一轮应用内更新留存的 NEXTBOT-<当前版本>.apk
    File? base;
    final String? installedPath = await AndroidApkInstaller.installedApkPath();
    if (installedPath != null) {
      final File f = File(installedPath);
      if (f.existsSync() && f.lengthSync() >= kBlockmapCdcMinSize) base = f;
    }
    if (base == null) {
      try {
        final String installed = (await PackageInfo.fromPlatform()).version;
        final File f = File("${dir.path}${sep}NEXTBOT-$installed.apk");
        if (f.existsSync() && f.lengthSync() >= kBlockmapCdcMinSize) base = f;
      } catch (_) {}
    }
    if (base == null) {
      _delta = false;
      _preparing = false;
      return null;
    }

    final File blockmapFile =
        File("${dir.path}${sep}NEXTBOT-$_version.blockmap");
    final String targetName = _targetFileName()!;
    final File target = File("${dir.path}$sep$targetName");
    final List<File> partFiles = <File>[];
    IOSink? sink;
    RandomAccessFile? baseRaf;
    try {
      // blockmap 仅 ~200KB 的索引文件，不占主进度条（避免 0.2MB/0.2MB 闪一下）
      await _downloadTo(
        blockmapFile,
        blockmap.url,
        expectedSize: blockmap.size,
        expectedSha: blockmap.sha256,
        reportProgress: false,
      );
      final BlockmapPlan plan = await ApkBlockmapPatcher.plan(
        base: base,
        blockmap: blockmapFile,
        expectedSha256: _fullSha256,
      );
      final String bmKey = blockmap.sha256.length >= 8
          ? blockmap.sha256.substring(0, 8)
          : blockmap.sha256;
      final String partPrefix = "$targetName.$bmKey.part-";
      _purgeStaleBlockmapParts(dir, keepPrefix: partPrefix);

      // 把每个下载段切成 <= chunkBytes 的分段，记录目标偏移顺序供拼装使用
      final List<_BlockmapPartTask> tasks = <_BlockmapPartTask>[];
      for (final BlockmapOp op in plan.ops) {
        if (op.copy) continue;
        final int end = op.offset + op.length;
        int off = op.offset;
        while (off < end) {
          final int len = end - off < debugBlockmapChunkBytes
              ? end - off
              : debugBlockmapChunkBytes;
          final File part =
              File("${dir.path}$sep$partPrefix$off-$len");
          partFiles.add(part);
          tasks.add(_BlockmapPartTask(
            offset: off,
            length: len,
            file: part,
          ));
          off += len;
        }
      }

      // 上次取消/进程被杀留下的完整分段直接复用（整包 sha256 兜底）
      int preloaded = 0;
      final List<_BlockmapPartTask> pending = <_BlockmapPartTask>[];
      for (final _BlockmapPartTask task in tasks) {
        if (task.file.existsSync() && task.file.lengthSync() == task.length) {
          preloaded += task.length;
        } else {
          pending.add(task);
        }
      }
      pending.sort((_BlockmapPartTask a, _BlockmapPartTask b) =>
          b.length.compareTo(a.length)); // 大段先下，4 路负载更均衡

      // 分析完成：切到真实字节进度（只统计需下载的差异字节）
      _preparing = false;
      _phase = ClientUpdatePhase.downloading;
      _received = preloaded;
      _total = plan.downloadBytes;
      _notifyNow();

      if (pending.isNotEmpty) {
        bool aborted = false;
        Object? firstError;
        StackTrace? firstStack;
        int next = 0;
        Future<void> worker() async {
          while (true) {
            if (aborted || _cancelRequested) return;
            if (next >= pending.length) return;
            final _BlockmapPartTask task = pending[next++];
            try {
              await _downloadBlockmapPart(task, isAborted: () => aborted);
            } catch (e, st) {
              if (!aborted) {
                aborted = true;
                firstError = e;
                firstStack = st;
              }
              return;
            }
          }
        }

        final int workerCount =
            pending.length < debugBlockmapParallelism
                ? pending.length
                : debugBlockmapParallelism;
        await Future.wait(<Future<void>>[
          for (int i = 0; i < workerCount; i += 1) worker(),
        ]);
        if (_cancelRequested) throw const _CancelledUpdateException();
        if (firstError != null) {
          if (firstStack != null) {
            Error.throwWithStackTrace(firstError!, firstStack!);
          }
          throw firstError!;
        }
      }

      // 拼装 + 整包校验：真实进度 0~1（组装占 0~0.7，sha256 校验占 0.7~1.0）
      _phase = ClientUpdatePhase.applying;
      _applyingProgress = 0;
      _notifyNow();
      final int targetSize = plan.targetSize > 0 ? plan.targetSize : 1;
      int assembledBytes = 0;
      void reportAssemble(int n) {
        assembledBytes += n;
        final double frac =
            (assembledBytes / targetSize).clamp(0.0, 1.0).toDouble();
        _applyingProgress = frac * 0.7;
        _notifyThrottled();
      }

      // 拼装：copy 段从旧包读，download 段按目标偏移顺序读对应 part 文件
      baseRaf = base.openSync();
      sink = target.openWrite();
      int cursor = 0;
      for (final BlockmapOp op in plan.ops) {
        if (_cancelRequested) throw const _CancelledUpdateException();
        if (op.copy) {
          baseRaf.setPositionSync(op.offset);
          // sink.add 只是入队，必须把 Uint8List 拷贝出来，不能复用同一缓冲区
          int remaining = op.length;
          while (remaining > 0) {
            final int want =
                remaining < (1 << 16) ? remaining : (1 << 16);
            final Uint8List chunk = Uint8List(want);
            final int n = baseRaf.readIntoSync(chunk, 0, want);
            if (n <= 0) {
              throw const BlockmapException("读取旧安装包失败");
            }
            sink.add(n == want ? chunk : Uint8List.sublistView(chunk, 0, n));
            reportAssemble(n);
            remaining -= n;
          }
        } else {
          final int opEnd = op.offset + op.length;
          int written = 0;
          while (cursor < tasks.length && tasks[cursor].offset < opEnd) {
            final _BlockmapPartTask task = tasks[cursor];
            if (task.offset < op.offset || task.offset + task.length > opEnd) {
              throw const BlockmapException("差分分段与下载计划不一致");
            }
            if (!task.file.existsSync() ||
                task.file.lengthSync() != task.length) {
              throw const BlockmapException("差分分段不完整");
            }
            await for (final List<int> chunk in task.file.openRead()) {
              if (_cancelRequested) throw const _CancelledUpdateException();
              sink.add(chunk);
              reportAssemble(chunk.length);
            }
            written += task.length;
            cursor += 1;
          }
          if (written != op.length) {
            throw const BlockmapException("差分分段缺失");
          }
        }
      }
      if (cursor != tasks.length) {
        throw const BlockmapException("差分分段多余");
      }
      await sink.flush();
      await sink.close();
      sink = null;
      baseRaf.closeSync();
      baseRaf = null;

      // 整包校验：sha256 在独立 isolate 里边算边回报进度（0.7 → 1.0）
      _applyingProgress = 0.7;
      _notifyNow();
      final String actual = await _sha256FileWithProgress(target, (double p) {
        _applyingProgress = 0.7 + 0.3 * p;
        _notifyThrottled();
      });
      _applyingProgress = 1.0;
      _notifyNow();
      final String expected =
          _fullSha256.isNotEmpty ? _fullSha256 : plan.targetSha256;
      if (expected.isNotEmpty && actual != expected) {
        throw const BlockmapException("合成结果与清单校验不一致");
      }
      try {
        blockmapFile.deleteSync();
      } catch (_) {}
      _deleteBlockmapParts(partFiles);
      _purgeOtherInstallers(dir, keepName: targetName);
      return target.path;
    } catch (e) {
      try {
        await sink?.close();
      } catch (_) {}
      try {
        baseRaf?.closeSync();
      } catch (_) {}
      try {
        if (target.existsSync()) target.deleteSync();
      } catch (_) {}
      try {
        if (blockmapFile.existsSync()) blockmapFile.deleteSync();
      } catch (_) {}
      final bool cancelled = e is _CancelledUpdateException || _cancelRequested;
      // 用户取消保留已完整下载的分段，下次 begin 续用；真失败则清干净
      if (!cancelled) _deleteBlockmapParts(partFiles);
      if (cancelled) rethrow;
      debugPrint("[update-flow] blockmap failed, fallback to full: $e");
      _delta = false;
      _preparing = false;
      _applyingProgress = null;
      _received = 0;
      _total = null;
      _phase = ClientUpdatePhase.downloading;
      _notifyNow();
      return null;
    }
  }

  /// 下载单个分段到 part 文件：失败最多重试 [kBlockmapChunkRetries] 次
  /// （断流续拉由 `_downloadRangeInto` 内部负责），取消/兄弟分段失败立即停。
  Future<void> _downloadBlockmapPart(
    _BlockmapPartTask task, {
    required bool Function() isAborted,
  }) async {
    Object? lastError;
    for (int attempt = 0; attempt < kBlockmapChunkRetries; attempt += 1) {
      if (_cancelRequested) throw const _CancelledUpdateException();
      if (isAborted()) throw const _RangeAbortedException();
      int attemptBytes = 0;
      IOSink? sink;
      try {
        sink = task.file.openWrite();
        await _downloadRangeInto(
          sink,
          _downloadUrl,
          task.offset,
          task.offset + task.length,
          isAborted: isAborted,
          onBytes: (int n) {
            attemptBytes += n;
            _received += n;
            _notifyThrottled();
          },
        );
        await sink.flush();
        await sink.close();
        sink = null;
        if (!task.file.existsSync() ||
            task.file.lengthSync() != task.length) {
          throw HttpException("Range 分段长度不符");
        }
        return;
      } catch (e) {
        _received -= attemptBytes;
        try {
          await sink?.close();
        } catch (_) {}
        try {
          if (task.file.existsSync()) task.file.deleteSync();
        } catch (_) {}
        if (e is _CancelledUpdateException ||
            e is _RangeAbortedException ||
            _cancelRequested ||
            isAborted()) {
          rethrow;
        }
        lastError = e;
        if (attempt + 1 < kBlockmapChunkRetries) {
          await Future<void>.delayed(
            Duration(milliseconds: 300 * (attempt + 1)),
          );
        }
      }
    }
    throw lastError ?? HttpException("Range 分段下载失败");
  }

  /// 从新包 URL 用 HTTP Range 拉 [start, endExclusive) 字节并顺序写入 [sink]。
  /// 单段流中途断开时从断点续拉（最多 3 次）；HTTP 异常直接上抛由外层重试。
  Future<void> _downloadRangeInto(
    IOSink sink,
    String url,
    int start,
    int endExclusive, {
    required void Function(int n) onBytes,
    bool Function()? isAborted,
  }) async {
    final int total = endExclusive - start;
    int done = 0;
    int reconnects = 0;
    while (done < total) {
      if (_cancelRequested) throw const _CancelledUpdateException();
      if (isAborted?.call() ?? false) throw const _RangeAbortedException();
      final int from = start + done;
      final http.Request request = http.Request("GET", Uri.parse(url));
      request.headers["range"] = "bytes=$from-${endExclusive - 1}";
      final http.StreamedResponse res = await _httpClient
          .send(request)
          .timeout(const Duration(seconds: 30));
      if (res.statusCode != 206) {
        await res.stream.drain<void>().catchError((_) {});
        throw HttpException("Range 请求返回 HTTP ${res.statusCode}");
      }
      final int? crStart = _contentRangeStart(res.headers["content-range"]);
      if (crStart != null && crStart != from) {
        await res.stream.drain<void>().catchError((_) {});
        throw HttpException("Range 响应起点不符：$crStart != $from");
      }
      await for (final List<int> chunk in res.stream) {
        if (_cancelRequested) throw const _CancelledUpdateException();
        if (isAborted?.call() ?? false) throw const _RangeAbortedException();
        if (done + chunk.length > total) {
          throw HttpException("Range 响应超出请求范围：$done+${chunk.length} > $total");
        }
        sink.add(chunk);
        done += chunk.length;
        onBytes(chunk.length);
      }
      if (done < total) {
        reconnects += 1;
        if (reconnects > 3) {
          throw HttpException("Range 下载不完整：$done/$total");
        }
      }
    }
  }

  /// 清理旧 blockmap（或旧目标版本）遗留的分段文件（不动当前 blockmap 对应的 part）
  void _purgeStaleBlockmapParts(Directory dir, {required String keepPrefix}) {
    try {
      for (final FileSystemEntity e in dir.listSync()) {
        final String base = e.path.split(Platform.pathSeparator).last;
        if (!base.contains(".part-")) continue;
        if (base.startsWith(keepPrefix)) continue;
        try {
          e.deleteSync();
        } catch (_) {}
      }
    } catch (_) {}
  }

  void _deleteBlockmapParts(Iterable<File> parts) {
    for (final File part in parts) {
      try {
        if (part.existsSync()) part.deleteSync();
      } catch (_) {}
    }
  }

  /// `bytes 100-199/1000` → 100
  static int? _contentRangeStart(String? value) {
    if (value == null) return null;
    final RegExpMatch? m = RegExp(r"bytes\s+(\d+)-").firstMatch(value);
    return m == null ? null : int.tryParse(m.group(1)!);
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
      mainPackage: true,
    );
    _purgeOtherInstallers(dir, keepName: name);
    return finalFile.path;
  }

  /// 通用下载：成品复用 → Range 断点续传 → 尺寸/sha256 校验 → 原子改名。
  /// [expectedSize] 已知（差量补丁）直接用；未知且 [useHeadForSize] 时先 HEAD
  /// 一次拿长度（桌面旧行为：升级失败重开应用再点不重复消耗流量）。
  /// [reportProgress]=false 用于 blockmap 等小索引文件：不占用主进度条。
  /// [mainPackage]=true 时在字节下完后进入 applying 阶段并回报真实校验进度。
  Future<void> _downloadTo(
    File dest,
    String url, {
    int? expectedSize,
    String? expectedSha,
    bool useHeadForSize = false,
    bool reportProgress = true,
    bool mainPackage = false,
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
    if (reportProgress) {
      _received = resumeFrom;
      _total = total;
      _notifyNow();
    }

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
      if (reportProgress) _received = 0;
      total ??= res.contentLength;
      try {
        if (part.existsSync()) part.deleteSync();
      } catch (_) {}
    } else {
      throw HttpException("HTTP ${res.statusCode}");
    }
    if (reportProgress) _total = total;

    final IOSink sink = part.openWrite(
      mode: append ? FileMode.append : FileMode.write,
    );
    _sink = sink;
    final Completer<void> done = Completer<void>();
    _bodyDone = done;
    _bodySub = res.stream.listen(
      (List<int> chunk) {
        sink.add(chunk);
        if (reportProgress) {
          _received += chunk.length;
          _notifyThrottled();
        }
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
    if (mainPackage) {
      // 进入「校验安装包」阶段：sha256 边算边回报进度，UI 进度条平滑走满
      _phase = ClientUpdatePhase.applying;
      _applyingProgress = 0;
      _notifyNow();
      if (expectedSha != null) {
        final String digest = await _sha256FileWithProgress(part, (double p) {
          _applyingProgress = p;
          _notifyThrottled();
        });
        _applyingProgress = 1;
        _notifyNow();
        if (digest != expectedSha) {
          try {
            part.deleteSync();
          } catch (_) {}
          throw HttpException("下载内容校验失败");
        }
      } else {
        _applyingProgress = 1;
        _notifyNow();
      }
    } else if (expectedSha != null && await _fileSha256(part) != expectedSha) {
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

  /// 带进度的整包 sha256（独立 isolate 边读边回传已处理字节，主 isolate
  /// 动画不掉帧）。UI 的「正在校验安装包 xx%」就来自这里。
  Future<String> _sha256FileWithProgress(
    File file,
    void Function(double progress) onProgress,
  ) async {
    final int total = file.lengthSync();
    final ReceivePort port = ReceivePort();
    final Completer<String> done = Completer<String>();
    final StreamSubscription<dynamic> sub = port.listen((dynamic msg) {
      if (msg is int) {
        if (total > 0) {
          onProgress((msg / total).clamp(0.0, 1.0).toDouble());
        }
      } else if (msg is String && !done.isCompleted) {
        done.complete(msg);
      }
    });
    final Isolate iso = await Isolate.spawn<_HashFileJob>(
      _hashFileIsolate,
      _HashFileJob(port.sendPort, file.path),
    );
    try {
      return await done.future;
    } finally {
      await sub.cancel();
      port.close();
      iso.kill(priority: Isolate.immediate);
    }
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
            lower.endsWith(".part") ||
            lower.contains(".part-")) {
          e.deleteSync();
        }
      }
    } catch (_) {}
  }

  /// 「待安装完成」标记：拉起系统安装器前写入目标版本号；应用被系统安装
  /// 替换并重启后，启动时 [consumePendingInstallCompletion] 核对版本 → 弹
  /// 「安装完成」。没装成（取消安装）则标记保留，下次启动仍不满足版本条件。
  static const String kPendingInstallMarkerName = "pending_install.txt";

  void _writePendingInstallMarker() {
    try {
      final Directory dir = _updateDir..createSync(recursive: true);
      File("${dir.path}${Platform.pathSeparator}$kPendingInstallMarkerName")
          .writeAsStringSync(_version, flush: true);
    } catch (_) {}
  }

  void _clearPendingInstallMarker() {
    try {
      final File f = File(
        "${_updateDir.path}${Platform.pathSeparator}$kPendingInstallMarkerName",
      );
      if (f.existsSync()) f.deleteSync();
    } catch (_) {}
  }

  /// 预览/组件测试注入任意状态（不改真实下载逻辑）
  @visibleForTesting
  void debugSetState({
    required ClientUpdatePhase phase,
    int received = 0,
    int? total,
    double? applyingProgress,
    bool delta = false,
    bool preparing = false,
    String? error,
    String? hint,
  }) {
    _phase = phase;
    _received = received;
    _total = total;
    _applyingProgress = applyingProgress;
    _delta = delta;
    _preparing = preparing;
    _error = error;
    _hint = hint;
    _notifyNow();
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

class _HashFileJob {
  const _HashFileJob(this.send, this.path);
  final SendPort send;
  final String path;
}

/// 独立 isolate：分块读文件算 sha256，按已读字节回报进度（每 ~1MB 一次）
Future<void> _hashFileIsolate(_HashFileJob job) async {
  final File f = File(job.path);
  final int total = f.lengthSync();
  int done = 0;
  int lastSent = 0;
  final Stream<List<int>> source = f.openRead().transform(
        StreamTransformer<List<int>, List<int>>.fromHandlers(
          handleData: (List<int> chunk, EventSink<List<int>> sink) {
            done += chunk.length;
            if (done - lastSent >= (1 << 20) || done >= total) {
              lastSent = done;
              job.send.send(done);
            }
            sink.add(chunk);
          },
        ),
      );
  final Digest digest = await sha256.bind(source).first;
  Isolate.exit(job.send, digest.toString());
}

/// 启动时消费「安装完成」标记：若当前已安装版本 >= 待安装目标版本，清标记并
/// 返回目标版本号（供启动弹「安装完成」动效）；否则返回 null。
Future<String?> consumePendingInstallCompletion() async {
  try {
    Directory dir;
    if (Platform.isAndroid) {
      final Directory base = await getApplicationSupportDirectory();
      dir = Directory("${base.path}${Platform.pathSeparator}update");
    } else {
      dir = resolveUpdateDirectory();
    }
    final File marker = File(
      "${dir.path}${Platform.pathSeparator}${ClientUpdateFlowController.kPendingInstallMarkerName}",
    );
    if (!marker.existsSync()) return null;
    final String target = marker.readAsStringSync().trim();
    if (target.isEmpty) {
      try {
        marker.deleteSync();
      } catch (_) {}
      return null;
    }
    final String local = (await PackageInfo.fromPlatform()).version;
    if (compareVersions(local, target) >= 0) {
      try {
        marker.deleteSync();
      } catch (_) {}
      return target;
    }
    return null;
  } catch (_) {
    return null;
  }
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

/// 测试注入点：单测跑在桌面上，置真后按安卓块级差分路径走（扫描旧包 + Range 合成）
@visibleForTesting
bool debugForceAndroidDelta = false;

/// 当前是否按安卓形态展示更新 UI（升级弹窗/流程面板/胶囊共用；预览与单测
/// 在桌面上通过 [debugForceAndroidDelta] 注入安卓形态）
bool isAndroidUpdateUi() => Platform.isAndroid || debugForceAndroidDelta;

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
    blockmap: manifest?.blockmap,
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
