// 住宿选择卡「实际效果」渲染取证（默认跳过，
// PAI_CARDS_RENDER_EVIDENCE=1 时跑）：
// 读取 scratch/evidence 下由真实飞猪 CLI 生成的卡载荷与已下载图片字节，
// 直接渲染卡片组件出整卡 PNG，供人工查验。
// 运行：PAI_CARDS_RENDER_EVIDENCE=1 flutter test test/travel_cards_render_evidence_test.dart
import "dart:convert";
import "dart:io";
import "dart:typed_data" show ByteData, Uint8List;
import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter/rendering.dart";
import "package:flutter/services.dart" show FontLoader;
import "package:flutter_test/flutter_test.dart";
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";

import "package:nextbot/core/theme/app_theme.dart";
import "package:nextbot/core/utils/agent_result_parser.dart";
import "package:nextbot/features/chat/travel_hotel_select_card.dart";

import "helpers/temp_path_provider.dart";

Future<void> _loadChineseFont() async {
  final File font = File("C:/Windows/Fonts/simhei.ttf");
  if (font.existsSync()) {
    final Uint8List bytes = font.readAsBytesSync();
    final FontLoader loader = FontLoader("SimHei")
      ..addFont(Future<ByteData>.value(ByteData.view(bytes.buffer)));
    await loader.load();
  }
  // 测试渲染器默认没有 MaterialIcons：图标会画成小方块。取证图里补上，
  // 让「住/吃」图标与按钮箭头跟真机一致。
  final File icons =
      File("D:/Flutter/bin/cache/artifacts/material_fonts/materialicons-regular.otf");
  if (icons.existsSync()) {
    final Uint8List bytes = icons.readAsBytesSync();
    final FontLoader loader = FontLoader("MaterialIcons")
      ..addFont(Future<ByteData>.value(ByteData.view(bytes.buffer)));
    await loader.load();
  }
  // 🍤 等 emoji 需要系统 emoji 字体，否则取证图里会画成方块。
  final File emoji = File("C:/Windows/Fonts/seguiemj.ttf");
  if (emoji.existsSync()) {
    final Uint8List bytes = emoji.readAsBytesSync();
    final FontLoader loader = FontLoader("Segoe UI Emoji")
      ..addFont(Future<ByteData>.value(ByteData.view(bytes.buffer)));
    await loader.load();
  }
}

Map<String, Uint8List> _loadImageBytes(String mapPath) {
  final File mapFile = File(mapPath);
  if (!mapFile.existsSync()) return <String, Uint8List>{};
  final Map<String, dynamic> map =
      jsonDecode(mapFile.readAsStringSync()) as Map<String, dynamic>;
  final Map<String, Uint8List> out = <String, Uint8List>{};
  for (final MapEntry<String, dynamic> e in map.entries) {
    final String raw = e.value.toString();
    File f = File(raw);
    if (!f.existsSync() && !raw.contains(":")) {
      f = File("E:/ws-project/NextBot/$raw");
    }
    if (f.existsSync()) {
      final Uint8List data = f.readAsBytesSync();
      if (_isImageBytes(data)) out[e.key] = data;
    }
  }
  return out;
}

/// 只接受真实图片字节（脚本会把落地页 URL 也抓下来，过滤掉 HTML/空文件）。
bool _isImageBytes(Uint8List b) {
  if (b.length < 12) return false;
  final bool jpeg = b[0] == 0xFF && b[1] == 0xD8;
  final bool png =
      b[0] == 0x89 && b[1] == 0x50 && b[2] == 0x4E && b[3] == 0x47;
  final bool webp = b[0] == 0x52 && b[1] == 0x49 && b[2] == 0x46 && b[3] == 0x46;
  final bool gif = b[0] == 0x47 && b[1] == 0x49 && b[2] == 0x46;
  return jpeg || png || webp || gif;
}

AgentResultData _cardDataOf(String jsonPath) {
  final Map<String, dynamic> payload =
      jsonDecode(File(jsonPath).readAsStringSync()) as Map<String, dynamic>;
  return AgentResultData(
    cardType: payload["cardType"]?.toString() ?? "",
    title: payload["title"]?.toString() ?? "",
    items: <AgentResultItem>[
      for (final dynamic it
          in (payload["items"] as List<dynamic>? ?? const <dynamic>[]))
        if (it is Map<String, dynamic>)
          AgentResultItem(
            type: it["type"]?.toString() ?? "",
            text: it["text"]?.toString() ?? "",
          ),
    ],
    footer: payload["footer"]?.toString() ?? "",
    extra: payload["extra"] as Map<String, dynamic>?,
  );
}

void main() {
  setUp(() {
    PathProviderPlatform.instance = TempPathProviderPlatform();
  });

  testWidgets("住宿选择卡真实渲染取证：飞猪主图 + 待核价 + 选这家",
      (WidgetTester tester) async {
    if (Platform.environment["PAI_CARDS_RENDER_EVIDENCE"] != "1") {
      markTestSkipped("仅在 PAI_CARDS_RENDER_EVIDENCE=1 时运行");
      return;
    }
    await _render(
      tester,
      payloadPath: "E:/ws-project/NextBot/scratch/evidence/hotel-card-payload.json",
      imageMapPath:
          "E:/ws-project/NextBot/scratch/evidence/hotel-card-images.json",
      outPath: "E:/ws-project/NextBot/tmp-hotel-card-preview.png",
      builder: (AgentResultData data, ColorScheme cs,
              Widget Function(BuildContext, String) photo) =>
          TravelHotelSelectCard(data: data, cs: cs, photoBuilder: photo),
    );
  });
}

Future<void> _render(
  WidgetTester tester, {
  required String payloadPath,
  required String imageMapPath,
  required String outPath,
  required Widget Function(
    AgentResultData data,
    ColorScheme cs,
    Widget Function(BuildContext, String) photo,
  ) builder,
}) async {
  await _loadChineseFont();
  await tester.binding.setSurfaceSize(const Size(430, 4000));
  addTearDown(() => tester.binding.setSurfaceSize(null));

  final Map<String, Uint8List> bytes = _loadImageBytes(imageMapPath);
  final Map<String, ui.Image> images = <String, ui.Image>{};
  await tester.runAsync(() async {
    for (final MapEntry<String, Uint8List> e in bytes.entries) {
      images[e.key] = await decodeImageFromList(e.value);
    }
  });

  Widget photo(BuildContext context, String url) {
    ui.Image? img = images[url];
    if (img == null) {
      final Uri? target = Uri.tryParse(url);
      for (final MapEntry<String, ui.Image> e in images.entries) {
        final Uri? key = Uri.tryParse(e.key);
        if (target != null && key != null && key.path == target.path) {
          img = e.value;
          break;
        }
      }
    }
    if (img == null) return const ColoredBox(color: Color(0xFF2E2E34));
    return RawImage(image: img, fit: BoxFit.cover);
  }

  final AgentResultData data = _cardDataOf(payloadPath);
  final ThemeData appTheme = AppTheme.of(AppThemeVariant.dark);
  final GlobalKey boundaryKey = GlobalKey();
  await tester.pumpWidget(
    MaterialApp(
      debugShowCheckedModeBanner: false,
      theme: appTheme.copyWith(
        textTheme: appTheme.textTheme.apply(
          fontFamily: "SimHei",
          fontFamilyFallback: const <String>["Segoe UI Emoji"],
        ),
        primaryTextTheme: appTheme.primaryTextTheme.apply(
          fontFamily: "SimHei",
          fontFamilyFallback: const <String>["Segoe UI Emoji"],
        ),
      ),
      home: Scaffold(
        backgroundColor: appTheme.scaffoldBackgroundColor,
        body: UnconstrainedBox(
          alignment: Alignment.topCenter,
          child: RepaintBoundary(
            key: boundaryKey,
            child: SizedBox(
              width: 430,
              child: Padding(
                padding: const EdgeInsets.all(12),
                child: Builder(
                  builder: (BuildContext context) => builder(
                    data,
                    Theme.of(context).colorScheme,
                    photo,
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );
  await tester.pump(const Duration(milliseconds: 400));

  final RenderRepaintBoundary boundary =
      boundaryKey.currentContext!.findRenderObject()! as RenderRepaintBoundary;
  final dynamic rawImage =
      await tester.runAsync(() => boundary.toImage(pixelRatio: 2.0));
  final ByteData? png = await tester
      .runAsync<ByteData?>(() => rawImage.toByteData(format: ui.ImageByteFormat.png));
  File(outPath).writeAsBytesSync(png!.buffer.asUint8List());
  debugPrint("evidence saved: $outPath (${png.lengthInBytes}B)");
}
