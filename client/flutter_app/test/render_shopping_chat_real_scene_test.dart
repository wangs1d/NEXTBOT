// 真实手机端主界面（MobileChatPage）里的购物卡场景渲染：
//   flutter test test/render_shopping_chat_real_scene_test.dart
// 输出 test/goldens/shopping_chat_dark_candidates.png / shopping_chat_dark_login.png
//      （1170x2532，390x844 @3x，与项目其它预览图口径一致）。
//
// 说明：
//   · 登录卡载荷来自真实手机端实测（probe-mobile-shopping-mxys3h7l）原样落盘，
//     二维码图是服务器当时下发的真实二维码。
//   · 候选卡：同一次实测第二次比价里苏宁抓到的真实商品图/标题/价格，
//     卡面字段按 buildToolCard("shopping.compare.prices") 的真实结构组装。
library;

import "dart:async";
import "dart:convert";
import "dart:io";
import "dart:typed_data";
import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter/rendering.dart";
import "package:flutter/services.dart";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";

import "package:nextbot/core/config/api_config.dart";
import "package:nextbot/core/models/chat_models.dart";
import "package:nextbot/core/services/agent_name_store.dart";
import "package:nextbot/features/chat/digital_human_rtc_view.dart";
import "package:nextbot/features/chat/media_disk_cache.dart";
import "package:nextbot/mobile_ui/mobile_chat_controller.dart";
import "package:nextbot/mobile_ui/mobile_chat_page.dart";
import "package:nextbot/mobile_ui/mobile_theme.dart";

import "helpers/temp_path_provider.dart";
import "mobile_chat_intro_pacing_test.dart" show EmptyHistoryStoreForTest;

class _ScenePathProvider extends TempPathProviderPlatform {
  @override
  Future<String?> getApplicationCachePath() async => directory.path;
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

// ── 真实抓取素材（服务端 data 目录里落盘的原图） ──
const String _dataImages =
    r"C:\Users\Administrator\AppData\Roaming\Nextbot\data\images";
const String _run2 = "probe-mobile-shopping-mxys4fa7";
const String _run1 = "probe-mobile-shopping-mxys3h7l";

Future<Uint8List> _placeholderPng() async {
  final ui.PictureRecorder r = ui.PictureRecorder();
  final Canvas c = Canvas(r);
  c.drawRect(const Rect.fromLTWH(0, 0, 64, 64),
      Paint()..color = const Color(0xFFE3E7EC));
  final ui.Image img = await r.endRecording().toImage(64, 64);
  final ByteData? d = await img.toByteData(format: ui.ImageByteFormat.png);
  img.dispose();
  return d!.buffer.asUint8List();
}

Uint8List? _readIfExists(String path) {
  final File f = File(path);
  return f.existsSync() ? f.readAsBytesSync() : null;
}

/// 真实苏宁商品图（第二次实测落盘）→ 预览用 URL 的映射。
const Map<String, String> _productImageFiles = <String, String>{
  "https://img.suning.com/probe/p1.webp": "$_run2/1797948646289-b13108d8.webp",
  "https://img.suning.com/probe/p2.webp": "$_run2/1797948646285-d9b4805c.webp",
  "https://img.suning.com/probe/p3.webp": "$_run2/1797948646478-c15e5cb3.webp",
  "https://img.suning.com/probe/p4.webp": "$_run2/1797948646403-50cd395a.webp",
  "https://img.suning.com/probe/jd_qr.png": "$_run1/1797948482127-3e94be9d.png",
  "https://img.suning.com/probe/pdd_qr.png": "$_run1/1797948482204-96cf8ade.png",
};

/// 候选卡载荷：字段结构 = buildToolCard("shopping.compare.prices") 的手机端
/// 候选轮播卡（extra.shopping.stage=candidates）；标题/价格/图片来自本次实测
/// 苏宁抓到的真实商品。
Map<String, dynamic> _candidatesCard() {
  const int fetchedAt = 1797948646582;
  return <String, dynamic>{
    "type": "card",
    "cardType": "price_compare",
    "cardId": "price-compare-preview",
    "avatar": "NB",
    "title": "",
    "items": <dynamic>[],
    "footer": "信息为实时抓取，以下单结算页为准",
    "extra": <String, dynamic>{
      "shopping": <String, dynamic>{
        "stage": "candidates",
        "title": "小米充电宝 10000mAh · 4选一",
        "sortLabel": "按到手价",
        "bestIndex": 1,
        "bestLabel": "最合适",
        "items": <Map<String, dynamic>>[
          <String, dynamic>{
            "title": "小米充电宝10000大容量22.5W黑色自带线轻薄小巧便携快充移动电源",
            "price": 69,
            "platform": "suning",
            "platformLabel": "苏宁易购",
            "shop": "小米苏宁自营旗舰店",
            "image": "https://img.suning.com/probe/p1.webp",
            "url":
                "https://product.suning.com/0070977076/12453905288.html",
            "fetchedAt": fetchedAt,
            "orderable": false,
          },
          <String, dynamic>{
            "title": "小米自带线充电宝10000毫安灰蓝色快充超薄小巧迷你大容量便携移动电源",
            "price": 95.9,
            "platform": "suning",
            "platformLabel": "苏宁易购",
            "shop": "小米苏宁自营旗舰店",
            "image": "https://img.suning.com/probe/p2.webp",
            "url":
                "https://product.suning.com/0070977076/12453911720.html",
            "fetchedAt": fetchedAt,
            "orderable": false,
          },
          <String, dynamic>{
            "title": "小米自带线充电宝10000 33W浅咖色双向快充超薄便携小巧迷你超移动电源",
            "price": 109,
            "platform": "suning",
            "platformLabel": "苏宁易购",
            "shop": "小米苏宁自营旗舰店",
            "image": "https://img.suning.com/probe/p3.webp",
            "url":
                "https://product.suning.com/0070977076/12453905295.html",
            "fetchedAt": fetchedAt,
            "orderable": false,
          },
          <String, dynamic>{
            "title": "小米磁吸自带线充电宝 10000毫安 33W 无线磁吸 白色",
            "price": 159,
            "platform": "suning",
            "platformLabel": "苏宁易购",
            "shop": "小米苏宁自营旗舰店",
            "image": "https://img.suning.com/probe/p4.webp",
            "url":
                "https://product.suning.com/0070977076/12453905310.html",
            "fetchedAt": fetchedAt,
            "orderable": false,
          },
        ],
        "missingPlatforms": <Map<String, dynamic>>[
          <String, dynamic>{
            "platform": "smzdm",
            "platformLabel": "什么值得买",
            "reason": "no_data",
          },
        ],
        "footer": "信息为实时抓取，以下单结算页为准",
      },
    },
  };
}

/// 登录卡载荷：实测原样（probe-mobile-shopping-mxys3h7l 推给手机的那张）。
Map<String, dynamic> _loginCard() {
  final File f = File("test/fixtures/shopping_login_card_real.json");
  final Map<String, dynamic> card =
      jsonDecode(f.readAsStringSync()) as Map<String, dynamic>;
  // 二维码图地址换成预览可拦截的地址（图字节仍是当时真实下发的二维码）。
  final Map<String, dynamic> shopping =
      (card["extra"] as Map<String, dynamic>)["shopping"]
          as Map<String, dynamic>;
  final List<dynamic> qrItems = shopping["qrItems"] as List<dynamic>;
  final int freshIssuedAt = DateTime.now().millisecondsSinceEpoch - 30000;
  for (int i = 0; i < qrItems.length; i++) {
    final Map<String, dynamic> it = qrItems[i] as Map<String, dynamic>;
    it["qrImage"] = i == 0
        ? "https://img.suning.com/probe/jd_qr.png"
        : "https://img.suning.com/probe/pdd_qr.png";
    // 实测载荷是 9 分钟前出的码，原样渲染会盖「已过期」蒙层；挪到刚刚出码以展示真实二维码。
    it["issuedAt"] = freshIssuedAt;
  }
  return card;
}

ChatMessage _msg(
  String id,
  String role,
  String text,
  DateTime ts, {
  List<Map<String, dynamic>>? envelopeBlocks,
}) {
  return ChatMessage(
    messageId: id,
    sessionId: ApiConfig.effectiveActorId,
    role: role,
    text: text,
    timestamp: ts,
    envelopeBlocks: envelopeBlocks,
  );
}

HttpServer? _wsServer;
MobileChatController? _controller;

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
    final Uint8List placeholder = await _placeholderPng();
    MediaDiskCache.debugFetch = (Uri uri, Map<String, String>? headers) async {
      final String? rel = _productImageFiles[uri.toString()];
      final Uint8List? bytes =
          rel == null ? null : _readIfExists("$_dataImages\\${rel.replaceAll("/", "\\")}");
      return http.Response.bytes(bytes ?? placeholder, 200,
          headers: <String, String>{"content-type": "image/webp"});
    };
  });

  tearDownAll(() async {
    MediaDiskCache.debugFetch = null;
    await _wsServer?.close(force: true);
    _wsServer = null;
  });

  Future<void> pumpScene(
    WidgetTester tester, {
    required bool dark,
    required List<ChatMessage> messages,
  }) async {
    tester.view.physicalSize = const Size(1170, 2532);
    tester.view.devicePixelRatio = 3.0;
    tester.view.padding = const FakeViewPadding(top: 132, bottom: 102);
    addTearDown(tester.view.reset);

    // 在真实异步区里把预览图先灌进 MediaDiskCache 落盘，widget 首帧即命中（与线上缓存命中路径一致）。
    await tester.runAsync(() async {
      for (final String url in _productImageFiles.keys) {
        await MediaDiskCache.instance.fileFor(url);
      }
    });

    AgentNameStore.instance.set("小北");
    final MobileChatController controller = MobileChatController(
      wsBaseUrl: "ws://127.0.0.1:${_wsServer!.port}",
      historyStore: EmptyHistoryStoreForTest(),
    );
    controller.messages.addAll(messages);

    await tester.pumpWidget(
      RepaintBoundary(
        key: const ValueKey<String>("shot"),
        child: MaterialApp(
          debugShowCheckedModeBanner: false,
          theme: dark ? MobileTheme.dark : MobileTheme.light,
          home: Material(
            color: dark ? const Color(0xFF171717) : const Color(0xFFF7F7F8),
            child: Scaffold(
              backgroundColor: Colors.transparent,
              extendBody: true,
              body: MobileChatPage(controller: controller, agentName: "小北"),
            ),
          ),
        ),
      ),
    );
    await tester.pump(const Duration(milliseconds: 400));
    await tester.pump(const Duration(milliseconds: 800));
    await tester.runAsync(() async {
      await Future<void>.delayed(const Duration(milliseconds: 600));
    });
    await tester.pump(const Duration(milliseconds: 300));
    controller.isConnected = true;
    controller.notifyListeners();
    await tester.pump(const Duration(milliseconds: 150));

    // 与 render_library_viewer_saved_preview_test 同法：真实 I/O + 帧交替推进，
    // 让 Image.file 解码落帧（测试环境的假时钟不推进 IO/解码）。
    for (int i = 0; i < 10; i++) {
      await tester.runAsync(
          () => Future<void>.delayed(const Duration(milliseconds: 160)));
      await tester.pump(const Duration(milliseconds: 140));
    }
    _controller = controller;
  }

  Future<void> teardownScene(WidgetTester tester) async {
    await tester.pumpWidget(const SizedBox.shrink());
    _controller?.dispose();
    _controller = null;
    await tester.pump(const Duration(seconds: 35));
    AgentNameStore.instance.clear();
  }

  testWidgets("手机聊天 · 购物候选卡（深色）", (WidgetTester tester) async {
    final DateTime now = DateTime.now();
    await pumpScene(
      tester,
      dark: true,
      messages: <ChatMessage>[
        _msg(
          "u-1",
          "user",
          "帮我搜一下 小米充电宝 10000mAh，列几个候选给我挑。",
          now.subtract(const Duration(seconds: 30)),
        ),
        _msg(
          "a-1",
          "assistant",
          "苏宁上挑到 4 款 10000mAh 的小米充电宝，价格从 ¥69 到 ¥159，点卡片挑一款，我再帮你查规格。",
          now,
          envelopeBlocks: <Map<String, dynamic>>[
            <String, dynamic>{
              "type": "text",
              "text":
                  "苏宁上挑到 4 款 10000mAh 的小米充电宝，价格从 ¥69 到 ¥159，点卡片挑一款，我再帮你查规格。",
            },
            <String, dynamic>{"type": "card", "card": _candidatesCard()},
          ],
        ),
      ],
    );
    await _save(tester, "shopping_chat_dark_candidates.png");
    await teardownScene(tester);
  });

  testWidgets("手机聊天 · 购物候选卡（浅色）", (WidgetTester tester) async {
    final DateTime now = DateTime.now();
    await pumpScene(
      tester,
      dark: false,
      messages: <ChatMessage>[
        _msg(
          "u-1",
          "user",
          "帮我搜一下 小米充电宝 10000mAh，列几个候选给我挑。",
          now.subtract(const Duration(seconds: 30)),
        ),
        _msg(
          "a-1",
          "assistant",
          "苏宁上挑到 4 款 10000mAh 的小米充电宝，价格从 ¥69 到 ¥159，点卡片挑一款，我再帮你查规格。",
          now,
          envelopeBlocks: <Map<String, dynamic>>[
            <String, dynamic>{
              "type": "text",
              "text":
                  "苏宁上挑到 4 款 10000mAh 的小米充电宝，价格从 ¥69 到 ¥159，点卡片挑一款，我再帮你查规格。",
            },
            <String, dynamic>{"type": "card", "card": _candidatesCard()},
          ],
        ),
      ],
    );
    await _save(tester, "shopping_chat_light_candidates.png");
    await teardownScene(tester);
  });

  testWidgets("手机聊天 · 登录交接卡（深色，实测原样载荷）",
      (WidgetTester tester) async {
    final DateTime now = DateTime.now();
    final Map<String, dynamic> login = _loginCard();
    await pumpScene(
      tester,
      dark: true,
      messages: <ChatMessage>[
        _msg(
          "u-1",
          "user",
          "帮我搜一下 小米移动电源 20000mAh 现在各平台多少钱，列几个候选给我挑。",
          now.subtract(const Duration(seconds: 40)),
        ),
        _msg(
          "a-1",
          "assistant",
          "拼多多那边弹了个登录二维码到聊天里了，扫一下我就能把它的价格也一并算进来。",
          now,
          envelopeBlocks: <Map<String, dynamic>>[
            <String, dynamic>{
              "type": "text",
              "text": "拼多多那边弹了个登录二维码到聊天里了，扫一下我就能把它的价格也一并算进来。",
            },
            <String, dynamic>{"type": "card", "card": login},
          ],
        ),
      ],
    );
    await _save(tester, "shopping_chat_dark_login.png");
    await teardownScene(tester);
  });
}