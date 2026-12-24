// 日程页 v8 真实应用渲染图（golden 截图）：
//   flutter test test/render_schedule_preview_test.dart --update-goldens
// 输出 test/goldens/schedule_v8_*.png（1170x2532，390x844 @3x）。
library;

import "dart:convert";
import "dart:io";
import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter/rendering.dart";
import "package:flutter/services.dart";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";
import "package:nextbot/core/services/agent_name_store.dart";
import "package:nextbot/core/services/schedule_api_client.dart";
import "package:nextbot/features/chat/digital_human_rtc_view.dart";
import "package:nextbot/mobile_ui/mobile_schedule_page.dart";

import "helpers/temp_path_provider.dart";

Future<void> _loadFonts() async {
  final FontLoader mi = FontLoader("MiSans");
  mi.addFont(rootBundle.load("assets/fonts/MiSans-Semibold.otf"));
  await mi.load();
  final File icons =
      File(r"D:\flutter\bin\cache\artifacts\material_fonts\materialicons-regular.otf");
  if (icons.existsSync()) {
    final FontLoader m = FontLoader("MaterialIcons");
    m.addFont(Future<ByteData>.value(
        ByteData.view(icons.readAsBytesSync().buffer)));
    await m.load();
  }
}

class _MockScheduleHttp extends http.BaseClient {
  _MockScheduleHttp(this.board, {this.tasks = const <Map<String, dynamic>>[]});
  final Map<String, dynamic> board;
  final List<Map<String, dynamic>> tasks;

  @override
  Future<http.StreamedResponse> send(http.BaseRequest request) async {
    Map<String, dynamic>? payload;
    if (request.url.path.endsWith("/schedule/board")) {
      payload = <String, dynamic>{"ok": true, "board": board};
    } else if (request.url.path.endsWith("/schedule/tasks")) {
      payload = <String, dynamic>{"ok": true, "tasks": tasks};
    }
    if (payload == null) {
      return http.StreamedResponse(
        Stream<List<int>>.value(utf8.encode("not found")),
        404,
        request: request,
      );
    }
    return http.StreamedResponse(
      Stream<List<int>>.value(utf8.encode(jsonEncode(payload))),
      200,
      headers: const <String, String>{
        "content-type": "application/json; charset=utf-8",
      },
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
        status: "completed",
        description: "会议纪要和待办都整理好了",
        fired: true),
    _task("t3", "和小林吃晚饭", at(19, 18, 30),
        location: "一坐一忘 · 云岩区",
        description: "管家已订好 2 人位，18:05 出发刚好"),
    _task("t4", "英语打卡 30 分钟", at(19, 20, 30)),
    _task("t5", "周末请爸妈吃饭", at(20, 12, 0),
        description: "来自 12/16 的对话 · 还没定时间"),
    _task("t6", "车险到期续保", at(21, 10, 0),
        description: "去年 4,200 元"),
    _task("t7", "和小林约看展", at(22, 15, 0),
        description: "来自 12/18 的对话 · 还没定日子"),
    _task("t8", "妈妈生日", at(24, 9, 0),
        description: "礼物还没准备，要不要一起想想？\n上次送她的围巾她很喜欢，这次可以换样别的。"),
    _task("t9", "平安夜 · 家庭聚餐", at(24, 18, 0),
        description: "订餐厅还没定"),
    _task("t10", "信用卡还款 ¥1,860", at(31, 10, 0),
        description: "本期账单已出"),
  ];
}

/// 服务端看板样例（2026-12-24 起首页读 `/schedule/board`）。
Map<String, dynamic> _sampleBoard() {
  DateTime at(int day, int hour, int minute) =>
      DateTime(2026, 12, day, hour, minute);
  Map<String, dynamic> row(String id, String title, DateTime t,
          {bool done = false, String? loc, String? note}) =>
      <String, dynamic>{
        "taskId": id,
        "title": title,
        "at": _iso(t),
        "completed": done,
        if (loc != null) "location": loc,
        if (note != null) "note": note,
      };
  Map<String, dynamic> item(String id, String title, DateTime t,
          {String? loc, String? note, String? pill}) =>
      <String, dynamic>{
        "taskId": id,
        "title": title,
        "at": _iso(t),
        if (loc != null) "location": loc,
        if (note != null) "note": note,
        if (pill != null) "pillLabel": pill,
      };
  return <String, dynamic>{
    "generatedAt": _iso(at(19, 16, 42)),
    "timezone": "Asia/Shanghai",
    "today": <Map<String, dynamic>>[
      row("t1", "晨会同步", at(19, 9, 30), done: true),
      row("t2", "客户电话会", at(19, 14, 0),
          done: true, note: "会议纪要和待办都整理好了"),
      row("t3", "和小林吃晚饭", at(19, 18, 30),
          loc: "一坐一忘 · 云岩区", note: "管家已订好 2 人位，18:05 出发刚好"),
      row("t4", "英语打卡 30 分钟", at(19, 20, 30)),
    ],
    "next7": <String, dynamic>{
      "total": 2,
      "items": <Map<String, dynamic>>[
        item("t9", "平安夜 · 家庭聚餐", at(24, 18, 0),
            note: "订餐厅还没定", pill: "让它订"),
        item("t6", "车险到期续保", at(21, 10, 0), note: "去年 4,200 元"),
      ],
    },
    "prep": <String, dynamic>{
      "taskId": "t3",
      "title": "和小林吃晚饭",
      "at": _iso(at(19, 18, 30)),
      "location": "一坐一忘 · 云岩区",
      "note": "管家已订好 2 人位，18:05 出发刚好",
      "departAt": _iso(at(19, 18, 5)),
      "departMinutes": 25,
      "urgent": false,
    },
    "importantDays": <Map<String, dynamic>>[
      <String, dynamic>{
        "id": "d1",
        "name": "妈妈",
        "type": "birthday",
        "date": "12-24",
        "daysUntil": 5,
        "relationship": "母亲",
        "notes": "礼物还没准备，要不要一起想想？\n上次送她的围巾她很喜欢，这次可以换样别的。",
        "label": "妈妈生日",
      },
    ],
    "pending": <String, dynamic>{
      "total": 2,
      "items": <Map<String, dynamic>>[
        <String, dynamic>{
          "taskId": "t5",
          "title": "周末请爸妈吃饭",
          "note": "来自 12/16 的对话 · 还没定时间",
          "createdAt": _iso(at(16, 10, 0)),
        },
        <String, dynamic>{
          "taskId": "t7",
          "title": "和小林约看展",
          "note": "来自 12/18 的对话 · 还没定日子",
          "createdAt": _iso(at(18, 10, 0)),
        },
      ],
    },
    "slotOrder": <String>["next7", "prep", "mem", "todo"],
  };
}

Future<void> _shoot(
  WidgetTester tester, {
  required bool dark,
  required DateTime now,
  required String state,
  String? tapText,
  List<Map<String, dynamic>>? tasksOverride,
  Map<String, dynamic>? boardOverride,
}) async {
  AgentNameStore.instance.name.value = "king";
  tester.view.physicalSize = const Size(1170, 2532);
  tester.view.devicePixelRatio = 3.0;
  tester.view.padding = const FakeViewPadding(top: 132, bottom: 102);
  addTearDown(tester.view.reset);

  final List<Map<String, dynamic>> tasks = tasksOverride ?? _sampleTasks();
  final Map<String, dynamic> board = boardOverride ?? _sampleBoard();
  await tester.pumpWidget(MaterialApp(
    debugShowCheckedModeBanner: false,
    theme: ThemeData(
      brightness: dark ? Brightness.dark : Brightness.light,
      fontFamily: "MiSans",
      scaffoldBackgroundColor: Colors.transparent,
    ),
    home: RepaintBoundary(
      key: const ValueKey<String>("schedule_shot"),
      child: ColoredBox(
      color: dark ? const Color(0xFF121214) : const Color(0xFFF7F7F8),
      child: Material(
        color: Colors.transparent,
        child: SafeArea(
          top: true,
          bottom: false,
          child: Padding(
            padding: const EdgeInsets.only(bottom: 76),
            child: MobileSchedulePage(
              scheduleApi: ScheduleApiClient(
                baseUrl: "http://localhost:3000",
                client: _MockScheduleHttp(board, tasks: tasks),
              ),
              sessionId: "preview-actor",
              agentName: "king",
              now: () => now,
              enableAutoRotate: false,
              onGoToChat: () {},
            ),
          ),
        ),
      ),
    ),
    ),
  ));
  await tester.pumpAndSettle();
  if (tapText != null) {
    await tester.tap(find.text(tapText));
    await tester.pumpAndSettle();
  }
  // 用 runAsync 做真实光栅化，按 3x 输出 1170x2532（matchesGoldenFile 只有 1x）。
  const Key shotKey = ValueKey<String>("schedule_shot");
  await tester.runAsync(() async {
    final RenderRepaintBoundary rb = tester.renderObject<RenderRepaintBoundary>(
      find.byKey(shotKey),
    );
    final ui.Image image = await rb.toImage(pixelRatio: 3.0);
    final ByteData? bytes =
        await image.toByteData(format: ui.ImageByteFormat.png);
    final Directory dir = Directory("test/goldens");
    if (!dir.existsSync()) dir.createSync(recursive: true);
    File("${dir.path}/schedule_v8_${dark ? "dark" : "light"}_$state.png")
        .writeAsBytesSync(bytes!.buffer.asUint8List());
    image.dispose();
  });
}

void main() {
  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    DigitalHumanRtcView.globallyEnabled = false;
    PathProviderPlatform.instance = TempPathProviderPlatform();
    await _loadFonts();
  });

  testWidgets("render schedule dark default", (WidgetTester tester) async {
    await _shoot(tester,
        dark: true, now: DateTime(2026, 12, 19, 16, 42), state: "default");
  });
  testWidgets("render schedule light default", (WidgetTester tester) async {
    await _shoot(tester,
        dark: false, now: DateTime(2026, 12, 19, 16, 42), state: "default");
  });
  testWidgets("render schedule dark past", (WidgetTester tester) async {
    await _shoot(tester,
        dark: true,
        now: DateTime(2026, 12, 19, 16, 42),
        state: "past",
        tapText: "客户电话会");
  });
  testWidgets("render schedule dark prep", (WidgetTester tester) async {
    await _shoot(tester,
        dark: true, now: DateTime(2026, 12, 19, 17, 47), state: "prep");
  });
  testWidgets("render schedule light prep", (WidgetTester tester) async {
    await _shoot(tester,
        dark: false, now: DateTime(2026, 12, 19, 17, 47), state: "prep");
  });
  testWidgets("render schedule dark many7", (WidgetTester tester) async {
    DateTime at(int day, int hour, int minute) =>
        DateTime(2026, 12, day, hour, minute);
    final List<Map<String, dynamic>> many = _sampleTasks()
      ..addAll(<Map<String, dynamic>>[
        _task("m1", "牙医复诊", at(20, 10, 30), location: "市口腔医院 · 云岩区"),
        _task("m2", "部门例会", at(22, 10, 0)),
        _task("m3", "取干洗衣服", at(23, 18, 0), description: "顺路带回来"),
        _task("m4", "健身私教课", at(25, 19, 0), description: "提前 10 分钟到店"),
        _task("m5", "交电费", at(26, 12, 0)),
      ]);
    Map<String, dynamic> item(String id, String title, DateTime t,
            {String? loc, String? note, String? pill}) =>
        <String, dynamic>{
          "taskId": id,
          "title": title,
          "at": _iso(t),
          if (loc != null) "location": loc,
          if (note != null) "note": note,
          if (pill != null) "pillLabel": pill,
        };
    final Map<String, dynamic> board = _sampleBoard();
    board["next7"] = <String, dynamic>{
      "total": 7,
      "items": <Map<String, dynamic>>[
        item("t9", "平安夜 · 家庭聚餐", at(24, 18, 0),
            note: "订餐厅还没定", pill: "让它订"),
        item("m1", "牙医复诊", at(20, 10, 30), loc: "市口腔医院 · 云岩区"),
        item("t6", "车险到期续保", at(21, 10, 0), note: "去年 4,200 元"),
        item("m2", "部门例会", at(22, 10, 0)),
        item("m3", "取干洗衣服", at(23, 18, 0), note: "顺路带回来"),
        item("m4", "健身私教课", at(25, 19, 0), note: "提前 10 分钟到店"),
        item("m5", "交电费", at(26, 12, 0)),
      ],
    };
    await _shoot(tester,
        dark: true,
        now: DateTime(2026, 12, 19, 16, 42),
        state: "many7",
        tasksOverride: many,
        boardOverride: board);
  });
}