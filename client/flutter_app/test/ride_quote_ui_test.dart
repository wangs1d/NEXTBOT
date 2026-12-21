import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/chat/ride_car_art.dart";
import "package:nextbot/features/chat/ride_map_3d_view.dart";
import "package:nextbot/features/chat/ride_quote_ui.dart";

List<Map<String, dynamic>> _rawOptions() => <Map<String, dynamic>>[
      <String, dynamic>{
        "optionId": "o1",
        "name": "特惠快车",
        "price": "¥9.8",
        "etaMinutes": 3,
        "description": "3 分钟接驾 · 一口价",
        "action": <String, dynamic>{
          "id": "a1",
          "cardAction": "ride.book.prepare",
          "payload": <String, dynamic>{"optionId": "o1"},
        },
      },
      <String, dynamic>{
        "optionId": "o2",
        "name": "快车",
        "price": "¥12.4",
        "etaMinutes": 2,
        "description": "2 分钟接驾 · 一口价",
        "action": <String, dynamic>{
          "id": "a2",
          "cardAction": "ride.book.prepare",
          "payload": <String, dynamic>{"optionId": "o2"},
        },
      },
      <String, dynamic>{
        "optionId": "o3",
        "name": "专车",
        "price": "¥21.0",
        "etaMinutes": 4,
        "description": "4 分钟接驾 · 一口价",
        "action": <String, dynamic>{
          "id": "a3",
          "cardAction": "ride.book.prepare",
          "payload": <String, dynamic>{"optionId": "o3"},
        },
      },
      <String, dynamic>{
        "optionId": "o4",
        "name": "出租车",
        "price": "¥14.0",
        "etaMinutes": 3,
        "description": "3 分钟接驾 · 打表计价",
        "action": <String, dynamic>{
          "id": "a4",
          "cardAction": "ride.book.prepare",
          "payload": <String, dynamic>{"optionId": "o4"},
        },
      },
    ];

RideQuoteCopy _copy({DateTime? at}) => RideQuoteCopy(
      eventLine: "出门提醒 · 18:30 和小林吃晚饭",
      proactive: true,
      pickupLine: "当前位置 · 中华北路",
      dropoffLine: "一坐一忘 · 云岩区",
      routeLine: "1.8 公里 · 8 分钟",
      sourceLabel: "滴滴实时报价",
      scheduleAt: at,
    );

void main() {
  test("倒计时文案由当前时间派生", () {
    final RideQuoteCopy copy = _copy();
    expect(copy.countdownAt(DateTime(2026, 12, 20, 17, 54)), "实时报价");
    final RideQuoteCopy scheduled = _copy(at: DateTime(2026, 12, 20, 18, 30));
    expect(scheduled.countdownAt(DateTime(2026, 12, 20, 17, 54)), "还有 36 分钟");
    expect(scheduled.countdownAt(DateTime(2026, 12, 20, 18, 0)), "还有 30 分钟");
    expect(scheduled.countdownAt(DateTime(2026, 12, 20, 18, 30, 30)), "已到用车时间");
    expect(scheduled.countdownAt(DateTime(2026, 12, 20, 18, 29, 30)), "即将出发");
  });

  test("车型视图：缺失描述时用接驾时长兜底", () {
    final RideQuoteOptionView v = RideQuoteOptionView.fromRaw(<String, dynamic>{
      "optionId": "x",
      "name": "快车",
      "price": "¥12",
      "etaMinutes": 4,
    });
    expect(v.style, RideCarStyle.sedan);
    expect(v.sub, "约 4 分钟接驾");
  });

  testWidgets("表面小卡：上下滑动换车型，确认只回传当前选中项", (WidgetTester tester) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final List<RideQuoteOptionView> options =
        _rawOptions().map(RideQuoteOptionView.fromRaw).toList();
    int selected = 0;
    int confirmed = -1;
    int opened = 0;
    await tester.pumpWidget(
      MaterialApp(
        theme: ThemeData(
          brightness: Brightness.dark,
          colorScheme: const ColorScheme.dark(
            surface: Color(0xFF1B1B1E),
            onSurface: Color(0xFFF2F2F4),
            onSurfaceVariant: Color(0xFF9A9AA2),
            outline: Color(0xFF26262B),
          ),
        ),
        home: Scaffold(
          body: Center(
            child: SizedBox(
              width: 328,
              child: StatefulBuilder(
                builder: (BuildContext context, StateSetter setState) {
                  return RideQuoteSurfaceCard(
                    cs: Theme.of(context).colorScheme,
                    copy: _copy(),
                    options: options,
                    selectedIndex: selected,
                    onSelected: (int i) => setState(() => selected = i),
                    onConfirm: (int i) => confirmed = i,
                    onOpenDetail: () => opened++,
                    map: const ColoredBox(color: Color(0xFF1B2430)),
                  );
                },
              ),
            ),
          ),
        ),
      ),
    );
    await tester.pump();
    expect(find.text("确认呼叫 · 特惠快车 ¥9.8"), findsOneWidget);

    // 向上滑一次：特惠快车 → 快车
    await tester.drag(find.byType(ListWheelScrollView), const Offset(0, -62));
    await tester.pumpAndSettle();
    expect(selected, 1);
    expect(find.text("确认呼叫 · 快车 ¥12.4"), findsOneWidget);

    // 再向上滑：快车 → 专车
    await tester.drag(find.byType(ListWheelScrollView), const Offset(0, -62));
    await tester.pumpAndSettle();
    expect(selected, 2);
    expect(find.text("确认呼叫 · 专车 ¥21.0"), findsOneWidget);

    // 向下滑回：专车 → 快车
    await tester.drag(find.byType(ListWheelScrollView), const Offset(0, 62));
    await tester.pumpAndSettle();
    expect(selected, 1);

    await tester.tap(find.text("确认呼叫 · 快车 ¥12.4"));
    await tester.pump();
    expect(confirmed, 1);

    // 点地图进入内层大图
    await tester.tapAt(tester.getTopLeft(find.byType(ListWheelScrollView)) -
        const Offset(0, 70));
    await tester.pump();
    expect(opened, 1);
  });

  testWidgets("内层页：上拉展开全部车型 / 下拉看全地图，点选与确认联动", (WidgetTester tester) async {
    tester.view.physicalSize = const Size(390, 844);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    final List<RideQuoteOptionView> options =
        _rawOptions().map(RideQuoteOptionView.fromRaw).toList();
    int confirmed = -1;
    int selected = 0;
    double lastInset = -1;

    await tester.pumpWidget(
      MaterialApp(
        theme: ThemeData(
          brightness: Brightness.dark,
          colorScheme: const ColorScheme.dark(
            surface: Color(0xFF1B1B1E),
            onSurface: Color(0xFFF2F2F4),
            onSurfaceVariant: Color(0xFF9A9AA2),
            outline: Color(0xFF26262B),
          ),
        ),
        home: Builder(
          builder: (BuildContext ctx) => Scaffold(
            body: Center(
              child: ElevatedButton(
                onPressed: () {
                  Navigator.of(ctx).push<void>(
                    MaterialPageRoute<void>(
                      builder: (_) => RideQuoteDetailPage(
                        cs: Theme.of(ctx).colorScheme,
                        copy: _copy(),
                        options: options,
                        initialSelected: 0,
                        initialUse3d: false,
                        onSelected: (int i) => selected = i,
                        onConfirm: (int i) {
                          confirmed = i;
                          return true;
                        },
                        map3dBuilder: (
                          RideMap3dController controller,
                          List<double> avoid,
                          VoidCallback onFailed,
                        ) =>
                            const ColoredBox(color: Color(0xFF1B2430)),
                        map2dBuilder: () =>
                            const ColoredBox(color: Color(0xFF1B2430)),
                        onFit2d: (double inset) => lastInset = inset,
                      ),
                    ),
                  );
                },
                child: const Text("open"),
              ),
            ),
          ),
        ),
      ),
    );
    await tester.tap(find.text("open"));
    await tester.pumpAndSettle();

    expect(find.text("上拉看全部 4 种"), findsOneWidget);
    expect(find.text("下拉看全地图"), findsNothing);

    // 上拉面板：展开全部车型
    await tester.drag(
        find.byIcon(Icons.keyboard_arrow_up_rounded), const Offset(0, -360));
    await tester.pumpAndSettle();
    expect(find.text("下拉看全地图"), findsOneWidget);
    expect(find.text("上拉看全部 4 种"), findsNothing);

    // 点选第 3 行（专车）
    await tester.tap(find.text("专车").last);
    await tester.pumpAndSettle();
    expect(selected, 2);
    expect(find.text("确认呼叫 · 专车 ¥21.0"), findsOneWidget);

    // 下拉回去：地图全显（按在标题「下拉看全地图」上拖也能带动面板）
    await tester.drag(find.text("下拉看全地图"), const Offset(0, 380));
    await tester.pumpAndSettle();
    expect(find.text("上拉看全部 4 种"), findsOneWidget);
    expect(lastInset, greaterThan(300));

    // 确认：回传当前选中项并自动收起
    await tester.tap(find.text("确认呼叫 · 专车 ¥21.0"));
    await tester.pumpAndSettle();
    expect(confirmed, 2);
    expect(find.byType(RideQuoteDetailPage), findsNothing);
  });
}
