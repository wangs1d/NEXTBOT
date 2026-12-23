import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/utils/agent_result_parser.dart";
import "package:nextbot/features/chat/agent_result_card.dart";
import "package:nextbot/features/chat/agent_action_choice_card.dart";
import "package:nextbot/features/chat/idea_suggestion_card.dart";

/// 想法建议卡（2026-12-20）：想法从动态页撤出，主界面以主动消息卡片发放。
///
/// 锁住的契约：
///   1. 卡面 = 「想法」+ 正文 + 描边「让它去办」；
///   2. 点击「让它去办」→ 把 cardAction=idea.delegate 的动作交回宿主（card.action 通道）；
///   3. 经 AgentResultCard 分发时不会被降级成通用按钮卡（cardOwnsChrome）；
///   4. 已接下态（无 actions + footer）显示说明文案，不再出按钮。
Widget _host(Widget child) {
  return MaterialApp(
    home: Scaffold(
      backgroundColor: const Color(0xFFF7F7F8),
      body: Center(
        child: SizedBox(width: 390, child: SingleChildScrollView(child: child)),
      ),
    ),
  );
}

AgentResultData _pendingCard() {
  return AgentResultData.fromJson(<String, dynamic>{
    "cardId": "idea_idea_abc",
    "cardType": "idea_suggestion",
    "title": "这周外卖偏多，晚饭可以多在家做",
    "items": <dynamic>[],
    "footer": "",
    "actions": <dynamic>[
      <String, dynamic>{
        "id": "idea_delegate",
        "label": "让它去办",
        "variant": "primary",
        "payload": <String, dynamic>{
          "cardAction": "idea.delegate",
          "text": "这周外卖偏多，晚饭可以多在家做",
          "ideaId": "idea_abc",
          "topic": "饮食",
          "createdAt": DateTime.now().millisecondsSinceEpoch,
        },
      },
    ],
    "extra": <String, dynamic>{
      "idea": <String, dynamic>{
        "id": "idea_abc",
        "text": "这周外卖偏多，晚饭可以多在家做",
        "topic": "饮食",
        "createdAt": DateTime.now().millisecondsSinceEpoch,
        "acted": false,
      },
    },
  });
}

void main() {
  testWidgets("想法卡：显示正文与「让它去办」，点击回传 idea.delegate 动作", (WidgetTester tester) async {
    final List<AgentResultAction> tapped = <AgentResultAction>[];
    final AgentResultData data = _pendingCard();
    await tester.pumpWidget(_host(IdeaSuggestionCard(
      data: data,
      onUserAction: (AgentResultAction a, {required AgentResultData cardData}) => tapped.add(a),
    )));
    await tester.pumpAndSettle();

    // 2026-12-21：卡面不再写「想法」这个名字，只留灯泡徽标。
    expect(find.text("想法"), findsNothing);
    expect(find.text("这周外卖偏多，晚饭可以多在家做"), findsOneWidget);
    expect(find.text("让它去办"), findsOneWidget);

    await tester.tap(find.text("让它去办"));
    await tester.pump();
    expect(tapped.length, 1);
    expect(tapped.first.payload["cardAction"], "idea.delegate");
    expect(tapped.first.payload["ideaId"], "idea_abc");
    // 待点态：按钮换成「派发中」，防连点
    expect(find.text("让它去办"), findsNothing);
    expect(find.text("派发中"), findsOneWidget);
  });

  testWidgets("想法卡经 AgentResultCard 分发：走自绘卡而不是通用按钮卡", (WidgetTester tester) async {
    final AgentResultData data = _pendingCard();
    await tester.pumpWidget(_host(AgentResultCard(data: data)));
    await tester.pumpAndSettle();
    expect(find.byType(IdeaSuggestionCard), findsOneWidget);
    expect(find.byType(AgentActionChoiceCard), findsNothing);
    expect(find.text("让它去办"), findsOneWidget);
  });

  testWidgets("已接下态：显示「已接下，办好会告诉你」，不再有按钮", (WidgetTester tester) async {
    final AgentResultData data = AgentResultData.fromJson(<String, dynamic>{
      "cardId": "idea_idea_abc",
      "cardType": "idea_suggestion",
      "title": "这周外卖偏多，晚饭可以多在家做",
      "footer": "已接下，办好会告诉你",
      "actions": <dynamic>[],
      "extra": <String, dynamic>{
        "idea": <String, dynamic>{
          "id": "idea_abc",
          "text": "这周外卖偏多，晚饭可以多在家做",
          "createdAt": DateTime.now().millisecondsSinceEpoch,
          "acted": true,
          "taskId": "task_123",
        },
      },
    });
    await tester.pumpWidget(_host(IdeaSuggestionCard(data: data)));
    await tester.pumpAndSettle();
    expect(find.text("已接下，办好会告诉你"), findsOneWidget);
    expect(find.text("让它去办"), findsNothing);
  });
}