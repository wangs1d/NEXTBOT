// 手机端「日程」首页 widget 测试（v8 定稿）：
// 顶栏数字人头像 + 名字胶囊、今日日程上下半隐事件卡、重回当前、过去划线、
// 下方轮播卡位（默认接下来 7 天 / 临近出门准备置顶 / 自动轮播）、动态文案。
library;

import "dart:convert";

import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:nextbot/core/services/agent_name_store.dart";
import "package:nextbot/core/services/schedule_api_client.dart";
import "package:nextbot/features/chat/digital_human_rtc_view.dart";
import "package:nextbot/mobile_ui/mobile_schedule_page.dart";

class _MockScheduleHttp extends http.BaseClient {
  _MockScheduleHttp(this.tasks);
  final List<Map<String, dynamic>> tasks;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    if (request.url.path.endsWith("/schedule/tasks")) {
      return http.StreamedResponse(
        Stream<List<int>>.value(utf8.encode(jsonEncode(<String, dynamic>{
          "ok": true,
          "tasks": tasks,
        }))),
        200,
        headers: const <String, String>{
          "content-type": "application/json; charset=utf-8",
        },
        request: request,
      );
    }
    return http.StreamedResponse(
      Stream<List<int>>.value(utf8.encode("not found")),
      404,
      request: request,
    );
  }
}

String _iso(DateTime local) => local.toUtc().toIso8601String();

Map<String, dynamic> _task(
  String id,
  String title,
  DateTime at, {
  String status = "active",
  String? location,
  String? description,
  bool fired = false,
}) {
  return <String, dynamic>{
    "taskId": id,
    "shortTitle": title,
    "runAt": _iso(at),
    "nextRunAt": _iso(at),
    "lastRunAt": _iso(at),
    "status": status,
    if (location != null) "location": location,
    if (description != null) "description": description,
    "occurrences": <String>[_iso(at)],
    "firedOccurrences": fired ? <String>[_iso(at)] : <String>[],
  };
}

List<Map<String, dynamic>> _sampleTasks() {
  DateTime at(int day, int hour, int minute) =>
      DateTime(2026, 12, day, hour, minute);
  return <Map<String, dynamic>>[
    _task("t1", "晨会同步", at(19, 9, 30), status: "completed", fired: true),
    _task("t2", "客户电话会", at(19, 14, 0),
        status: "completed", description: "会议纪要和待办都整理好了", fired: true),
    _task("t3", "和小林吃晚饭", at(19, 18, 30),
        location: "一坐一忘 · 云岩区", description: "管家已订好 2 人位，18:05 出发刚好"),
    _task("t4", "英语打卡 30 分钟", at(19, 20, 30)),
    _task("t5", "周末请爸妈吃饭", at(20, 12, 0), description: "来自 12/16 的对话 · 还没定时间"),
    _task("t6", "车险到期续保", at(21, 10, 0), description: "去年 4,200 元"),
    _task("t7", "和小林约看展", at(22, 15, 0), description: "来自 12/18 的对话 · 还没定日子"),
    _task("t8", "妈妈生日", at(24, 9, 0),
        description: "礼物还没准备，要不要一起想想？\n上次送她的围巾她很喜欢，这次可以换样别的。"),
    _task("t9", "平安夜 · 家庭聚餐", at(24, 18, 0), description: "订餐厅还没定"),
    _task("t10", "信用卡还款 ¥1,860", at(31, 10, 0), description: "本期账单已出"),
  ];
}

void _useDevice(WidgetTester tester) {
  tester.view.physicalSize = const Size(390, 844);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
}

Widget _wrap(
  List<Map<String, dynamic>> tasks, {
  VoidCallback? onGoToChat,
  GlobalKey<MobileSchedulePageState>? key,
  DateTime Function()? now,
  bool enableAutoRotate = false,
  bool Function()? isActive,
  String? agentName = "king",
}) {
  return MaterialApp(
    theme: ThemeData(brightness: Brightness.dark, fontFamily: "MiSans"),
    home: Material(
      child: MobileSchedulePage(
        key: key,
        scheduleApi: ScheduleApiClient(
          baseUrl: "http://localhost:3000",
          client: _MockScheduleHttp(tasks),
        ),
        sessionId: "test-actor",
        onGoToChat: onGoToChat,
        now: now,
        agentName: agentName,
        enableAutoRotate: enableAutoRotate,
        isActive: isActive,
      ),
    ),
  );
}

void main() {
  final DateTime defaultNow = DateTime(2026, 12, 19, 16, 42);

  setUpAll(() {
    DigitalHumanRtcView.globallyEnabled = false;
  });

  setUp(() {
    AgentNameStore.instance.name.value = "king";
  });

  testWidgets("顶栏由主壳统一叠加：页内无自绘头像/名字与「日程」标题；今日 hero 上下半隐事件与默认下一件",
      (WidgetTester tester) async {
    _useDevice(tester);
    await tester.pumpWidget(_wrap(_sampleTasks(), now: () => defaultNow));
    await tester.pumpAndSettle();

    // 2026-12-20 顶部与主界面对齐：头像 + 名字胶囊 + 菜单圆框移入主壳
    // 统一悬浮顶栏（MobileTabTopBar），页面自身不再重复渲染。
    expect(find.text("king"), findsNothing);
    expect(find.byType(AppBar), findsNothing);
    expect(find.text("日程"), findsNothing);
    expect(find.text("今日日程"), findsOneWidget);
    expect(find.textContaining("12月19日 周六 · 已完成 2 / 4"), findsOneWidget);

    // 当前事件是下一件晚餐：主卡显示大时间 + 标题 + 地点 + 倒计时 + 动态备注
    expect(find.text("下一件"), findsOneWidget);
    expect(find.text("18:30"), findsOneWidget);
    expect(find.text("和小林吃晚饭"), findsOneWidget);
    expect(find.text("一坐一忘 · 云岩区"), findsOneWidget);
    expect(find.text("1 小时 48 分后"), findsOneWidget);
    expect(find.text("管家已订好 2 人位，18:05 出发刚好"), findsOneWidget);
    // 上下各露出半隐的前后事件卡
    expect(find.text("14:00"), findsOneWidget);
    expect(find.text("客户电话会"), findsOneWidget);
    expect(find.text("20:30"), findsOneWidget);
    expect(find.text("英语打卡 30 分钟"), findsOneWidget);
    // 默认就在当前事件上，不显示「回到当前」
    expect(find.text("回到当前"), findsNothing);
    expect(find.text("查看全部日程"), findsOneWidget);
  });

  testWidgets("上滑/点上下卡切换事件；滑离当前后出现「回到当前」，点它回到下一件", (WidgetTester tester) async {
    _useDevice(tester);
    await tester.pumpWidget(_wrap(_sampleTasks(), now: () => defaultNow));
    await tester.pumpAndSettle();

    // 点下方半隐卡 → 切到 20:30 英语打卡
    await tester.tap(find.text("英语打卡 30 分钟"));
    await tester.pumpAndSettle();
    expect(find.text("之后"), findsOneWidget);
    expect(find.text("回到当前"), findsOneWidget);
    expect(find.text("43 分钟后"), findsNothing);

    // 点「回到当前」→ 回到 18:30 下一件
    await tester.tap(find.text("回到当前"));
    await tester.pumpAndSettle();
    expect(find.text("下一件"), findsOneWidget);
    expect(find.text("回到当前"), findsNothing);

    // 点上方半隐的已完成事件 → 主卡切到 14:00 客户电话会（划线 + 已完成）
    await tester.tap(find.text("客户电话会"));
    await tester.pumpAndSettle();
    expect(find.text("已完成"), findsOneWidget); // 主卡标签（ghost 副标保持隐藏）
    expect(find.text("2 小时前"), findsOneWidget);
    expect(find.text("已结束 · 会议纪要和待办都整理好了"), findsOneWidget);
    final Text title = tester.widget<Text>(find.text("客户电话会"));
    expect(title.style?.decoration, TextDecoration.lineThrough);
    expect(find.text("回到当前"), findsOneWidget);

    // 上滑（手指向上）回到后面一件 → 18:30 下一件
    await tester.fling(find.text("客户电话会"), const Offset(0, -260), 1200);
    await tester.pumpAndSettle();
    expect(find.text("下一件"), findsOneWidget);
    expect(find.text("回到当前"), findsNothing);
  });

  testWidgets("按下即反馈：pointer down 当帧主卡缩放，松手/取消立即回弹",
      (WidgetTester tester) async {
    _useDevice(tester);
    await tester.pumpWidget(_wrap(_sampleTasks(), now: () => defaultNow));
    await tester.pumpAndSettle();

    final Finder innerScale = find
        .descendant(
          of: find.byKey(const ValueKey<String>("hero_main_press")),
          matching: find.byType(AnimatedScale),
        )
        .first;
    expect(tester.widget<AnimatedScale>(innerScale).scale, 1.0);

    final TestGesture gesture =
        await tester.startGesture(tester.getCenter(find.text("和小林吃晚饭")));
    await tester.pump();
    // 还没抬手（未触发 tap 判定）就已经进入按压缩放态
    expect(tester.widget<AnimatedScale>(innerScale).scale, lessThan(1.0));

    await gesture.cancel();
    await tester.pumpAndSettle();
    expect(tester.widget<AnimatedScale>(innerScale).scale, 1.0);
  });

  testWidgets("事件切换走过渡动画：切换当帧新旧卡同时在树里，动画结束后只剩新卡", (WidgetTester tester) async {
    _useDevice(tester);
    await tester.pumpWidget(_wrap(_sampleTasks(), now: () => defaultNow));
    await tester.pumpAndSettle();

    await tester.tap(find.text("英语打卡 30 分钟"));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 80));
    // 过渡进行中：动画尚未结束，新主卡已上场
    expect(tester.hasRunningAnimations, isTrue);
    expect(find.text("之后"), findsOneWidget);
    expect(find.text("和小林吃晚饭"), findsWidgets);

    await tester.pumpAndSettle();
    // 动画结束后：新主卡就位，旧事件退到上方半隐卡
    expect(tester.hasRunningAnimations, isFalse);
    expect(find.text("英语打卡 30 分钟"), findsOneWidget);
    expect(find.text("之后"), findsOneWidget);
    expect(find.text("和小林吃晚饭"), findsOneWidget);
  });

  testWidgets("下方轮播卡位：默认第一张「近日要事」按优先级排序且文案由数据派生，共 4 张",
      (WidgetTester tester) async {
    _useDevice(tester);
    await tester.pumpWidget(_wrap(_sampleTasks(), now: () => defaultNow));
    await tester.pumpAndSettle();

    expect(find.text("近日要事"), findsOneWidget);
    expect(find.text("2 件"), findsOneWidget);
    // 带行动线索的平安夜聚餐排第一（本来 12/24 晚于 12/21 的车险）
    expect(find.text("平安夜 · 家庭聚餐"), findsOneWidget);
    expect(find.text("还有 5 天 · 订餐厅还没定"), findsOneWidget);
    expect(find.text("让它订"), findsOneWidget);
    expect(find.text("车险到期续保"), findsOneWidget);
    expect(find.text("还有 2 天 · 去年 4,200 元"), findsOneWidget);
    // 严格只收 7 天内（明天起 7 个自然日）：12/31 的信用卡还款不出现
    expect(find.text("信用卡还款 ¥1,860"), findsNothing);
    expect(find.text("还有 12 天 · 本期账单已出"), findsNothing);
    // 重要的日子 / 待定时间 不重复出现在 7 天列表里
    expect(find.text("妈妈生日"), findsNothing);
    expect(find.text("周末请爸妈吃饭"), findsNothing);
  });

  testWidgets("近日要事：超过 4 条改为卡内上下滑窗，不撑高卡片", (WidgetTester tester) async {
    _useDevice(tester);
    DateTime at(int day, int hour, int minute) =>
        DateTime(2026, 12, day, hour, minute);
    final List<Map<String, dynamic>> many = <Map<String, dynamic>>[
      _task("n1", "牙医复诊", at(20, 10, 0)),
      _task("n2", "车险到期续保", at(21, 10, 0)),
      _task("n3", "部门例会", at(22, 10, 0)),
      _task("n4", "取干洗衣服", at(23, 10, 0)),
      _task("n5", "健身私教课", at(24, 10, 0)),
      _task("n6", "交电费", at(25, 10, 0)),
    ];
    await tester.pumpWidget(_wrap(many, now: () => defaultNow));
    await tester.pumpAndSettle();

    expect(find.text("6 件 · 上下滑"), findsOneWidget);
    final Finder window = find.byKey(const ValueKey<String>("next7_window"));
    expect(window, findsOneWidget);
    // 4 条整行窗口：53 * 4 + 3 条 1px 分隔线 = 215
    expect(tester.getSize(window).height, 215);

    // 第 6 条初始不在滑窗可视区（懒构建，不硬撑卡片高度）
    final Rect winRect = tester.getRect(window);
    expect(find.text("交电费"), findsNothing);

    // 卡内上滑 → 滑窗滚动，后面的条目前移到可视区
    await tester.drag(window, const Offset(0, -140));
    await tester.pumpAndSettle();
    final ScrollableState inner = tester.state<ScrollableState>(
      find.descendant(of: window, matching: find.byType(Scrollable)),
    );
    expect(inner.position.pixels, greaterThan(0));
    expect(find.text("交电费"), findsOneWidget);
    expect(tester.getRect(find.text("交电费")).bottom,
        lessThanOrEqualTo(winRect.bottom + 0.5));
  });

  testWidgets("待定时间 / 重要的日子 / 出门准备卡由数据派生，自动轮播依次切换",
      (WidgetTester tester) async {
    _useDevice(tester);
    await tester.pumpWidget(_wrap(
      _sampleTasks(),
      now: () => defaultNow,
      enableAutoRotate: true,
    ));
    await tester.pumpAndSettle();

    expect(find.text("近日要事"), findsOneWidget);

    // 5.5s 后 → 出门准备
    await tester.pump(const Duration(seconds: 6));
    await tester.pumpAndSettle();
    expect(find.text("出门准备"), findsOneWidget);
    expect(find.text("18:30 和小林吃晚饭"), findsOneWidget);
    expect(find.text("18:05"), findsOneWidget);
    expect(find.text("出发"), findsOneWidget);
    expect(find.text("预留 25 分钟 · 18:05 出发，18:30 到一坐一忘"), findsOneWidget);
    expect(find.text("目的地 · 一坐一忘 · 云岩区"), findsOneWidget);
    expect(find.text("提前 25 分钟出发，18:05 出门"), findsOneWidget);
    expect(find.text("帮我叫车"), findsOneWidget);

    // 再 5.5s → 重要的日子
    await tester.pump(const Duration(seconds: 6));
    await tester.pumpAndSettle();
    expect(find.text("重要的日子"), findsOneWidget);
    expect(find.text("妈妈生日"), findsOneWidget);
    expect(find.text("12月24日 周四"), findsOneWidget);
    expect(find.text("还有 5 天"), findsOneWidget);
    expect(find.text("帮我准备"), findsOneWidget);

    // 再 5.5s → 待定时间
    await tester.pump(const Duration(seconds: 6));
    await tester.pumpAndSettle();
    expect(find.text("待定时间"), findsOneWidget);
    expect(find.text("2 件"), findsOneWidget);
    expect(find.text("周末请爸妈吃饭"), findsOneWidget);
    expect(find.text("来自 12/16 的对话 · 还没定时间"), findsOneWidget);
    expect(find.text("和小林约看展"), findsOneWidget);
    expect(find.text("帮我定时间"), findsNWidgets(2));
  });

  testWidgets("事件临近（出发前 60 分钟内）：「出门准备」提到第一位优先展示", (WidgetTester tester) async {
    _useDevice(tester);
    final DateTime nearNow = DateTime(2026, 12, 19, 17, 47);
    await tester.pumpWidget(_wrap(_sampleTasks(), now: () => nearNow));
    await tester.pumpAndSettle();

    // 第一张即出门准备，且倒计时变成 43 分钟
    expect(find.text("出门准备"), findsOneWidget);
    expect(find.text("近日要事"), findsNothing);
    expect(find.text("43 分钟后"), findsOneWidget);
    // 下方轮播仍保留其他卡：点第 2 个圆点切回近日要事
    expect(find.byKey(const ValueKey<String>("slot_dot_0")), findsOneWidget);
    expect(find.byKey(const ValueKey<String>("slot_dot_3")), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey<String>("slot_dot_1")));
    await tester.pumpAndSettle();
    expect(find.text("近日要事"), findsOneWidget);
  });

  testWidgets("出门准备按事件场景动态给提前量（机场 90 分钟），不再一律 20 分钟",
      (WidgetTester tester) async {
    _useDevice(tester);
    final DateTime morning = DateTime(2026, 12, 19, 8, 0);
    final Map<String, dynamic> airport = _task(
      "a1",
      "飞北京",
      DateTime(2026, 12, 19, 10, 0),
      location: "贵阳龙洞堡机场 T3",
      description: "值机别误了",
    );
    final List<Map<String, dynamic>> tasks = <Map<String, dynamic>>[
      _task("a0", "晨会", DateTime(2026, 12, 19, 7, 0),
          status: "completed", fired: true),
      airport,
      _task("a2", "英语打卡", DateTime(2026, 12, 19, 20, 30)),
    ];
    await tester.pumpWidget(_wrap(tasks, now: () => morning));
    await tester.pumpAndSettle();

    expect(find.text("出门准备"), findsOneWidget);
    expect(find.text("08:30"), findsOneWidget);
    expect(find.text("预留 90 分钟 · 08:30 出发，10:00 到贵阳龙洞堡机场 T3"), findsOneWidget);
    expect(find.text("提前 90 分钟出发，08:30 出门"), findsOneWidget);
  });

  testWidgets("出门准备优先采用服务端提醒策略的出发提前量", (WidgetTester tester) async {
    _useDevice(tester);
    final DateTime now = DateTime(2026, 12, 19, 17, 40);
    final Map<String, dynamic> dinner = _task(
      "s1",
      "和小林吃晚饭",
      DateTime(2026, 12, 19, 18, 30),
      location: "一坐一忘 · 云岩区",
    );
    dinner["preReminders"] = <Map<String, dynamic>>[
      <String, dynamic>{
        "offsetMinutes": 35,
        "stage": "depart",
        "label": "该出门了"
      },
    ];
    final List<Map<String, dynamic>> tasks = <Map<String, dynamic>>[
      _task("s0", "客户电话会", DateTime(2026, 12, 19, 14, 0),
          status: "completed", fired: true),
      dinner,
      _task("s2", "英语打卡", DateTime(2026, 12, 19, 20, 30)),
    ];
    await tester.pumpWidget(_wrap(tasks, now: () => now));
    await tester.pumpAndSettle();

    expect(find.text("出门准备"), findsOneWidget);
    expect(find.text("17:55"), findsOneWidget);
    expect(find.text("预留 35 分钟 · 17:55 出发，18:30 到一坐一忘"), findsOneWidget);
    expect(find.text("提前 35 分钟出发，17:55 出门"), findsOneWidget);
  });

  testWidgets("非前台 tab 不自动轮播", (WidgetTester tester) async {
    _useDevice(tester);
    await tester.pumpWidget(_wrap(
      _sampleTasks(),
      now: () => defaultNow,
      enableAutoRotate: true,
      isActive: () => false,
    ));
    await tester.pumpAndSettle();
    expect(find.text("近日要事"), findsOneWidget);
    await tester.pump(const Duration(seconds: 12));
    await tester.pumpAndSettle();
    expect(find.text("近日要事"), findsOneWidget);
  });

  testWidgets("卡片行动按钮回调 onGoToChat", (WidgetTester tester) async {
    _useDevice(tester);
    int calls = 0;
    await tester.pumpWidget(_wrap(
      _sampleTasks(),
      now: () => defaultNow,
      onGoToChat: () => calls++,
    ));
    await tester.pumpAndSettle();
    await tester.tap(find.text("让它订"));
    await tester.pumpAndSettle();
    expect(calls, 1);
  });

  testWidgets("查看全部日程进入二级页（旧版周条 + 一天一页）", (WidgetTester tester) async {
    _useDevice(tester);
    await tester.pumpWidget(_wrap(_sampleTasks(), now: () => defaultNow));
    await tester.pumpAndSettle();
    await tester.tap(find.text("查看全部日程"));
    await tester.pumpAndSettle();
    expect(find.text("全部日程"), findsOneWidget);
    expect(find.text("4 件安排"), findsOneWidget);
  });

  testWidgets("refresh() 重拉：数据源变化后首页文案同步更新；空数据落空态",
      (WidgetTester tester) async {
    _useDevice(tester);
    final List<Map<String, dynamic>> tasks = <Map<String, dynamic>>[
      _task("t1", "项目评审会", DateTime(2026, 12, 19, 18, 0)),
    ];
    final GlobalKey<MobileSchedulePageState> key =
        GlobalKey<MobileSchedulePageState>();
    await tester.pumpWidget(_wrap(tasks, key: key, now: () => defaultNow));
    await tester.pumpAndSettle();
    expect(find.text("项目评审会"), findsOneWidget);
    expect(find.text("近几天没有要事"), findsOneWidget);

    tasks.add(_task("t2", "牙医复诊", DateTime(2026, 12, 21, 10, 0)));
    key.currentState!.refresh();
    await tester.pumpAndSettle();
    expect(find.text("牙医复诊"), findsOneWidget);
    expect(find.text("还有 2 天"), findsOneWidget);
  });

  testWidgets("今天没有安排时 hero 显示空态引导", (WidgetTester tester) async {
    _useDevice(tester);
    await tester.pumpWidget(_wrap(
      <Map<String, dynamic>>[],
      now: () => defaultNow,
    ));
    await tester.pumpAndSettle();
    expect(find.text("今天没有安排"), findsOneWidget);
    expect(find.textContaining("已完成 0 / 0"), findsOneWidget);
  });
}
