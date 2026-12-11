import "dart:convert";

import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";

import "package:http/http.dart" as http;
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";
import "package:nextbot/core/utils/agent_result_parser.dart";
import "package:nextbot/features/chat/agent_result_card.dart";
import "package:nextbot/features/chat/media_disk_cache.dart";

import "helpers/temp_path_provider.dart";

/// 1x1 透明 PNG（磁盘缓存层确定性字节源）。
const String _kPng1x1Base64 =
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

Map<String, dynamic> _hotel({
  required String name,
  double? nightly = 1800,
  double? total = 7200,
  double? rating,
  String star = "豪华型",
  String address = "锦江区笔帖式街81号",
  String near = "近春熙路商圈",
  String image = "https://img.example.com/bo.jpg",
  String bookingUrl = "https://fliggy.example.com/hotel/1",
  bool fromPlan = false,
}) {
  return <String, dynamic>{
    "name": name,
    if (image.isNotEmpty) "image": image,
    if (rating != null) "rating": rating,
    "star": star,
    "address": address,
    "near": near,
    "latitude": 30.657,
    "longitude": 104.083,
    "distanceKm": 1.2,
    "nightly": nightly,
    "total": total,
    "bookingUrl": bookingUrl,
    "fromPlan": fromPlan,
  };
}

AgentResultData _cardData({List<Map<String, dynamic>>? hotels}) {
  return AgentResultData(
    cardType: "travel_hotel_select",
    title: "住哪",
    extra: <String, dynamic>{
      "hotelSelect": <String, dynamic>{
        "destination": "成都",
        "checkIn": "2026-12-14",
        "checkOut": "2026-12-18",
        "nights": 4,
        "dateLabel": "12月14日入住 · 12月18日退房 · 4 晚",
        "pricePending": false,
        "note": "房型与含税价来自飞猪，以下单页实价为准",
        "hotels": hotels ??
            <Map<String, dynamic>>[
              _hotel(name: "成都6500（宽窄巷子天府广场店）", rating: 4.8),
              _hotel(
                name: "成都春熙路中心希尔顿花园酒店",
                nightly: 366,
                total: 1464,
                star: "高档型",
                image: "https://img.example.com/hilton.jpg",
                bookingUrl: "https://fliggy.example.com/hotel/2",
                fromPlan: true,
              ),
              _hotel(
                name: "某家待核价酒店",
                nightly: null,
                total: null,
                star: "舒适型",
                image: "",
                bookingUrl: "",
              ),
            ],
      },
    },
  );
}

AgentResultAction? captured;

Future<void> _pump(WidgetTester tester, AgentResultData data) async {
  tester.view.physicalSize = const Size(1170, 2532);
  tester.view.devicePixelRatio = 3;
  addTearDown(tester.view.reset);
  captured = null;
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(
        body: SingleChildScrollView(
          child: AgentResultCard(
            data: data,
            onUserAction: (AgentResultAction action,
                    {required AgentResultData cardData}) =>
                captured = action,
          ),
        ),
      ),
    ),
  );
  for (int i = 0; i < 4; i++) {
    await tester.pump(const Duration(milliseconds: 20));
  }
}

void main() {
  setUp(() async {
    PathProviderPlatform.instance = TempPathProviderPlatform();
    await MediaDiskCache.instance.clearForTest();
    MediaDiskCache.debugFetch = (Uri uri, Map<String, String>? headers) async =>
        http.Response.bytes(base64Decode(_kPng1x1Base64), 200);
  });

  tearDown(() {
    MediaDiskCache.debugFetch = null;
  });

  testWidgets("卡面渲染飞猪全部字段：名称/评分/档次/地址卖点/晚价/总价/待核价/主图",
      (WidgetTester tester) async {
    await _pump(tester, _cardData());

    expect(find.text("住哪 · 成都"), findsOneWidget);
    expect(find.text("12月14日入住 · 12月18日退房 · 4 晚"), findsOneWidget);

    expect(find.text("成都6500（宽窄巷子天府广场店）"), findsOneWidget);
    expect(find.text("4.8 分"), findsOneWidget);
    // 档次 · 距行程中心（metaLine）
    expect(find.textContaining("豪华型 · 距行程中心 1.2 km"), findsOneWidget);
    // 晚价 / 4 晚总价
    expect(find.textContaining("¥1,800", findRichText: true), findsWidgets);
    expect(find.text("4 晚 ¥7,200"), findsWidgets);
    // 第二家自己的总价
    expect(find.text("4 晚 ¥1,464"), findsOneWidget);
    // 没有价格的如实待核价（行内 + 总价行）
    expect(find.text("待核价"), findsWidgets);
    expect(find.text("房型与含税价来自飞猪，以下单页实价为准"), findsOneWidget);
    expect(find.text("选这家"), findsOneWidget);
    expect(find.text("跳过住宿"), findsOneWidget);

    final List<CachedMediaImage> images =
        tester.widgetList<CachedMediaImage>(find.byType(CachedMediaImage)).toList();
    expect(images.length, 2, reason: "两家有主图，待核价那家无图不造假");
    expect(images.first.url, "https://img.example.com/bo.jpg");
  });

  testWidgets("默认选中行程里排的那家，选这家回传名称/日期/总价", (WidgetTester tester) async {
    await _pump(tester, _cardData());
    await tester.tap(find.text("选这家"));
    await tester.pump();

    expect(captured, isNotNull);
    expect(captured!.label, contains("成都春熙路中心希尔顿花园酒店"));
    expect(captured!.label, contains("4 晚约 ¥1,464"));
    expect(captured!.payload["hotelName"], "成都春熙路中心希尔顿花园酒店");
    expect(captured!.payload["checkIn"], "2026-12-14");
    expect(captured!.payload["checkOut"], "2026-12-18");
    expect(captured!.payload["nights"], 4);
    expect(captured!.payload["total"], 1464);
    expect(captured!.payload["bookingUrl"], "https://fliggy.example.com/hotel/2");
  });

  testWidgets("点另一行再选这家：回传切到该酒店；脱敏价不明示数字", (WidgetTester tester) async {
    await _pump(tester, _cardData());
    await tester.tap(find.text("某家待核价酒店"));
    await tester.pump();
    await tester.tap(find.text("选这家"));
    await tester.pump();

    expect(captured!.payload["hotelName"], "某家待核价酒店");
    expect(captured!.payload["nightly"], isNull);
    expect(captured!.label, contains("价格以下单页为准"));
    expect(captured!.label, isNot(contains("¥")));
  });

  testWidgets("跳过住宿回传次按钮动作", (WidgetTester tester) async {
    await _pump(tester, _cardData());
    await tester.tap(find.text("跳过住宿"));
    await tester.pump();

    expect(captured!.id, "hotel_select_skip");
    expect(captured!.label, "住宿先跳过，继续后面的安排");
    expect(captured!.variant, "secondary");
  });

  testWidgets("详情整页：图集/评分/地址/卖点/日期/总价/飞猪入口/位置，选这家回卡",
      (WidgetTester tester) async {
    await _pump(tester, _cardData());
    await tester.tap(find.text("详情").first);
    await tester.pumpAndSettle();

    expect(find.text("成都6500（宽窄巷子天府广场店）"), findsOneWidget);
    expect(find.text("4.8 分"), findsOneWidget);
    expect(find.text("锦江区笔帖式街81号"), findsWidgets);
    expect(find.text("近春熙路商圈"), findsOneWidget);
    expect(find.textContaining("12月14日入住"), findsOneWidget);
    expect(find.text("共 4 晚"), findsOneWidget);
    expect(find.text("¥7,200"), findsWidgets);

    // 房型/位置等下半页：滚动到可见后断言
    await tester.dragUntilVisible(
      find.text("去飞猪看房型与实价"),
      find.byType(CustomScrollView),
      const Offset(0, -220),
    );
    expect(find.text("去飞猪看房型与实价"), findsOneWidget);
    await tester.dragUntilVisible(
      find.text("位置"),
      find.byType(CustomScrollView),
      const Offset(0, -220),
    );
    expect(find.textContaining("距行程中心 1.2 km（直线距离）"), findsOneWidget);

    // 底栏选这家 → pop(true) → 卡片按当前酒店回传
    await tester.tap(find.text("选这家").last);
    await tester.pumpAndSettle();
    expect(captured, isNotNull);
    expect(captured!.payload["hotelName"], "成都6500（宽窄巷子天府广场店）");
  });
}
