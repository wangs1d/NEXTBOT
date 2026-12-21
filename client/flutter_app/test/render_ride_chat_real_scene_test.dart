// 真实手机主界面（MobileChatPage）里的主动叫车卡对话场景渲染：
//   flutter test test/render_ride_chat_real_scene_test.dart
// 输出 test/goldens/ride_chat_real_scene_dark.png（1170x2532，390x844 @3x）。
library;

import "dart:async";
import "dart:io";
import "dart:typed_data";
import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter/rendering.dart";
import "package:flutter/services.dart";
import "package:flutter_test/flutter_test.dart";
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";

import "package:nextbot/core/config/api_config.dart";
import "package:nextbot/core/models/chat_models.dart";
import "package:nextbot/core/services/agent_name_store.dart";
import "package:nextbot/core/services/digital_human_avatar_store.dart";
import "package:nextbot/features/chat/digital_human_rtc_view.dart";
import "package:nextbot/mobile_ui/mobile_chat_controller.dart";
import "package:nextbot/mobile_ui/mobile_chat_page.dart";
import "package:nextbot/mobile_ui/mobile_line_icons.dart";
import "package:nextbot/mobile_ui/mobile_theme.dart";

import "helpers/temp_path_provider.dart";
import "mobile_chat_intro_pacing_test.dart" show EmptyHistoryStoreForTest;

class _ScenePathProvider extends TempPathProviderPlatform {
  @override
  Future<String?> getApplicationCachePath() async => directory.path;
}

// ── 暗色示意底图瓦片（离线渲染用，替代测试环境不可达的高德瓦片） ──
class _MapTileHttpOverrides extends HttpOverrides {
  _MapTileHttpOverrides(this.png);
  final Uint8List png;
  @override
  HttpClient createHttpClient(SecurityContext? context) =>
      _MapTileHttpClient(png);
}

class _MapTileHttpClient implements HttpClient {
  _MapTileHttpClient(this.png);
  final Uint8List png;
  @override
  bool autoUncompress = true;
  @override
  Future<HttpClientRequest> getUrl(Uri url) async => _MapTileRequest(png, url);
  @override
  Future<HttpClientRequest> openUrl(String method, Uri url) async =>
      _MapTileRequest(png, url);
  @override
  void close({bool force = false}) {}
  @override
  dynamic noSuchMethod(Invocation invocation) => null;
}

class _MapTileRequest implements HttpClientRequest {
  _MapTileRequest(this.png, this.url);
  final Uint8List png;
  final Uri url;
  @override
  final HttpHeaders headers = _MapTileHeaders();
  @override
  bool followRedirects = true;
  @override
  int maxRedirects = 5;
  @override
  int contentLength = -1;
  @override
  bool persistentConnection = true;
  @override
  Future<HttpClientResponse> close() async {
    final bool ok = url.host.contains("autonavi");
    return _MapTileResponse(ok ? png : Uint8List(0), ok ? 200 : 404);
  }
  @override
  dynamic noSuchMethod(Invocation invocation) => null;
}

class _MapTileHeaders implements HttpHeaders {
  @override
  void add(String name, Object value, {bool preserveHeaderCase = false}) {}
  @override
  void set(String name, Object value, {bool preserveHeaderCase = false}) {}
  @override
  dynamic noSuchMethod(Invocation invocation) => null;
}

class _MapTileResponse extends Stream<List<int>> implements HttpClientResponse {
  _MapTileResponse(this.png, this.statusCode);
  final Uint8List png;
  @override
  final int statusCode;
  @override
  int get contentLength => png.length;
  @override
  HttpHeaders get headers => _MapTileHeaders();
  @override
  HttpClientResponseCompressionState get compressionState =>
      HttpClientResponseCompressionState.notCompressed;
  @override
  StreamSubscription<List<int>> listen(
    void Function(List<int> event)? onData, {
    Function? onError,
    void Function()? onDone,
    bool? cancelOnError,
  }) {
    return Stream<List<int>>.value(png).listen(
      onData,
      onError: onError,
      onDone: onDone,
      cancelOnError: cancelOnError,
    );
  }
  @override
  dynamic noSuchMethod(Invocation invocation) => null;
}

Future<Uint8List> _buildMapTilePng() async {
  final ui.PictureRecorder recorder = ui.PictureRecorder();
  final Canvas c = Canvas(recorder);
  const Rect r = Rect.fromLTWH(0, 0, 256, 256);
  c.drawRect(r, Paint()..color = const Color(0xFF141A23));
  // 街区（低对比，重复铺贴不显眼）
  final Paint blockA = Paint()..color = const Color(0xFF1B2430);
  final Paint blockB = Paint()..color = const Color(0xFF19212C);
  for (final List<double> b in <List<double>>[
    <double>[14, 12, 68, 40],
    <double>[92, 16, 54, 34],
    <double>[188, 10, 52, 42],
    <double>[12, 84, 58, 38],
    <double>[98, 88, 62, 36],
    <double>[180, 82, 60, 40],
    <double>[20, 206, 72, 36],
    <double>[112, 200, 52, 44],
    <double>[184, 208, 58, 34],
  ]) {
    c.drawRRect(
      RRect.fromRectAndRadius(
        Rect.fromLTWH(b[0], b[1], b[2], b[3]),
        const Radius.circular(4),
      ),
      b[0].toInt().isEven ? blockA : blockB,
    );
  }
  // 贯穿瓦片边缘的道路（平铺后连续成路网）
  final Paint road = Paint()
    ..color = const Color(0xFF283341)
    ..strokeWidth = 10
    ..strokeCap = StrokeCap.butt;
  c.drawLine(const Offset(0, 64), const Offset(256, 64), road);
  c.drawLine(const Offset(0, 196), const Offset(256, 196), road);
  final Paint minor = Paint()
    ..color = const Color(0xFF222C38)
    ..strokeWidth = 7;
  c.drawLine(const Offset(44, 0), const Offset(44, 256), minor);
  c.drawLine(const Offset(168, 0), const Offset(168, 256), minor);
  final ui.Image image =
      await recorder.endRecording().toImage(256, 256);
  final ByteData? data =
      await image.toByteData(format: ui.ImageByteFormat.png);
  final Uint8List png = data!.buffer.asUint8List();
  image.dispose();
  return png;
}

Future<void> _loadFonts() async {
  final FontLoader mi = FontLoader("MiSans");
  mi.addFont(rootBundle.load("assets/fonts/MiSans-Semibold.otf"));
  await mi.load();
  final File icons =
      File(r"D:\flutter\bin\cache\artifacts\material_fonts\materialicons-regular.otf");
  if (icons.existsSync()) {
    final FontLoader m = FontLoader("MaterialIcons");
    m.addFont(
        Future<ByteData>.value(ByteData.view(icons.readAsBytesSync().buffer)));
    await m.load();
  }
}

Future<void> _save(WidgetTester tester, String name,
    {double pixelRatio = 3.0}) async {
  await tester.runAsync(() async {
    final RenderRepaintBoundary rb = tester.renderObject<RenderRepaintBoundary>(
      find.byKey(const ValueKey<String>("shot")),
    );
    final ui.Image image = await rb.toImage(pixelRatio: pixelRatio);
    final ByteData? bytes =
        await image.toByteData(format: ui.ImageByteFormat.png);
    final Directory dir = Directory("test/goldens");
    if (!dir.existsSync()) dir.createSync(recursive: true);
    File("${dir.path}/$name").writeAsBytesSync(bytes!.buffer.asUint8List());
    image.dispose();
  });
}

String _two(int n) => n < 10 ? "0$n" : "$n";

List<Map<String, dynamic>> _rawOptions() => <Map<String, dynamic>>[
      <String, dynamic>{
        "optionId": "o1",
        "name": "特惠快车",
        "price": "¥9.8",
        "amountCny": 9.8,
        "description": "3 分钟接驾 · 一口价",
        "etaMinutes": 3,
        "carType": "discount",
      },
      <String, dynamic>{
        "optionId": "o2",
        "name": "快车",
        "price": "¥12.4",
        "amountCny": 12.4,
        "description": "2 分钟接驾 · 一口价",
        "etaMinutes": 2,
        "carType": "express",
      },
      <String, dynamic>{
        "optionId": "o3",
        "name": "专车",
        "price": "¥21.0",
        "amountCny": 21.0,
        "description": "4 分钟接驾 · 一口价",
        "etaMinutes": 4,
        "carType": "premier",
      },
      <String, dynamic>{
        "optionId": "o4",
        "name": "行政级专车",
        "price": "¥28.0",
        "amountCny": 28.0,
        "description": "5 分钟接驾 · 一口价",
        "etaMinutes": 5,
        "carType": "luxury",
      },
      <String, dynamic>{
        "optionId": "o5",
        "name": "六座商务专车",
        "price": "¥32.0",
        "amountCny": 32.0,
        "description": "6 分钟接驾 · 一口价",
        "etaMinutes": 6,
        "carType": "van",
      },
      <String, dynamic>{
        "optionId": "o6",
        "name": "出租车",
        "price": "¥14.0",
        "amountCny": 14.0,
        "description": "3 分钟接驾 · 打表计价",
        "etaMinutes": 3,
        "carType": "taxi",
      },
    ];

Map<String, dynamic> _ridePayload(DateTime scheduleAt) {
  // 贵阳中华北路 → 云岩区一坐一忘 附近的示意轨迹（WGS-84）。
  final List<List<double>> points = <List<double>>[
    <double>[26.58230, 106.71340],
    <double>[26.58120, 106.71520],
    <double>[26.57980, 106.71680],
    <double>[26.57820, 106.71860],
    <double>[26.57680, 106.72020],
  ];
  return <String, dynamic>{
    "stage": "quote",
    // 走真实 App 的 2D 兜底地图路径（测试环境没有 WebView/高德 3D）。
    "map3d": false,
    "pickup": "当前位置 · 中华北路",
    "dropoff": "一坐一忘 · 云岩区",
    "providerLabel": "",
    "eventTitle": "${_two(scheduleAt.hour)}:${_two(scheduleAt.minute)} 和小林吃晚饭",
    "proactive": true,
    "scheduleAt": scheduleAt.toIso8601String(),
    "route": <String, dynamic>{
      "distanceText": "1.8 公里",
      "durationText": "8 分钟",
      "points": points,
      "from": <String, dynamic>{"lat": points.first[0], "lng": points.first[1]},
      "to": <String, dynamic>{"lat": points.last[0], "lng": points.last[1]},
    },
    "options": _rawOptions(),
  };
}

class _GlassBottomBar extends StatelessWidget {
  const _GlassBottomBar({required this.selectedIndex});

  final int selectedIndex;

  static const double height = 60;

  @override
  Widget build(BuildContext context) {
    return SafeArea(
      top: false,
      minimum: const EdgeInsets.only(bottom: 9),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 10),
        child: ClipRRect(
          borderRadius: BorderRadius.circular(30),
          child: BackdropFilter(
            filter: ui.ImageFilter.blur(sigmaX: 28, sigmaY: 28),
            child: Container(
              height: height,
              padding: const EdgeInsets.symmetric(horizontal: 2),
              decoration: BoxDecoration(
                borderRadius: BorderRadius.circular(30),
                gradient: const LinearGradient(
                  begin: Alignment.topCenter,
                  end: Alignment.bottomCenter,
                  colors: <Color>[
                    Color(0xDB161616),
                    Color(0xEB101010),
                  ],
                ),
              ),
              child: Row(
                children: <Widget>[
                  for (int i = 0; i < 4; i++)
                    Expanded(
                      child: SizedBox(
                        height: height,
                        child: Center(
                          child: SizedBox(
                            width: 42,
                            height: 42,
                            child: Center(
                              child: MobileLineIcon(
                                kind: MobileLineIconKind.values[i],
                                size: 22,
                                color: selectedIndex == i
                                    ? const Color(0xFFE8E9EE)
                                    : const Color(0xFF737782),
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _StatusBarMock extends StatelessWidget {
  const _StatusBarMock({required this.time});

  final String time;

  @override
  Widget build(BuildContext context) {
    const Color fg = Color(0xFFF2F2F4);
    return SizedBox(
      height: MediaQuery.paddingOf(context).top,
      child: Padding(
        padding: const EdgeInsets.only(left: 32, right: 24, top: 6),
        child: Row(
          crossAxisAlignment: CrossAxisAlignment.center,
          children: <Widget>[
            Text(
              time,
              style: const TextStyle(
                color: fg,
                fontSize: 16,
                fontWeight: FontWeight.w700,
                letterSpacing: -0.2,
              ),
            ),
            const Spacer(),
            const Icon(Icons.signal_cellular_alt_rounded, size: 17, color: fg),
            const SizedBox(width: 5),
            const Icon(Icons.wifi_rounded, size: 17, color: fg),
            const SizedBox(width: 5),
            const Icon(Icons.battery_full_rounded, size: 22, color: fg),
          ],
        ),
      ),
    );
  }
}

class _HomeIndicator extends StatelessWidget {
  const _HomeIndicator();

  @override
  Widget build(BuildContext context) {
    return Align(
      alignment: Alignment.bottomCenter,
      child: Padding(
        padding: const EdgeInsets.only(bottom: 8),
        child: Container(
          width: 134,
          height: 5,
          decoration: BoxDecoration(
            color: Colors.white.withValues(alpha: 0.92),
            borderRadius: BorderRadius.circular(3),
          ),
        ),
      ),
    );
  }
}

HttpServer? _wsServer;

ChatMessage _msg(
  String id,
  String role,
  String text,
  DateTime ts, {
  List<Map<String, dynamic>>? envelopeBlocks,
  String? why,
}) {
  return ChatMessage(
    messageId: id,
    sessionId: ApiConfig.effectiveActorId,
    role: role,
    text: text,
    timestamp: ts,
    envelopeBlocks: envelopeBlocks,
    why: why,
  );
}

void main() {
  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    DigitalHumanRtcView.globallyEnabled = false;
    PathProviderPlatform.instance = _ScenePathProvider();
    await _loadFonts();
    _wsServer = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    _wsServer!.listen((HttpRequest req) async {
      if (WebSocketTransformer.isUpgradeRequest(req)) {
        final WebSocket ws = await WebSocketTransformer.upgrade(req);
        ws.listen((_) {});
      } else {
        await req.response.close();
      }
    });
    final Uint8List tilePng = await _buildMapTilePng();
    HttpOverrides.global = _MapTileHttpOverrides(tilePng);
  });

  tearDownAll(() async {
    HttpOverrides.global = null;
    await _wsServer?.close(force: true);
    _wsServer = null;
  });

  testWidgets("真实手机主界面 · 主动叫车卡场景", (WidgetTester tester) async {
    // 390x844 @3x，与项目其它预览图口径一致（top 44 / bottom 34 安全区）。
    tester.view.physicalSize = const Size(1170, 2532);
    tester.view.devicePixelRatio = 3.0;
    tester.view.padding = const FakeViewPadding(top: 132, bottom: 102);
    addTearDown(tester.view.reset);

    AgentNameStore.instance.set("king");
    // 顶栏数字人头像：用项目内置形象（真实组件 DigitalHumanAvatarVisual 从 store 读取）。
    final File avatarFile = File(
        r"E:\ws-project\NextBot\docs\design\agent-archive-redesign\assets\avatar.png");
    if (avatarFile.existsSync()) {
      await tester.runAsync(() async {
        await DigitalHumanAvatarStore.instance.ready;
        await DigitalHumanAvatarStore.instance
            .setBytes(avatarFile.readAsBytesSync());
      });
    }

    final DateTime now = DateTime.now();
    final DateTime scheduleAt =
        DateTime(now.year, now.month, now.day, now.hour, now.minute)
            .add(const Duration(minutes: 36));
    final List<Map<String, dynamic>> options = _rawOptions();
    final String reply =
        "你今晚要和小林吃饭，出门前我先帮你把车叫好，选个车型直接确认就行。";
    final Map<String, dynamic> ride = _ridePayload(scheduleAt);
    final List<Map<String, dynamic>> blocks = <Map<String, dynamic>>[
      <String, dynamic>{"type": "text", "text": reply},
      <String, dynamic>{
        "type": "card",
        "card": <String, dynamic>{
          "cardType": "ride_quote",
          "cardId": "ride-quote-1",
          "avatar": "NB",
          "title": "",
          "extra": <String, dynamic>{"ride": ride},
        },
      },
    ];

    final MobileChatController controller = MobileChatController(
      wsBaseUrl: "ws://127.0.0.1:${_wsServer!.port}",
      historyStore: EmptyHistoryStoreForTest(),
    );

    // 历史上下文（会被顶部溶解淡出，只为营造真实对话流）。
    controller.messages.add(_msg(
      "u-0",
      "user",
      "对了，今晚和小林约了吃饭，还是老地方",
      now.subtract(const Duration(minutes: 20)),
    ));
    controller.messages.add(_msg(
      "a-1",
      "assistant",
      "好，我记下了。出门前我会提前提醒你。",
      now.subtract(const Duration(minutes: 19)),
    ));
    // 最新一条：Agent 检测到日程临近，主动推叫车卡。
    controller.messages.add(_msg(
      "a-2",
      "assistant",
      reply,
      now,
      envelopeBlocks: blocks,
      why: "你 36 分钟后要和小林吃饭。",
    ));

    await tester.pumpWidget(
      RepaintBoundary(
        key: const ValueKey<String>("shot"),
        child: MaterialApp(
          debugShowCheckedModeBanner: false,
          theme: MobileTheme.dark,
          home: Material(
            color: const Color(0xFF171717),
            child: Stack(
              fit: StackFit.expand,
              children: <Widget>[
                Scaffold(
                  backgroundColor: Colors.transparent,
                  extendBody: true,
                  body: MobileChatPage(
                    controller: controller,
                    agentName: "king",
                  ),
                  bottomNavigationBar: const _GlassBottomBar(selectedIndex: 0),
                ),
                Positioned(
                  top: 0,
                  left: 0,
                  right: 0,
                  child: IgnorePointer(
                    child: _StatusBarMock(
                      time: "${_two(now.hour)}:${_two(now.minute)}",
                    ),
                  ),
                ),
                const Positioned.fill(
                  child: IgnorePointer(child: _HomeIndicator()),
                ),
              ],
            ),
          ),
        ),
      ),
    );

    // 等卡片入场动画 / 地图取景 post-frame / 瓦片与头像解码完成。
    await tester.pump(const Duration(milliseconds: 400));
    await tester.pump(const Duration(milliseconds: 800));
    await tester.runAsync(() async {
      await Future<void>.delayed(const Duration(milliseconds: 600));
    });
    await tester.pump(const Duration(milliseconds: 300));
    // 测试环境不走 WS 握手：直接置已连接，不显示首连横幅。
    controller.isConnected = true;
    controller.notifyListeners();
    await tester.pump(const Duration(milliseconds: 120));
    await _save(tester, "ride_chat_real_scene_dark.png");

    // 兜底：让测试结束时释放 controller，并把延迟重试 timer 跑完。
    await tester.pumpWidget(const SizedBox.shrink());
    controller.dispose();
    await tester.pump(const Duration(seconds: 30));
    AgentNameStore.instance.clear();
  });
}