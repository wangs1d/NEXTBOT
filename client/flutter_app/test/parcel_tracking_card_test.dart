import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/utils/agent_result_parser.dart";
import "package:nextbot/features/chat/agent_result_card.dart";
import "package:nextbot/features/chat/parcel_tracking_card.dart";
import "package:nextbot/mobile_ui/mobile_logistics_data.dart";

/// 快递追踪卡（2026-12-13，设计稿图 1）行为测试。
///
/// 覆盖卡片的约束，而不是像素截图：
///   1. 待取件：大号取件码 + 「复制取件码」「导航去取件」，柜机与时间行都在；
///   2. 派送中：按钮换成「联系快递员」「查看物流」，不显示取件码；
///   3. 卡内动作是 `local.*`（不产生消息），点击后交回宿主；
///   4. fixture 数据在卡上标「演示数据」，不冒充真实物流；
///   5. 经 AgentResultCard 分发时不会被降级成按钮列表（cardOwnsChrome）；
///   6. 动态页 `/api/dynamics` 的 parcels 块解析：tracked 与取件通知不重复显示。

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
  bool timeline = true,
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
  extra["timeline"] = timeline;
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
  testWidgets("待取件：大号取件码 + 复制/导航两个按钮，柜机与时间行都在", (WidgetTester tester) async {
    final List<AgentResultAction> tapped = <AgentResultAction>[];
    final AgentResultData data = _card(status: "awaiting_pickup");
    await tester.pumpWidget(_host(ParcelTrackingCard(
      data: data,
      onUserAction: (AgentResultAction a, {required AgentResultData cardData}) => tapped.add(a),
    )));
    await tester.pumpAndSettle();

    expect(find.text("8-2-3010"), findsOneWidget);
    expect(find.text("待取件"), findsOneWidget);
    expect(find.text("丰巢快递柜（西溪谷店）"), findsOneWidget);
    expect(find.text("SF1234567890"), findsOneWidget);
    // 时间轴首个节点
    expect(find.text("快件已投递至丰巢快递柜"), findsOneWidget);
    // 演示数据标记
    expect(find.text("演示数据"), findsOneWidget);

    await tester.tap(find.text("复制取件码"));
    await tester.tap(find.text("导航去取件"));
    await tester.pumpAndSettle();
    expect(tapped.length, 2);
    // 卡内动作必须是 local.*（不产生消息、不依赖服务端）
    expect(tapped[0].payload["cardAction"], "local.copy");
    expect(tapped[0].payload["value"], "8-2-3010");
    expect(tapped[1].payload["cardAction"], "local.navigate");
    expect(tapped[1].payload["lat"], isNotNull);
    expect(tapped[1].payload["lng"], isNotNull);
  });

  testWidgets("派送中：按钮换成联系快递员 / 查看物流，不显示取件码", (WidgetTester tester) async {
    final List<AgentResultAction> tapped = <AgentResultAction>[];
    final AgentResultData data = _card(status: "out_for_delivery", pickupCode: null);
    await tester.pumpWidget(_host(ParcelTrackingCard(
      data: data,
      onUserAction: (AgentResultAction a, {required AgentResultData cardData}) => tapped.add(a),
    )));
    await tester.pumpAndSettle();

    expect(find.text("派送中"), findsOneWidget);
    expect(find.text("8-2-3010"), findsNothing);
    await tester.tap(find.text("联系快递员"));
    await tester.tap(find.text("查看物流"));
    await tester.pumpAndSettle();
    expect(tapped.map((AgentResultAction a) => a.payload["cardAction"]).toList(),
        <String>["local.call", "local.navigate"]);
    expect(tapped[0].payload["phone"], "13800006688");
  });

  testWidgets("AgentResultCard 分发：快递卡自带版式，不会被降级成按钮列表", (WidgetTester tester) async {
    final AgentResultData data = _card(status: "awaiting_pickup");
    await tester.pumpWidget(_host(AgentResultCard(data: data)));
    await tester.pumpAndSettle();
    // 自带版式的标志：大号取件码与承运商色块简写同时在场
    expect(find.text("8-2-3010"), findsOneWidget);
    expect(find.text("顺丰"), findsOneWidget);
  });

  testWidgets("无坐标时「导航去取件」不带 lat/lng（按柜机名搜索）", (WidgetTester tester) async {
    final List<AgentResultAction> tapped = <AgentResultAction>[];
    final Map<String, dynamic> payload = parcelCardPayloadFor(trackingNo: "YT123456789", status: "awaiting_pickup");
    final Map<String, dynamic> extra = payload["extra"] as Map<String, dynamic>;
    final List<dynamic> parcels = extra["parcels"] as List<dynamic>;
    final Map<String, dynamic> first = Map<String, dynamic>.from(parcels.first as Map);
    first["latestLat"] = null;
    first["latestLng"] = null;
    extra["parcels"] = <Map<String, dynamic>>[first];
    await tester.pumpWidget(_host(ParcelTrackingCard(
      data: AgentResultData.fromJson(payload),
      onUserAction: (AgentResultAction a, {required AgentResultData cardData}) => tapped.add(a),
    )));
    await tester.pumpAndSettle();
    await tester.tap(find.text("导航去取件"));
    await tester.pumpAndSettle();
    expect(tapped.single.payload.containsKey("lat"), isFalse);
    expect(tapped.single.payload["label"], contains("丰巢"));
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
}
