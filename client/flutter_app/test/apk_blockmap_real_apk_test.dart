// 真实 APK 端到端验收测试（默认跳过，需显式提供两个真实安装包路径）：
//   NEXTBOT_REAL_BASE_APK=<旧版 APK 绝对路径>
//   NEXTBOT_REAL_TARGET_APK=<目标新版 APK 绝对路径>
//   [NEXTBOT_REAL_NODE=node]  可选，跑 make-apk-blockmap.mjs 用
//
// 流程完全走生产链路：Node 脚本现生成 blockmap → 本地真实 HTTP 服务（支持
// Range）→ ClientUpdateFlowController 扫描真实旧包、下载缺失区间、合成新包、
// 整包 sha256 校验；断言产物与目标包逐字节一致（sha256）+ 下载量远小于全量。
import "dart:io";

import "package:crypto/crypto.dart";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:package_info_plus/package_info_plus.dart";

import "package:nextbot/core/services/android_apk_installer.dart";
import "package:nextbot/core/services/client_update_checker.dart";
import "package:nextbot/core/services/client_update_installer.dart";

Future<String> _sha256File(File f) async =>
    (await sha256.bind(f.openRead()).first).toString();

void main() {
  final String basePath = Platform.environment["NEXTBOT_REAL_BASE_APK"] ?? "";
  final String targetPath =
      Platform.environment["NEXTBOT_REAL_TARGET_APK"] ?? "";
  final bool hasFiles = basePath.isNotEmpty &&
      targetPath.isNotEmpty &&
      File(basePath).existsSync() &&
      File(targetPath).existsSync();

  test(
    "真实 APK：块级差分从任意旧版直达最新，产物 sha256 一致且节省流量",
    () async {
      final File target = File(targetPath);
      final int targetLen = target.lengthSync();
      final String expectedSha = await _sha256File(target);
      final String version =
          Platform.environment["NEXTBOT_REAL_VERSION"] ?? "0.2.12";

      // 1) 用发布脚本现生成 blockmap（与发版完全同一份实现）
      final Directory scratch = await Directory.systemTemp.createTemp("bm_real");
      addTearDown(() async {
        if (scratch.existsSync()) await scratch.delete(recursive: true);
      });
      final String blockmapPath =
          "${scratch.path}${Platform.pathSeparator}$version-test.blockmap";
      final String node =
          Platform.environment["NEXTBOT_REAL_NODE"] ?? "node";
      final ProcessResult gen = await Process.run(node, <String>[
        "../../scripts/release/make-apk-blockmap.mjs",
        targetPath,
        "--out",
        blockmapPath,
        "--version",
        "test",
        "--base",
        basePath,
      ]);
      expect(gen.exitCode, 0, reason: "生成 blockmap 失败: ${gen.stderr}");
      final File blockmapFile = File(blockmapPath);
      expect(blockmapFile.existsSync(), isTrue);
      final List<int> blockmapBytes = blockmapFile.readAsBytesSync();
      final String blockmapSha =
          sha256.convert(blockmapBytes).toString();

      // 2) 本地真实 HTTP 服务：支持 Range 的 APK 分发
      final List<int> targetBytes = target.readAsBytesSync();
      final List<String> log = <String>[];
      int bytesServed = 0;
      final HttpServer server =
          await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      addTearDown(() => server.close(force: true));
      server.listen((HttpRequest req) async {
        final String path = req.uri.path;
        final String? rangeHeader = req.headers.value("range");
        log.add(rangeHeader == null ? "GET $path" : "GET $path [$rangeHeader]");
        if (path == "/bm.blockmap") {
          req.response.statusCode = 200;
          req.response.headers.contentLength = blockmapBytes.length;
          req.response.add(blockmapBytes);
        } else if (path == "/NEXTBOT.apk") {
          if (rangeHeader == null) {
            req.response.statusCode = 200;
            req.response.headers.contentLength = targetBytes.length;
            req.response.add(targetBytes);
            bytesServed += targetBytes.length;
          } else {
            final RegExpMatch m =
                RegExp(r"bytes=(\d+)-(\d+)").firstMatch(rangeHeader)!;
            final int s = int.parse(m.group(1)!);
            final int e = int.parse(m.group(2)!);
            final List<int> slice = targetBytes.sublist(s, e + 1);
            req.response.statusCode = 206;
            req.response.headers
                .set("content-range", "bytes $s-$e/${targetBytes.length}");
            req.response.headers.contentLength = slice.length;
            req.response.add(slice);
            bytesServed += slice.length;
          }
        } else {
          req.response.statusCode = 404;
        }
        await req.response.close();
      });

      // 3) 走生产更新控制器（真实旧包 / 真实 HTTP / 真实磁盘）
      final Directory storageDir =
          await Directory("${scratch.path}${Platform.pathSeparator}update")
              .create(recursive: true);
      debugForceAndroidDelta = true;
      addTearDown(() => debugForceAndroidDelta = false);
      AndroidApkInstaller.debugInstalledApkPath = basePath;
      addTearDown(() => AndroidApkInstaller.debugInstalledApkPath = null);
      PackageInfo.setMockInitialValues(
        appName: "nextbot",
        packageName: "top.nextbot",
        version: "0.2.9", // 故意写成任意旧版本号：块级差分不依赖版本键
        buildNumber: "10",
        buildSignature: "",
      );
      final String base = "http://127.0.0.1:${server.port}";
      final ClientUpdateFlowController c = ClientUpdateFlowController(
        downloadUrl: "$base/NEXTBOT.apk",
        version: version,
        httpClient: http.Client(),
        storageDir: storageDir,
        blockmap: ClientBlockmap(
          url: "$base/bm.blockmap",
          size: blockmapBytes.length,
          sha256: blockmapSha,
        ),
        fullSha256: expectedSha,
      );
      addTearDown(c.dispose);

      final Stopwatch sw = Stopwatch()..start();
      await c.begin();
      sw.stop();

      expect(c.phase, ClientUpdatePhase.downloaded,
          reason: "更新失败: ${c.error}");
      final File out =
          File("${storageDir.path}${Platform.pathSeparator}NEXTBOT-$version.apk");
      expect(out.existsSync(), isTrue);
      final String actualSha = await _sha256File(out);
      expect(actualSha, expectedSha, reason: "合成产物与目标 APK 不一致");

      final int fullLen = targetLen;
      final double servedMb = bytesServed / 1024 / 1024;
      // ignore: avoid_print
      print(
        "[real-blockmap] 通过：目标 ${(fullLen / 1024 / 1024).toStringAsFixed(1)}MB，"
        "下载 ${servedMb.toStringAsFixed(1)}MB（blockmap+Range），"
        "请求 ${log.length} 次，耗时 ${(sw.elapsedMilliseconds / 1000).toStringAsFixed(1)}s",
      );
      // 真实 APK 预期下载量明显小于全量（0.2.11→0.2.12 新增 40MB 模型后实测仍省 ~40MB）
      expect(bytesServed, lessThan((fullLen * 0.95).round()),
          reason: "块级差分应至少省下 5% 流量");
      // 没有整包 GET（全部是 Range 206 或 blockmap）
      final Iterable<String> apkReqs =
          log.where((String l) => l.contains("/NEXTBOT.apk"));
      expect(apkReqs.every((String l) => l.contains("[bytes=")), isTrue,
          reason: "不应出现整包 GET: $apkReqs");
      // 并发分片：8MB/段、最多 4 路并行；请求数上限按总下载量 / 8MB + Range 段数余量
      expect(
          apkReqs.length,
          lessThanOrEqualTo(
              (bytesServed / kBlockmapChunkBytes).ceil() + 10),
          reason: "Range 请求应已合并并分片成少量大段: ${apkReqs.length}");
    },
    skip: hasFiles
        ? false
        : "未提供 NEXTBOT_REAL_BASE_APK / NEXTBOT_REAL_TARGET_APK，跳过真实 APK 验收",
    timeout: const Timeout(Duration(minutes: 10)),
  );
}