// 临时截图渲染（视觉核对用，交付前删除）。
library;

import "dart:convert";
import "dart:io";
import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter/rendering.dart";
import "package:flutter/services.dart";
import "package:flutter_test/flutter_test.dart";
import "package:http/http.dart" as http;
import "package:http/testing.dart";
import "package:path_provider_platform_interface/path_provider_platform_interface.dart";
import "package:nextbot/core/services/agent_name_store.dart";
import "package:nextbot/mobile_ui/mobile_goal_mode_page.dart";
import "package:nextbot/mobile_ui/mobile_theme.dart";

import "helpers/temp_path_provider.dart";

Future<void> _loadFonts() async {
  final FontLoader mi = FontLoader("MiSans");
  mi.addFont(rootBundle.load("assets/fonts/MiSans-Semibold.otf"));
  await mi.load();
  final File icons = File(
      r"D:\flutter\bin\cache\artifacts\material_fonts\materialicons-regular.otf");
  if (icons.existsSync()) {
    final FontLoader m = FontLoader("MaterialIcons");
    m.addFont(
        Future<ByteData>.value(ByteData.view(icons.readAsBytesSync().buffer)));
    await m.load();
  }
}

MockClient _makeClient() {
  final int now = DateTime.now().millisecondsSinceEpoch;
  final Map<String, dynamic> goals = <String, dynamic>{
    "ok": true,
    "view": <String, dynamic>{
      "items": <dynamic>[
        <String, dynamic>{
          "source": "goal",
          "id": "g1",
          "title": "三个月内搬到东站附近",
          "status": "watching",
          "kind": "plan",
          "progress": "1/4 步，当前「筛房源并挑 5 个候选」",
          "needsUser": false,
          "successCriteria": "房源、合同、搬家时间都落定",
        },
        <String, dynamic>{
          "source": "goal",
          "id": "g2",
          "title": "把游泳稳住每周两次",
          "status": "ready",
          "kind": "preexec",
          "progress": "练习计划已准备，等你确认时间段",
          "needsUser": true,
          "successCriteria": "连续四周每周游两次",
        },
        <String, dynamic>{
          "source": "goal",
          "id": "g3",
          "title": "看完《置身事内》并整理笔记",
          "status": "watching",
          "kind": "track",
          "progress": "每天读 2 章，已读完 6/12 章",
          "needsUser": false,
          "successCriteria": "12 章读完且笔记整理完",
        },
        <String, dynamic>{
          "source": "goal",
          "id": "g4",
          "title": "学做红烧肉",
          "status": "done",
          "kind": "plan",
          "progress": "3/3 步",
          "needsUser": false,
          "successCriteria": "独立做一次且不糊锅",
        },
        <String, dynamic>{
          "source": "goal",
          "id": "g5",
          "title": "每天晨跑三公里",
          "status": "expired",
          "kind": "track",
          "needsUser": false,
          "successCriteria": "连续 21 天打卡",
        },
      ],
    },
  };
  final Map<String, dynamic> ideas = <String, dynamic>{
    "ok": true,
    "ideas": <dynamic>[
      <String, dynamic>{
        "text": "这周晚饭可以多在家做，外卖支出比上周多了 126 元",
        "at": now - 3600 * 1000,
      },
      <String, dynamic>{
        "text": "东站附近的房源这周新上了 3 套在预算内的",
        "at": now - 5 * 3600 * 1000,
      },
    ],
  };
  return MockClient((http.Request req) async {
    final String path = req.url.path;
    Map<String, dynamic> body = <String, dynamic>{"ok": true};
    if (path.endsWith("/goals/view")) {
      body = goals;
    } else if (path.endsWith("/goals/ideas")) {
      body = ideas;
    }
    return http.Response(jsonEncode(body), 200, headers: <String, String>{
      "content-type": "application/json; charset=utf-8"
    });
  });
}

void main() {
  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    PathProviderPlatform.instance = TempPathProviderPlatform();
    await _loadFonts();
  });

  final List<(String, bool, GoalSection)> cases = <(String, bool, GoalSection)>[
    ("goal_tab_goals_dark", true, GoalSection.goals),
    ("goal_tab_goals_light", false, GoalSection.goals),
    ("goal_tab_ideas_dark", true, GoalSection.ideas),
    ("goal_tab_done_dark", true, GoalSection.done),
  ];

  for (final (String name, bool dark, GoalSection section) in cases) {
    testWidgets("render $name", (WidgetTester tester) async {
      AgentNameStore.instance.name.value = "king";
      tester.view.physicalSize = const Size(390, 844);
      tester.view.devicePixelRatio = 1.0;
      tester.view.padding = const FakeViewPadding(top: 44, bottom: 34);
      addTearDown(tester.view.reset);

      final GlobalKey boundary = GlobalKey();
      await tester.pumpWidget(MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: ThemeData(
          brightness: dark ? Brightness.dark : Brightness.light,
          fontFamily: "MiSans",
          scaffoldBackgroundColor: Colors.transparent,
        ),
        home: RepaintBoundary(
          key: boundary,
          child: Builder(builder: (BuildContext ctx) {
            return ColoredBox(
              color: dark
                  ? const Color(0xFF171717)
                  : MobileTheme.of(ctx).background,
              child: MobileGoalModePage(
                client: _makeClient(),
                agentName: "king",
                initialSection: section,
                onCreateGoal: () {},
                onOpenProfile: () {},
              ),
            );
          }),
        ),
      ));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 120));
      await tester.pump(const Duration(milliseconds: 500));

      await tester.runAsync(() async {
        final RenderRepaintBoundary rb =
            boundary.currentContext!.findRenderObject()!
                as RenderRepaintBoundary;
        final ui.Image image = await rb.toImage(pixelRatio: 3.0);
        final ByteData? bytes =
            await image.toByteData(format: ui.ImageByteFormat.png);
        final Directory dir = Directory(".screenshots/goal-preview");
        if (!dir.existsSync()) dir.createSync(recursive: true);
        File("${dir.path}/$name.png")
            .writeAsBytesSync(bytes!.buffer.asUint8List());
      });
    });
  }
}