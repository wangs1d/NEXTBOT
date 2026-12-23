// 购物卡 V5 生产接入层路由 + 卡内动作回归测试：
// 验证 buildShoppingCard 把 extra.shopping 各 stage 分发到 V5 组件，
// 并验证关键点击会发出正确的 cardAction / 回传载荷。
import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/utils/agent_result_parser.dart";
import "package:nextbot/features/chat/shopping/shopping_shipment_card.dart";
import "package:nextbot/mobile_ui/mobile_theme.dart";

AgentResultData _card(Map<String, dynamic> shopping, {String cardType = "shopping_candidates"}) =>
    AgentResultData(
      cardId: "c1",
      cardType: cardType,
      extra: <String, dynamic>{"shopping": shopping},
    );

Widget _host(Widget child) => MaterialApp(
      theme: MobileTheme.dark,
      home: Scaffold(body: SingleChildScrollView(child: child)),
    );

void main() {
  testWidgets("candidates → 点第一张卡发 shopping.spec.load（带商品上下文与报价）", (WidgetTester tester) async {
    final List<AgentResultAction> sent = <AgentResultAction>[];
    final AgentResultData data = _card(<String, dynamic>{
      "stage": "candidates",
      "bestIndex": 0,
      "bestLabel": "最合适",
      "items": <Map<String, dynamic>>[
        <String, dynamic>{
          "title": "小米充电宝 10000mAh",
          "price": 69,
          "platform": "suning",
          "platformLabel": "苏宁易购",
          "shop": "小米苏宁自营旗舰店",
          "url": "https://product.suning.com/1.html",
          "fetchedAt": 1797948646289,
          "orderable": true,
          "offers": <Map<String, dynamic>>[
            <String, dynamic>{
              "platform": "suning",
              "platformLabel": "苏宁易购",
              "shop": "小米苏宁自营旗舰店",
              "price": 69,
              "url": "https://product.suning.com/1.html",
              "orderable": true,
            },
          ],
        },
      ],
      "missingPlatforms": <Map<String, dynamic>>[
        <String, dynamic>{"platform": "pdd", "platformLabel": "拼多多", "reason": "login_required"},
      ],
      "footer": "实时抓取 22:10 · 以下单结算页为准",
    });
    await tester.pumpWidget(_host(Builder(builder: (BuildContext c) {
      return buildShoppingCard(
        context: c,
        data: data,
        cs: Theme.of(c).colorScheme,
        onUserAction: (AgentResultAction a, {required AgentResultData cardData}) => sent.add(a),
      )!;
    })));
    await tester.pump(const Duration(milliseconds: 400));
    expect(find.textContaining("小米充电宝"), findsWidgets);
    await tester.tap(find.textContaining("小米充电宝").first);
    await tester.pump();
    expect(sent, hasLength(1));
    expect(sent.first.payload["cardAction"], "shopping.spec.load");
    expect(sent.first.payload["platform"], "suning");
    expect(sent.first.payload["item"], "https://product.suning.com/1.html");
    expect((sent.first.payload["offers"] as List).length, 1);
  });

  testWidgets("confirm → 点确认发 shopping.place.confirm 并回传 token/图/标题", (WidgetTester tester) async {
    final List<AgentResultAction> sent = <AgentResultAction>[];
    bool dismissed = false;
    Widget buildBody() {
      return Builder(builder: (BuildContext c) {
        final AgentResultData data = _card(<String, dynamic>{
          "stage": "confirm",
          "title": "待你确认",
          "rows": <Map<String, dynamic>>[
            <String, dynamic>{"k": "商品", "v": "小米自带线充电宝 10000mAh 33W"},
            <String, dynamic>{"k": "数量", "v": "1 件"},
            <String, dynamic>{"k": "单价", "v": "¥99"},
            <String, dynamic>{"k": "渠道", "v": "苏宁易购"},
          ],
          "total": "¥99",
          "buttons": <Map<String, dynamic>>[
            <String, dynamic>{"label": "确认下单", "variant": "primary", "cardAction": "shopping.place.confirm"},
            <String, dynamic>{"label": "先不下", "variant": "secondary", "cardAction": "local.dismiss"},
          ],
          "actions": <String, dynamic>{
            "platform": "suning",
            "item": "https://product.suning.com/1.html",
            "confirmationToken": "tok-1",
            "title": "小米自带线充电宝 10000mAh 33W",
            "image": "https://img.suning.com/p3.webp",
            "quantity": 1,
          },
        }, cardType: "shopping_confirm");
        return buildShoppingCard(
          context: c,
          data: data,
          cs: Theme.of(c).colorScheme,
          onUserAction: (AgentResultAction a, {required AgentResultData cardData}) {
            sent.add(a);
            if (a.payload["cardAction"] == "local.dismiss") dismissed = true;
          },
        )!;
      });
    }

    await tester.pumpWidget(MaterialApp(
      theme: MobileTheme.dark,
      home: Scaffold(body: SingleChildScrollView(child: buildBody())),
    ));
    await tester.pump(const Duration(milliseconds: 300));
    expect(find.textContaining("确认下单"), findsWidgets);
    await tester.tap(find.textContaining("确认下单 ¥99").first);
    await tester.pump();
    expect(sent, hasLength(1));
    expect(sent.first.payload["cardAction"], "shopping.place.confirm");
    expect(sent.first.payload["confirmationToken"], "tok-1");
    expect(sent.first.payload["image"], "https://img.suning.com/p3.webp");
    // 取消是纯本地收尾，不发动作
    await tester.tap(find.textContaining("先不下").first);
    await tester.pump();
    expect(dismissed, isFalse);
    expect(find.textContaining("已取消，未下单"), findsOneWidget);
  });

  testWidgets("buying / order 阶段直接渲染", (WidgetTester tester) async {
    await tester.pumpWidget(_host(Builder(builder: (BuildContext c) {
      return buildShoppingCard(
        context: c,
        data: _card(<String, dynamic>{
          "stage": "order",
          "storeName": "苏宁易购",
          "storeInitial": "苏",
          "storeDomain": "suning.com",
          "title": "小米自带线充电宝 10000mAh 33W",
          "lines": <Map<String, dynamic>>[
            <String, dynamic>{"label": "1 件", "value": "¥99"},
          ],
          "total": "¥99",
          "orderNo": "12345678",
          "note": "订单已提交、待支付",
        }, cardType: "shopping_order"),
        cs: Theme.of(c).colorScheme,
        onUserAction: null,
      )!;
    })));
    await tester.pump(const Duration(milliseconds: 300));
    expect(find.text("苏宁易购"), findsOneWidget);
    expect(find.text("¥99"), findsWidgets);
    expect(find.textContaining("订单号 12345678"), findsOneWidget);
  });
}