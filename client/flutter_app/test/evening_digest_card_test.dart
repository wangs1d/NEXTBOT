// 明日速览卡单测（2026-12-02 完整恢复口径）：日程/DDL/重要日子重新上卡。
// 卡面按块还原服务端 EveningDigest 的事实，与问答面同一份数据——
// 这里逐块钉死渲染口径（时刻两列、「截止/已过」前缀、daysUntil 标签）。
import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/chat/evening_digest_card.dart";

void main() {
  Future<void> pumpCard(
      WidgetTester tester, Map<String, dynamic> digest) async {
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: SingleChildScrollView(child: EveningDigestCard(digest: digest)),
        ),
      ),
    );
    await tester.pump();
  }

  testWidgets("完整载荷：日程/DDL/重要日子/天气/闲聊逐块渲染", (WidgetTester tester) async {
    await pumpCard(tester, <String, dynamic>{
      "date": "2026-12-02",
      "narrationText": "别忘了明天 15:00 前要交的《数据结构作业》。",
      "tomorrowSchedule": <Map<String, dynamic>>[
        <String, dynamic>{"id": "s1", "title": "项目周会", "time": "09:30"},
        <String, dynamic>{"id": "s2", "title": "下午茶"}, // 无时刻的项也要出
      ],
      "deadlineReminders": <Map<String, dynamic>>[
        <String, dynamic>{
          "id": "schedule:d1",
          "title": "交数据结构作业",
          "dueAt": "2026-12-03T15:00:00",
          "overdue": false,
          "dayDiff": 1,
        },
        <String, dynamic>{
          "id": "ingest:d2",
          "title": "交周报",
          "dueAt": "2026-12-02T18:00:00",
          "overdue": true,
          "dayDiff": 0,
        },
      ],
      "importantDays": <Map<String, dynamic>>[
        <String, dynamic>{
          "id": "k1",
          "name": "妈妈",
          "type": "birthday",
          "daysUntil": 1
        },
        <String, dynamic>{
          "id": "k2",
          "name": "结婚纪念日",
          "type": "anniversary",
          "daysUntil": 5,
        },
      ],
      "tomorrowWeather": <String, dynamic>{
        "text": "雷暴",
        "minC": 17,
        "maxC": 23,
        "rainWindowLabel": "下午 14–17 点",
        "alerts": <String>["雷暴"],
      },
      "chatLines": <String>["今天聊到的游记我记下了。"],
      "rhythmReport": <String>["这周平均 23:40 入睡，比上周晚了半小时。"],
    });

    // 头部：明日标签由 date+1 推导
    expect(find.text("明日速览"), findsOneWidget);
    expect(find.text("明天 12月3日 周四"), findsOneWidget);
    // 文案
    expect(find.textContaining("别忘了明天 15:00 前要交的"), findsOneWidget);
    // 日程块：时刻两列；无时刻项只出标题
    expect(find.text("明天安排"), findsOneWidget);
    expect(find.text("09:30"), findsOneWidget);
    expect(find.text("项目周会"), findsOneWidget);
    expect(find.text("下午茶"), findsOneWidget);
    // DDL 块：「截止/已过」前缀 + HH:mm；已过的用前缀区分
    expect(find.text("要交的"), findsOneWidget);
    expect(find.text("截止 15:00"), findsOneWidget);
    expect(find.text("已过 18:00"), findsOneWidget);
    // 重要日子：daysUntil 标签；名字已含类型尾缀不叠「的生日」
    expect(find.text("特别日子"), findsOneWidget);
    expect(find.text("明天"), findsOneWidget);
    expect(find.text("妈妈的生日"), findsOneWidget);
    expect(find.text("5 天后"), findsOneWidget);
    expect(find.text("结婚纪念日"), findsOneWidget);
    // 天气块
    expect(find.text("雷暴预警"), findsOneWidget);
    expect(find.text("17~23°"), findsOneWidget);
    // 闲聊 + 作息
    expect(find.textContaining("游记我记下了"), findsOneWidget);
    expect(find.textContaining("这周平均 23:40 入睡"), findsOneWidget);
  });

  testWidgets("旧载荷缺结构化键：只渲染文案 + 天气，不崩", (WidgetTester tester) async {
    await pumpCard(tester, <String, dynamic>{
      "date": "2026-11-28",
      "narrationText": "明天有小雨，记得带伞。",
      "tomorrowWeather": <String, dynamic>{
        "text": "小雨",
        "minC": 15,
        "maxC": 19,
        "alerts": <String>[],
      },
    });
    expect(find.text("明日速览"), findsOneWidget);
    expect(find.text("小雨"), findsOneWidget);
    expect(find.text("15~19°"), findsOneWidget);
    expect(find.text("明天安排"), findsNothing);
    expect(find.text("要交的"), findsNothing);
    expect(find.text("特别日子"), findsNothing);
  });
}
