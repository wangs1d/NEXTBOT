// 飞猪酒店检索 → 真实住宿卡渲染图（真实禾木查询结果 + 真实飞猪主图）。
//   flutter test test/render_flyai_hotel_card_preview_test.dart
// 输出 test/goldens/flyai_hotel_card_list.png / flyai_hotel_card_detail.png。
// 载荷来自 scratch/hemu-debug/hemu-card.json（服务端 buildToolCard 真跑产物），
// 图片经 MediaDiskCache.debugFetch 喂本地下载好的真实酒店主图，不 mock UI。
library;

import "dart:convert";
import "dart:io";
import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter/rendering.dart";
import "package:flutter/services.dart";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";
import "package:nextbot/core/utils/agent_result_parser.dart";
import "package:nextbot/features/chat/agent_result_card.dart";
import "package:nextbot/features/chat/media_disk_cache.dart";

class _PreviewPathProvider extends PathProviderPlatform {
  _PreviewPathProvider() : directory = Directory.systemTemp.createTempSync("nextbot-flyai-preview-");
  final Directory directory;

  @override
  Future<String?> getTemporaryPath() async => directory.path;
  @override
  Future<String?> getApplicationSupportPath() async => directory.path;
  @override
  Future<String?> getApplicationDocumentsPath() async => directory.path;
  @override
  Future<String?> getApplicationCachePath() async => directory.path;
  @override
  Future<String?> getDownloadsPath() async => directory.path;
}

const String _cardPath = "E:/ws-project/NextBot/scratch/hemu-debug/hemu-card.json";
const String _imageDir = "E:/ws-project/NextBot/scratch/hemu-debug/images_png";

final Map<String, String> _imageFiles = <String, String>{};

Future<void> _loadFonts() async {
  final FontLoader mi = FontLoader("MiSans");
  mi.addFont(rootBundle.load("assets/fonts/MiSans-Semibold.otf"));
  await mi.load();
  final File icons = File(r"D:\flutter\bin\cache\artifacts\material_fonts\materialicons-regular.otf");
  if (icons.existsSync()) {
    final FontLoader m = FontLoader("MaterialIcons");
    m.addFont(Future<ByteData>.value(ByteData.view(icons.readAsBytesSync().buffer)));
    await m.load();
  }
}

AgentResultData _loadCard() {
  final Map<String, dynamic> raw =
      jsonDecode(File(_cardPath).readAsStringSync()) as Map<String, dynamic>;
  final List<dynamic> hotels =
      ((raw["extra"] as Map<String, dynamic>)["hotelSelect"] as Map<String, dynamic>)["hotels"]
          as List<dynamic>;
  for (int i = 0; i < hotels.length; i++) {
    final String? url = (hotels[i] as Map<String, dynamic>)["image"]?.toString();
    if (url == null || url.isEmpty) continue;
    final String stem = (i + 1).toString().padLeft(2, "0");
    final File f = File("$_imageDir/$stem.png");
    if (f.existsSync()) _imageFiles[url] = f.path;
  }
  return AgentResultData.fromJson(raw);
}

Future<void> _settle(WidgetTester tester, {int rounds = 8}) async {
  for (int i = 0; i < rounds; i++) {
    await tester.pump(const Duration(milliseconds: 100));
  }
}

Future<void> _capture(WidgetTester tester, String name, Key key) async {
  await tester.runAsync(() async {
    final RenderRepaintBoundary rb = tester.renderObject<RenderRepaintBoundary>(find.byKey(key));
    final ui.Image image = await rb.toImage(pixelRatio: 3.0);
    final ByteData? bytes = await image.toByteData(format: ui.ImageByteFormat.png);
    final Directory dir = Directory("test/goldens");
    if (!dir.existsSync()) dir.createSync(recursive: true);
    File("${dir.path}/flyai_hotel_card_$name.png").writeAsBytesSync(bytes!.buffer.asUint8List());
    image.dispose();
  });
}

Future<void> _pumpCard(WidgetTester tester, AgentResultData data, {Size size = const Size(1170, 2532)}) async {
  tester.view.physicalSize = size;
  tester.view.devicePixelRatio = 3.0;
  tester.view.padding = const FakeViewPadding(top: 120, bottom: 90);
  addTearDown(tester.view.reset);
  // 1) 先把图落进磁盘缓存（真实磁盘缓存链路），拿到本机缓存文件路径。
  await tester.runAsync(() async {
    for (final String url in _imageFiles.keys) {
      await MediaDiskCache.instance.fileFor(url);
    }
  });
  // 2) 在卡片构建之前把 FileImage 预解码进 Flutter ImageCache：
  //    Image.file 在 fake-async 区域里发起的真实 I/O 不会推进，先解码再挂载
  //    才能让卡片首帧直接拿到已完成的内存图（与线上磁盘缓存命中同效）。
  BuildContext? warmCtx;
  await tester.pumpWidget(MaterialApp(
    home: Builder(builder: (BuildContext ctx) {
      warmCtx = ctx;
      return const SizedBox.shrink();
    }),
  ));
  await tester.runAsync(() async {
    for (final String url in _imageFiles.keys) {
      final File? f = MediaDiskCache.instance.peekFile(url);
      if (f != null && warmCtx != null) {
        await precacheImage(FileImage(f), warmCtx!);
      }
    }
  });
  await tester.pumpWidget(const SizedBox.shrink());
  // 3) 挂载真实卡片（走 AgentResultCard 分发到 TravelHotelSelectCard）。
  await tester.pumpWidget(
    RepaintBoundary(      key: const ValueKey<String>("flyai_shot"),
      child: MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: ThemeData(
          brightness: Brightness.dark,
          fontFamily: "MiSans",
          scaffoldBackgroundColor: const Color(0xFF0B0C0E),
        ),
        home: Scaffold(
          backgroundColor: const Color(0xFF0B0C0E),
          body: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(14, 16, 14, 20),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[
                Container(
                  padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 9),
                  margin: const EdgeInsets.only(bottom: 10),
                  decoration: BoxDecoration(
                    color: const Color(0xFF1A1C20),
                    borderRadius: BorderRadius.circular(14),
                  ),
                  child: Text(
                    "阿勒泰禾木的住宿查到 ${data.extra?["hotelSelect"]?["hotels"]?.length ?? ""} 家，分民宿/客栈和酒店，12月30日入住、12月31日退房，点开可看详情。",
                    style: TextStyle(fontSize: 13.5, height: 1.45, color: Color(0xFFEDEDED)),
                  ),
                ),
                AgentResultCard(data: data),
              ],
            ),
          ),
        ),
      ),
    ),
  );
  await tester.pump();
  await _settle(tester);
}

void main() {
  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    PathProviderPlatform.instance = _PreviewPathProvider();
    await _loadFonts();
  });

  setUp(() async {
    await MediaDiskCache.instance.clearForTest();
    MediaDiskCache.debugFetch = (Uri uri, Map<String, String>? headers) async {
      final String? path = _imageFiles[uri.toString()];
      if (path == null) return http.Response("not found", 404);
      final File f = File(path);
      if (!f.existsSync()) return http.Response("missing", 404);
      return http.Response.bytes(f.readAsBytesSync(), 200,
          headers: <String, String>{"content-type": "image/png"});
    };
  });

  testWidgets("render flyai hotel card list", (WidgetTester tester) async {
    final AgentResultData data = _loadCard();
    await _pumpCard(tester, data);
    await _capture(tester, "list", const ValueKey<String>("flyai_shot"));
    await tester.tap(find.text("民宿 2"));
    await _settle(tester);
    await _capture(tester, "list_homestay", const ValueKey<String>("flyai_shot"));
  });

  testWidgets("render flyai hotel detail page", (WidgetTester tester) async {
    final AgentResultData data = _loadCard();
    await _pumpCard(tester, data);
    await tester.tap(find.text("阿勒泰禾木希尔顿酒店").first);
    await _settle(tester, rounds: 12);
    await tester.runAsync(() async {
      await Future<void>.delayed(const Duration(milliseconds: 600));
    });
    await tester.pump();
    await _settle(tester, rounds: 8);
    await _capture(tester, "detail", const ValueKey<String>("flyai_shot"));
  });

  testWidgets("render flyai hotel next card and detail", (WidgetTester tester) async {
    final AgentResultData data = _loadCard();
    await _pumpCard(tester, data);
    await tester.drag(find.byType(PageView).first, const Offset(-320, 0));
    await _settle(tester);
    await _capture(tester, "list_next", const ValueKey<String>("flyai_shot"));
    await tester.tap(find.text("阿勒泰布尔津禾木游客中心亚朵见野酒店").first);
    await _settle(tester, rounds: 12);
    await tester.runAsync(() async {
      await Future<void>.delayed(const Duration(milliseconds: 600));
    });
    await tester.pump();
    await _settle(tester, rounds: 8);
    await _capture(tester, "detail_next", const ValueKey<String>("flyai_shot"));
  });
}
