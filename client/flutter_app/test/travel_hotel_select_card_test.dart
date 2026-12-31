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
  String brandName = "",
  String decorationTime = "",
  String interestsPoi = "",
  String category = "",
  String categoryLabel = "",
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
    if (brandName.isNotEmpty) "brandName": brandName,
    if (decorationTime.isNotEmpty) "decorationTime": decorationTime,
    if (interestsPoi.isNotEmpty) "interestsPoi": interestsPoi,
    if (category.isNotEmpty) "category": category,
    if (categoryLabel.isNotEmpty) "categoryLabel": categoryLabel,
    "latitude": 30.657,
    "longitude": 104.083,
    "distanceKm": 1.2,
    "nightly": nightly,
    "total": total,
    "bookingUrl": bookingUrl,
    "fromPlan": fromPlan,
  };
}

AgentResultData _cardData({
  List<Map<String, dynamic>>? hotels,
  bool? selectable,
  bool planSecond = true,
}) {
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
        "selectable": selectable ?? true,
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
                fromPlan: planSecond,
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

  testWidgets("独立横滑大卡：顶部名称/日期/酒店民宿两个按钮，首张卡展示真实字段与价格",
      (WidgetTester tester) async {
    await _pump(tester, _cardData(planSecond: false));

    expect(find.text("住哪 · 成都"), findsOneWidget);
    expect(find.text("12月14日入住 · 12月18日退房 · 4 晚"), findsOneWidget);
    expect(find.text("酒店 3"), findsOneWidget);
    expect(find.text("民宿 0"), findsOneWidget);
    // 默认酒店页签，首张卡为第一家酒店
    expect(find.text("成都6500（宽窄巷子天府广场店）"), findsOneWidget);
    expect(find.text("4.8 分"), findsOneWidget);
    expect(find.textContaining("¥1,800", findRichText: true), findsWidgets);
    expect(find.text("4 晚约 ¥7,200"), findsOneWidget);
    expect(find.text("豪华型 · 锦江区笔帖式街81号"), findsOneWidget);
    expect(find.text("详情 ›"), findsWidgets);
    expect(find.textContaining("左右滑动"), findsNothing);
    expect(find.textContaining("房型与含税价来自飞猪"), findsNothing);
    expect(find.text("选这家"), findsOneWidget);
    expect(find.text("跳过住宿"), findsOneWidget);
  });

  testWidgets("左右滑动切到下一张酒店卡，页码与展示内容同步", (WidgetTester tester) async {
    await _pump(tester, _cardData(planSecond: false));
    await tester.drag(find.byType(PageView), const Offset(-300, 0));
    await tester.pumpAndSettle(const Duration(milliseconds: 300));
    expect(find.text("成都春熙路中心希尔顿花园酒店"), findsOneWidget);
    expect(find.text("4 晚约 ¥1,464"), findsOneWidget);
  });

  testWidgets("默认选中行程里排的那家，选这家回传名称/日期/总价", (WidgetTester tester) async {
    await _pump(tester, _cardData());
    expect(find.text("成都春熙路中心希尔顿花园酒店"), findsOneWidget);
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

  testWidgets("待核价酒店如实显示待核价；选这家脱敏价不明示数字", (WidgetTester tester) async {
    await _pump(
      tester,
      _cardData(hotels: <Map<String, dynamic>>[
        _hotel(
          name: "某家待核价酒店",
          nightly: null,
          total: null,
          star: "舒适型",
          image: "",
          bookingUrl: "",
        ),
      ]),
    );
    expect(find.text("待核价"), findsOneWidget);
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

  testWidgets("详情页：沉浸大图/价格卡/地图预览无高德角标/信息瓦片/飞猪入口，无空房型与重复位置",
      (WidgetTester tester) async {
    final AgentResultData data = _cardData(hotels: <Map<String, dynamic>>[
      _hotel(
        name: "成都6500（宽窄巷子天府广场店）",
        rating: 4.8,
        brandName: "希尔顿",
        decorationTime: "2025-11-12",
        interestsPoi: "近春熙路商圈",
        category: "hotel",
        categoryLabel: "酒店",
      ),
    ]);
    await _pump(tester, data);
    await tester.tap(find.text("详情 ›").first);
    await tester.pumpAndSettle();

    expect(find.text("成都6500（宽窄巷子天府广场店）"), findsWidgets);
    expect(find.text("4.8 分"), findsWidgets);
    // 地址只在地图预览卡出现一次
    expect(find.text("锦江区笔帖式街81号"), findsOneWidget);
    expect(find.text("查看地图"), findsOneWidget, reason: "地图卡展示地址并给站内地图入口");
    expect(find.text("高德 3D 地图"), findsNothing, reason: "地图预览左上角不再挂高德角标");
    expect(find.textContaining("12月14日入住"), findsOneWidget);
    expect(find.text("共 4 晚"), findsOneWidget);
    expect(find.text("¥7,200"), findsWidgets);

    // 下半页：滚动到酒店信息与飞猪入口
    await tester.dragUntilVisible(
      find.text("酒店信息"),
      find.byType(CustomScrollView),
      const Offset(0, -220),
    );
    expect(find.text("酒店信息"), findsOneWidget);
    expect(find.text("酒店"), findsWidgets);
    expect(find.text("希尔顿"), findsOneWidget);
    expect(find.text("2025年11月"), findsOneWidget);
    expect(find.text("近春熙路商圈"), findsOneWidget);
    await tester.dragUntilVisible(
      find.text("去飞猪看房型与实价"),
      find.byType(CustomScrollView),
      const Offset(0, -220),
    );
    expect(find.text("去飞猪看房型与实价"), findsOneWidget);
    // 列表接口不提供房型，不再立空「房型」段；位置只在顶部地图卡，不再重复
    expect(find.text("房型"), findsNothing);
    expect(find.text("位置"), findsNothing);
    expect(find.textContaining("坐标 "), findsNothing);

    // 底栏选这家 → pop(true) → 卡片按当前酒店回传
    await tester.tap(find.text("选这家").last);
    await tester.pumpAndSettle();
    expect(captured, isNotNull);
    expect(captured!.payload["hotelName"], "成都6500（宽窄巷子天府广场店）");
  });

  testWidgets("查价浏览态（selectable=false）：无选这家/跳过住宿，点整张卡直接进详情页",
      (WidgetTester tester) async {
    final AgentResultData browseData = AgentResultData(
      cardType: "travel_hotel_select",
      title: "住哪 · 阿勒泰 禾木",
      extra: _cardData(selectable: false).extra,
    );
    await _pump(tester, browseData);

    expect(find.text("选这家"), findsNothing, reason: "查价结果不进入选店流程");
    expect(find.text("跳过住宿"), findsNothing);
    expect(find.text("住哪 · 成都"), findsOneWidget);
    expect(find.text("详情 ›"), findsWidgets);

    await tester.tap(find.text("成都6500（宽窄巷子天府广场店）"));
    for (int i = 0; i < 8; i++) {
      await tester.pump(const Duration(milliseconds: 100));
    }
    expect(find.text("去飞猪看房型与实价"), findsOneWidget);
    expect(find.text("选这家"), findsNothing, reason: "详情整页也不出现选这家");
  });

  testWidgets("顶部只留酒店/民宿两个按钮：切换后按类过滤，组内保持原顺序",
      (WidgetTester tester) async {
    final AgentResultData raw = _cardData(hotels: <Map<String, dynamic>>[
      _hotel(
        name: "新疆喀纳斯禾木山庄",
        category: "homestay",
        categoryLabel: "民宿/客栈",
        image: "",
      ),
      _hotel(
        name: "禾木斯涵小院",
        category: "homestay",
        categoryLabel: "民宿/客栈",
        image: "",
      ),
      _hotel(
        name: "阿勒泰禾木希尔顿酒店",
        category: "hotel",
        categoryLabel: "酒店",
        image: "",
      ),
      _hotel(
        name: "全季禾木吉克普林滑雪场酒店",
        category: "hotel",
        categoryLabel: "酒店",
        image: "",
      ),
    ], selectable: false);
    final AgentResultData browseData = AgentResultData(
      cardType: "travel_hotel_select",
      title: "住哪 · 阿勒泰 禾木",
      extra: raw.extra,
    );
    await _pump(tester, browseData);

    expect(find.text("酒店 2"), findsOneWidget);
    expect(find.text("民宿 2"), findsOneWidget);
    expect(find.text("全部"), findsNothing, reason: "顶部只保留酒店和民宿两个按钮");
    // 默认酒店：组内保持原顺序
    expect(find.text("阿勒泰禾木希尔顿酒店"), findsOneWidget);
    // 切到民宿
    await tester.tap(find.text("民宿 2"));
    await tester.pumpAndSettle();
    expect(find.text("新疆喀纳斯禾木山庄"), findsOneWidget);
    final double shan = tester.getTopLeft(find.text("新疆喀纳斯禾木山庄")).dx;
    final double xiaoyuan = tester.getTopLeft(find.text("禾木斯涵小院")).dx;
    expect(shan, lessThan(xiaoyuan), reason: "组内按接口原顺序横向排列");
    expect(find.text("酒店 2"), findsOneWidget);
    expect(find.text("民宿 2"), findsOneWidget);
    expect(find.text("选这家"), findsNothing);
    expect(find.text("跳过住宿"), findsNothing);
  });
}
