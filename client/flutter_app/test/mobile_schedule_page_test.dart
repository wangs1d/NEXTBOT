// 手机端「日程」首页 widget 测试（v8 定稿；2026-12-24 改读服务端看板 /schedule/board）：
// 顶栏数字人头像 + 名字胶囊、今日日程上下半隐事件卡、重回当前、过去划线、
// 下方轮播卡位（默认近日要事 / 临近出门准备置顶 / 自动轮播）、四卡数据全部来自服务端看板。
library;

import "dart:convert";
import "dart:io";

import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:nextbot/core/services/agent_name_store.dart";
import "package:nextbot/core/services/schedule_api_client.dart";
import "package:nextbot/features/chat/digital_human_rtc_view.dart";
import "package:nextbot/mobile_ui/mobile_schedule_page.dart";

/// 同时 mock `/schedule/board`（看板）与 `/schedule/tasks`（二级「全部日程」页）。
class _MockScheduleHttp extends http.BaseClient {
  _MockScheduleHttp(this.board, {this.tasks = const <Map<String, dynamic>>[]});
  Map<String, dynamic> board;
  final List<Map<String, dynamic>> tasks;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    Map<String, dynamic>? payload;
    if (request.url.path.endsWith("/schedule/board")) {
      payload = <String, dynamic>{"ok": true, "board": board};
    } else if (request.url.path.endsWith("/schedule/tasks")) {
      payload = <String, dynamic>{"ok": true, "tasks": tasks};
    }
    if (payload != null) {
      return http.StreamedResponse(
        Stream<List<int>>.value(utf8.encode(jsonEncode(payload))),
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

Map<String, dynamic> _todayRow(
  String id,
  String title,
  DateTime at, {
  bool completed = false,
  String? location,
  String? note,
}) {
  return <String, dynamic>{
    "taskId": id,
    "title": title,
    "at": _iso(at),
    "completed": completed,
    if (location != null) "location": location,
    if (note != null) "note": note,
  };
}

Map<String, dynamic> _next7Item(
  String id,
  String title,
  DateTime at, {
  String? location,
  String? note,
  String? pillLabel,
}) {
  return <String, dynamic>{
    "taskId": id,
    "title": title,
    "at": _iso(at),
    if (location != null) "location": location,
    if (note != null) "note": note,
    if (pillLabel != null) "pillLabel": pillLabel,
  };
}

Map<String, dynamic> _prepCard(
  String id,
  String title,
  DateTime at,
  DateTime departAt, {
  required int departMinutes,
  bool urgent = false,
  String? location,
  String? note,
}) {
  return <String, dynamic>{
    "taskId": id,
    "title": title,
    "at": _iso(at),
    if (location != null) "location": location,
    if (note != null) "note": note,
    "departAt": _iso(departAt),
    "departMinutes": departMinutes,
    "urgent": urgent,
  };
}

Map<String, dynamic> _board({
  List<Map<String, dynamic>> today = const <Map<String, dynamic>>[],
  List<Map<String, dynamic>> next7 = const <Map<String, dynamic>>[],
  int? next7Total,
  Map<String, dynamic>? prep,
  List<Map<String, dynamic>> importantDays = const <Map<String, dynamic>>[],
  List<Map<String, dynamic>> pending = const <Map<String, dynamic>>[],
  int? pendingTotal,
  List<String> slotOrder = const <String>["next7"],
}) {
  return <String, dynamic>{
    "generatedAt": _iso(DateTime(2026, 12, 19, 16, 42)),
    "timezone": "Asia/Shanghai",
    "today": today,
    "next7": <String, dynamic>{
      "total": next7Total ?? next7.length,
      "items": next7,
    },
    "prep": prep,
    "importantDays": importantDays,
    "pending": <String, dynamic>{
      "total": pendingTotal ?? pending.length,
      "items": pending,
    },
    "slotOrder": slotOrder,
  };
}

/// 原始任务列表（只给二级「全部日程」页用）。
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
  ];
}

/// 服务端看板的样例返回（对应旧端上派生场景的同一份事实，2026-12-19 16:42）。
///
/// 2026-12-25 契约夹具单一来源：直接读仓库共享夹具
/// `shared/fixtures/schedule-board.fixture.json`（由服务端 buildScheduleBoard
/// 用固定输入生成；服务端契约测试断言实现输出字段集 == 本夹具）。服务端改字段
/// 而客户端解析没跟上时，服务端契约测试与这里的 widget 解析都会红。
Map<String, dynamic> _sampleBoard() {
  final String raw = File("../../shared/fixtures/schedule-board.fixture.json").readAsStringSync();
  final Map<String, dynamic> root = jsonDecode(raw) as Map<String, dynamic>;
  return (root["board"] as Map).cast<String, dynamic>();
}

void _useDevice(WidgetTester tester) {
  tester.view.physicalSize = const Size(390, 844);
  tester.view.devicePixelRatio = 1.0;
  addTearDown(tester.view.reset);
}

Widget _wrap(
  Map<String, dynamic> board, {
  List<Map<String, dynamic>> tasks = const <Map<String, dynamic>>[],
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
          client: _MockScheduleHttp(board, tasks: tasks),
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
    await tester.pumpWidget(_wrap(_sampleBoard(), now: () => defaultNow));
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
    await tester.pumpWidget(_wrap(_sampleBoard(), now: () => defaultNow));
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
    await tester.pumpWidget(_wrap(_sampleBoard(), now: () => defaultNow));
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
    await tester.pumpWidget(_wrap(_sampleBoard(), now: () => defaultNow));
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

  testWidgets("下方轮播卡位：默认第一张「近日要事」按服务端顺序渲染，共 4 张",
      (WidgetTester tester) async {
    _useDevice(tester);
    await tester.pumpWidget(_wrap(_sampleBoard(), now: () => defaultNow));
    await tester.pumpAndSettle();

    expect(find.text("近日要事"), findsOneWidget);
    expect(find.text("2 件"), findsOneWidget);
    // 服务端已按「行动线索优先 + 时间升序」排好：平安夜聚餐在车险之前
    expect(find.text("平安夜 · 家庭聚餐"), findsOneWidget);
    expect(find.text("还有 5 天 · 订餐厅还没定"), findsOneWidget);
    expect(find.text("让它订"), findsOneWidget);
    expect(find.text("车险到期续保"), findsOneWidget);
    expect(find.text("还有 2 天 · 去年 4,200 元"), findsOneWidget);
    // 重要的日子 / 待定时间 不进近日要事（由服务端分组）
    expect(find.text("妈妈生日"), findsNothing);
    expect(find.text("周末请爸妈吃饭"), findsNothing);
  });

  testWidgets("近日要事：超过 4 条改为卡内上下滑窗，不撑高卡片", (WidgetTester tester) async {
    _useDevice(tester);
    DateTime at(int day, int hour, int minute) =>
        DateTime(2026, 12, day, hour, minute);
    final List<Map<String, dynamic>> many = <Map<String, dynamic>>[
      _next7Item("n1", "牙医复诊", at(20, 10, 0)),
      _next7Item("n2", "车险到期续保", at(21, 10, 0)),
      _next7Item("n3", "部门例会", at(22, 10, 0)),
      _next7Item("n4", "取干洗衣服", at(23, 10, 0)),
      _next7Item("n5", "健身私教课", at(24, 10, 0)),
      _next7Item("n6", "交电费", at(25, 10, 0)),
    ];
    await tester.pumpWidget(_wrap(_board(next7: many), now: () => defaultNow));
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

  testWidgets("待定时间 / 重要的日子 / 出门准备卡按服务端看板渲染，自动轮播依次切换",
      (WidgetTester tester) async {
    _useDevice(tester);
    await tester.pumpWidget(_wrap(
      _sampleBoard(),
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
    final Map<String, dynamic> board = _sampleBoard();
    board["slotOrder"] = <String>["prep", "next7", "mem", "todo"];
    (board["prep"] as Map<String, dynamic>)["urgent"] = true;
    await tester.pumpWidget(_wrap(board, now: () => nearNow));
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

  testWidgets("出门准备按服务端给出的出发时刻与预留分钟渲染（机场 90 分钟）",
      (WidgetTester tester) async {
    _useDevice(tester);
    final DateTime morning = DateTime(2026, 12, 19, 8, 0);
    final Map<String, dynamic> board = _board(
      today: <Map<String, dynamic>>[
        _todayRow("a0", "晨会", DateTime(2026, 12, 19, 7, 0), completed: true),
        _todayRow("a1", "飞北京", DateTime(2026, 12, 19, 10, 0),
            location: "贵阳龙洞堡机场 T3", note: "值机别误了"),
        _todayRow("a2", "英语打卡", DateTime(2026, 12, 19, 20, 30)),
      ],
      prep: _prepCard(
        "a1",
        "飞北京",
        DateTime(2026, 12, 19, 10, 0),
        DateTime(2026, 12, 19, 8, 30),
        departMinutes: 90,
        urgent: true,
        location: "贵阳龙洞堡机场 T3",
        note: "值机别误了",
      ),
      slotOrder: <String>["prep", "next7"],
    );
    await tester.pumpWidget(_wrap(board, now: () => morning));
    await tester.pumpAndSettle();

    expect(find.text("出门准备"), findsOneWidget);
    expect(find.text("08:30"), findsOneWidget);
    expect(find.text("预留 90 分钟 · 08:30 出发，10:00 到贵阳龙洞堡机场 T3"), findsOneWidget);
    expect(find.text("提前 90 分钟出发，08:30 出门"), findsOneWidget);
  });

  testWidgets("出门准备优先采用服务端提醒策略的出发提前量", (WidgetTester tester) async {
    _useDevice(tester);
    final DateTime now = DateTime(2026, 12, 19, 17, 40);
    final Map<String, dynamic> board = _board(
      today: <Map<String, dynamic>>[
        _todayRow("s0", "客户电话会", DateTime(2026, 12, 19, 14, 0),
            completed: true),
        _todayRow("s1", "和小林吃晚饭", DateTime(2026, 12, 19, 18, 30),
            location: "一坐一忘 · 云岩区"),
        _todayRow("s2", "英语打卡", DateTime(2026, 12, 19, 20, 30)),
      ],
      prep: _prepCard(
        "s1",
        "和小林吃晚饭",
        DateTime(2026, 12, 19, 18, 30),
        DateTime(2026, 12, 19, 17, 55),
        departMinutes: 35,
        urgent: true,
        location: "一坐一忘 · 云岩区",
      ),
      slotOrder: <String>["prep", "next7"],
    );
    await tester.pumpWidget(_wrap(board, now: () => now));
    await tester.pumpAndSettle();

    expect(find.text("出门准备"), findsOneWidget);
    expect(find.text("17:55"), findsOneWidget);
    expect(find.text("预留 35 分钟 · 17:55 出发，18:30 到一坐一忘"), findsOneWidget);
    expect(find.text("提前 35 分钟出发，17:55 出门"), findsOneWidget);
  });

  testWidgets("非前台 tab 不自动轮播", (WidgetTester tester) async {
    _useDevice(tester);
    await tester.pumpWidget(_wrap(
      _sampleBoard(),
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
      _sampleBoard(),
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
    await tester.pumpWidget(_wrap(
      _sampleBoard(),
      tasks: _sampleTasks(),
      now: () => defaultNow,
    ));
    await tester.pumpAndSettle();
    await tester.tap(find.text("查看全部日程"));
    await tester.pumpAndSettle();
    expect(find.text("全部日程"), findsOneWidget);
    expect(find.text("4 件安排"), findsOneWidget);
  });

  testWidgets("refresh() 重拉：服务端看板变化后首页文案同步更新；空数据落空态",
      (WidgetTester tester) async {
    _useDevice(tester);
    final Map<String, dynamic> board = _board(
      today: <Map<String, dynamic>>[
        _todayRow("t1", "项目评审会", DateTime(2026, 12, 19, 18, 0)),
      ],
    );
    final GlobalKey<MobileSchedulePageState> key =
        GlobalKey<MobileSchedulePageState>();
    await tester.pumpWidget(_wrap(board, key: key, now: () => defaultNow));
    await tester.pumpAndSettle();
    expect(find.text("项目评审会"), findsOneWidget);
    expect(find.text("近几天没有要事"), findsOneWidget);

    board["next7"] = <String, dynamic>{
      "total": 1,
      "items": <Map<String, dynamic>>[
        _next7Item("t2", "牙医复诊", DateTime(2026, 12, 21, 10, 0)),
      ],
    };
    key.currentState!.refresh();
    await tester.pumpAndSettle();
    expect(find.text("牙医复诊"), findsOneWidget);
    expect(find.text("还有 2 天"), findsOneWidget);
  });

  testWidgets("今天没有安排时 hero 显示空态引导", (WidgetTester tester) async {
    _useDevice(tester);
    await tester.pumpWidget(_wrap(
      _board(),
      now: () => defaultNow,
    ));
    await tester.pumpAndSettle();
    expect(find.text("今天没有安排"), findsOneWidget);
    expect(find.textContaining("已完成 0 / 0"), findsOneWidget);
  });
}