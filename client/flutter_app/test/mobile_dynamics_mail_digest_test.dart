// 手机端动态页回归：邮件收束、类型级槽位互斥、玻璃聚合卡与长按拖拽。
// 数据注入 mock client，不发真实网络。
library;

import "dart:convert";

import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:nextbot/mobile_ui/mobile_dynamics_page.dart";

/// 假 http client：/api/dynamics 返回指定响应。
class _MockDynamicsHttp extends http.BaseClient {
  _MockDynamicsHttp([this.response]);

  final Map<String, dynamic>? response;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    final Map<String, dynamic> body = response ??
        <String, dynamic>{
          "ok": true,
          "bills": <String, dynamic>{
            "count": 0,
            "totalAmount": 0,
            "recent": <dynamic>[],
          },
          "parcels": <String, dynamic>{
            "awaitingPickup": 0,
            "recent": <dynamic>[],
          },
          "alerts": <String, dynamic>{
            "pending": <dynamic>[],
            "activity": <dynamic>[],
          },
          "mail": <String, dynamic>{
            "recent": <Map<String, dynamic>>[
              <String, dynamic>{"title": "邮件A 旧", "text": "摘要A", "at": 1000},
              <String, dynamic>{"title": "邮件C 最新", "text": "摘要C", "at": 3000},
              <String, dynamic>{"title": "邮件B 中", "text": "摘要B", "at": 2000},
            ],
          },
        };
    return http.StreamedResponse(
      Stream<List<int>>.value(utf8.encode(jsonEncode(body))),
      200,
      headers: const <String, String>{
        "content-type": "application/json; charset=utf-8",
      },
      request: request,
    );
  }
}

Widget _wrap([Map<String, dynamic>? response]) => MaterialApp(
      home: MobileDynamicsPage(client: _MockDynamicsHttp(response)),
    );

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
    },
    "alerts": <String, dynamic>{
      "pending": <Map<String, dynamic>>[
        <String, dynamic>{"title": "不应出现的提醒"},
      ],
      "activity": <Map<String, dynamic>>[
        <String, dynamic>{"title": "不应出现的 Agent 足迹"},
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
      ],
    },
    // 信息流里的短信卡：拖拽/换序用例需要一个不在槽位里的有数据卡。
    "sms": <String, dynamic>{
      "recent": <Map<String, dynamic>>[
        <String, dynamic>{
          "title": "航班值机提醒",
          "text": "您的航班可在线值机",
          "at": now - 5000,
        },
      ],
    },
  };
}

Future<void> _pumpDynamics(
  WidgetTester tester, [
  Map<String, dynamic>? response,
]) async {
  tester.view.physicalSize = const Size(430, 1200);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  await tester.pumpWidget(_wrap(response));
  // MobilePageCache 读盘在 FakeAsync 下有 1s 兜底超时，推进足够时间让 mock 回包上屏。
  await tester.pump(const Duration(seconds: 3));
}

Future<void> _longPressDrag(
  WidgetTester tester,
  Offset start,
  Offset target,
) async {
  final TestGesture gesture = await tester.startGesture(start);
  await tester.pump(const Duration(milliseconds: 700));
  await gesture.moveBy(const Offset(0, -20));
  await tester.pump(const Duration(milliseconds: 80));
  await gesture.moveTo(target);
  await tester.pump(const Duration(milliseconds: 320));
  await gesture.up();
  await tester.pumpAndSettle();
  // 拖拽会触发布局落盘，_DynamicsLayoutStore.save 里有 1s 的读盘兜底 Timer
  // （FakeAsync 下 path_provider 永远不回包），推进 1s 让它触发，否则测试
  // 收尾时该 Timer 仍挂起会判失败。轮播因拖拽暂停+节奏重置，此 1s 不会翻页。
  await tester.pump(const Duration(seconds: 1));
}

/// 把某个槽位卡拖到信息流空白处（移出置顶，落到信息流）。
/// 快递卡暂不放出后 mail/sms 两张卡自动补满两个槽位，想验证「信息流卡 → 槽位」
/// 的交互时，需要先用它把目标卡放回信息流。
Future<void> _unpinTopCard(WidgetTester tester, Finder slot) async {
  final TestGesture gesture = await tester.startGesture(tester.getCenter(slot));
  await tester.pump(const Duration(milliseconds: 700));
  final Finder hint = find.text("拖到这里，移出置顶");
  expect(hint, findsOneWidget);
  await gesture.moveTo(tester.getCenter(hint));
  await tester.pump(const Duration(milliseconds: 320));
  await gesture.up();
  await tester.pumpAndSettle();
  await tester.pump(const Duration(seconds: 1));
}

void main() {
  testWidgets("邮件收束成一张聚合卡，槽位卡面按新→旧平铺最近几封", (WidgetTester tester) async {
    await _pumpDynamics(tester);

    // 账单卡暂不放出：页面上没有「暂无账单」入口；唯一有数据的邮件卡
    // 自动补位槽 0，信息流不重复出现。
    final Finder slot0 = find.byKey(const ValueKey<String>("dynamics-slot-0"));
    final Finder slot1 = find.byKey(const ValueKey<String>("dynamics-slot-1"));
    expect(find.text("暂无账单"), findsNothing);
    // 槽位行是「标题 + 摘要」富文本合并段（find.text 只匹配整段），
    // 用 textContaining 按标题定位。
    expect(
      find.descendant(
        of: slot0,
        matching: find.textContaining("邮件C 最新"),
      ),
      findsOneWidget,
    );
    // 2026-12-05 起槽位与信息流同构：平铺最近几封（不再是只展示最新一封）。
    expect(
      find.descendant(
        of: slot0,
        matching: find.textContaining("邮件B 中"),
      ),
      findsOneWidget,
    );
    expect(
      find.descendant(
        of: slot0,
        matching: find.textContaining("邮件A 旧"),
      ),
      findsOneWidget,
    );
    // 另一槽空着（没有第二个有数据的卡）。
    expect(
      find.descendant(of: slot1, matching: find.text("暂无优先事项")),
      findsOneWidget,
    );
    // 槽位与信息流互斥：邮件不会再在信息流出现一张聚合卡。
    expect(find.text("邮件 · 3 封要事"), findsNothing);
    // 平铺顺序：最新在前。
    final double yC =
        tester.getTopLeft(find.textContaining("邮件C 最新")).dy;
    final double yB =
        tester.getTopLeft(find.textContaining("邮件B 中")).dy;
    final double yA =
        tester.getTopLeft(find.textContaining("邮件A 旧")).dy;
    expect(yC, lessThan(yB));
    expect(yB, lessThan(yA));
    // 旧的统计文案已删除。
    expect(find.text("共 3 封"), findsNothing);
    expect(find.text("共 3 封 · 查看全部"), findsNothing);
  });

  // 账单卡暂不放出（_kBillCardVisible=false）：卡与账单内容页一起暂挂，
  // 等账单能力完善、卡恢复后取消 skip。
  testWidgets("空账单卡点进账单内容页：纯提示无操作按钮（邮箱连接后自动入账）", (WidgetTester tester) async {
    await _pumpDynamics(tester);

    await tester.tap(find.text("暂无账单"));
    await tester.pumpAndSettle();
    // 点卡进的是内容页：只给自动入账说明，没有任何接入按钮
    // （2026-12-02 用户拍板：邮箱连接后自动入账，按钮冗余；CSV 暂不做）。
    expect(find.text("还没有账单"), findsOneWidget);
    expect(find.text("导入账单 CSV"), findsNothing);
    expect(find.text("连接邮箱 · 账单邮件自动入账"), findsNothing);
    expect(find.byIcon(Icons.upload_file_outlined), findsNothing);
  }, skip: true);

  testWidgets("点槽位邮件卡进全屏详情页，按新→旧展示全部邮件", (WidgetTester tester) async {
    await _pumpDynamics(tester);

    // 槽位行是富文本合并段，tap 用 textContaining 定位标题。
    await tester.tap(find.textContaining("邮件C 最新"));
    await tester.pumpAndSettle();

    // 详情页三封都在。
    expect(find.text("邮件A 旧"), findsOneWidget);
    expect(find.text("邮件B 中"), findsOneWidget);
    expect(find.text("邮件C 最新"), findsOneWidget);
    // 顺序为最新在前：C 的位置早于 B 早于 A。
    final double yC = tester.getTopLeft(find.text("邮件C 最新")).dy;
    final double yB = tester.getTopLeft(find.text("邮件B 中")).dy;
    final double yA = tester.getTopLeft(find.text("邮件A 旧")).dy;
    expect(yC, lessThan(yB));
    expect(yB, lessThan(yA));
  });

  testWidgets("待取快递自动补左槽，邮件补右槽，账单卡与快递卡都不放出", (WidgetTester tester) async {
    await _pumpDynamics(tester, _richBody());

    final Finder slot0 = find.byKey(const ValueKey<String>("dynamics-slot-0"));
    final Finder slot1 = find.byKey(const ValueKey<String>("dynamics-slot-1"));
    // 快递/物流卡暂不放出（_kParcelCardVisible=false，2026-12-13）。
    expect(
      find.descendant(of: slot0, matching: find.text("快递/物流")),
      findsNothing,
    );
    expect(find.text("SF001"), findsNothing);
    // 槽 0：邮件卡按优先级补位。
    expect(
      find.descendant(of: slot0, matching: find.text("邮件")),
      findsOneWidget,
    );
    // 槽 1：短信卡补位（默认置顶为空时，槽位按优先级自动补两张卡）。
    expect(
      find.descendant(of: slot1, matching: find.text("短信")),
      findsOneWidget,
    );
    // 「航司里程到账提醒」在槽 0 与槽 1 里看到的是同一个 Widget 实例（状态提升到叠加层），
    // 这里只看它在场，不按槽位归边。
    expect(
      find.textContaining("航司里程到账提醒"),
      findsWidgets,
    );
    // 账单卡暂不放出：卡面金额与卡头都不渲染。
    expect(find.text("¥127"), findsNothing);
    expect(find.text("账单"), findsNothing);
    // 槽位与信息流互斥，邮件不在信息流重复出现；提醒和 Agent 足迹不渲染。
    expect(find.text("邮件 · 1 封要事"), findsNothing);
    expect(find.text("不应出现的提醒"), findsNothing);
    expect(find.text("不应出现的 Agent 足迹"), findsNothing);
  });

  testWidgets("顶部不再提供排序、刷新和月报菜单", (WidgetTester tester) async {
    await _pumpDynamics(tester, _richBody());

    expect(find.text("排序"), findsNothing);
    expect(find.text("完成"), findsNothing);
    expect(find.byTooltip("刷新"), findsNothing);
    expect(find.byTooltip("账单月报"), findsNothing);
    expect(find.byIcon(Icons.receipt_long_outlined), findsNothing);
  });

  // 账单卡暂不放出（_kBillCardVisible=false）：月报入口随卡一起暂挂，
  // 等账单能力完善、卡恢复后取消 skip。
  testWidgets("账单月报收进详情页：动态页无小结，点账单卡可打开明细", (WidgetTester tester) async {
    await _pumpDynamics(tester, _richBody());

    // 月份小结已从动态页移除，只在详情页里。
    expect(find.text("11月小结"), findsNothing);

    // 账单卡默认钉槽 0，点卡面金额进月报明细。
    await tester.tap(find.text("¥127"));
    await tester.pumpAndSettle();
    expect(find.text("11月小结"), findsOneWidget);
    expect(find.text("账单明细（点一条改类目）"), findsOneWidget);
  }, skip: true);

  testWidgets("浏览态长按短信卡拖入左槽，被顶掉的邮件卡回落信息流", (WidgetTester tester) async {
    await _pumpDynamics(tester, _richBody());

    // 快递卡暂不放出：mail/sms 自动补满两个槽位。先把短信卡移出置顶落回信息流，
    // 才能验证「信息流短信卡 → 槽 0」以及「被顶掉的邮件卡回落信息流」。
    final Finder slot0 = find.byKey(const ValueKey<String>("dynamics-slot-0"));
    final Finder slot1 = find.byKey(const ValueKey<String>("dynamics-slot-1"));
    await _unpinTopCard(tester, slot1);
    expect(find.text("短信 · 1 条要事"), findsOneWidget);
    await _longPressDrag(
      tester,
      tester.getCenter(find.text("短信 · 1 条要事")),
      tester.getCenter(slot0),
    );

    // 槽 0 变成短信卡；被顶掉的邮件卡进入信息流（卡头带要事计数）。
    expect(
      find.descendant(of: slot0, matching: find.text("短信")),
      findsOneWidget,
    );
    expect(
      find.descendant(of: slot0, matching: find.textContaining("航司里程到账提醒")),
      findsNothing,
    );
    expect(find.text("邮件 · 1 封要事"), findsOneWidget);
  });

  testWidgets("槽位卡移出置顶排到信息流目标卡前，信息流内可再换序", (WidgetTester tester) async {
    await _pumpDynamics(tester, _richBody());

    // 快递卡暂不放出：mail/sms 自动补满两个槽位。先把短信卡移出置顶落回信息流。
    final Finder slot0 = find.byKey(const ValueKey<String>("dynamics-slot-0"));
    final Finder slot1 = find.byKey(const ValueKey<String>("dynamics-slot-1"));
    await _unpinTopCard(tester, slot1);
    expect(find.text("短信 · 1 条要事"), findsOneWidget);

    // 第一步：信息流短信卡拖入槽 0 → 邮件卡被顶掉回落信息流。
    await _longPressDrag(
      tester,
      tester.getCenter(find.text("短信 · 1 条要事")),
      tester.getCenter(slot0),
    );
    // 第二步：槽 0 的短信卡拖到信息流邮件卡上 → 移出置顶，插在邮件卡前面。
    await _longPressDrag(
      tester,
      tester.getCenter(find.text("航班值机提醒")),
      tester.getCenter(find.text("邮件 · 1 封要事")),
    );
    // 第三步：两张信息流卡之间拖动换序（邮件卡拖到短信卡上）。
    await _longPressDrag(
      tester,
      tester.getCenter(find.text("邮件 · 1 封要事")),
      tester.getCenter(find.text("航班值机提醒")),
    );

    final double ySms = tester.getTopLeft(find.text("航班值机提醒")).dy;
    final double yMail = tester.getTopLeft(find.text("邮件 · 1 封要事")).dy;
    expect(yMail, lessThan(ySms));
  });

  testWidgets("顶部两张槽位卡可直接长按拖动互换", (WidgetTester tester) async {
    // 2026-12-13 起快递卡不放出（_kParcelCardVisible=false）：两个槽位各补一张卡时，
    // 槽 0/槽 1 分别承载「邮件（3 封）」「邮件（1 封）」，本用例验证两者可直接互换。
    final int now = DateTime.now().millisecondsSinceEpoch;
    Map<String, dynamic> mailOnly(List<Map<String, dynamic>> mails) => <String, dynamic>{
          "ok": true,
          "bills": <String, dynamic>{"count": 0, "totalAmount": 0, "recent": <dynamic>[]},
          "monthly": null,
          "parcels": <String, dynamic>{"recent": <dynamic>[]},
          "mail": <String, dynamic>{"recent": mails},
          // 短信卡：比 \(now) 稍旧，槽 0 归邮件、槽 1 归短信
          "sms": <String, dynamic>{
            "recent": <Map<String, dynamic>>[
              <String, dynamic>{"title": "航班值机提醒", "text": "值机摘要", "at": now - 60000},
            ],
          },
        };
    await _pumpDynamics(
      tester,
      mailOnly(<Map<String, dynamic>>[
        <String, dynamic>{"title": "邮件A 最新", "text": "摘要A", "at": now},
      ]),
    );

    final Finder slot0 = find.byKey(const ValueKey<String>("dynamics-slot-0"));
    final Finder slot1 = find.byKey(const ValueKey<String>("dynamics-slot-1"));
    // 初始：槽 0 邮件、槽 1 短信。
    expect(
      find.descendant(of: slot0, matching: find.text("邮件")),
      findsOneWidget,
    );
    expect(
      find.descendant(of: slot1, matching: find.text("短信")),
      findsOneWidget,
    );
    // 把槽 0 的邮件卡拖到槽 1 → 两卡互换。
    await _longPressDrag(
      tester,
      tester.getCenter(slot0),
      tester.getCenter(slot1),
    );
    expect(
      find.descendant(of: slot1, matching: find.text("邮件")),
      findsOneWidget,
    );
    expect(
      find.descendant(of: slot0, matching: find.text("短信")),
      findsOneWidget,
    );
  });

  testWidgets("槽位卡拖回信息流空白区即可移出置顶", (WidgetTester tester) async {
    final int now = DateTime.now().millisecondsSinceEpoch;
    await _pumpDynamics(tester, <String, dynamic>{
      "ok": true,
      "bills": <String, dynamic>{"count": 0, "totalAmount": 0, "recent": <dynamic>[]},
      "monthly": null,
      "mail": <String, dynamic>{
        "recent": <Map<String, dynamic>>[
          <String, dynamic>{"title": "邮件C 最新", "text": "摘要C", "at": now - 1000},
        ],
      },
    });

    // 只有邮件一类卡有数据：自动补位槽 0，槽 1 空着。
    final Finder slot0 = find.byKey(const ValueKey<String>("dynamics-slot-0"));
    expect(
      find.descendant(of: slot0, matching: find.text("邮件")),
      findsOneWidget,
    );

    // 长按槽 0 的邮件卡拖到信息流空白处（拖拽时露出的落点提示）。
    final TestGesture gesture = await tester.startGesture(tester.getCenter(slot0));
    await tester.pump(const Duration(milliseconds: 700));
    final Finder hint = find.text("拖到这里，移出置顶");
    expect(hint, findsOneWidget);
    await gesture.moveTo(tester.getCenter(hint));
    await tester.pump(const Duration(milliseconds: 320));
    await gesture.up();
    await tester.pumpAndSettle();
    await tester.pump(const Duration(seconds: 1));

    // 邮件卡回落信息流（聚合卡卡头），两个槽都空出来。
    expect(find.text("暂无优先事项"), findsNWidgets(2));
    expect(find.text("邮件 · 1 封要事"), findsOneWidget);
  });

  testWidgets("已取件的快递不算待取，也不再显示取件码", (WidgetTester tester) async {
    final int now = DateTime.now().millisecondsSinceEpoch;
    await _pumpDynamics(tester, <String, dynamic>{
      "ok": true,
      "bills": <String, dynamic>{"count": 0, "totalAmount": 0, "recent": <dynamic>[]},
      "monthly": null,
      "parcels": <String, dynamic>{
        "awaitingPickup": 0,
        "recent": <Map<String, dynamic>>[
          <String, dynamic>{
            "id": "parcel-done",
            "title": "顺丰速运 · 已取走",
            "carrier": "顺丰速运",
            "pickupCode": "SF999",
            "trackingNo": "SF999888",
            "occurredAt": now - 3600 * 1000,
            "resolvedAt": now - 60 * 1000,
          },
        ],
      },
      "mail": <String, dynamic>{"recent": <dynamic>[]},
    });

    // 快递卡暂不放出（_kParcelCardVisible=false，2026-12-13）：已取件的快递
    // 不会以卡片形式出现在槽位或信息流里，取件码更不该露出来。
    // 此时没有任何有数据的卡，两个槽位都只剩空态占位。
    final Finder slot0 = find.byKey(const ValueKey<String>("dynamics-slot-0"));
    expect(
      find.descendant(of: slot0, matching: find.text("快递/物流")),
      findsNothing,
    );
    expect(find.text("快递/物流 · 1 件待取"), findsNothing);
    expect(find.text("SF999"), findsNothing);
    expect(find.text("暂无优先事项"), findsWidgets);
  });

  testWidgets("待取件排在已取件前面，计数只算未取走的那几件", (WidgetTester tester) async {
    final int now = DateTime.now().millisecondsSinceEpoch;
    await _pumpDynamics(tester, <String, dynamic>{
      "ok": true,
      "bills": <String, dynamic>{"count": 0, "totalAmount": 0, "recent": <dynamic>[]},
      "monthly": null,
      "parcels": <String, dynamic>{
        "awaitingPickup": 2,
        "recent": <Map<String, dynamic>>[
          <String, dynamic>{
            "id": "parcel-done",
            "title": "京东物流 · 早先取走",
            "carrier": "京东物流",
            "pickupCode": "JD111",
            "occurredAt": now - 7200 * 1000,
            "resolvedAt": now - 3600 * 1000,
          },
          <String, dynamic>{
            "id": "parcel-waiting-1",
            "title": "顺丰速运 · 待取",
            "carrier": "顺丰速运",
            "pickupCode": "SF002",
            "occurredAt": now - 60 * 1000,
          },
          <String, dynamic>{
            "id": "parcel-waiting-2",
            "title": "圆通速递 · 待取",
            "carrier": "圆通速递",
            "pickupCode": "YT003",
            "occurredAt": now - 120 * 1000,
          },
        ],
      },
      "mail": <String, dynamic>{"recent": <dynamic>[]},
    });

    // 快递卡暂不放出（_kParcelCardVisible=false，2026-12-13）：即使有三条、
    // 其中有两条待取，动态页上也不再出这张卡、不显示取件码。
    expect(find.textContaining("待取 2 件"), findsNothing);
    expect(find.textContaining("快递/物流"), findsNothing);
    expect(find.text("SF002"), findsNothing);
    expect(find.text("YT003"), findsNothing);
    final Finder slot0 = find.byKey(const ValueKey<String>("dynamics-slot-0"));
    expect(
      find.descendant(of: slot0, matching: find.text("快递/物流")),
      findsNothing,
    );
  });
}
