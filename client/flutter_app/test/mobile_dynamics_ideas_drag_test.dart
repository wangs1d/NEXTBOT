// 手机端动态页回归（2026-12-21）：
// 1) 想法建议卡回到动态页最顶部卡片槽（默认占槽 0），卡面不写「想法」文案；
// 2) 动态页所有卡片长按可拖动：槽位间互换、信息流拖进槽位置顶、信息流之间换序。
library;

import "dart:convert";

import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:nextbot/core/services/user_settings_store.dart";
import "package:nextbot/mobile_ui/mobile_dynamics_page.dart";

class _MockDynamicsHttp extends http.BaseClient {
  _MockDynamicsHttp(this.response);

  /// 可变：用例可在中途换一份响应模拟「某类数据短暂为空 / 又恢复」。
  Map<String, dynamic> response;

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

const String _kIdeaText = "这周外卖偏多，晚饭可以多在家做";

Map<String, dynamic> _body({bool ideas = true, bool watches = true}) {
  final int now = DateTime.now().millisecondsSinceEpoch;
  return <String, dynamic>{
    "ok": true,
    "ideas": <String, dynamic>{
      "count": ideas ? 1 : 0,
      "items": <Map<String, dynamic>>[
        if (ideas)
          <String, dynamic>{
            "id": "idea_1",
            "title": _kIdeaText,
            "text": _kIdeaText,
            "topic": "饮食",
            "createdAt": now - 2 * 3600000,
          },
      ],
    },
    "bills": <String, dynamic>{
      "count": 0,
      "totalAmount": 0,
      "recent": <dynamic>[],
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
      ],
      "tracked": <dynamic>[],
    },
    "subscriptions": <String, dynamic>{"items": <dynamic>[]},
    "priceWatches": <String, dynamic>{
      "count": watches ? 1 : 0,
      "items": <Map<String, dynamic>>[
        if (watches)
          <String, dynamic>{
            "id": "w-1",
            "query": "降噪耳机",
            "platform": "京东",
            "targetPrice": 800,
            "lastPriceCny": 899,
          },
      ],
    },
    "mail": <String, dynamic>{"recent": <dynamic>[]},
    "sms": <String, dynamic>{"recent": <dynamic>[]},
  };
}

Future<void> _pumpDynamics(WidgetTester tester, {http.Client? client}) async {
  tester.view.physicalSize = const Size(430, 1600);
  tester.view.devicePixelRatio = 1;
  addTearDown(tester.view.resetPhysicalSize);
  addTearDown(tester.view.resetDevicePixelRatio);
  await tester.pumpWidget(MaterialApp(
    home: MobileDynamicsPage(client: client ?? _MockDynamicsHttp(_body())),
  ));
  await tester.pump(const Duration(seconds: 3));
}

/// 长按拖起 [from] 拖到 [to] 的中心松手。
Future<void> _longPressDrag(
  WidgetTester tester,
  Finder from,
  Finder to,
) async {
  final Offset start = tester.getCenter(from);
  final Offset end = tester.getCenter(to);
  final TestGesture gesture = await tester.startGesture(start);
  await tester.pump(const Duration(milliseconds: 300));
  await gesture.moveTo(Offset.lerp(start, end, 0.5)!);
  await tester.pump(const Duration(milliseconds: 50));
  await gesture.moveTo(end);
  await tester.pump(const Duration(milliseconds: 50));
  await gesture.up();
  await tester.pumpAndSettle();
}

void main() {
  setUp(() {
    UserSettingsStore.debugMemoryStore =
        <String, Map<String, dynamic>>{};
  });
  tearDown(() {
    UserSettingsStore.debugMemoryStore = null;
  });

  testWidgets("想法卡默认占动态页最顶部卡槽，卡面不出现「想法」文案", (WidgetTester tester) async {
    await _pumpDynamics(tester);
    expect(find.text(_kIdeaText), findsOneWidget);
    expect(find.text("想法"), findsNothing);
    // 顶部两槽：想法卡 + 待取件故事卡；槽里不再只露「待取件 + 暂无其他动态」。
    expect(find.text("待取件"), findsOneWidget);
    expect(find.text("暂无其他动态"), findsNothing);
    // 想法卡在左侧顶部槽（x 在屏幕左半边，y 在顶栏下方）。
    final Offset ideaAt = tester.getTopLeft(find.text(_kIdeaText));
    final Offset storyAt = tester.getTopLeft(find.text("待取件"));
    expect(ideaAt.dx < storyAt.dx, isTrue);
  });

  testWidgets("顶部槽位卡可长按拖动互相交换位置", (WidgetTester tester) async {
    await _pumpDynamics(tester);
    final Offset ideaBefore = tester.getCenter(find.text(_kIdeaText));
    final Offset storyBefore = tester.getCenter(find.text("待取件"));
    expect(ideaBefore.dx < storyBefore.dx, isTrue);

    // 把待取件卡拖到想法卡槽位上 → 两槽互换。
    await _longPressDrag(tester, find.text("待取件"), find.text(_kIdeaText));

    final Offset storyAfter = tester.getCenter(find.text("待取件"));
    final Offset ideaAfter = tester.getCenter(find.text(_kIdeaText));
    expect(storyAfter.dx < ideaAfter.dx, isTrue);
  });

  testWidgets("信息流卡片可长按拖动换序（价格监控拖到账单前面）", (WidgetTester tester) async {
    await _pumpDynamics(tester);
    final double billBefore = tester.getTopLeft(find.text("账单")).dy;
    final double watchBefore = tester.getTopLeft(find.text("价格监控")).dy;
    expect(watchBefore > billBefore, isTrue);

    await _longPressDrag(tester, find.text("价格监控"), find.text("账单"));

    final double billAfter = tester.getTopLeft(find.text("账单")).dy;
    final double watchAfter = tester.getTopLeft(find.text("价格监控")).dy;
    expect(watchAfter < billAfter, isTrue);
  });

  testWidgets("信息流卡可拖进顶部槽位置顶（账单卡进左槽）", (WidgetTester tester) async {
    await _pumpDynamics(tester);
    expect(find.text("暂无账单"), findsOneWidget);
    expect(tester.getTopLeft(find.text("暂无账单")).dy > 300, isTrue);

    final Finder slot0 = find.byKey(const ValueKey<String>("dynamics-slot-0"));
    await _longPressDrag(tester, find.text("账单"), slot0);

    expect(find.text("暂无账单"), findsOneWidget);
    expect(tester.getTopLeft(find.text("暂无账单")).dy < 300, isTrue);
    // 被挤出来的卡回落信息流，不会丢。
    expect(find.text(_kIdeaText), findsOneWidget);
  });

  testWidgets("卡片位置与顺序重启后保持（不回到默认）", (WidgetTester tester) async {
    final _MockDynamicsHttp mock = _MockDynamicsHttp(_body());
    await _pumpDynamics(tester, client: mock);

    // 1) 账单卡拖进左槽（想法卡被挤出顶部槽，回落信息流）；
    //    右槽仍是待取件故事卡。
    final Finder slot0 = find.byKey(const ValueKey<String>("dynamics-slot-0"));
    await _longPressDrag(tester, find.text("账单"), slot0);
    expect(tester.getTopLeft(find.text("暂无账单")).dy < 300, isTrue);
    expect(tester.getTopLeft(find.text("待取件")).dy < 300, isTrue);
    expect(tester.getTopLeft(find.text(_kIdeaText)).dy > 300, isTrue);

    // 2) 信息流里把价格监控拖到订阅前面。
    await _longPressDrag(tester, find.text("价格监控"), find.text("订阅"));
    expect(tester.getTopLeft(find.text("价格监控")).dy <
        tester.getTopLeft(find.text("订阅")).dy, isTrue);

    // 3) 模拟重启：销毁页面重建（布局只能从本地存储恢复）。
    await tester.pumpWidget(const MaterialApp(home: SizedBox.shrink()));
    await tester.pump();
    await _pumpDynamics(tester, client: _MockDynamicsHttp(_body()));

    // 置顶保持：账单仍在左槽、待取件仍在右槽；被挤出的想法卡仍在信息流。
    expect(tester.getTopLeft(find.text("暂无账单")).dy < 300, isTrue);
    expect(tester.getTopLeft(find.text("待取件")).dy < 300, isTrue);
    expect(tester.getTopLeft(find.text(_kIdeaText)).dy > 300, isTrue);
    // 顺序保持：价格监控仍排在订阅前面。
    expect(tester.getTopLeft(find.text("价格监控")).dy <
        tester.getTopLeft(find.text("订阅")).dy, isTrue);
  });

  testWidgets("数据某次刷新短暂缺卡又恢复，卡片位置不丢", (WidgetTester tester) async {
    final _MockDynamicsHttp mock = _MockDynamicsHttp(_body());
    await _pumpDynamics(tester, client: mock);

    // 把价格监控拖到最前面（订阅之前），再拖进右槽位置顶（右槽是待取件）。
    await _longPressDrag(tester, find.text("价格监控"), find.text("订阅"));
    final Finder slot1 = find.byKey(const ValueKey<String>("dynamics-slot-1"));
    await _longPressDrag(tester, find.text("价格监控"), slot1);
    expect(tester.getTopLeft(find.text("价格监控")).dy < 300, isTrue);

    // 下一次刷新：想法建议为空 + 价格监控为空（短暂缺数据）。
    mock.response = _body(ideas: false, watches: false);
    tester.state<MobileDynamicsPageState>(find.byType(MobileDynamicsPage)).refresh();
    await tester.pump(const Duration(seconds: 1));
    expect(find.text("价格监控"), findsNothing);

    // 再刷新：数据回来，价格监控仍回到用户放的右槽，而不是掉回信息流默认位置。
    mock.response = _body();
    tester.state<MobileDynamicsPageState>(find.byType(MobileDynamicsPage)).refresh();
    await tester.pump(const Duration(seconds: 1));
    expect(find.text("价格监控"), findsOneWidget);
    expect(tester.getTopLeft(find.text("价格监控")).dy < 300, isTrue);
  });
}