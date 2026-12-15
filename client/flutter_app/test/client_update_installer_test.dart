// 一键更新链路单测：应用内下载控制器的状态机与落盘行为（真实临时目录 +
// mock http）、断点续传、安卓差量合成，以及静默安装 cmd 脚本的关键内容。
// UI 层不在此测。
import "dart:async";
import "dart:convert";
import "dart:io";
import "dart:typed_data";

import "package:crypto/crypto.dart";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:http/testing.dart" as http;
import "package:package_info_plus/package_info_plus.dart";

import "package:nextbot/core/services/android_apk_installer.dart";
import "package:nextbot/core/services/apk_delta_patcher.dart";
import "package:nextbot/core/services/client_update_checker.dart";
import "package:nextbot/core/services/client_update_installer.dart";

/// 最小可用补丁：整段目标都当字面量（COPY/ADD 组合逻辑由 patcher 单测覆盖）
Uint8List _wholeAddPatch(int baseSize, List<int> target) {
  final Uint8List header = utf8.encode(jsonEncode(<String, Object>{
    "baseSize": baseSize,
    "targetSize": target.length,
    "targetSha256": sha256.convert(target).toString(),
    "blockSize": 4096,
  }));
  final BytesBuilder out = BytesBuilder();
  out.add(ascii.encode(ApkDeltaPatcher.magic));
  final ByteData len = ByteData(4)..setUint32(0, header.length, Endian.little);
  out.add(len.buffer.asUint8List());
  out.add(header);
  out.add(<int>[0]);
  final ByteData addLen = ByteData(4)..setUint32(0, target.length, Endian.little);
  out.add(addLen.buffer.asUint8List());
  out.add(target);
  return out.toBytes();
}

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

  test("差量：有基线 + 对应补丁 → 只下补丁并在本地合成新包", () async {
    debugForceAndroidDelta = true;
    addTearDown(() => debugForceAndroidDelta = false);
    PackageInfo.setMockInitialValues(
      appName: "nextbot",
      packageName: "top.nextbot",
      version: "0.2.5",
      buildNumber: "15",
      buildSignature: "",
    );
    final List<int> base = List<int>.generate(4096, (int i) => i % 256);
    final List<int> target =
        List<int>.generate(4096, (int i) => (i * 7) % 256);
    File("${storageDir.path}${Platform.pathSeparator}NEXTBOT-0.2.5.apk")
        .writeAsBytesSync(base);
    final Uint8List patch = _wholeAddPatch(base.length, target);
    const String patchUrl = "http://ecs.example.com/downloads/0.2.5-to-0.2.6.patch";
    final List<String> requested = <String>[];
    final ClientUpdateFlowController c = ClientUpdateFlowController(
      downloadUrl: "http://ecs.example.com/downloads/NEXTBOT.apk",
      version: "0.2.6",
      httpClient: http.MockClient.streaming(
        (http.BaseRequest request, http.ByteStream _) async {
          requested.add(request.url.toString());
          return http.StreamedResponse(
            Stream<List<int>>.fromIterable(<List<int>>[patch]),
            200,
            contentLength: patch.length,
          );
        },
      ),
      storageDir: storageDir,
      patches: <String, ClientDeltaPatch>{
        "0.2.5": ClientDeltaPatch(
          url: patchUrl,
          size: patch.length,
          sha256: sha256.convert(patch).toString(),
          baseSize: base.length,
        ),
      },
      fullSha256: sha256.convert(target).toString(),
    );
    addTearDown(c.dispose);

    await c.begin();

    expect(c.phase, ClientUpdatePhase.downloaded);
    // 只请求了补丁，没有拉全量包
    expect(requested, <String>[patchUrl]);
    final File out =
        File("${storageDir.path}${Platform.pathSeparator}NEXTBOT-0.2.6.apk");
    expect(out.existsSync(), isTrue);
    expect(out.readAsBytesSync(), target);
  });

  test("差量：基线不存在 → 回落全量包", () async {
    debugForceAndroidDelta = true;
    addTearDown(() => debugForceAndroidDelta = false);
    PackageInfo.setMockInitialValues(
      appName: "nextbot",
      packageName: "top.nextbot",
      version: "0.2.5",
      buildNumber: "15",
      buildSignature: "",
    );
    final List<int> full = List<int>.generate(16, (int i) => i);
    final List<String> requested = <String>[];
    final ClientUpdateFlowController c = ClientUpdateFlowController(
      downloadUrl: "http://ecs.example.com/downloads/NEXTBOT.apk",
      version: "0.2.6",
      httpClient: http.MockClient.streaming(
        (http.BaseRequest request, http.ByteStream _) async {
          requested.add("${request.method} ${request.url}");
          if (request.method == "HEAD") {
            return http.StreamedResponse(
              const Stream<List<int>>.empty(),
              200,
              headers: <String, String>{"content-length": "${full.length}"},
            );
          }
          return http.StreamedResponse(
            Stream<List<int>>.fromIterable(<List<int>>[full]),
            200,
            contentLength: full.length,
          );
        },
      ),
      storageDir: storageDir,
      patches: const <String, ClientDeltaPatch>{
        "0.2.5": ClientDeltaPatch(
          url: "http://ecs.example.com/downloads/0.2.5-to-0.2.6.patch",
          size: 1,
          sha256: "deadbeef",
        ),
      },
    );
    addTearDown(c.dispose);

    await c.begin();

    expect(c.phase, ClientUpdatePhase.downloaded);
    expect(requested.last, "GET http://ecs.example.com/downloads/NEXTBOT.apk");
    expect(
      File("${storageDir.path}${Platform.pathSeparator}NEXTBOT-0.2.6.apk")
          .readAsBytesSync(),
      full,
    );
  });

  test("差量：无留存基线 → 用已安装包本体当基线合成", () async {
    debugForceAndroidDelta = true;
    addTearDown(() => debugForceAndroidDelta = false);
    // 手动安装/直装用户：update/ 目录没有上一版留存文件，但系统里有已安装包本体
    final File installedApk = File(
      "${storageDir.path}${Platform.pathSeparator}installed-base.apk",
    );
    AndroidApkInstaller.debugInstalledApkPath = installedApk.path;
    addTearDown(() => AndroidApkInstaller.debugInstalledApkPath = null);
    PackageInfo.setMockInitialValues(
      appName: "nextbot",
      packageName: "top.nextbot",
      version: "0.2.5",
      buildNumber: "15",
      buildSignature: "",
    );
    final List<int> base = List<int>.generate(4096, (int i) => i % 256);
    installedApk.writeAsBytesSync(base);
    final List<int> target =
        List<int>.generate(4096, (int i) => (i * 7) % 256);
    final Uint8List patch = _wholeAddPatch(base.length, target);
    const String patchUrl = "http://ecs.example.com/downloads/0.2.5-to-0.2.6.patch";
    final List<String> requested = <String>[];
    final ClientUpdateFlowController c = ClientUpdateFlowController(
      downloadUrl: "http://ecs.example.com/downloads/NEXTBOT.apk",
      version: "0.2.6",
      httpClient: http.MockClient.streaming(
        (http.BaseRequest request, http.ByteStream _) async {
          requested.add(request.url.toString());
          return http.StreamedResponse(
            Stream<List<int>>.fromIterable(<List<int>>[patch]),
            200,
            contentLength: patch.length,
          );
        },
      ),
      storageDir: storageDir,
      patches: <String, ClientDeltaPatch>{
        "0.2.5": ClientDeltaPatch(
          url: patchUrl,
          size: patch.length,
          sha256: sha256.convert(patch).toString(),
          baseSize: base.length,
        ),
      },
      fullSha256: sha256.convert(target).toString(),
    );
    addTearDown(c.dispose);

    await c.begin();

    expect(c.phase, ClientUpdatePhase.downloaded);
    // 只请求了补丁，没有拉全量包
    expect(requested, <String>[patchUrl]);
    final File out =
        File("${storageDir.path}${Platform.pathSeparator}NEXTBOT-0.2.6.apk");
    expect(out.existsSync(), isTrue);
    expect(out.readAsBytesSync(), target);
  });

  test("差量：已安装包本体大小与补丁基线不符 → 回落全量", () async {
    debugForceAndroidDelta = true;
    addTearDown(() => debugForceAndroidDelta = false);
    final File installedApk = File(
      "${storageDir.path}${Platform.pathSeparator}installed-base-mismatch.apk",
    );
    AndroidApkInstaller.debugInstalledApkPath = installedApk.path;
    addTearDown(() => AndroidApkInstaller.debugInstalledApkPath = null);
    installedApk.writeAsBytesSync(<int>[1, 2, 3]); // 与 baseSize 对不上
    PackageInfo.setMockInitialValues(
      appName: "nextbot",
      packageName: "top.nextbot",
      version: "0.2.5",
      buildNumber: "15",
      buildSignature: "",
    );
    final List<int> full = List<int>.generate(16, (int i) => i);
    final List<String> requested = <String>[];
    final ClientUpdateFlowController c = ClientUpdateFlowController(
      downloadUrl: "http://ecs.example.com/downloads/NEXTBOT.apk",
      version: "0.2.6",
      httpClient: http.MockClient.streaming(
        (http.BaseRequest request, http.ByteStream _) async {
          requested.add("${request.method} ${request.url}");
          if (request.method == "HEAD") {
            return http.StreamedResponse(
              const Stream<List<int>>.empty(),
              200,
              headers: <String, String>{"content-length": "${full.length}"},
            );
          }
          return http.StreamedResponse(
            Stream<List<int>>.fromIterable(<List<int>>[full]),
            200,
            contentLength: full.length,
          );
        },
      ),
      storageDir: storageDir,
      patches: const <String, ClientDeltaPatch>{
        "0.2.5": ClientDeltaPatch(
          url: "http://ecs.example.com/downloads/0.2.5-to-0.2.6.patch",
          size: 1,
          sha256: "deadbeef",
          baseSize: 4096,
        ),
      },
    );
    addTearDown(c.dispose);

    await c.begin();

    expect(c.phase, ClientUpdatePhase.downloaded);
    expect(requested.last, "GET http://ecs.example.com/downloads/NEXTBOT.apk");
    expect(
      File("${storageDir.path}${Platform.pathSeparator}NEXTBOT-0.2.6.apk")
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

  test("安卓缺权限：进入 awaitingPermission，点继续安装直接续装且不重下", () async {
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
    addTearDown(() => AndroidApkInstaller.debugInstallResult = null);

    await c.begin();
    expect(c.phase, ClientUpdatePhase.downloaded);
    expect(getCalls, 1);

    // 首次安装：系统要求「安装未知应用」授权
    AndroidApkInstaller.debugInstallResult =
        AndroidApkInstallResult.needPermission;
    await c.restartToUpdate();
    expect(c.phase, ClientUpdatePhase.awaitingPermission);
    expect(c.error, contains("安装未知应用"));
    expect(getCalls, 1, reason: "跳授权页不应触发任何重新下载");

    // 误触 begin() 也不得重新下载（守卫拦住）
    await c.begin();
    expect(getCalls, 1);
    expect(c.phase, ClientUpdatePhase.awaitingPermission);

    // 授权返回后点「继续安装」：直接拉起安装器，仍不重新下载
    AndroidApkInstaller.debugInstallResult = AndroidApkInstallResult.started;
    await c.restartToUpdate();
    expect(c.phase, ClientUpdatePhase.downloaded);
    expect(getCalls, 1, reason: "授权后续装绝不能重新下载补丁/全量包");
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
}
