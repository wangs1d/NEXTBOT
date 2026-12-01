import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/models/chat_models.dart";
import "package:nextbot/features/chat/chat_page.dart";

/// 回归：对话内容不得随「输入区状态变化」上下浮动。
///
/// 根因（2026-12-01 定位）：消息列表是 reverse 列表，内容锚在**视口底边**；
/// 输入区又是 Column 的固有高度成员。输入区里任何一个 0↔N 的高度跳变都会
/// 改变视口高度，把整屏历史 1:1 平移——实测状态条出现一次位移 39px，
/// 且滚动 pixels 纹丝不动（是布局位移，不是滚动）。
///
/// 修复：状态条 / 推荐条 / 语音提示收进同一条恒定高度的槽（互斥显示）；
/// 输入框描边宽度与停止按钮尺寸改为不参与布局。本测试锁死该不变量。
ChatMessage _agent(String id, String text, int sec) => ChatMessage(
      messageId: id,
      sessionId: "s1",
      role: "agent",
      text: text,
      timestamp: DateTime(2026, 10, 24, 10, 0, sec),
    );

List<ChatMessage> _history(int count) => <ChatMessage>[
      for (int i = 0; i < count; i++)
        _agent("m-$i", "第 $i 条历史消息内容，用来占位撑出可滚动的长列表。" * 3, i),
    ];

Widget _host(
  List<ChatMessage> messages, {
  bool processing = false,
  String? tool,
  int backgroundTasks = 0,
}) {
  return MaterialApp(
    home: Scaffold(
      body: ChatPage(
        messages: messages,
        controller: TextEditingController(),
        onSend: () {},
        isAgentProcessing: processing,
        currentToolName: tool,
        backgroundTaskCount: backgroundTasks,
        agentStatusLine: "正在检索资料",
      ),
    ),
  );
}

ScrollPosition _listPosition(WidgetTester tester) {
  final Iterable<ScrollableState> all =
      tester.stateList<ScrollableState>(find.byType(Scrollable));
  return all.map((ScrollableState s) => s.position).firstWhere(
        (ScrollPosition p) => p.axisDirection == AxisDirection.up,
        orElse: () => throw StateError("找不到 reverse=true 的聊天列表"),
      );
}

/// 某条历史消息文本在屏幕上的 Y 坐标（越高 = 越靠上）。
double _textDy(WidgetTester tester, String needle) {
  final Finder f = find.textContaining(needle);
  expect(f, findsWidgets, reason: "找不到文本 $needle");
  return tester.getTopLeft(f.first).dy;
}

Future<void> _settle(WidgetTester tester) async {
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 300));
  await tester.pump(const Duration(milliseconds: 300));
}

void main() {
  testWidgets("状态条出现/消失不得推动历史内容", (WidgetTester tester) async {
    await tester.binding.setSurfaceSize(const Size(1200, 800));
    addTearDown(() => tester.binding.setSurfaceSize(null));

    final List<ChatMessage> msgs = _history(30);
    await tester.pumpWidget(_host(msgs));
    await _settle(tester);

    // 模拟用户正在翻历史（不在贴底位）
    _listPosition(tester).jumpTo(600);
    await _settle(tester);
    final double idleY = _textDy(tester, "第 24 条历史消息内容");
    final double idleViewport = _listPosition(tester).viewportDimension;

    // Agent 开工：状态条接管状态带
    await tester.pumpWidget(_host(msgs, processing: true, tool: "search.web"));
    await _settle(tester);
    final double busyY = _textDy(tester, "第 24 条历史消息内容");
    final double busyViewport = _listPosition(tester).viewportDimension;

    // Agent 收工：状态条退场
    await tester.pumpWidget(_host(msgs));
    await _settle(tester);
    final double backY = _textDy(tester, "第 24 条历史消息内容");

    expect(busyViewport, closeTo(idleViewport, 0.5),
        reason: "状态条出现改变了消息视口高度 = 根因复发");
    expect(busyY, closeTo(idleY, 0.5), reason: "状态条出现推动了历史内容");
    expect(backY, closeTo(idleY, 0.5), reason: "状态条消失推动了历史内容");
  });

  testWidgets("后台任务条出现不得推动历史内容", (WidgetTester tester) async {
    await tester.binding.setSurfaceSize(const Size(1200, 800));
    addTearDown(() => tester.binding.setSurfaceSize(null));

    final List<ChatMessage> msgs = _history(30);
    await tester.pumpWidget(_host(msgs));
    await _settle(tester);
    _listPosition(tester).jumpTo(600);
    await _settle(tester);
    final double idleY = _textDy(tester, "第 24 条历史消息内容");

    await tester.pumpWidget(_host(msgs, backgroundTasks: 2));
    await _settle(tester);
    final double busyY = _textDy(tester, "第 24 条历史消息内容");

    expect(busyY, closeTo(idleY, 0.5), reason: "后台任务条推动了历史内容");
  });

  testWidgets("状态带恒定高度：状态条与空闲态共用同一槽", (WidgetTester tester) async {
    await tester.binding.setSurfaceSize(const Size(1200, 800));
    addTearDown(() => tester.binding.setSurfaceSize(null));

    final List<ChatMessage> msgs = _history(10);
    final Finder band = find.byKey(const ValueKey<String>("status-band"));

    await tester.pumpWidget(_host(msgs));
    await _settle(tester);
    final Size idleBand = tester.getSize(band);

    await tester.pumpWidget(_host(msgs, processing: true, tool: "search.web"));
    await _settle(tester);
    final Size busyBand = tester.getSize(band);

    expect(busyBand.height, idleBand.height,
        reason: "状态带高度不恒定 = 输入区会被状态变化撑高/压矮");
    expect(idleBand.height, greaterThan(0));
  });

  testWidgets("停止按钮与发送按钮尺寸一致（不因 Agent 状态改变输入区高度）",
      (WidgetTester tester) async {
    await tester.binding.setSurfaceSize(const Size(1200, 800));
    addTearDown(() => tester.binding.setSurfaceSize(null));

    final List<ChatMessage> msgs = _history(6);
    await tester.pumpWidget(_host(msgs));
    await _settle(tester);
    final Size send = tester.getSize(find.byKey(const ValueKey<String>("composer-box")));

    await tester.pumpWidget(_host(msgs, processing: true));
    await _settle(tester);
    final Size stop = tester.getSize(find.byKey(const ValueKey<String>("composer-box")));

    expect(stop.height, closeTo(send.height, 0.5),
        reason: "发送/停止切换改变了输入框容器高度");
  });
}
