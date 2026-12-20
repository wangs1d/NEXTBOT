// 手机端订阅管理页回归（2026-12-18 用户定调）：
// 「添加订阅」先不做——右下角加号按钮、添加订阅弹层（跟助手说一句 / 截图识别 /
// 导入账单）以及空态的「添加订阅」按钮已整体删除，页面只保留已有订阅的查看与管理。
library;

import "dart:convert";

import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:nextbot/mobile_ui/mobile_subscriptions_page.dart";

/// 假 http client：/api/dynamics/subscriptions 返回指定响应。
class _MockSubscriptionsHttp extends http.BaseClient {
  _MockSubscriptionsHttp(this.response);

  final Map<String, dynamic> response;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    return http.StreamedResponse(
      Stream<List<int>>.value(utf8.encode(jsonEncode(response))),
      200,
      headers: const <String, String>{
        "content-type": "application/json; charset=utf-8",
      },
      request: request,
    );
  }
}

Future<void> _pumpSubscriptions(
  WidgetTester tester,
  Map<String, dynamic> response,
) async {
  tester.view.physicalSize = const Size(430, 1200);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  await tester.pumpWidget(MaterialApp(
    home: MobileSubscriptionsPage(client: _MockSubscriptionsHttp(response)),
  ));
  // MobilePageCache 读盘在 FakeAsync 下有 1s 兜底超时，推进足够时间让 mock 回包上屏。
  await tester.pump(const Duration(seconds: 3));
  await tester.pump();
}

void main() {
  testWidgets("空订阅：右下角加号与空态添加订阅按钮均不存在", (WidgetTester tester) async {
    await _pumpSubscriptions(tester, <String, dynamic>{
      "ok": true,
      "subscriptions": <String, dynamic>{
        "count": 0,
        "items": <dynamic>[],
      },
    });

    expect(find.text("我的订阅"), findsOneWidget);
    expect(find.text("还没有发现订阅"), findsOneWidget);
    // 添加订阅入口（右下角 FAB 加号 / 空态按钮 / 弹层标题）全部下线。
    expect(find.byType(FloatingActionButton), findsNothing);
    expect(find.byIcon(Icons.add), findsNothing);
    expect(find.text("添加订阅"), findsNothing);
  });

  testWidgets("有订阅：列表照常展示，仍不出现加号与添加入口", (WidgetTester tester) async {
    await _pumpSubscriptions(tester, <String, dynamic>{
      "ok": true,
      "subscriptions": <String, dynamic>{
        "count": 1,
        "monthlyTotal": 25,
        "items": <Map<String, dynamic>>[
          <String, dynamic>{
            "id": "sub-1",
            "merchant": "爱奇艺",
            "amount": 25,
            "period": "月",
            "periodDays": 30,
            "monthlyCost": 25,
            "source": "auto",
            "nextRenewalDate": "2027-01-03",
            "daysUntilNext": 16,
            "inWindow": <String, bool>{"week": false, "month": true, "year": true},
          },
        ],
      },
    });

    expect(find.text("爱奇艺"), findsOneWidget);
    expect(find.byType(FloatingActionButton), findsNothing);
    expect(find.byIcon(Icons.add), findsNothing);
    expect(find.text("添加订阅"), findsNothing);
  });
}