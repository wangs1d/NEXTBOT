// 临时取证（跑完即删）：把真实服务端录下的规划会话（2026-12-13「兴义→厦门 3 天」，
// 正式 Key，含飞猪实价景点票价、机票卡、住宿卡）回放给真实的 TravelPlanFlowController，
// 用手机端聊天里真实的内联规划流组件（TravelPlanInlineFlowView + 真实卡片）按用户真实
// 操作逐步截图。
//
// 运行：
//   node <tmp>/plan_replay_server.mjs 3102 <steps.jsonl>
//   flutter test test/tmp_travel_plan_chain_evidence_test.dart
import "dart:async" show unawaited;
import "dart:io";
import "dart:typed_data";
import "dart:ui" show ImageByteFormat;

import "package:flutter/material.dart";
import "package:flutter/rendering.dart";
import "package:flutter/services.dart" show FontLoader, MethodCall, MethodChannel;
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/features/chat/media_disk_cache.dart";
import "package:nextbot/features/chat/travel_plan_archive.dart";
import "package:nextbot/mobile_ui/mobile_theme.dart";

const String _outDir = "../../.tmp_shot/travel_plan_chain_20261213";
const String _seed = "帮我规划兴义到厦门3天的行程，12月20日出发，两个人，想看海和逛老街";
const String _variant = "dark";

const String _realBase = "http://127.0.0.1:3000";
const String _replayBase = "http://127.0.0.1:3102";

/// 桌面宿主上 ApiConfig.httpBase 被强制成本机 3000（烤入的 HTTP_BASE 不生效），
/// 这里在网络层把规划会话相关请求原样改道到回放服务——真实控制器/组件一行不改。
/// 外站图片（飞猪酒店图在 alicdn）也改道回放服务的图片代理：flutter_tester 进程里
/// 直连 HTTPS 会挂起（Dart 命令行与 curl 都正常），图片字节仍然是真的。
class _ReplayOverrides extends HttpOverrides {
  @override
  HttpClient createHttpClient(SecurityContext? context) =>
      _ReplayClient(super.createHttpClient(context));
}

class _ReplayClient implements HttpClient {
  _ReplayClient(this._inner);
  final HttpClient _inner;

  static Uri _rewrite(Uri url) {
    final String s = url.toString();
    if (s.startsWith("$_realBase/")) {
      final String rest = s.substring(_realBase.length);
      const List<String> routed = <String>["/travel/plan-session", "/travel/plans", "/travel/media"];
      if (routed.any(rest.startsWith)) return Uri.parse("$_replayBase$rest");
      return url;
    }
    if (url.scheme == "https" && url.host == "img.alicdn.com") {
      return Uri.parse("$_replayBase/remote-img?u=${Uri.encodeComponent(s)}");
    }
    return url;
  }

  Future<HttpClientRequest> _open(String method, Uri url) =>
      _inner.openUrl(method, _rewrite(url));

  @override
  Future<HttpClientRequest> openUrl(String method, Uri url) => _open(method, url);
  @override
  Future<HttpClientRequest> getUrl(Uri url) => _open("GET", url);
  @override
  Future<HttpClientRequest> postUrl(Uri url) => _open("POST", url);
  @override
  Future<HttpClientRequest> headUrl(Uri url) => _open("HEAD", url);
  @override
  Future<HttpClientRequest> putUrl(Uri url) => _open("PUT", url);
  @override
  Future<HttpClientRequest> deleteUrl(Uri url) => _open("DELETE", url);
  @override
  Future<HttpClientRequest> patchUrl(Uri url) => _open("PATCH", url);
  @override
  bool get autoUncompress => _inner.autoUncompress;
  @override
  set autoUncompress(bool value) => _inner.autoUncompress = value;
  @override
  Duration get idleTimeout => _inner.idleTimeout;
  @override
  set idleTimeout(Duration value) => _inner.idleTimeout = value;
  @override
  Duration? get connectionTimeout => _inner.connectionTimeout;
  @override
  set connectionTimeout(Duration? value) => _inner.connectionTimeout = value;
  @override
  int? get maxConnectionsPerHost => _inner.maxConnectionsPerHost;
  @override
  set maxConnectionsPerHost(int? value) => _inner.maxConnectionsPerHost = value;
  @override
  String? get userAgent => _inner.userAgent;
  @override
  set userAgent(String? value) => _inner.userAgent = value;
  @override
  void close({bool force = false}) => _inner.close(force: force);
  @override
  dynamic noSuchMethod(Invocation invocation) =>
      throw UnsupportedError("回放客户端没有转发：${invocation.memberName}");
}

Future<void> _loadFont(String family, List<String> paths) async {
  final FontLoader loader = FontLoader(family);
  for (final String p in paths) {
    final File f = File(p);
    if (!f.existsSync()) continue;
    final Uint8List bytes = f.readAsBytesSync();
    loader.addFont(Future<ByteData>.value(ByteData.sublistView(bytes)));
  }
  await loader.load();
}

/// 等控制器把这轮走完（回放服务即时返回，但 Future 要真实事件循环推进）。
Future<void> _settle(WidgetTester tester, TravelPlanFlowController c) async {
  for (int i = 0; i < 600; i++) {
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 50)));
    await tester.pump(const Duration(milliseconds: 50));
    if (!c.busy) break;
  }
  await tester.pump(const Duration(milliseconds: 400));
}

/// 等这一屏的图全都真正上屏：每个 CachedMediaImage 都已换成 Image，且每个 RawImage
/// 都已拿到解码后的位图。磁盘缓存层在测试环境不可用，每张图都要先等它失败、再走
/// 网络、再解码，每一步都要真实时间 + 一帧，只看 imageCache 计数会漏。
Future<void> _settleImages(WidgetTester tester) async {
  // 这一屏一直没有图片组件（纯文字/行程卡）就别干等
  int idleRounds = 0;
  for (int i = 0; i < 120; i++) {
    await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 500)));
    await tester.pump();
    final int cached = find.byType(CachedMediaImage).evaluate().length;
    final int images = find.byType(Image).evaluate().length;
    bool allPainted = true;
    for (final Element e in find.byType(RawImage).evaluate()) {
      if ((e.widget as RawImage).image == null) allPainted = false;
    }
    if (cached > 0 && images >= cached && allPainted) {
      await tester.runAsync(() => Future<void>.delayed(const Duration(milliseconds: 300)));
      await tester.pump(const Duration(milliseconds: 100));
      return;
    }
    idleRounds = cached == 0 ? idleRounds + 1 : 0;
    if (idleRounds >= 8) return;
  }
  // ignore: avoid_print
  print("images not settled: cached=${find.byType(CachedMediaImage).evaluate().length} "
      "image=${find.byType(Image).evaluate().length} raw=${find.byType(RawImage).evaluate().length}");
}

Future<void> _shot(WidgetTester tester, GlobalKey key, String name) async {
  await _settleImages(tester);
  final RenderRepaintBoundary boundary =
      key.currentContext!.findRenderObject()! as RenderRepaintBoundary;
  final dynamic rawImage = await tester.runAsync(() => boundary.toImage(pixelRatio: 2.0));
  final ByteData? bytes = await tester
      .runAsync<ByteData?>(() => rawImage.toByteData(format: ImageByteFormat.png));
  final Directory dir = Directory(_outDir)..createSync(recursive: true);
  final File out = File("${dir.path}/$name.png");
  out.writeAsBytesSync(bytes!.buffer.asUint8List());
  // ignore: avoid_print
  print("evidence: ${out.path} (${bytes.lengthInBytes}B, ${boundary.size}, "
      "imgs=${find.byType(CachedMediaImage).evaluate().length})");
}

/// 开场那句话在真机上由聊天页画成用户气泡（不在规划流里），这里按同一套配色补上。
Widget _seedBubble(MobilePalette p) {
  final double screenWidth = 390;
  return Padding(
    padding: const EdgeInsets.only(bottom: 12),
    child: Align(
      alignment: Alignment.centerRight,
      child: Container(
        constraints: BoxConstraints(maxWidth: MobileTheme.chatBubbleMaxWidth(screenWidth)),
        padding: const EdgeInsets.symmetric(horizontal: 15, vertical: 11),
        decoration: BoxDecoration(
          color: p.userBubble,
          borderRadius: const BorderRadius.only(
            topLeft: Radius.circular(MobileTheme.bubbleRadius),
            topRight: Radius.circular(6),
            bottomLeft: Radius.circular(MobileTheme.bubbleRadius),
            bottomRight: Radius.circular(MobileTheme.bubbleRadius),
          ),
        ),
        child: Text(
          _seed,
          style: TextStyle(fontSize: 15.5, height: 1.45, color: p.userBubbleText),
        ),
      ),
    ),
  );
}

Widget _host({
  required TravelPlanFlowController controller,
  required GlobalKey key,
}) {
  final ThemeData theme = MobileTheme.dark;
  const MobilePalette p = MobilePalette.dark;
  return MaterialApp(
    debugShowCheckedModeBanner: false,
    theme: theme,
    darkTheme: theme,
    themeMode: ThemeMode.dark,
    home: Scaffold(
      backgroundColor: Colors.transparent,
      body: Align(
        alignment: Alignment.topCenter,
        child: RepaintBoundary(
          key: key,
          child: ColoredBox(
            // 手机端主壳的页面底色（深色 #171717），画进截图范围
            color: MobileTheme.agentHomeDarkBase,
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 24, 16, 24),
              child: AnimatedBuilder(
                animation: controller,
                builder: (BuildContext context, _) => Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: <Widget>[
                    _seedBubble(p),
                    TravelPlanInlineFlowView(
                      controller: controller,
                      agentName: "",
                      onOpenPlan: (_) async {},
                      onClose: () {},
                      onFocusComposer: () {},
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

void main() {
  setUpAll(() async {
    // flutter_test 默认把所有 HTTP 打成 400；这里放开真实网络，并把规划会话请求与
    // 酒店图改道到回放服务
    HttpOverrides.global = _ReplayOverrides();
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(const MethodChannel("window_manager"),
            (MethodCall call) async {
      if (call.method == "isMaximized") return false;
      return null;
    });
    await _loadFont("MiSans", <String>[
      "assets/fonts/MiSans-Regular.otf",
      "assets/fonts/MiSans-Medium.otf",
      "assets/fonts/MiSans-Semibold.otf",
      "assets/fonts/MiSans-Bold.otf",
    ]);
    final String? flutterRoot = Platform.environment["FLUTTER_ROOT"];
    if (flutterRoot != null) {
      await _loadFont("MaterialIcons", <String>[
        "$flutterRoot/bin/cache/artifacts/material_fonts/materialicons-regular.otf",
      ]);
    }
  });

  testWidgets("真实规划链路逐步取证（$_variant）", (WidgetTester tester) async {
    tester.view.physicalSize = const Size(390, 4200);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final TravelPlanFlowController controller = TravelPlanFlowController();
    final GlobalKey key = GlobalKey();
    await tester.pumpWidget(_host(controller: controller, key: key));
    await tester.pump();

    // 1) 开场：发起会话，Agent 追问预算
    unawaited(controller.start(_seed));
    await _settle(tester, controller);
    await _shot(tester, key, "${_variant}_1-开始");

    // 2) 答预算 → 景点挑选卡（真实实拍图 + 评分 + 实时票价）
    unawaited(controller.sendText("舒适型就行，预算人均两千以内"));
    await _settle(tester, controller);
    await _shot(tester, key, "${_variant}_2-挑景点");

    // 3) 「全部交给你」→ 自动核价出方案（行程卡）
    await tester.tap(find.text("全部交给你"));
    await tester.pump();
    await _settle(tester, controller);
    await _shot(tester, key, "${_variant}_3-出方案");

    // 4) 答「坐飞机」→ 机票实价交通卡
    unawaited(controller.sendText("坐飞机"));
    await _settle(tester, controller);
    await _shot(tester, key, "${_variant}_4-机票报价");

    // 5) 选第一班 → 住宿挑选卡（飞猪真实酒店图 + 实时房价）
    await tester.tap(find.text("选这班出发"));
    await tester.pump();
    await _settle(tester, controller);
    await _shot(tester, key, "${_variant}_5-挑住宿");

    // 6) 选第一家 → 收尾
    await tester.tap(find.text("选这家").first);
    await tester.pump();
    await _settle(tester, controller);
    await _shot(tester, key, "${_variant}_6-完成");

    // 放开真实网络后 HttpClient 会留 keep-alive 空闲计时器；收掉免得 teardown 报挂起计时器
    await tester.pump(const Duration(seconds: 16));
  });
}
