import "dart:io";
import "dart:typed_data";

import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";

import "package:path_provider_platform_interface/path_provider_platform_interface.dart";
import "package:nextbot/features/chat/travel_plan_archive.dart";
import "package:nextbot/features/chat/travel_plan_models.dart";

import "helpers/temp_path_provider.dart";

/// 行程一键分享 / 保存（2026-12-13）行为测试。
///
/// 「分享 / 保存行程」把草案卡 + 明细卡整块 RepaintBoundary 截成 PNG，再
/// 存相册（手机）/ 落盘（桌面）并拉起系统分享面板。这里验证卡片侧可验证的
/// 约束，不碰真实相册与分享面板：
///   1. 按钮常驻在卡片下方，是唯一的分享入口；
///   2. 点下去先切成进度态，再截图（否则会拍到按钮还没变的旧帧）；
///   3. 截图范围是整块卡片，按钮不进分享图；
///   4. 产出真 PNG（魔数 + 体积），桌面端落盘并在提示里给出路径；
///   5. 结束后按钮恢复可点。
///
/// 注意：`toImage` / `toByteData` 要走真实光栅化，必须在 [WidgetTester.runAsync]
/// 里跑——fake-async 区里这两个 future 永不落地，用例会一直转圈。
const Key _kCardsKey = Key("cards");

/// 草案载荷：与流里 draft 卡同一份 JSON 结构（走真实 fromJson）。
Map<String, dynamic> _draftJson({String planId = "plan-1788076649218"}) {
  return <String, dynamic>{
    "planId": planId,
    "title": "成都 3 天 · 宽窄巷子与都江堰",
    "destination": "成都",
    "startDate": "2026-12-20",
    "endDate": "2026-12-22",
    "totalCost": 2380,
    "days": <dynamic>[
      <String, dynamic>{
        "date": "2026-12-20",
        "label": "第 1 天",
        "stops": "宽窄巷子 → 人民公园",
        "items": <dynamic>[
          <String, dynamic>{
            "type": "attraction",
            "name": "宽窄巷子",
            "time": "14:00",
            "price": "免费",
          },
        ],
      },
      <String, dynamic>{
        "date": "2026-12-21",
        "label": "第 2 天",
        "stops": "都江堰景区",
        "items": <dynamic>[
          <String, dynamic>{
            "type": "attraction",
            "name": "都江堰景区",
            "time": "09:30",
            "price": "¥80",
          },
        ],
      },
    ],
  };
}

/// PNG 魔数：截出来的必须是真 PNG。
bool _looksLikePng(Uint8List bytes) =>
    bytes.length > 8 &&
    bytes[0] == 0x89 &&
    bytes[1] == 0x50 && // P
    bytes[2] == 0x4E && // N
    bytes[3] == 0x47; // G

Future<void> _pumpShareBlock(
  WidgetTester tester, {
  Map<String, dynamic>? draft,
}) async {
  tester.view.physicalSize = const Size(430, 1400);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
  final Map<String, dynamic> payload = draft ?? _draftJson();
  await tester.pumpWidget(MaterialApp(
    home: Scaffold(
      body: SingleChildScrollView(
        child: Builder(
          builder: (BuildContext context) => travelPlanShareBlockForTest(
            context: context,
            draftJson: payload,
            cards: Container(
              key: _kCardsKey,
              width: 380,
              height: 240,
              color: const Color(0xFF1E6F5C),
              alignment: Alignment.center,
              child: const Text("草案卡占位"),
            ),
          ),
        ),
      ),
    ),
  ));
  await tester.pump();
}

/// 点一次分享并跑完真实异步（光栅化/编码/落盘）。
Future<void> _tapShareAndWait(WidgetTester tester) async {
  await tester.runAsync(() async {
    await tester.tap(find.text("分享 / 保存行程"));
    for (int i = 0; i < 60; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 20));
      await tester.pump();
    }
  });
  await tester.pump();
}

List<File> _pngsOnDisk() {
  final TempPathProviderPlatform provider =
      PathProviderPlatform.instance as TempPathProviderPlatform;
  return provider.directory
      .listSync(recursive: true)
      .whereType<File>()
      .where((File f) => f.path.endsWith(".png"))
      .toList();
}

void main() {
  setUp(() {
    // path_provider 换成临时目录：截图落盘与桌面端另存都走真实文件系统。
    PathProviderPlatform.instance = TempPathProviderPlatform();
    // 封面活取关断：草案卡不该在单测里真发一次网络请求。
    TravelLiveCover.resetForTesting();
    TravelLiveCover.enabled = false;
  });

  tearDown(() {
    TravelLiveCover.resetForTesting();
  });

  testWidgets("卡片下方常驻「分享 / 保存行程」，是唯一的分享入口", (WidgetTester tester) async {
    await _pumpShareBlock(tester);

    expect(find.text("分享 / 保存行程"), findsOneWidget);
    expect(find.byIcon(Icons.ios_share), findsOneWidget);
    expect(find.byType(OutlinedButton), findsOneWidget);

    // 卡片在按钮上方：先卡片后按钮。
    final double cardsBottom = tester.getRect(find.byKey(_kCardsKey)).bottom;
    final double buttonTop = tester.getRect(find.byType(OutlinedButton)).top;
    expect(cardsBottom, lessThanOrEqualTo(buttonTop));

    // 没点之前不该有进度圈。
    expect(find.byType(CircularProgressIndicator), findsNothing);
  });

  testWidgets("截图范围是整块卡片，按钮不进分享图", (WidgetTester tester) async {
    await _pumpShareBlock(tester);

    // 截图层是紧贴卡片外的那层 RepaintBoundary：取尺寸最接近卡片的那一个
    //（再往上是 ScrollView/根视图的边界，会一路涨到整屏）。
    final List<Element> ancestors = find
        .ancestor(
            of: find.byKey(_kCardsKey),
            matching: find.byType(RepaintBoundary))
        .evaluate()
        .toList();
    expect(ancestors, isNotEmpty, reason: "卡片必须包在 RepaintBoundary 里才能截图");
    final Rect cardsRect = tester.getRect(find.byKey(_kCardsKey));
    // 用元素自己的 render 取矩形：find.byWidget 会重新按 widget 定位，
    // 同款 RepaintBoundary（如 ScrollView 外层）会命中错的那个。
    final List<Rect> rects = <Rect>[
      for (final Element e in ancestors)
        if (e.renderObject is RenderBox)
          (e.renderObject! as RenderBox).localToGlobal(Offset.zero) &
              (e.renderObject! as RenderBox).size,
    ];
    // Rect.contains 对右/下边界是开区间，刚好贴边的截图层会被漏掉，用闭区间比。
    bool covers(Rect outer, Rect inner) =>
        outer.left <= inner.left &&
        outer.top <= inner.top &&
        outer.right >= inner.right &&
        outer.bottom >= inner.bottom;
    final Rect boundaryRect = rects
        .where((Rect r) => covers(r, cardsRect))
        .reduce((Rect a, Rect b) => a.width * a.height <= b.width * b.height ? a : b);

    // 卡片完整落在截图层内，且截图层不比卡片高出多少（就是卡本身）。
    expect(boundaryRect.height, closeTo(cardsRect.height, 1.0));

    // 按钮在截图层之外，不该被截进分享图。
    final double buttonTop = tester.getRect(find.byType(OutlinedButton)).top;
    expect(
      boundaryRect.bottom,
      lessThanOrEqualTo(buttonTop + 1),
      reason: "按钮在 RepaintBoundary 之外，不该被截进分享图",
    );
  });

  testWidgets("点分享产出真 PNG，桌面端落盘并在提示里给出路径", (WidgetTester tester) async {
    await _pumpShareBlock(tester);
    expect(_pngsOnDisk(), isEmpty);

    await _tapShareAndWait(tester);

    final List<File> pngs = _pngsOnDisk();
    expect(pngs, isNotEmpty, reason: "点一次至少要产出一张 PNG");

    final Uint8List bytes = pngs.first.readAsBytesSync();
    expect(_looksLikePng(bytes), isTrue, reason: "产物必须是可分享的 PNG");
    expect(
      bytes.length,
      greaterThan(1024),
      reason: "380x240 的纯色块 PNG 不该只有几十字节——太小说明抓到了空层",
    );
    expect(pngs.first.uri.pathSegments.last, startsWith("nextbot_trip_"));

    // 非手机端没有相册：应把落盘路径告诉用户。
    if (!Platform.isAndroid && !Platform.isIOS) {
      final SnackBar bar = tester.widget<SnackBar>(find.byType(SnackBar));
      final String msg = (bar.content as Text).data ?? "";
      expect(msg, startsWith("已保存："), reason: "桌面端要告诉用户文件落在哪");
      expect(msg, contains("nextbot_trip_"));
      expect(msg, contains(".png"));
    }
  });

  testWidgets("一次分享结束后按钮恢复可点，不会卡在转圈", (WidgetTester tester) async {
    await _pumpShareBlock(tester);

    await _tapShareAndWait(tester);

    expect(find.byType(CircularProgressIndicator), findsNothing);
    final OutlinedButton btn =
        tester.widget<OutlinedButton>(find.byType(OutlinedButton));
    expect(btn.onPressed, isNotNull, reason: "分享结束就该能再点一次");
  });

  testWidgets("没有 planId 也不阻塞出图（链接只是锦上添花）", (WidgetTester tester) async {
    await _pumpShareBlock(tester, draft: _draftJson(planId: ""));

    await _tapShareAndWait(tester);

    // 不发分享码请求：照样截出图、照样落盘。
    final List<File> pngs = _pngsOnDisk();
    expect(pngs, isNotEmpty);
    final SnackBar bar = tester.widget<SnackBar>(find.byType(SnackBar));
    final String msg = (bar.content as Text).data ?? "";
    expect(msg, isNot(contains("分享失败")), reason: "缺 planId 不该算失败");
  });
}
