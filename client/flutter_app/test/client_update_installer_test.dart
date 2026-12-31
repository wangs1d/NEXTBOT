// 一键更新链路单测：应用内下载控制器的状态机与落盘行为（真实临时目录 +
// mock http）、断点续传、安卓差量合成，以及静默安装 cmd 脚本的关键内容。
// UI 层不在此测。
import "dart:async";
import "dart:io";
import "dart:typed_data";

import "package:crypto/crypto.dart";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:http/testing.dart" as http;
import "package:package_info_plus/package_info_plus.dart";

import "package:nextbot/core/services/android_apk_installer.dart";
import "package:nextbot/core/services/apk_blockmap_patcher.dart";
import "package:nextbot/core/services/client_update_checker.dart";
import "package:nextbot/core/services/client_update_installer.dart";

void main() {
  late Directory storageDir;

  setUp(() async {
    storageDir = await Directory.systemTemp.createTemp("upd_flow_test");
  });

  tearDown(() async {
    if (storageDir.existsSync()) {
      await storageDir.delete(recursive: true);
    }
  });

  ClientUpdateFlowController buildController({
    required http.Client client,
    required String url,
  }) {
    return ClientUpdateFlowController(
      downloadUrl: url,
      version: "0.2.2",
      httpClient: client,
      storageDir: storageDir,
    );
  }

  http.MockClient mockServer({
    List<List<int>> chunks = const <List<int>>[],
    int? contentLength,
    int getStatus = 200,
    void Function()? onGet,
  }) {
    return http.MockClient.streaming(
      (http.BaseRequest request, http.ByteStream _) async {
        if (request.method == "HEAD") {
          return http.StreamedResponse(
            const Stream<List<int>>.empty(),
            200,
            headers: contentLength == null
                ? const <String, String>{}
                : <String, String>{"content-length": "$contentLength"},
          );
        }
        onGet?.call();
        if (getStatus != 200) {
          return http.StreamedResponse(
            const Stream<List<int>>.empty(),
            getStatus,
          );
        }
        return http.StreamedResponse(
          Stream<List<int>>.fromIterable(chunks),
          200,
          contentLength: contentLength ?? chunks.fold<int>(0, (int a, List<int> b) => a + b.length),
        );
      },
    );
  }

  const String fakeUrl = "http://ecs.example.com/downloads/Nextbot-Setup-0.2.2.exe";
  const String desktopName = "Nextbot-Setup-0.2.2.exe";

  test("下载完成：落盘、进度到 100%、状态 downloaded", () async {
    final ClientUpdateFlowController c = buildController(
      client: mockServer(chunks: <List<int>>[
        List<int>.filled(3, 1),
        List<int>.filled(5, 2),
      ]),
      url: fakeUrl,
    );
    addTearDown(c.dispose);

    await c.begin();

    expect(c.phase, ClientUpdatePhase.downloaded);
    expect(c.progress, 1.0);
    expect(c.received, 8);
    final File f = File("${storageDir.path}${Platform.pathSeparator}Nextbot-Setup-0.2.2.exe");
    expect(f.existsSync(), isTrue);
    expect(f.lengthSync(), 8);
  });

  test("已有同尺寸成品：复用不再发起 GET", () async {
    final File existing = File(
      "${storageDir.path}${Platform.pathSeparator}Nextbot-Setup-0.2.2.exe",
    );
    existing.writeAsBytesSync(List<int>.filled(8, 9));
    int getCalls = 0;
    final ClientUpdateFlowController c = buildController(
      client: mockServer(contentLength: 8, onGet: () => getCalls++),
      url: fakeUrl,
    );
    addTearDown(c.dispose);

    await c.begin();

    expect(c.phase, ClientUpdatePhase.downloaded);
    expect(getCalls, 0);
    expect(existing.readAsBytesSync()[0], 9);
  });

  test("服务端 500：进入 failed 且带错误文案", () async {
    final ClientUpdateFlowController c = buildController(
      client: mockServer(getStatus: 500),
      url: fakeUrl,
    );
    addTearDown(c.dispose);

    await c.begin();

    expect(c.phase, ClientUpdatePhase.failed);
    expect(c.error, isNotNull);
  });

  test("下载中取消：回到 idle，已下部分保留供续传", () async {
    final StreamController<List<int>> stalled = StreamController<List<int>>();
    final ClientUpdateFlowController c = buildController(
      client: http.MockClient.streaming(
        (http.BaseRequest request, http.ByteStream _) async {
          if (request.method == "HEAD") {
            return http.StreamedResponse(
              const Stream<List<int>>.empty(),
              200,
              headers: const <String, String>{"content-length": "1000"},
            );
          }
          return http.StreamedResponse(stalled.stream, 200, contentLength: 1000);
        },
      ),
      url: fakeUrl,
    );
    addTearDown(c.dispose);
    addTearDown(stalled.close);

    final Future<void> begun = c.begin();
    await Future<void>.delayed(const Duration(milliseconds: 50));
    expect(c.phase, ClientUpdatePhase.downloading);
    expect(Directory(storageDir.path).listSync().any(
          (FileSystemEntity e) => e.path.endsWith(".part"),
        ), isTrue);

    await c.cancel();
    await begun;

    expect(c.phase, ClientUpdatePhase.idle);
    // 断点续传（2026-12-08）：取消不清 .part，下次 begin 从断点继续
    expect(
      Directory(storageDir.path).listSync().any(
            (FileSystemEntity e) => e.path.endsWith(".part"),
          ),
      isTrue,
    );
  });

  test("断点续传：已有 .part 时带 Range 续下并拼成完整文件", () async {
    final List<int> full = List<int>.generate(8, (int i) => i);
    File("${storageDir.path}${Platform.pathSeparator}$desktopName.part")
        .writeAsBytesSync(full.sublist(0, 4));
    String? range;
    final ClientUpdateFlowController c = buildController(
      client: http.MockClient.streaming(
        (http.BaseRequest request, http.ByteStream _) async {
          if (request.method == "HEAD") {
            return http.StreamedResponse(
              const Stream<List<int>>.empty(),
              200,
              headers: const <String, String>{"content-length": "8"},
            );
          }
          range = request.headers["range"];
          return http.StreamedResponse(
            Stream<List<int>>.fromIterable(<List<int>>[full.sublist(4)]),
            206,
            headers: const <String, String>{"content-range": "bytes 4-7/8"},
          );
        },
      ),
      url: fakeUrl,
    );
    addTearDown(c.dispose);

    await c.begin();

    expect(c.phase, ClientUpdatePhase.downloaded);
    expect(range, "bytes=4-");
    expect(
      File("${storageDir.path}${Platform.pathSeparator}$desktopName")
          .readAsBytesSync(),
      full,
    );
  });

  test("非 exe 直链时文件名回落为 Nextbot-Setup-<版本>.exe", () async {
    final ClientUpdateFlowController c = buildController(
      client: mockServer(chunks: <List<int>>[<int>[1]]),
      url: "http://ecs.example.com/downloads/blob/abc123",
    );
    addTearDown(c.dispose);

    await c.begin();

    expect(
      File("${storageDir.path}${Platform.pathSeparator}Nextbot-Setup-0.2.2.exe")
          .existsSync(),
      isTrue,
    );
  });

  test("安卓缺权限：进入 awaitingPermission 静默等待，授权返回自动校验安装且不重下", () async {
    debugForceAndroidDelta = true;
    addTearDown(() => debugForceAndroidDelta = false);
    final List<int> apk = List<int>.generate(16, (int i) => i);
    int getCalls = 0;
    final ClientUpdateFlowController c = ClientUpdateFlowController(
      downloadUrl: fakeUrl,
      version: "0.2.2",
      httpClient: mockServer(
        contentLength: apk.length,
        chunks: <List<int>>[apk],
        onGet: () => getCalls++,
      ),
      storageDir: storageDir,
    );
    addTearDown(c.dispose);
    addTearDown(() {
      AndroidApkInstaller.debugInstallResult = null;
      AndroidApkInstaller.debugHasInstallPermission = null;
      AndroidApkInstaller.debugInstalledVersion = null;
    });

    await c.begin();
    expect(c.phase, ClientUpdatePhase.downloaded);
    expect(c.progress, 1.0);
    expect(getCalls, 1);

    // 首次安装：系统要求「安装未知应用」授权
    AndroidApkInstaller.debugInstallResult =
        AndroidApkInstallResult.needPermission;
    await c.restartToUpdate();
    expect(c.phase, ClientUpdatePhase.awaitingPermission);
    expect(c.error, contains("安装未知应用"));
    expect(c.blocksDismissal, isTrue);
    expect(getCalls, 1, reason: "跳授权页不应触发任何重新下载");

    // 误触 begin() 也不得重新下载（守卫拦住）
    await c.begin();
    expect(getCalls, 1);
    expect(c.phase, ClientUpdatePhase.awaitingPermission);

    // 还没勾选权限就返回：保持等待，不装
    AndroidApkInstaller.debugHasInstallPermission = false;
    AndroidApkInstaller.debugInstallResult = AndroidApkInstallResult.started;
    await c.handleAppResumed();
    expect(c.phase, ClientUpdatePhase.awaitingPermission);
    expect(getCalls, 1);

    // 勾选权限后返回：自动校验安装包 → 拉起安装器（记录经过的相位），不重下
    final List<ClientUpdatePhase> seen = <ClientUpdatePhase>[];
    c.addListener(() {
      if (seen.isEmpty || seen.last != c.phase) seen.add(c.phase);
    });
    AndroidApkInstaller.debugHasInstallPermission = true;
    await c.handleAppResumed();
    expect(seen, containsAllInOrder(<ClientUpdatePhase>[
      ClientUpdatePhase.applying,
      ClientUpdatePhase.launching,
    ]));
    expect(c.phase, ClientUpdatePhase.launching);
    expect(getCalls, 1, reason: "授权后续装绝不能重新下载补丁/全量包");

    // 拉起安装器前写入「待安装完成」标记
    final File marker = File(
      "${storageDir.path}${Platform.pathSeparator}"
      "${ClientUpdateFlowController.kPendingInstallMarkerName}",
    );
    expect(marker.existsSync(), isTrue);

    // 系统安装器返回但仍是旧版本（用户取消）：回到可重装，不重下
    AndroidApkInstaller.debugInstalledVersion = "0.2.1";
    await c.handleAppResumed();
    expect(c.phase, ClientUpdatePhase.downloaded);
    expect(c.hint, contains("安装未完成"));
    expect(getCalls, 1);

    // 再次安装 → 装成目标版本 → 安装完成态，清掉标记
    await c.restartToUpdate();
    expect(c.phase, ClientUpdatePhase.launching);
    AndroidApkInstaller.debugInstalledVersion = "0.2.2";
    await c.handleAppResumed();
    expect(c.phase, ClientUpdatePhase.completed);
    expect(c.progress, 1.0);
    expect(marker.existsSync(), isFalse);
  });

  test("静默安装脚本：等退轮询 + 静默参数 + 拉起新版三要素齐备", () {
    final String s = ClientUpdateFlowController.kApplyUpdateScript;
    expect(s, contains('tasklist /FI "PID eq %1"'));
    expect(s, contains(":waitloop"));
    expect(s, contains("/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /CLOSEAPPLICATIONS"));
    expect(s, contains('start "" "%3"'));
    // detached 无控制台：必须用 ping 做延时，timeout 会立即失败导致空转
    expect(s, contains("ping -n 2 127.0.0.1"));
    expect(s, isNot(contains("timeout ")));
  });

  // ── 块级差分（blockmap）：任意旧版直达最新 ──

  Uint8List buildBlockmapBytes(List<int> target) =>
      ApkBlockmapPatcher.buildBlockmapBytes(Uint8List.fromList(target));

  Uint8List blockPattern(int blocks, int seed) => Uint8List.fromList(
        List<int>.generate(
          blocks * 4096,
          (int i) => (i % 4096 ~/ 7 + seed + i ~/ 4096 * 13) % 251,
        ),
      );

  /// 支持 Range 的 mock 文件服务：同一 host 下按 path 提供 blockmap / 目标 APK
  http.MockClient rangeServer({
    required String blockmapPath,
    required List<int> blockmapBytes,
    required String apkPath,
    required List<int> target,
    List<String>? log,
    bool ignoreRange = false,
    bool corruptRange = false,
    bool apkFails = false,
  }) {
    return http.MockClient.streaming(
      (http.BaseRequest request, http.ByteStream _) async {
        final String path = request.url.path;
        final String range = request.headers["range"] ?? "";
        log?.add(range.isEmpty ? "GET $path" : "GET $path [$range]");
        if (request.method == "HEAD") {
          return http.StreamedResponse(
            const Stream<List<int>>.empty(),
            200,
            headers: <String, String>{"content-length": "${target.length}"},
          );
        }
        if (path == blockmapPath) {
          return http.StreamedResponse(
            Stream<List<int>>.fromIterable(<List<int>>[blockmapBytes]),
            200,
            contentLength: blockmapBytes.length,
          );
        }
        if (path == apkPath) {
          if (apkFails) {
            return http.StreamedResponse(
              const Stream<List<int>>.empty(),
              500,
            );
          }
          if (range.isEmpty) {
            return http.StreamedResponse(
              Stream<List<int>>.fromIterable(<List<int>>[target]),
              200,
              contentLength: target.length,
            );
          }
          if (ignoreRange) {
            return http.StreamedResponse(
              Stream<List<int>>.fromIterable(<List<int>>[target]),
              200,
              contentLength: target.length,
            );
          }
          final RegExpMatch? m =
              RegExp(r"bytes=(\d+)-(\d+)").firstMatch(range);
          final int start = int.parse(m!.group(1)!);
          final int end = int.parse(m.group(2)!);
          List<int> slice = target.sublist(start, end + 1);
          if (corruptRange) {
            slice = List<int>.from(slice)..[0] = (slice[0] + 1) % 256;
          }
          return http.StreamedResponse(
            Stream<List<int>>.fromIterable(<List<int>>[slice]),
            206,
            headers: <String, String>{
              "content-range": "bytes $start-$end/${target.length}",
              "content-length": "${slice.length}",
            },
          );
        }
        return http.StreamedResponse(const Stream<List<int>>.empty(), 404);
      },
    );
  }

  test("块级差分：任意旧版直达最新，只下 blockmap + 缺失 Range，合成逐字节一致", () async {
    debugForceAndroidDelta = true;
    addTearDown(() => debugForceAndroidDelta = false);
    // 旧版装的是 0.2.1，目标 0.2.9——差距任意大也不依赖版本号
    final Uint8List base = blockPattern(64, 5);
    final List<int> target = List<int>.from(base);
    // 改坏第 20、第 40 块（两段缺失中间隔 76KB <= 128KB，合并为一个 Range）
    final Uint8List changed = blockPattern(1, 9);
    target.setRange(20 * 4096, 21 * 4096, changed);
    target.setRange(40 * 4096, 41 * 4096, changed);
    final File installedApk =
        File("${storageDir.path}${Platform.pathSeparator}installed-base.apk")
          ..writeAsBytesSync(base);
    AndroidApkInstaller.debugInstalledApkPath = installedApk.path;
    addTearDown(() => AndroidApkInstaller.debugInstalledApkPath = null);
    PackageInfo.setMockInitialValues(
      appName: "nextbot",
      packageName: "top.nextbot",
      version: "0.2.1",
      buildNumber: "10",
      buildSignature: "",
    );
    final Uint8List blockmapBytes = buildBlockmapBytes(target);
    final List<String> log = <String>[];
    final ClientUpdateFlowController c = ClientUpdateFlowController(
      downloadUrl: "http://ecs.example.com/downloads/NEXTBOT.apk",
      version: "0.2.9",
      httpClient: rangeServer(
        blockmapPath: "/downloads/bm.blockmap",
        blockmapBytes: blockmapBytes,
        apkPath: "/downloads/NEXTBOT.apk",
        target: target,
        log: log,
      ),
      storageDir: storageDir,
      blockmap: ClientBlockmap(
        url: "http://ecs.example.com/downloads/bm.blockmap",
        size: blockmapBytes.length,
        sha256: sha256.convert(blockmapBytes).toString(),
      ),
      fullSha256: sha256.convert(target).toString(),
    );
    addTearDown(c.dispose);

    await c.begin();

    expect(c.phase, ClientUpdatePhase.downloaded);
    final File out =
        File("${storageDir.path}${Platform.pathSeparator}NEXTBOT-0.2.9.apk");
    expect(out.existsSync(), isTrue);
    expect(out.readAsBytesSync(), target);
    // 请求顺序：blockmap 先下；APK 只发过带 Range 的缺失段，没有整包 GET
    expect(log.first, "GET /downloads/bm.blockmap");
    final List<String> apkReqs =
        log.where((String l) => l.contains("/downloads/NEXTBOT.apk")).toList();
    expect(apkReqs.length, 1, reason: "两处小缺失被合并为 1 次 Range 请求");
    expect(apkReqs.every((String l) => l.contains("[bytes=")), isTrue);
    // blockmap 临时文件已清理；合成的目标是唯一保留的安装包
    expect(
      storageDir.listSync().any((FileSystemEntity e) =>
          e.path.endsWith(".blockmap") || e.path.endsWith(".part")),
      isFalse,
    );
  });

  test("块级差分：已安装包路径拿不到时，用更新目录留存的旧版 APK 当基线", () async {
    debugForceAndroidDelta = true;
    addTearDown(() => debugForceAndroidDelta = false);
    AndroidApkInstaller.debugInstalledApkPath = null;
    PackageInfo.setMockInitialValues(
      appName: "nextbot",
      packageName: "top.nextbot",
      version: "0.2.4",
      buildNumber: "14",
      buildSignature: "",
    );
    final Uint8List base = blockPattern(64, 3);
    final List<int> target = List<int>.from(base);
    target.setRange(0, 4096, blockPattern(1, 21));
    File("${storageDir.path}${Platform.pathSeparator}NEXTBOT-0.2.4.apk")
        .writeAsBytesSync(base);
    final Uint8List blockmapBytes = buildBlockmapBytes(target);
    final List<String> log = <String>[];
    final ClientUpdateFlowController c = ClientUpdateFlowController(
      downloadUrl: "http://ecs.example.com/downloads/NEXTBOT.apk",
      version: "0.2.9",
      httpClient: rangeServer(
        blockmapPath: "/downloads/bm.blockmap",
        blockmapBytes: blockmapBytes,
        apkPath: "/downloads/NEXTBOT.apk",
        target: target,
        log: log,
      ),
      storageDir: storageDir,
      blockmap: ClientBlockmap(
        url: "http://ecs.example.com/downloads/bm.blockmap",
        size: blockmapBytes.length,
        sha256: sha256.convert(blockmapBytes).toString(),
      ),
      fullSha256: sha256.convert(target).toString(),
    );
    addTearDown(c.dispose);

    await c.begin();

    expect(c.phase, ClientUpdatePhase.downloaded);
    final File out =
        File("${storageDir.path}${Platform.pathSeparator}NEXTBOT-0.2.9.apk");
    expect(out.readAsBytesSync(), target);
    expect(
      log.where((String l) => l.contains("[bytes=")).length,
      1,
      reason: "只有首块缺失 → 1 次 Range",
    );
  });

  test("块级差分：没有任何旧包可用 → 回落全量下载", () async {
    debugForceAndroidDelta = true;
    addTearDown(() => debugForceAndroidDelta = false);
    AndroidApkInstaller.debugInstalledApkPath = null;
    PackageInfo.setMockInitialValues(
      appName: "nextbot",
      packageName: "top.nextbot",
      version: "0.2.1",
      buildNumber: "10",
      buildSignature: "",
    );
    final List<int> target = List<int>.filled(32, 7);
    final Uint8List blockmapBytes = buildBlockmapBytes(target);
    final List<String> log = <String>[];
    final ClientUpdateFlowController c = ClientUpdateFlowController(
      downloadUrl: "http://ecs.example.com/downloads/NEXTBOT.apk",
      version: "0.2.9",
      httpClient: rangeServer(
        blockmapPath: "/downloads/bm.blockmap",
        blockmapBytes: blockmapBytes,
        apkPath: "/downloads/NEXTBOT.apk",
        target: target,
        log: log,
      ),
      storageDir: storageDir,
      blockmap: ClientBlockmap(
        url: "http://ecs.example.com/downloads/bm.blockmap",
        size: blockmapBytes.length,
        sha256: sha256.convert(blockmapBytes).toString(),
      ),
      fullSha256: sha256.convert(target).toString(),
    );
    addTearDown(c.dispose);

    await c.begin();

    expect(c.phase, ClientUpdatePhase.downloaded);
    expect(log, contains("GET /downloads/NEXTBOT.apk"));
    expect(
      File("${storageDir.path}${Platform.pathSeparator}NEXTBOT-0.2.9.apk")
          .readAsBytesSync(),
      target,
    );
  });

  test("块级差分：Range 返回内容损坏 → 整包 sha 校验失败 → 回落全量成功", () async {
    debugForceAndroidDelta = true;
    addTearDown(() => debugForceAndroidDelta = false);
    final Uint8List base = blockPattern(64, 5);
    final List<int> target = List<int>.from(base);
    // 换一块与旧包任何块都不相同的内容，确保真的走 Range 下载
    target.setRange(
      16 * 4096,
      17 * 4096,
      Uint8List.fromList(
        List<int>.generate(4096, (int i) => (i * 5 + 99) % 251),
      ),
    );
    final File installedApk =
        File("${storageDir.path}${Platform.pathSeparator}installed-base.apk")
          ..writeAsBytesSync(base);
    AndroidApkInstaller.debugInstalledApkPath = installedApk.path;
    addTearDown(() => AndroidApkInstaller.debugInstalledApkPath = null);
    PackageInfo.setMockInitialValues(
      appName: "nextbot",
      packageName: "top.nextbot",
      version: "0.2.1",
      buildNumber: "10",
      buildSignature: "",
    );
    final Uint8List blockmapBytes = buildBlockmapBytes(target);
    final List<String> log = <String>[];
    final ClientUpdateFlowController c = ClientUpdateFlowController(
      downloadUrl: "http://ecs.example.com/downloads/NEXTBOT.apk",
      version: "0.2.9",
      httpClient: rangeServer(
        blockmapPath: "/downloads/bm.blockmap",
        blockmapBytes: blockmapBytes,
        apkPath: "/downloads/NEXTBOT.apk",
        target: target,
        log: log,
        corruptRange: true,
      ),
      storageDir: storageDir,
      blockmap: ClientBlockmap(
        url: "http://ecs.example.com/downloads/bm.blockmap",
        size: blockmapBytes.length,
        sha256: sha256.convert(blockmapBytes).toString(),
      ),
      fullSha256: sha256.convert(target).toString(),
    );
    addTearDown(c.dispose);

    await c.begin();

    expect(c.phase, ClientUpdatePhase.downloaded);
    // 先走了 Range（被改坏），校验失败后回落整包 GET 并成功
    expect(
      log.where((String l) => l.contains("[bytes=")).isNotEmpty,
      isTrue,
    );
    expect(log.last, "GET /downloads/NEXTBOT.apk");
    expect(
      File("${storageDir.path}${Platform.pathSeparator}NEXTBOT-0.2.9.apk")
          .readAsBytesSync(),
      target,
    );
  });

  test("块级差分：并发分段下载 + 复用上次留下的完整分段，进度/顺序正确", () async {
    debugForceAndroidDelta = true;
    addTearDown(() => debugForceAndroidDelta = false);
    addTearDown(() {
      debugBlockmapChunkBytes = kBlockmapChunkBytes;
      debugBlockmapParallelism = kBlockmapParallelism;
    });
    debugBlockmapChunkBytes = 8192;
    debugBlockmapParallelism = 4;
    final Uint8List base = blockPattern(64, 7);
    final List<int> target = List<int>.from(base);
    final Uint8List changed = Uint8List.fromList(
      List<int>.generate(4096, (int i) => (i * 7 + 31) % 251),
    );
    // 块 20 与块 40 变更；中间命中块 <= 128KB 合并成一个大下载段
    target.setRange(20 * 4096, 21 * 4096, changed);
    target.setRange(40 * 4096, 41 * 4096, changed);
    final File installedApk =
        File("${storageDir.path}${Platform.pathSeparator}installed-base.apk")
          ..writeAsBytesSync(base);
    AndroidApkInstaller.debugInstalledApkPath = installedApk.path;
    addTearDown(() => AndroidApkInstaller.debugInstalledApkPath = null);
    PackageInfo.setMockInitialValues(
      appName: "nextbot",
      packageName: "top.nextbot",
      version: "0.2.1",
      buildNumber: "10",
      buildSignature: "",
    );
    final Uint8List blockmapBytes = buildBlockmapBytes(target);
    final String blockmapSha = sha256.convert(blockmapBytes).toString();
    // 先用规划器解析出真实的下载操作，按时长切出分段清单
    final File bmTmp = File(
        "${storageDir.path}${Platform.pathSeparator}_plan.blockmap")
      ..writeAsBytesSync(blockmapBytes);
    final BlockmapPlan plan = await ApkBlockmapPatcher.plan(
      base: installedApk,
      blockmap: bmTmp,
      expectedSha256: sha256.convert(target).toString(),
    );
    bmTmp.deleteSync();
    final List<BlockmapOp> downloadOps =
        plan.ops.where((BlockmapOp op) => !op.copy).toList();
    int totalParts = 0;
    for (final BlockmapOp op in downloadOps) {
      totalParts += (op.length + 8191) ~/ 8192; // 8192 字节分段数
    }
    final int expectedDownload = plan.downloadBytes;
    expect(totalParts, greaterThanOrEqualTo(5));
    // 模拟上次被杀死：首个下载分段的第一个 8192 分段已完整落盘
    final BlockmapOp firstOp = downloadOps.first;
    final int firstOffset = firstOp.offset;
    final int firstLen = firstOp.length < 8192 ? firstOp.length : 8192;
    final String partPrefix = "NEXTBOT-0.2.9.apk.${blockmapSha.substring(0, 8)}.part-";
    final String firstPart =
        "${storageDir.path}${Platform.pathSeparator}$partPrefix$firstOffset-$firstLen";
    File(firstPart)
        .writeAsBytesSync(target.sublist(firstOffset, firstOffset + firstLen));

    final List<String> log = <String>[];
    int inFlight = 0;
    int maxInFlight = 0;
    final http.Client client = http.MockClient.streaming(
      (http.BaseRequest request, http.ByteStream _) async {
        final String path = request.url.path;
        final String range = request.headers["range"] ?? "";
        log.add(range.isEmpty ? "GET $path" : "GET $path [$range]");
        if (path == "/downloads/bm.blockmap") {
          return http.StreamedResponse(
            Stream<List<int>>.fromIterable(<List<int>>[blockmapBytes]),
            200,
            contentLength: blockmapBytes.length,
          );
        }
        if (path == "/downloads/NEXTBOT.apk" && range.isNotEmpty) {
          inFlight += 1;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          await Future<void>.delayed(const Duration(milliseconds: 40));
          inFlight -= 1;
          final RegExpMatch m =
              RegExp(r"bytes=(\d+)-(\d+)").firstMatch(range)!;
          final int start = int.parse(m.group(1)!);
          final int end = int.parse(m.group(2)!);
          final List<int> slice = target.sublist(start, end + 1);
          return http.StreamedResponse(
            Stream<List<int>>.fromIterable(<List<int>>[slice]),
            206,
            headers: <String, String>{
              "content-range": "bytes $start-$end/${target.length}",
              "content-length": "${slice.length}",
            },
          );
        }
        if (path == "/downloads/NEXTBOT.apk") {
          return http.StreamedResponse(
            Stream<List<int>>.fromIterable(<List<int>>[target]),
            200,
            contentLength: target.length,
          );
        }
        return http.StreamedResponse(const Stream<List<int>>.empty(), 404);
      },
    );
    final ClientUpdateFlowController c = ClientUpdateFlowController(
      downloadUrl: "http://ecs.example.com/downloads/NEXTBOT.apk",
      version: "0.2.9",
      httpClient: client,
      storageDir: storageDir,
      blockmap: ClientBlockmap(
        url: "http://ecs.example.com/downloads/bm.blockmap",
        size: blockmapBytes.length,
        sha256: blockmapSha,
      ),
      fullSha256: sha256.convert(target).toString(),
    );
    addTearDown(c.dispose);

    // 差量全过程进度：准备阶段=不定格（null），跨过分段后=真实字节进度，
    // 不能像旧实现那样下完 200KB 索引就卡在 100%
    final List<double?> downloadingProgress = <double?>[];
    final List<ClientUpdatePhase> phases = <ClientUpdatePhase>[];
    c.addListener(() {
      if (phases.isEmpty || phases.last != c.phase) phases.add(c.phase);
      if (c.phase == ClientUpdatePhase.downloading) {
        downloadingProgress.add(c.progress);
      }
    });
    await c.begin();

    expect(c.phase, ClientUpdatePhase.downloaded, reason: "更新失败: ${c.error}");
    expect(c.isDelta, isTrue);
    expect(c.total, expectedDownload);
    expect(c.received, expectedDownload);
    expect(c.progress, 1.0);
    expect(downloadingProgress.first, isNull,
        reason: "差量分析阶段不应展示伪 100%，应为不定格动效");
    expect(
      downloadingProgress.any((double? p) => p != null && p > 0 && p < 1),
      isTrue,
      reason: "差量下载应有真实中间进度",
    );
    expect(phases, containsAllInOrder(<ClientUpdatePhase>[
      ClientUpdatePhase.downloading,
      ClientUpdatePhase.applying,
      ClientUpdatePhase.downloaded,
    ]));
    // 首分段的首个分段复用已有 part，只剩 totalParts-1 个请求；4 路并行
    final List<String> rangeReqs = log
        .where((String l) => l.contains("[bytes="))
        .toList();
    expect(rangeReqs.length, totalParts - 1);
    expect(
      rangeReqs.any((String l) =>
          l.contains("bytes=$firstOffset-${firstOffset + firstLen - 1}")),
      isFalse,
      reason: "已完整落盘的分段不应重复请求",
    );
    expect(maxInFlight, 4, reason: "应达到 4 路并发");
    expect(log.any((String l) => l == "GET /downloads/NEXTBOT.apk"), isFalse,
        reason: "不应出现整包 GET");
    final File out =
        File("${storageDir.path}${Platform.pathSeparator}NEXTBOT-0.2.9.apk");
    expect(out.readAsBytesSync(), target);
    // part 临时文件应全部清理
    expect(
      storageDir.listSync().any((FileSystemEntity e) => e.path.contains(".part-")),
      isFalse,
    );
  });

  test("块级差分：单段返回 500 自动重试成功，不回落全量", () async {
    debugForceAndroidDelta = true;
    addTearDown(() => debugForceAndroidDelta = false);
    final Uint8List base = blockPattern(64, 3);
    final List<int> target = List<int>.from(base);
    target.setRange(
      32 * 4096,
      33 * 4096,
      Uint8List.fromList(
        List<int>.generate(4096, (int i) => (i * 9 + 41) % 251),
      ),
    );
    final File installedApk =
        File("${storageDir.path}${Platform.pathSeparator}installed-base.apk")
          ..writeAsBytesSync(base);
    AndroidApkInstaller.debugInstalledApkPath = installedApk.path;
    addTearDown(() => AndroidApkInstaller.debugInstalledApkPath = null);
    PackageInfo.setMockInitialValues(
      appName: "nextbot",
      packageName: "top.nextbot",
      version: "0.2.1",
      buildNumber: "10",
      buildSignature: "",
    );
    final Uint8List blockmapBytes = buildBlockmapBytes(target);
    final List<String> log = <String>[];
    int rangeAttempts = 0;
    final http.Client client = http.MockClient.streaming(
      (http.BaseRequest request, http.ByteStream _) async {
        final String path = request.url.path;
        final String range = request.headers["range"] ?? "";
        log.add(range.isEmpty ? "GET $path" : "GET $path [$range]");
        if (path == "/downloads/bm.blockmap") {
          return http.StreamedResponse(
            Stream<List<int>>.fromIterable(<List<int>>[blockmapBytes]),
            200,
            contentLength: blockmapBytes.length,
          );
        }
        if (path == "/downloads/NEXTBOT.apk" && range.isNotEmpty) {
          rangeAttempts += 1;
          if (rangeAttempts == 1) {
            return http.StreamedResponse(
              const Stream<List<int>>.empty(),
              500,
            );
          }
          final RegExpMatch m =
              RegExp(r"bytes=(\d+)-(\d+)").firstMatch(range)!;
          final int start = int.parse(m.group(1)!);
          final int end = int.parse(m.group(2)!);
          final List<int> slice = target.sublist(start, end + 1);
          return http.StreamedResponse(
            Stream<List<int>>.fromIterable(<List<int>>[slice]),
            206,
            headers: <String, String>{
              "content-range": "bytes $start-$end/${target.length}",
              "content-length": "${slice.length}",
            },
          );
        }
        if (path == "/downloads/NEXTBOT.apk") {
          return http.StreamedResponse(
            Stream<List<int>>.fromIterable(<List<int>>[target]),
            200,
            contentLength: target.length,
          );
        }
        return http.StreamedResponse(const Stream<List<int>>.empty(), 404);
      },
    );
    final ClientUpdateFlowController c = ClientUpdateFlowController(
      downloadUrl: "http://ecs.example.com/downloads/NEXTBOT.apk",
      version: "0.2.9",
      httpClient: client,
      storageDir: storageDir,
      blockmap: ClientBlockmap(
        url: "http://ecs.example.com/downloads/bm.blockmap",
        size: blockmapBytes.length,
        sha256: sha256.convert(blockmapBytes).toString(),
      ),
      fullSha256: sha256.convert(target).toString(),
    );
    addTearDown(c.dispose);

    await c.begin();

    expect(c.phase, ClientUpdatePhase.downloaded, reason: "更新失败: ${c.error}");
    expect(rangeAttempts, 2, reason: "第一次 500，第二次重试成功");
    expect(log.any((String l) => l == "GET /downloads/NEXTBOT.apk"), isFalse,
        reason: "重试成功就不应回落全量");
    final File out =
        File("${storageDir.path}${Platform.pathSeparator}NEXTBOT-0.2.9.apk");
    expect(out.readAsBytesSync(), target);
  });
}
