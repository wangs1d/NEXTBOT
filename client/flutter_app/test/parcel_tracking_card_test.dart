import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/utils/agent_result_parser.dart";
import "package:nextbot/features/chat/agent_result_card.dart";
import "package:nextbot/features/chat/parcel_tracking_card.dart";
import "package:nextbot/mobile_ui/mobile_logistics_data.dart";
import "package:nextbot/mobile_ui/parcel_detail_page.dart";

/// 快递追踪卡 + 快递详情页（2026-12-13 建，2026-12-31 精简版）行为测试。
///
/// 覆盖约束而不是像素截图：
///   1. 待取件卡：只有大号取件码 + 取件点 + 提示，按钮只有「复制取件码」（已无「导航去取件」）；
///   2. 派送中卡：最新动态 + 「联系快递员」「查看物流」，不显示取件码；
///   3. 卡内动作是 `local.*`（不产生消息）：整卡点击 / 「查看物流」→ local.viewParcel；
///   4. 详情页：完整时间轴 + 运单号 + 快递员卡；「联系快递员」全页只有一个按钮；
///   5. 动态页 `/api/dynamics` 的 parcels 块解析：tracked 与取件通知不重复显示。

Widget _host(Widget child) {
  return MaterialApp(
    home: Scaffold(
      backgroundColor: const Color(0xFFF7F7F8),
      body: Center(
        child: SizedBox(width: 390, child: SingleChildScrollView(child: child)),
      ),
    ),
  );
}

AgentResultData _card({
  required String status,
  String carrier = "顺丰速运",
  String? pickupCode = "8-2-3010",
  String? provider = "fixture",
  String? courierPhone = "13800006688",
}) {
  final Map<String, dynamic> payload = parcelCardPayloadFor(
    trackingNo: "SF1234567890",
    status: status,
    carrierName: carrier,
    pickupCode: pickupCode,
  );
  final Map<String, dynamic> extra =
      Map<String, dynamic>.from(payload["extra"] as Map<String, dynamic>);
  if (provider == null) {
    extra.remove("provider");
  } else {
    extra["provider"] = provider;
  }
  final List<dynamic> parcels = extra["parcels"] as List<dynamic>;
  final Map<String, dynamic> first = Map<String, dynamic>.from(parcels.first as Map);
  if (courierPhone == null) {
    first.remove("courier");
  } else {
    first["courier"] = <String, dynamic>{"name": "李师傅", "phone": courierPhone};
  }
  extra["parcels"] = <Map<String, dynamic>>[first];
  return AgentResultData.fromJson(<String, dynamic>{
    ...payload,
    "extra": extra,
  });
}

void main() {
  testWidgets("待取件卡：大号取件码 + 取件点 + 复制取件码，无导航、无时间轴", (WidgetTester tester) async {
    final List<AgentResultAction> tapped = <AgentResultAction>[];
    final AgentResultData data = _card(status: "awaiting_pickup");
    await tester.pumpWidget(_host(ParcelTrackingCard(
      data: data,
      onUserAction: (AgentResultAction a, {required AgentResultData cardData}) => tapped.add(a),
    )));
    await tester.pumpAndSettle();

    expect(find.text("8-2-3010"), findsOneWidget);
    expect(find.text("待取件"), findsOneWidget);
    expect(find.textContaining("丰巢快递柜（西溪谷店）"), findsOneWidget);
    expect(find.text("演示数据"), findsOneWidget);
    // 精简后卡面不再放运单号、时间轴；也不再有「导航去取件」
    expect(find.text("SF1234567890"), findsNothing);
    expect(find.text("快件已投递至丰巢快递柜"), findsNothing);
    expect(find.text("导航去取件"), findsNothing);
    // 手动「已取件」按钮已去掉：取件状态由数据源自动更新
    expect(find.text("已取件"), findsNothing);

    await tester.tap(find.text("复制取件码"));
    await tester.pumpAndSettle();
    expect(tapped.length, 1);
    expect(tapped[0].payload["cardAction"], "local.copy");
    expect(tapped[0].payload["value"], "8-2-3010");

    // 整卡点击 = 查看物流（本地动作，不产生消息）
    await tester.tap(find.text("顺丰速运"));
    await tester.pumpAndSettle();
    expect(tapped.length, 2);
    expect(tapped[1].payload["cardAction"], "local.viewParcel");
    expect(tapped[1].payload["trackingNo"], "SF1234567890");
  });

  testWidgets("派送中卡：最新动态 + 联系快递员 / 查看物流，不显示取件码", (WidgetTester tester) async {
    final List<AgentResultAction> tapped = <AgentResultAction>[];
    final AgentResultData data = _card(status: "out_for_delivery", pickupCode: null);
    await tester.pumpWidget(_host(ParcelTrackingCard(
      data: data,
      onUserAction: (AgentResultAction a, {required AgentResultData cardData}) => tapped.add(a),
    )));
    await tester.pumpAndSettle();

    expect(find.text("派送中"), findsOneWidget);
    expect(find.text("8-2-3010"), findsNothing);
    expect(find.text("快件已投递至丰巢快递柜"), findsOneWidget);

    await tester.tap(find.text("联系快递员"));
    await tester.tap(find.text("查看物流"));
    await tester.pumpAndSettle();
    expect(tapped.map((AgentResultAction a) => a.payload["cardAction"]).toList(),
        <String>["local.call", "local.viewParcel"]);
    expect(tapped[0].payload["phone"], "13800006688");
    expect(tapped[1].payload["trackingNo"], "SF1234567890");
  });

  testWidgets("AgentResultCard 分发：快递卡自带版式，不会被降级成按钮列表", (WidgetTester tester) async {
    final AgentResultData data = _card(status: "awaiting_pickup");
    await tester.pumpWidget(_host(AgentResultCard(data: data)));
    await tester.pumpAndSettle();
    // 自带版式的标志：大号取件码与承运商色块简写同时在场
    expect(find.text("8-2-3010"), findsOneWidget);
    expect(find.text("顺丰"), findsOneWidget);
  });

  testWidgets("详情页（待取件）：完整时间轴 + 运单号 + 只有一个联系快递员按钮，无导航", (WidgetTester tester) async {
    final AgentResultData data = _card(status: "awaiting_pickup");
    final ParcelCardView view = ParcelTrackingCard.viewsOf(data).single;
    await tester.pumpWidget(MaterialApp(
      home: ParcelDetailPage(parcel: view),
    ));
    await tester.pumpAndSettle();

    expect(find.text("快递详情"), findsOneWidget);
    expect(find.text("8-2-3010"), findsOneWidget);
    expect(find.text("SF1234567890"), findsOneWidget);
    expect(find.text("8-2-3010"), findsOneWidget);
    // 完整时间轴：两个节点都在（卡面只放取件码，详情页才画轨迹）
    expect(find.text("快件已投递至丰巢快递柜"), findsOneWidget);
    expect(find.text("快件正在派送中"), findsOneWidget);
    expect(find.text("运送动态"), findsOneWidget);
    // 快递员卡 + 底部操作条只留一个「联系快递员」
    expect(find.text("李师傅"), findsOneWidget);
    expect(find.text("联系快递员"), findsOneWidget);
    expect(find.text("导航去取件"), findsNothing);
  });

  testWidgets("详情页（派送中）：联系快递员只有底部一个按钮，不显示取件码块", (WidgetTester tester) async {
    final AgentResultData data = _card(status: "out_for_delivery", pickupCode: null);
    final ParcelCardView view = ParcelTrackingCard.viewsOf(data).single;
    await tester.pumpWidget(MaterialApp(
      home: ParcelDetailPage(parcel: view),
    ));
    await tester.pumpAndSettle();

    expect(find.text("联系快递员"), findsOneWidget);
    expect(find.text("复制取件码"), findsNothing);
    expect(find.text("快件已投递至丰巢快递柜"), findsOneWidget);
  });

  test("动态页 parcels 块：tracked 与取件通知互不重复，排序字段可解析", () {
    final LogisticsData data = LogisticsData.fromDynamics(<String, dynamic>{
      "parcels": <String, dynamic>{
        "tracking": <String, dynamic>{"enabled": true, "provider": "fixture"},
        "tracked": <Map<String, dynamic>>[
          <String, dynamic>{
            "trackingNo": "SF1234567890",
            "displayNo": "SF1234567890",
            "carrierName": "顺丰速运",
            "status": "awaiting_pickup",
            "statusLabel": "待取件",
            "pickupCode": "8-2-3010",
            "pickedUp": false,
            "locker": <String, dynamic>{"name": "丰巢快递柜", "freeUntil": "2026-12-15T12:00:00.000Z"},
            "latestLat": 30.27,
            "latestLng": 120.12,
            "badge": <String, dynamic>{"short": "顺丰", "color": "#1F2B45"},
            "timeline": <Map<String, dynamic>>[
              <String, dynamic>{"at": "2026-12-13T04:00:00.000Z", "text": "已入柜"},
            ],
          },
        ],
        // 台账里同单号的条目：不重复出现在「取件通知」里
        "recent": <Map<String, dynamic>>[
          <String, dynamic>{"title": "顺丰：包裹到了", "trackingNo": "SF1234567890", "pickupCode": "8-2-3010"},
          <String, dynamic>{"title": "圆通：请凭取件码取件", "pickupCode": "5-2-1101", "occurredAt": 1765600000000},
        ],
      },
      "shopping": <String, dynamic>{"recent": const <dynamic>[]},
    });
    expect(data.trackingEnabled, isTrue);
    expect(data.provider, "fixture");
    expect(data.tracked.single.trackingNo, "SF1234567890");
    expect(data.tracked.single.hasCoord, isTrue);
    expect(data.tracked.single.badgeShort, "顺丰");
    expect(data.tracked.single.timeline.single.text, "已入柜");
    // 只留下没有追踪的那条取件通知
    expect(data.notices.length, 1);
    expect(data.notices.single.pickupCode, "5-2-1101");
    expect(data.awaitingPickup?.trackingNo, "SF1234567890");
  });

  testWidgets("运输中卡：显示「当前在 XX」，承运商统一用自绘字标（不加载外部 logo 图片）", (WidgetTester tester) async {
    final Map<String, dynamic> payload = parcelCardPayloadFor(
      trackingNo: "JDVD11464010330",
      status: "in_transit",
      carrierName: "京东物流",
      pickupCode: null,
    );
    final Map<String, dynamic> extra = Map<String, dynamic>.from(payload["extra"] as Map<String, dynamic>);
    extra["provider"] = null;
    final Map<String, dynamic> first = Map<String, dynamic>.from((extra["parcels"] as List).first as Map);
    first["carrierLogo"] = "https://example.com/should-not-be-rendered.png";
    first["currentCity"] = "黔西南州";
    extra["parcels"] = <Map<String, dynamic>>[first];
    final AgentResultData data = AgentResultData.fromJson(<String, dynamic>{...payload, "extra": extra});
    await tester.pumpWidget(_host(ParcelTrackingCard(data: data)));
    await tester.pumpAndSettle();

    expect(find.text("当前在 黔西南州"), findsOneWidget);
    expect(find.text("运输中"), findsOneWidget);
    // 不再加载 carrierLogo 远程图片：始终是品牌色块 + 简写字标「顺丰」
    expect(find.text("顺丰"), findsOneWidget);
    expect(find.byType(Image), findsNothing);
  });

  testWidgets("运输中卡：没有 currentCity 时不显示「当前在」", (WidgetTester tester) async {
    final AgentResultData data = _card(status: "in_transit", pickupCode: null);
    await tester.pumpWidget(_host(ParcelTrackingCard(data: data)));
    await tester.pumpAndSettle();
    expect(find.textContaining("当前在"), findsNothing);
  });

  testWidgets("详情页：时间轴节点带中文状态（已揽件/派送中），头部显示当前城市", (WidgetTester tester) async {
    final Map<String, dynamic> payload = parcelCardPayloadFor(
      trackingNo: "JDVD11464010330",
      status: "out_for_delivery",
      carrierName: "京东物流",
      pickupCode: null,
    );
    final Map<String, dynamic> extra = Map<String, dynamic>.from(payload["extra"] as Map<String, dynamic>);
    final Map<String, dynamic> first = Map<String, dynamic>.from((extra["parcels"] as List).first as Map);
    first["currentCity"] = "黔西南州";
    first["timeline"] = <Map<String, dynamic>>[
      <String, dynamic>{
        "at": DateTime.now().toIso8601String(),
        "text": "快件正在派送中",
        "statusText": "派送中",
      },
      <String, dynamic>{
        "at": DateTime.now().subtract(const Duration(hours: 3)).toIso8601String(),
        "text": "快件已到达网点",
        "statusText": "运输中",
      },
    ];
    extra["parcels"] = <Map<String, dynamic>>[first];
    final AgentResultData data = AgentResultData.fromJson(<String, dynamic>{...payload, "extra": extra});
    final ParcelCardView view = ParcelTrackingCard.viewsOf(data).single;
    await tester.pumpWidget(MaterialApp(home: ParcelDetailPage(parcel: view)));
    await tester.pumpAndSettle();

    expect(find.text("当前在 黔西南州"), findsOneWidget);
    expect(find.text("派送中"), findsNWidgets(2)); // 状态角标 + 首节点标签
    expect(find.text("运输中"), findsOneWidget);
    expect(find.text("快件已到达网点"), findsOneWidget);
  });
}
