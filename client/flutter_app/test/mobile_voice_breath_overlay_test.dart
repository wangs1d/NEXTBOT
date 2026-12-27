/// 按住说话半影呼吸光 Painter 的像素级 golden 锁（2026-12-27 定稿：全屏均匀半影 +
/// 底部左右弧「取消 / 滑到这里 转文字」+ 顶部单层呼吸白光）。
library;

import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/mobile_ui/mobile_chat_page.dart";

void main() {
  Future<void> renderCase(
    WidgetTester tester,
    String goldenName, {
    required double level,
    double cancelMix = 0,
    double toTextMix = 0,
    bool dark = true,
  }) async {
    tester.view.physicalSize = const Size(780, 1688);
    tester.view.devicePixelRatio = 2;
    addTearDown(tester.view.reset);

    final Color bg = dark ? const Color(0xFF121214) : const Color(0xFFF7F7F8);
    final Color mine = dark ? const Color(0xFF2E2E35) : const Color(0xFFECECEF);
    final Color other = dark ? Colors.white : const Color(0xFF111112);

    await tester.pumpWidget(
      MaterialApp(
        debugShowCheckedModeBanner: false,
        home: RepaintBoundary(
          child: Container(
            width: 390,
            height: 844,
            color: bg,
            child: Stack(
              children: <Widget>[
                // 模拟整屏对话历史：按住时整屏均匀压暗，历史整体隐约可见
                Positioned(
                  left: 14,
                  right: 14,
                  top: 180,
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      _bubble(mine, 250, 44),
                      const SizedBox(height: 10),
                      Align(
                        alignment: Alignment.centerRight,
                        child: _bubble(other, 200, 40),
                      ),
                      const SizedBox(height: 10),
                      _bubble(mine, 260, 44),
                      const SizedBox(height: 10),
                      _bubble(mine, 220, 44),
                    ],
                  ),
                ),
                // 模拟原输入胶囊 + 底部玻璃 tab 栏：按住浮层必须把这一整块铺满盖住
                // 实际布局：胶囊底 = 底栏60 + 安全区24 + 间隙13 → top ≈ h-149，在底盘拱顶(h-150)之下
                Positioned(
                  left: 10,
                  right: 10,
                  bottom: 97,
                  height: 52,
                  child: Container(
                    decoration: BoxDecoration(
                      color: other,
                      borderRadius: BorderRadius.circular(26),
                    ),
                  ),
                ),
                Positioned(
                  left: 0,
                  right: 0,
                  bottom: 0,
                  height: 92,
                  child: const ColoredBox(color: Color(0xFF2A2A30)),
                ),
                Positioned.fill(
                  child: CustomPaint(
                    painter: debugVoiceBreathPainterForTest(
                      t: 0.6,
                      level: level,
                      cancelMix: cancelMix,
                      toTextMix: toTextMix,
                      dark: dark,
                    ),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
    await tester.pump();
    await expectLater(
      find.byType(RepaintBoundary).first,
      matchesGoldenFile("goldens/$goldenName.png"),
    );
  }

  testWidgets("深色-大声说话：全屏半影 + 左右弧翼 + 顶部白光亮", (tester) async {
    await renderCase(tester, "voice_breath_loud", level: 0.92);
  });

  testWidgets("深色-小声说话：单层顶部呼吸白光柔", (tester) async {
    await renderCase(tester, "voice_breath_soft", level: 0.32);
  });

  testWidgets("深色-静默：极淡呼吸微光", (tester) async {
    await renderCase(tester, "voice_breath_silent", level: 0.0);
  });

  testWidgets("深色-取消态：左翼变亮白（同转文字）、白光保持", (tester) async {
    await renderCase(tester, "voice_breath_cancel", level: 0.55, cancelMix: 1);
  });

  testWidgets("深色-转文字态：右翼变亮白", (tester) async {
    await renderCase(tester, "voice_breath_totext", level: 0.55, toTextMix: 1);
  });

  testWidgets("浅色-大声说话：均匀半影无黑影", (tester) async {
    await renderCase(
      tester,
      "voice_breath_light_loud",
      level: 0.92,
      dark: false,
    );
  });

  testWidgets("浅色-取消态：左翼变亮白、无黑影", (tester) async {
    await renderCase(
      tester,
      "voice_breath_light_cancel",
      level: 0.55,
      cancelMix: 1,
      dark: false,
    );
  });
}

Widget _bubble(Color color, double w, double h) {
  return Container(
    width: w,
    height: h,
    decoration: BoxDecoration(
      color: color,
      borderRadius: BorderRadius.circular(18),
    ),
  );
}
