import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/utils/agent_result_parser.dart";
import "package:nextbot/features/chat/agent_result_card.dart";

/// 交通卡（cardType=travel_flight）渲染：航班号/航线/时刻/舱位/票价/预订入口。
/// 载荷由服务端 tool-card-registry 确定性构建进 extra.flights。

Map<String, dynamic> _flight({
  required String code,
  String from = "北京首都T3",
  String to = "三亚凤凰T1",
  String departTime = "2026-12-20 23:10:00",
  String arriveTime = "2026-12-21 03:05:00",
  String seat = "经济舱",
  num? amountCny = 1280,
  String bookingUrl = "https://fliggy.example.com/flight/1",
}) {
  return <String, dynamic>{
    "optionId": code,
    "code": code,
    "from": from,
    "to": to,
    "departTime": departTime,
    "arriveTime": arriveTime,
    "seat": seat,
    "amountCny": amountCny,
    "bookingUrl": bookingUrl,
    "priceSource": "fliggy_live",
    "note": "",
  };
}

AgentResultData _cardData({List<Map<String, dynamic>>? flights}) {
  return AgentResultData(
    cardType: "travel_flight",
    title: "✈️ 实时航班",
    items: const <AgentResultItem>[],
    footer: "来源：飞猪 FlyAI · 价格以下单页实价为准 · 点航班可去飞猪预订",
    extra: <String, dynamic>{
      "flights": flights ??
          <Map<String, dynamic>>[
            _flight(code: "CA1234"),
            _flight(
              code: "HU7890",
              from: "北京大兴",
              departTime: "2026-12-20 08:40:00",
              arriveTime: "2026-12-20 13:20:00",
              seat: "公务舱",
              amountCny: null,
              bookingUrl: "",
            ),
          ],
    },
  );
}

Future<void> _pump(WidgetTester tester, AgentResultData data) async {
  tester.view.physicalSize = const Size(1170, 2532);
  tester.view.devicePixelRatio = 3;
  addTearDown(tester.view.reset);
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(
        body: SingleChildScrollView(child: AgentResultCard(data: data)),
      ),
    ),
  );
  for (int i = 0; i < 4; i++) {
    await tester.pump(const Duration(milliseconds: 20));
  }
}

void main() {
  testWidgets("交通卡渲染航班：号/航线/时刻/舱位/票价/预订入口", (WidgetTester tester) async {
    await _pump(tester, _cardData());

    expect(find.text("实时航班"), findsOneWidget);
    expect(find.text("CA1234"), findsOneWidget);
    expect(find.text("北京首都T3 → 三亚凤凰T1"), findsOneWidget);
    expect(find.text("12-20 23:10 – 12-21 03:05"), findsOneWidget);
    expect(find.text("经济舱"), findsOneWidget);
    expect(find.text("¥1280"), findsOneWidget);
    expect(find.text("预订 ›"), findsOneWidget);

    expect(find.text("HU7890"), findsOneWidget);
    expect(find.text("公务舱"), findsOneWidget);
    // 缺价格如实标注，不编数字；无预订链接就不出预订入口
    expect(find.text("以平台为准"), findsOneWidget);
    expect(find.text("预订 ›"), findsOneWidget);

    expect(find.textContaining("飞猪 FlyAI"), findsOneWidget);
  });

  testWidgets("旧载荷无 extra.flights 时回退 items 文本行", (WidgetTester tester) async {
    await _pump(
      tester,
      const AgentResultData(
        cardType: "travel_flight",
        title: "✈️ 实时航班",
        items: <AgentResultItem>[
          AgentResultItem(type: "num", text: "12-20 23:10 · CA1234 · 经济舱 · ¥1280"),
        ],
      ),
    );

    expect(find.text("12-20 23:10 · CA1234 · 经济舱 · ¥1280"), findsOneWidget);
  });
}
