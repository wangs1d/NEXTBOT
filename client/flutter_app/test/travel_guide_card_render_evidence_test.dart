// 景点选择卡「实际效果」渲染取证（默认跳过，PAI_GUIDE_RENDER_EVIDENCE=1 时跑）：
// 从本机真实规划会话里取 guide 候选（飞猪/高德真实数据），实拍图直接读媒体库
// 落盘文件注入 photoBuilder（绕开测试环境的网络/插件限制），按聊天流版式出图。
// 运行：PAI_GUIDE_RENDER_EVIDENCE=1 flutter test test/travel_guide_card_render_evidence_test.dart
import "dart:convert";
import "dart:io";
import "dart:typed_data" show ByteData, Uint8List;
import "dart:ui" as ui show Image;
import "dart:ui" show ImageByteFormat;

import "package:flutter/material.dart";
import "package:flutter/rendering.dart";
import "package:flutter/services.dart" show FontLoader;
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/theme/app_theme.dart";
import "package:nextbot/core/utils/agent_result_parser.dart";
import "package:nextbot/features/chat/travel_guide_select_card.dart";

Future<void> _loadChineseFont() async {
  final File font = File("C:/Windows/Fonts/simhei.ttf");
  if (!font.existsSync()) return;
  final Uint8List bytes = font.readAsBytesSync();
  final FontLoader loader = FontLoader("SimHei")
    ..addFont(Future<ByteData>.value(ByteData.view(bytes.buffer)));
  await loader.load();
}

/// `/travel/media/assets/<slug>/<file>` → 媒体库相对路径后缀
/// （URL 可能已被 MediaUrl.resolve 补成绝对地址，按路径片段匹配）
String _assetSuffix(String url) {
  const String prefix = "/travel/media/assets/";
  final int i = url.indexOf(prefix);
  return i < 0 ? "" : url.substring(i + prefix.length);
}

File? _assetFile(String suffix) {
  if (suffix.isEmpty) return null;
  final String root = "${Platform.environment["APPDATA"]}/Nextbot/data/travel-media/assets";
  final File f = File("$root/$suffix");
  return f.existsSync() ? f : null;
}

/// 与服务端 _clipIntro 同一规则：真实会话里的简介是旧版 180 字截断，
/// 这里按新规则剪到句读处，让出图反映当前卡面文案。
String _clipIntro(String? desc, [int max = 60]) {
  final String s = (desc ?? '').replaceAll(RegExp(r"\s+"), " ").trim();
  if (s.isEmpty) return "";
  if (s.length <= max) return s;
  final String head = s.substring(0, max);
  int cut = -1;
  for (final String ch in <String>["。", "！", "；", "，", "、"]) {
    final int i = head.lastIndexOf(ch);
    if (i > cut) cut = i;
  }
  if (cut >= 16) {
    return (head[cut] == "。" || head[cut] == "！")
        ? head.substring(0, cut + 1)
        : "${head.substring(0, cut)}…";
  }
  return "$head…";
}

void main() {
  testWidgets("景点选择卡真实渲染取证：真实候选 + 实拍图整卡出图", (WidgetTester tester) async {
    if (Platform.environment["PAI_GUIDE_RENDER_EVIDENCE"] != "1") {
      markTestSkipped(
          "景点卡渲染取证：仅在 PAI_GUIDE_RENDER_EVIDENCE=1 时运行（依赖本机规划会话与媒体库）");
      return;
    }
    final String sessionPath = Platform.environment["PAI_GUIDE_SESSION_JSON"] ??
        "${Platform.environment["APPDATA"]}/Nextbot/data/travel-plan-sessions/anonymous/ps-mxim89xt-ycftr0.json";
    final File sessionFile = File(sessionPath);
    if (!sessionFile.existsSync()) {
      markTestSkipped("找不到规划会话数据：$sessionPath");
      return;
    }
    final Map<String, dynamic> session =
        jsonDecode(sessionFile.readAsStringSync()) as Map<String, dynamic>;
    final Map<String, dynamic> guide =
        session["guide"] as Map<String, dynamic>? ?? const <String, dynamic>{};
    if (guide.isEmpty) {
      markTestSkipped("会话里没有 guide 候选：$sessionPath");
      return;
    }
    final List<dynamic> cats = guide["cats"] as List<dynamic>? ?? const <dynamic>[];
    for (final dynamic c in cats) {
      if (c is! Map<String, dynamic>) continue;
      final List<dynamic> items = c["items"] as List<dynamic>? ?? const <dynamic>[];
      for (final dynamic it in items) {
        if (it is Map<String, dynamic> && it["intro"] is String) {
          it["intro"] = _clipIntro(it["intro"] as String);
        }
      }
    }
    final AgentResultData data = AgentResultData(
      cardType: "travel_guide_select",
      title: "🌿 ${guide["destination"] ?? ""} · 景点挑选",
      extra: <String, dynamic>{"guide": guide},
    );

    await _loadChineseFont();
    await tester.binding.setSurfaceSize(const Size(430, 4000));
    addTearDown(() => tester.binding.setSurfaceSize(null));

    final ThemeData appTheme = AppTheme.of(AppThemeVariant.dark);
    // 先真实异步解码全部实拍图（widget 测试的 fake-async 不会驱动 Image 解码），
    // 再用 RawImage 同步绘制，保证出图稳定。键用媒体库相对路径后缀：
    // 卡内会经 MediaUrl.resolve 补成绝对地址，前后缀一致才能命中。
    final List<String> urls = <String>[];
    for (final dynamic c in (guide["cats"] as List<dynamic>? ?? const <dynamic>[])) {
      if (c is! Map<String, dynamic>) continue;
      for (final dynamic it in (c["items"] as List<dynamic>? ?? const <dynamic>[])) {
        if (it is! Map<String, dynamic>) continue;
        for (final dynamic u in (it["photos"] as List<dynamic>? ?? const <dynamic>[])) {
          final String suffix = _assetSuffix(u.toString());
          if (suffix.isNotEmpty && _assetFile(suffix) != null && !urls.contains(suffix)) {
            urls.add(suffix);
          }
        }
      }
    }
    final Map<String, ui.Image> images = <String, ui.Image>{};
    await tester.runAsync(() async {
      for (final String u in urls) {
        images[u] = await decodeImageFromList(_assetFile(u)!.readAsBytesSync());
      }
    });
    debugPrint("decoded ${images.length}/${urls.length} photos");

    int loaded = 0;
    int missing = 0;
    Widget photo(BuildContext context, String url) {
      final ui.Image? img = images[_assetSuffix(url)] ?? images[url];
      if (img == null) {
        missing++;
        return const ColoredBox(color: Color(0xFF2E2E34));
      }
      loaded++;
      return RawImage(image: img, fit: BoxFit.cover);
    }

    final GlobalKey boundaryKey = GlobalKey();
    await tester.pumpWidget(
      MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: appTheme.copyWith(
          textTheme: appTheme.textTheme.apply(fontFamily: "SimHei"),
          primaryTextTheme: appTheme.primaryTextTheme.apply(fontFamily: "SimHei"),
        ),
        home: Scaffold(
          backgroundColor: appTheme.scaffoldBackgroundColor,
          // UnconstrainedBox：解除高度约束，卡片根 Column 才会按内容收缩
          body: UnconstrainedBox(
            alignment: Alignment.topCenter,
            child: RepaintBoundary(
              key: boundaryKey,
              child: SizedBox(
                width: 430,
                child: Padding(
                  padding: const EdgeInsets.all(12),
                  child: Builder(
                    builder: (BuildContext context) => TravelGuideSelectCard(
                      data: data,
                      cs: Theme.of(context).colorScheme,
                      photoBuilder: photo,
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
    debugPrint("photos loaded=$loaded missing=$missing");

    final RenderRepaintBoundary boundary =
        boundaryKey.currentContext!.findRenderObject()! as RenderRepaintBoundary;
    final dynamic rawImage =
        await tester.runAsync(() => boundary.toImage(pixelRatio: 2.0));
    final ByteData? bytes = await tester
        .runAsync<ByteData?>(() => rawImage.toByteData(format: ImageByteFormat.png));
    final File out = File("E:/ws-project/NextBot/tmp-guide-card-preview.png");
    out.writeAsBytesSync(bytes!.buffer.asUint8List());
    debugPrint("evidence saved: ${out.path} (${bytes.lengthInBytes}B)");
  });
}
