// 手机端「快递/物流」页回归（2026-12-31）：
//   1. 顶部不再出现「演示数据」「快递100 查询」这类内部提示；
//   2. 右上角「添加单号」录入 → POST /api/dynamics/parcels/track（与 Agent parcel.track 同落点）；
//   3. 需要手机号后四位时留在弹层提示补填。
// 数据注入 mock client，不发真实网络。
library;

import "dart:convert";

import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:nextbot/mobile_ui/mobile_logistics_data.dart";
import "package:nextbot/mobile_ui/mobile_logistics_page.dart";
import "package:nextbot/mobile_ui/mobile_theme.dart";

class _MockLogisticsHttp extends http.BaseClient {
  _MockLogisticsHttp({this.trackResponse, this.dynamicsResponse});

  /// `/parcels/track` 的响应（缺省成功）
  final Map<String, dynamic>? trackResponse;

  /// `GET /api/dynamics` 的响应（缺省空列表）
  final Map<String, dynamic>? dynamicsResponse;
  final List<Map<String, dynamic>> trackBodies = <Map<String, dynamic>>[];

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    Map<String, dynamic> body;
    if (request.method == "POST" && request.url.path == "/api/dynamics/parcels/track") {
      final http.Request req = request as http.Request;
      trackBodies.add(Map<String, dynamic>.from(jsonDecode(req.body) as Map));
      body = trackResponse ??
          <String, dynamic>{
            "ok": true,
            "created": true,
            "provider": "fixture",
            "parcel": <String, dynamic>{
              "trackingNo": "SF1234567890123",
              "displayNo": "SF1234567890123",
              "carrierName": "顺丰速运",
              "carrierCode": "shunfeng",
              "status": "in_transit",
              "statusLabel": "运输中",
            },
          };
    } else if (dynamicsResponse != null) {
      body = dynamicsResponse!;
    } else {
      body = <String, dynamic>{
        "ok": true,
        "parcels": <String, dynamic>{
          "tracked": <dynamic>[],
          "recent": <dynamic>[],
          "tracking": <String, dynamic>{"enabled": true, "provider": "fixture"},
        },
      };
    }
    return http.StreamedResponse(
      Stream<List<int>>.value(utf8.encode(jsonEncode(body))),
      200,
      headers: const <String, String>{"content-type": "application/json; charset=utf-8"},
      request: request,
    );
  }
}

void main() {
  testWidgets("顶部不显示演示数据/快递100 文案，且右上角有「添加单号」入口", (WidgetTester tester) async {
    final _MockLogisticsHttp client = _MockLogisticsHttp();
    await tester.pumpWidget(MaterialApp(
      theme: MobileTheme.light,
      home: MobileLogisticsPage(
        client: client,
        initial: const LogisticsData(trackingEnabled: false, provider: "fixture"),
      ),
    ));
    await tester.pumpAndSettle();

    expect(find.textContaining("演示数据"), findsNothing);
    expect(find.textContaining("快递100"), findsNothing);
    expect(find.textContaining("快递查询还没配置"), findsNothing);
    expect(find.text("添加单号"), findsOneWidget);
  });

  testWidgets("录入单号 → POST /api/dynamics/parcels/track 并进入追踪列表", (WidgetTester tester) async {
    final _MockLogisticsHttp client = _MockLogisticsHttp();
    await tester.pumpWidget(MaterialApp(
      theme: MobileTheme.light,
      home: MobileLogisticsPage(
        client: client,
        initial: const LogisticsData(trackingEnabled: true, provider: "kuaidi100"),
      ),
    ));
    await tester.pumpAndSettle();

    await tester.tap(find.text("添加单号"));
    await tester.pumpAndSettle();
    expect(find.text("添加快递单号"), findsOneWidget);

    await tester.enterText(find.byType(TextField).at(0), "SF1234567890123");
    await tester.tap(find.text("查询并追踪"));
    await tester.pumpAndSettle();

    expect(client.trackBodies.length, 1);
    expect(client.trackBodies.single["trackingNo"], "SF1234567890123");
    expect(find.text("已添加，开始帮你盯着这个快递"), findsOneWidget);
    // 弹层关闭
    expect(find.text("添加快递单号"), findsNothing);
  });

  testWidgets("运单卡：列表只给精简卡（无时间轴、无已取件按钮），点卡进详情页才看完整时间轴", (WidgetTester tester) async {
    final _MockLogisticsHttp client = _MockLogisticsHttp(
      dynamicsResponse: <String, dynamic>{
        "ok": true,
        "parcels": <String, dynamic>{
          "tracking": <String, dynamic>{"enabled": true, "provider": "kuaidi100"},
          "recent": <dynamic>[],
          "tracked": <Map<String, dynamic>>[
            <String, dynamic>{
              "trackingNo": "JDVD11464010330",
              "displayNo": "JDVD11464010330",
              "carrierName": "京东物流",
              "status": "delivered",
              "statusLabel": "已签收",
              "latestText": "包裹已签收，感谢使用京东物流",
              "latestAt": "2026-12-31T10:00:00.000Z",
              "badge": <String, dynamic>{"short": "京东", "color": "#E1251B"},
              "timeline": <Map<String, dynamic>>[
                <String, dynamic>{"at": "2026-12-31T10:00:00.000Z", "text": "已签收，签收人：本人"},
                <String, dynamic>{"at": "2026-12-31T08:00:00.000Z", "text": "快件正在派送中"},
              ],
            },
          ],
        },
      },
    );
    await tester.pumpWidget(MaterialApp(
      theme: MobileTheme.light,
      home: MobileLogisticsPage(
        client: client,
        initial: const LogisticsData(trackingEnabled: true, provider: "kuaidi100"),
      ),
    ));
    await tester.pumpAndSettle();
    // fetchLogisticsData 唤醒后会等 1.2s 再拉第二次，把这段时间推过去让结果落屏
    await tester.pump(const Duration(milliseconds: 1400));
    await tester.pumpAndSettle();

    // 列表页：只有一张精简卡（承运商 + 状态 + 最新动态），不直接铺完整时间轴，也没有手动「已取件」按钮
    expect(find.text("京东物流"), findsOneWidget);
    expect(find.text("已签收"), findsOneWidget);
    expect(find.text("包裹已签收，感谢使用京东物流"), findsOneWidget);
    expect(find.text("已签收，签收人：本人"), findsNothing);
    expect(find.text("快件正在派送中"), findsNothing);
    expect(find.text("已取件"), findsNothing);
    expect(find.text("快递详情"), findsNothing);

    // 点卡片才进详情页：完整时间轴在这里
    await tester.tap(find.text("京东物流"));
    await tester.pumpAndSettle();
    expect(find.text("快递详情"), findsOneWidget);
    expect(find.text("已签收，签收人：本人"), findsOneWidget);
    expect(find.text("快件正在派送中"), findsOneWidget);
  });

  testWidgets("need_phone → 弹层留在原地提示补手机号后四位", (WidgetTester tester) async {
    final _MockLogisticsHttp client = _MockLogisticsHttp(
      trackResponse: <String, dynamic>{
        "ok": false,
        "error": "need_phone",
        "needsPhoneTail": true,
        "message": "需要手机号后四位",
      },
    );
    await tester.pumpWidget(MaterialApp(
      theme: MobileTheme.light,
      home: MobileLogisticsPage(
        client: client,
        initial: const LogisticsData(trackingEnabled: true, provider: "kuaidi100"),
      ),
    ));
    await tester.pumpAndSettle();

    await tester.tap(find.text("添加单号"));
    await tester.pumpAndSettle();
    await tester.enterText(find.byType(TextField).at(0), "SF1234567890123");
    await tester.tap(find.text("查询并追踪"));
    await tester.pumpAndSettle();

    expect(find.text("添加快递单号"), findsOneWidget);
    expect(find.textContaining("需要手机号后四位"), findsWidgets);
    expect(find.text("查询并追踪"), findsOneWidget);
  });
}
