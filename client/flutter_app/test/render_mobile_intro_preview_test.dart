// 手机端注册后「首启开场白」合并版真实样式渲染预览（golden 截图）：
//   flutter test test/render_mobile_intro_preview_test.dart
// 输出：
//   test/goldens/mobile_intro_merged_dark.png   深色 · 按用户指定文案
//   test/goldens/mobile_intro_merged_light.png  浅色 · 按用户指定文案
//   test/goldens/mobile_intro_alt_dark.png      深色 · 建议优化文案（对照）
//
// 说明：这里按 MobileChatPage 的真实气泡几何与 MobileTheme 配色逐项还原
// （气泡 #26262B、左上 6 / 其余 20 圆角、15x11 内边距、0.738 屏宽上限、
// 正文 16/1.6），并复用真实的 MobileTopAgentName 胶囊；仅用于看新文案的
// 落屏效果，不改业务代码。
library;

import "dart:io";
import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter/rendering.dart";
import "package:flutter/services.dart";
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/models/chat_models.dart";
import "package:nextbot/features/chat/message_body_renderer.dart";
import "package:nextbot/mobile_ui/mobile_onboarding_intro_body.dart";
import "package:nextbot/mobile_ui/mobile_theme.dart";
import "package:nextbot/mobile_ui/mobile_top_agent_name.dart";

/// 按用户 2026-12-24 指定的合并文案 + 收尾提示（与 server onboarding-state.ts 同文）。
const String kRequestedIntroText =
    "嗨，我是你的私人管家，以后生活中的事情交给我就好 😊\n\n"
    "1. 要不要给我起个新名字\n"
    "2. 我该叫你什么呢？\n"
    "3. 你希望我的性格怎么样\n\n"
    "不用一次答完，按序号回我就好，之后随时都能改。";

/// 建议优化文案（更口语自然、三个问句都带问号，收尾提示同文）。
const String kSuggestedIntroText =
    "嗨，我是你的私人管家，以后生活中的事情交给我就好 😊\n\n"
    "1. 要不要给我起个新名字？\n"
    "2. 我该怎么称呼你？\n"
    "3. 你希望我是什么样的性格？\n\n"
    "不用一次答完，按序号回我就好，之后随时都能改。";

/// 首次会话设计稿：角色先开口 + 三问 + 同字号结尾语（空一行）。
const String kMuseStyleIntroText =
    "嗨，我是你的私人管家，以后生活里的大小事都可以交给我 😊\n\n"
    "1. 要不要给我起个新名字？\n"
    "2. 我该怎么称呼你？\n"
    "3. 你希望我是什么样的性格？\n\n"
    "先从哪句说起都行；或者直接告诉我，今天想让我帮你做点什么？";

Future<void> _loadFonts() async {
  final FontLoader mi = FontLoader("MiSans");
  mi.addFont(rootBundle.load("assets/fonts/MiSans-Semibold.otf"));
  await mi.load();
  final File icons = File(
      r"D:\flutter\bin\cache\artifacts\material_fonts\materialicons-regular.otf");
  if (icons.existsSync()) {
    final FontLoader m = FontLoader("MaterialIcons");
    m.addFont(Future<ByteData>.value(
        ByteData.view(icons.readAsBytesSync().buffer)));
    await m.load();
  }
  final File emoji = File(r"C:\Windows\Fonts\seguiemj.ttf");
  if (emoji.existsSync()) {
    final FontLoader e = FontLoader("Segoe UI Emoji");
    e.addFont(Future<ByteData>.value(
        ByteData.view(emoji.readAsBytesSync().buffer)));
    await e.load();
  }
}

/// 与 MobileChatPage._buildBubble 的纯文本助手泡同参的泡壳。
class _IntroBubble extends StatelessWidget {
  const _IntroBubble({required this.text, required this.palette});

  final String text;
  final MobilePalette palette;

  @override
  Widget build(BuildContext context) {
    final double screenWidth = MediaQuery.sizeOf(context).width;
    final ChatMessage message = ChatMessage(
      messageId: "assistant-onboarding-intro-preview",
      sessionId: "preview",
      role: "assistant",
      text: text,
      timestamp: DateTime(2026, 12, 24),
    );
    // 与 MobileChatPage._buildBubble 完全同一套宽度判定与专用正文组件。
    final bool isIntro = isMobileOnboardingIntroMessage(message.messageId);
    final bool wideAssistant =
        isIntro || assistantBodyNeedsWideWidth(message);
    return Align(
      alignment: Alignment.centerLeft,
      child: Container(
        width: wideAssistant ? double.infinity : null,
        constraints: BoxConstraints(
          maxWidth: wideAssistant
              ? MobileTheme.messageMaxWidth(screenWidth)
              : MobileTheme.chatBubbleMaxWidth(screenWidth),
        ),
        margin: const EdgeInsets.symmetric(vertical: 5),
        padding: const EdgeInsets.symmetric(horizontal: 15, vertical: 11),
        decoration: BoxDecoration(
          color: palette.assistantBubble,
          borderRadius: const BorderRadius.only(
            topLeft: Radius.circular(6),
            topRight: Radius.circular(MobileTheme.bubbleRadius),
            bottomLeft: Radius.circular(MobileTheme.bubbleRadius),
            bottomRight: Radius.circular(MobileTheme.bubbleRadius),
          ),
        ),
        child: isIntro
            ? MobileOnboardingIntroBody(text: text, palette: palette)
            : buildMessageBody(
                context,
                Theme.of(context).colorScheme,
                message,
                isUser: false,
                excludeTravelCard: true,
              ),
      ),
    );
  }
}

class _PreviewScreen extends StatelessWidget {
  const _PreviewScreen({required this.text, required this.palette});

  final String text;
  final MobilePalette palette;

  @override
  Widget build(BuildContext context) {
    return ColoredBox(
      color: palette.background,
      child: Stack(
        children: <Widget>[
          // 顶栏：左上菜单圆框 + 居中名字胶囊（真实组件）。
          Positioned(
            top: 54,
            left: 16,
            right: 16,
            child: Stack(
              alignment: Alignment.center,
              children: <Widget>[
                const Align(
                  alignment: Alignment.centerLeft,
                  child: _RoundGhostIcon(icon: Icons.menu_rounded),
                ),
                const MobileTopAgentName(title: "NEXTBOT"),
              ],
            ),
          ),
          // 对话区：合并后的一条开场白气泡。
          Positioned.fill(
            top: 150,
            bottom: 96,
            child: Padding(
              padding: const EdgeInsets.symmetric(
                horizontal: MobileTheme.messageSidePadding,
              ),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  _IntroBubble(text: text, palette: palette),
                ],
              ),
            ),
          ),
          // 底部输入栏（与主壳同色系的简化静态预览）。
          Positioned(
            left: 14,
            right: 14,
            bottom: 24,
            child: Row(
              children: <Widget>[
                const _RoundGhostIcon(icon: Icons.add_rounded),
                const SizedBox(width: 8),
                Expanded(
                  child: Container(
                    height: 44,
                    padding: const EdgeInsets.symmetric(horizontal: 16),
                    alignment: Alignment.centerLeft,
                    decoration: BoxDecoration(
                      color: palette.surface,
                      borderRadius: BorderRadius.circular(MobileTheme.inputRadius),
                      border: Border.all(color: palette.divider),
                    ),
                    child: Text(
                      "发消息…",
                      style: TextStyle(
                        fontFamily: "MiSans",
                        color: palette.textMuted,
                        fontSize: 14,
                      ),
                    ),
                  ),
                ),
                const SizedBox(width: 8),
                Container(
                  width: 44,
                  height: 44,
                  decoration: BoxDecoration(
                    color: palette.accent,
                    shape: BoxShape.circle,
                  ),
                  child: Icon(
                    Icons.arrow_upward_rounded,
                    size: 20,
                    color: palette.onAccent,
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _RoundGhostIcon extends StatelessWidget {
  const _RoundGhostIcon({required this.icon});

  final IconData icon;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    return Container(
      width: 40,
      height: 40,
      decoration: BoxDecoration(
        color: p.surface.withValues(alpha: 0.72),
        shape: BoxShape.circle,
        border: Border.all(color: p.divider),
      ),
      child: Icon(icon, size: 19, color: p.textPrimary),
    );
  }
}

Future<void> _shoot(
  WidgetTester tester, {
  required bool dark,
  required String text,
  required String fileName,
}) async {
  tester.view.physicalSize = const Size(1170, 2532);
  tester.view.devicePixelRatio = 3.0;
  addTearDown(tester.view.reset);

  final MobilePalette palette = dark ? MobilePalette.dark : MobilePalette.light;
  await tester.pumpWidget(
    MaterialApp(
      debugShowCheckedModeBanner: false,
      theme: (dark ? MobileTheme.dark : MobileTheme.light).copyWith(
        scaffoldBackgroundColor: palette.background,
        textTheme: (dark ? MobileTheme.dark : MobileTheme.light)
            .textTheme
            .apply(fontFamily: "MiSans", fontFamilyFallback: <String>["Segoe UI Emoji"]),
      ),
      builder: (BuildContext context, Widget? child) => DefaultTextStyle(
        style: const TextStyle(
          fontFamily: "MiSans",
          fontFamilyFallback: <String>["Segoe UI Emoji"],
          fontSize: 16,
          height: 1.6,
        ),
        child: child!,
      ),
      home: RepaintBoundary(
        key: const ValueKey<String>("intro_shot"),
        child: _PreviewScreen(text: text, palette: palette),
      ),
    ),
  );
  await tester.pumpAndSettle();

  const Key shotKey = ValueKey<String>("intro_shot");
  await tester.runAsync(() async {
    final RenderRepaintBoundary rb =
        tester.renderObject<RenderRepaintBoundary>(find.byKey(shotKey));
    final ui.Image image = await rb.toImage(pixelRatio: 3.0);
    final ByteData? bytes =
        await image.toByteData(format: ui.ImageByteFormat.png);
    final Directory dir = Directory("test/goldens");
    if (!dir.existsSync()) dir.createSync(recursive: true);
    File("${dir.path}/$fileName").writeAsBytesSync(bytes!.buffer.asUint8List());
    image.dispose();
  });
}

void main() {
  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    await _loadFonts();
  });

  testWidgets("render merged intro dark", (WidgetTester tester) async {
    await _shoot(
      tester,
      dark: true,
      text: kRequestedIntroText,
      fileName: "mobile_intro_merged_dark.png",
    );
  });

  testWidgets("render merged intro light", (WidgetTester tester) async {
    await _shoot(
      tester,
      dark: false,
      text: kRequestedIntroText,
      fileName: "mobile_intro_merged_light.png",
    );
  });

  testWidgets("render suggested intro dark", (WidgetTester tester) async {
    await _shoot(
      tester,
      dark: true,
      text: kSuggestedIntroText,
      fileName: "mobile_intro_alt_dark.png",
    );
  });

  testWidgets("render muse-style intro dark", (WidgetTester tester) async {
    await _shoot(
      tester,
      dark: true,
      text: kMuseStyleIntroText,
      fileName: "mobile_intro_muse_style_dark.png",
    );
  });

  testWidgets("render muse-style intro light", (WidgetTester tester) async {
    await _shoot(
      tester,
      dark: false,
      text: kMuseStyleIntroText,
      fileName: "mobile_intro_muse_style_light.png",
    );
  });
}