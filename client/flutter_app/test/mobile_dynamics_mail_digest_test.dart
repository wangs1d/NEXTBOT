// 手机端动态页回归（2026-12-19 重做布局）：
// 顶部两张自动推荐小卡 + 中部全宽大类卡（快递/账单/订阅/价格监控）+ 底部合并「消息要事」。
// 数据注入 mock client，不发真实网络。
library;

import "dart:convert";

import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:nextbot/mobile_ui/mobile_dynamics_page.dart";

/// 假 http client：/api/dynamics 返回指定响应。
class _MockDynamicsHttp extends http.BaseClient {
  _MockDynamicsHttp(this.response);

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

Map<String, dynamic> _richBody() {
  final int now = DateTime.now().millisecondsSinceEpoch;
  return <String, dynamic>{
    "ok": true,
    "bills": <String, dynamic>{
      "count": 2,
      "totalAmount": 127,
      "recent": <Map<String, dynamic>>[
        <String, dynamic>{
          "id": "bill-1",
          "title": "美团 · 餐饮",
          "billType": "餐饮",
          "amount": 68,
          "source": "email",
          "occurredAt": now - 1000,
        },
        <String, dynamic>{
          "id": "bill-2",
          "title": "中国移动 · 话费",
          "billType": "话费",
          "amount": 59,
          "source": "sms",
          "occurredAt": now - 2000,
        },
      ],
    },
    "monthly": <String, dynamic>{
      "month": "2026-11",
      "monthLabel": "11月",
      "complete": false,
      "totals": <String, dynamic>{
        "totalAmount": 127,
        "count": 2,
        "amountCount": 2,
        "missingAmount": 0,
      },
      "previous": <String, dynamic>{"month": "2026-10"},
      "mom": <String, dynamic>{
        "direction": "up",
        "deltaAmount": 27,
        "ratio": 0.27,
      },
      "topCategories": <Map<String, dynamic>>[
        <String, dynamic>{"type": "餐饮", "amount": 68, "ratio": 0.54},
        <String, dynamic>{"type": "话费", "amount": 59, "ratio": 0.46},
      ],
      "largest": <String, dynamic>{"title": "美团 · 餐饮", "amount": 68},
      "subscriptions": <String, dynamic>{},
      "coverageHint": "",
    },
    "parcels": <String, dynamic>{
      "awaitingPickup": 1,
      "recent": <Map<String, dynamic>>[
        <String, dynamic>{
          "id": "parcel-1",
          "title": "顺丰速运 · 已到驿站",
          "carrier": "顺丰速运",
          "pickupCode": "SF001",
          "trackingNo": "SF123",
          "occurredAt": now - 3000,
        },
        <String, dynamic>{
          "id": "parcel-2",
          "title": "包裹历史",
          "carrier": "京东物流",
          "trackingNo": "JD123",
          "occurredAt": now - 86400000,
        },
      ],
      "tracked": <dynamic>[],
    },
    "subscriptions": <String, dynamic>{
      "items": <Map<String, dynamic>>[
        <String, dynamic>{
          "id": "sub-1",
          "merchant": "爱奇艺",
          "amount": 25,
          "period": "月",
          "nextRenewalAt": now + 10 * 86400000,
          "monthlyCost": 25,
        },
      ],
    },
    "priceWatches": <String, dynamic>{
      "count": 1,
      "items": <Map<String, dynamic>>[
        <String, dynamic>{
          "id": "w-1",
          "query": "降噪耳机",
          "platform": "京东",
          "targetPrice": 800,
          "lastPriceCny": 899,
        },
      ],
    },
    "mail": <String, dynamic>{
      "recent": <Map<String, dynamic>>[
        <String, dynamic>{
          "title": "航司里程到账提醒",
          "text": "里程已到账",
          "at": now - 4000,
          "salience": "high",
        },
        <String, dynamic>{
          "title": "邮件二",
          "text": "第二封",
          "at": now - 10 * 3600000,
        },
        <String, dynamic>{
          "title": "邮件三",
          "text": "第三封",
          "at": now - 12 * 3600000,
        },
        <String, dynamic>{
          "title": "邮件四",
          "text": "第四封",
          "at": now - 30 * 3600000,
        },
      ],
    },
    "sms": <String, dynamic>{
      "recent": <Map<String, dynamic>>[
        <String, dynamic>{
          "title": "航班值机提醒",
          "text": "您的航班可在线值机",
          "at": now - 5000,
        },
        <String, dynamic>{
          "title": "短信二",
          "text": "第二条",
          "at": now - 11 * 3600000,
        },
        <String, dynamic>{
          "title": "短信三",
          "text": "第三条",
          "at": now - 13 * 3600000,
        },
        <String, dynamic>{
          "title": "短信四",
          "text": "第四条",
          "at": now - 15 * 3600000,
        },
      ],
    },
  };
}

Map<String, dynamic> _emptyBody() => <String, dynamic>{
      "ok": true,
      "bills": <String, dynamic>{
        "count": 0,
        "totalAmount": 0,
        "recent": <dynamic>[],
      },
      "parcels": <String, dynamic>{
        "awaitingPickup": 0,
        "recent": <dynamic>[],
        "tracked": <dynamic>[],
      },
      "subscriptions": <String, dynamic>{"items": <dynamic>[]},
      "mail": <String, dynamic>{"recent": <dynamic>[]},
      "sms": <String, dynamic>{"recent": <dynamic>[]},
    };

Future<void> _pumpDynamics(
  WidgetTester tester,
  Map<String, dynamic> body,
) async {
  tester.view.physicalSize = const Size(430, 1400);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  await tester.pumpWidget(MaterialApp(
    home: MobileDynamicsPage(client: _MockDynamicsHttp(body)),
  ));
  // MobilePageCache 读盘在 FakeAsync 下有 1s 兜底超时，推进足够时间让 mock 回包上屏。
  await tester.pump(const Duration(seconds: 3));
}

void main() {
  testWidgets("顶部只从待取件/订阅扣款里自动选，邮件/短信不占顶部推荐位", (WidgetTester tester) async {
    await _pumpDynamics(tester, _richBody());
    expect(find.text("待取件"), findsOneWidget);
    expect(find.text("顺丰速运 · 取件码 SF001"), findsWidgets);
    expect(find.text("暂无其他动态"), findsOneWidget);
    // 邮件 / 短信只在底部合并卡里各出现一次，不再占顶部卡。
    expect(find.textContaining("航司里程到账提醒"), findsOneWidget);
    expect(find.textContaining("航班值机提醒"), findsOneWidget);
    expect(find.text("暂无优先事项"), findsNothing);
    expect(find.text("拖到这里，移出置顶"), findsNothing);
    expect(find.text("暂无账单"), findsNothing);
  });

  testWidgets("中部四张全宽大类卡：快递/账单/订阅/价格监控", (WidgetTester tester) async {
    await _pumpDynamics(tester, _richBody());
    expect(find.text("快递 / 物流"), findsOneWidget);
    expect(find.text("1 件待取"), findsOneWidget);
    expect(find.text("账单"), findsOneWidget);
    expect(find.text("本月已花 ¥127"), findsOneWidget);
    expect(find.text("订阅"), findsOneWidget);
    expect(find.text("1 项续费中"), findsOneWidget);
    expect(find.textContaining("爱奇艺"), findsOneWidget);
    expect(find.text("价格监控"), findsOneWidget);
    expect(find.text("「降噪耳机」当前 ¥899"), findsOneWidget);
    expect(find.text("目标 ¥800 · 1 个在盯"), findsOneWidget);
  });

  testWidgets("底部消息要事合并成一张卡：邮件+短信按时间混排最新 3 条", (WidgetTester tester) async {
    await _pumpDynamics(tester, _richBody());
    expect(find.text("消息要事"), findsOneWidget);
    // 一条合并卡：卡头写两类各自数量，不再按来源拆成两张。
    expect(find.text("邮件 4 封 · 短信 4 条"), findsOneWidget);
    expect(find.text("邮件 · 4 封要事"), findsNothing);
    expect(find.text("短信 · 4 条要事"), findsNothing);
    // 合并后按时间新→旧平铺最新 3 条：
    // 邮件(-4s) → 短信(-5s) → 邮件二(-10h)；第 4 条短信二(-11h) 不显示。
    expect(find.textContaining("航司里程到账提醒"), findsOneWidget);
    expect(find.textContaining("航班值机提醒"), findsOneWidget);
    expect(find.textContaining("邮件二"), findsOneWidget);
    expect(find.textContaining("短信二"), findsNothing);
    expect(find.textContaining("短信三"), findsNothing);
    expect(find.textContaining("邮件三"), findsNothing);
  });

  testWidgets("点合并卡进统一消息流（默认全部），可切到单一来源再切回全部", (WidgetTester tester) async {
    await _pumpDynamics(tester, _richBody());
    await tester.tap(find.text("邮件 4 封 · 短信 4 条"));
    await tester.pumpAndSettle();
    expect(find.text("全部"), findsOneWidget);
    // 默认「全部」：邮件、短信都在同一条流里。
    expect(find.text("航司里程到账提醒"), findsOneWidget);
    expect(find.text("航班值机提醒"), findsOneWidget);
    // 切到「短信」来源：只剩短信。
    await tester.tap(find.text("短信").first);
    await tester.pumpAndSettle();
    expect(find.text("航班值机提醒"), findsOneWidget);
    expect(find.text("航司里程到账提醒"), findsNothing);
    // 切回「全部」：两边都回来。
    await tester.tap(find.text("全部"));
    await tester.pumpAndSettle();
    expect(find.text("航司里程到账提醒"), findsOneWidget);
    expect(find.text("航班值机提醒"), findsOneWidget);
  });

  testWidgets("聊天查过的单号（已签收，未进台账）也在快递/物流大类卡体现，点开进物流页", (WidgetTester tester) async {
    final int now = DateTime.now().millisecondsSinceEpoch;
    final Map<String, dynamic> body = _emptyBody();
    (body["parcels"] as Map<String, dynamic>)["tracked"] = <Map<String, dynamic>>[
      <String, dynamic>{
        "trackingNo": "JDVD11464010330",
        "displayNo": "JDVD11464010330",
        "carrierCode": "jd",
        "carrierName": "京东物流",
        "status": "delivered",
        "statusLabel": "已签收",
        "statusChangedAt": DateTime.fromMillisecondsSinceEpoch(now - 3600000).toIso8601String(),
        "pickedUp": false,
        "latestText": "您的快件已签收",
        "latestAt": DateTime.fromMillisecondsSinceEpoch(now - 3600000).toIso8601String(),
        "timeline": <Map<String, dynamic>>[
          <String, dynamic>{
            "at": DateTime.fromMillisecondsSinceEpoch(now - 3600000).toIso8601String(),
            "text": "您的快件已签收",
          },
        ],
        "badge": <String, dynamic>{"short": "京东", "color": "#E1251B"},
      },
    ];
    await _pumpDynamics(tester, body);

    // 大类卡不再显示「暂无快递动态」，而是按追踪器里的终态给出摘要
    expect(find.text("暂无快递动态"), findsNothing);
    expect(find.text("1 件已签收"), findsOneWidget);
    expect(find.text("京东物流 · 已签收 · 点开看物流详情"), findsOneWidget);

    // 点进去就是「快递/物流」全页，能直接看到这张已签收运单卡
    await tester.tap(find.text("1 件已签收"));
    await tester.pumpAndSettle();
    expect(find.text("京东物流"), findsWidgets);
    expect(find.text("查看物流"), findsWidgets);
  });

  testWidgets("空数据：顶部提示 + 各卡空态，不出现价格监控", (WidgetTester tester) async {
    await _pumpDynamics(tester, _emptyBody());
    expect(find.text("暂时没有新动态 · 有变化会出现在这里"), findsOneWidget);
    expect(find.text("暂无快递动态"), findsOneWidget);
    expect(find.text("暂无账单"), findsOneWidget);
    expect(find.text("暂无订阅"), findsOneWidget);
    expect(find.text("价格监控"), findsNothing);
    expect(find.text("消息要事"), findsOneWidget);
    expect(find.text("暂无消息要事"), findsOneWidget);
  });
}