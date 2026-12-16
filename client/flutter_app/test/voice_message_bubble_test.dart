import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/core/services/voice_playback_queue.dart";
import "package:nextbot/features/chat/voice_message_bubble.dart";

void main() {
  testWidgets("语音气泡：不常显转文字按钮，长按菜单转文字展开/收起，总时长按四舍五入口径显示",
      (WidgetTester tester) async {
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

    // 空闲态：只显示总时长；气泡下方不再常显「转文字」按钮，也不显示转写
    expect(find.text("12″"), findsOneWidget);
    expect(find.text("转文字"), findsNothing);
    expect(find.text("这是一条测试转写"), findsNothing);

    // 长按弹出微信式菜单 → 点「转文字」展开（长按气泡本体，不是外层 Align 的空白区）
    await tester.longPress(find.text("12″"));
    await tester.pumpAndSettle();
    expect(find.text("转文字"), findsOneWidget);
    await tester.tap(find.text("转文字"));
    await tester.pumpAndSettle();
    expect(find.text("这是一条测试转写"), findsOneWidget);

    // 再次长按菜单 → 点「转文字」折叠
    await tester.longPress(find.text("12″"));
    await tester.pumpAndSettle();
    await tester.tap(find.text("转文字"));
    await tester.pumpAndSettle();
    expect(find.text("这是一条测试转写"), findsNothing);
  });

  testWidgets("语音气泡：传入 messageId 后红点由队列已读状态驱动，标已读后消失",
      (WidgetTester tester) async {
    final VoicePlaybackQueue q = VoicePlaybackQueue.instance;
    q.reset(); // 不 attach store：纯内存态即可
    const String id = "voice-red-dot-test";

    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: VoiceMessageBubble(
            mediaUrl: "/agent/voice/messages/u/abc.mp3",
            isMe: false,
            messageId: id,
            durationMs: 5000,
          ),
        ),
      ),
    );
    // 未读 → 红点在
    expect(find.byKey(const ValueKey<String>("voice-unread-dot")), findsOneWidget);

    // 标已读 → revision 通知 → 气泡重绘 → 红点消失
    q.markRead(id);
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey<String>("voice-unread-dot")), findsNothing);
    q.reset();
  });

  testWidgets("语音气泡：无转写时菜单不出现转写文本", (WidgetTester tester) async {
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
