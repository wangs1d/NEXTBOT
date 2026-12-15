import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/chat/voice_message_bubble.dart";

void main() {
  testWidgets("语音气泡：转文字按钮展开/收起，总时长按四舍五入口径显示", (WidgetTester tester) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: Scaffold(
          body: VoiceMessageBubble(
            mediaUrl: "/agent/voice/messages/u/abc.mp3",
            isMe: false,
            durationMs: 12300,
            transcript: "这是一条测试转写",
          ),
        ),
      ),
    );

    // 空闲态：只显示总时长，不显示转写
    expect(find.text("12″"), findsOneWidget);
    expect(find.text("转文字"), findsOneWidget);
    expect(find.text("这是一条测试转写"), findsNothing);

    // 点「转文字」展开
    await tester.tap(find.text("转文字"));
    await tester.pump();
    expect(find.text("这是一条测试转写"), findsOneWidget);
    expect(find.text("收起"), findsOneWidget);

    // 再点「收起」折叠
    await tester.tap(find.text("收起"));
    await tester.pump();
    expect(find.text("这是一条测试转写"), findsNothing);
    expect(find.text("转文字"), findsOneWidget);
  });

  testWidgets("语音气泡：无转写时不显示转文字按钮", (WidgetTester tester) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: Scaffold(
          body: VoiceMessageBubble(
            mediaUrl: "/agent/voice/messages/u/abc.mp3",
            isMe: false,
            durationMs: 5000,
          ),
        ),
      ),
    );
    expect(find.text("5″"), findsOneWidget);
    expect(find.text("转文字"), findsNothing);
  });
}
