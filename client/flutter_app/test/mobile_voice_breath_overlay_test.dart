/// 按住说话半影呼吸光 Painter 的像素级 golden 锁（2026-12-24 定稿）。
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
  }) async {
    tester.view.physicalSize = const Size(780, 1688);
    tester.view.devicePixelRatio = 2;
    addTearDown(tester.view.reset);

    await tester.pumpWidget(
      MaterialApp(
        debugShowCheckedModeBanner: false,
        home: RepaintBoundary(
          child: Container(
            width: 390,
            height: 844,
            color: const Color(0xFF121214),
            child: Stack(
              children: <Widget>[
                // 模拟底部几条对话气泡，检验半影遮罩下背景历史仍可见
                Positioned(
                  left: 14,
                  right: 14,
                  top: 470,
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: <Widget>[
                      _bubble(const Color(0xFF26262B), 230, 44),
                      const SizedBox(height: 10),
                      Align(
                        alignment: Alignment.centerRight,
                        child: _bubble(Colors.white, 190, 40),
                      ),
                      const SizedBox(height: 10),
                      _bubble(const Color(0xFF26262B), 260, 44),
                    ],
                  ),
                ),
                Positioned.fill(
                  child: CustomPaint(
                    painter: debugVoiceBreathPainterForTest(
                      t: 0.6,
                      level: level,
                      cancelMix: cancelMix,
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

  testWidgets("大声说话：单层顶部呼吸白光亮", (tester) async {
    await renderCase(tester, "voice_breath_loud", level: 0.92);
  });

  testWidgets("小声说话：单层顶部呼吸白光柔", (tester) async {
    await renderCase(tester, "voice_breath_soft", level: 0.32);
  });

  testWidgets("静默：极淡呼吸微光", (tester) async {
    await renderCase(tester, "voice_breath_silent", level: 0.0);
  });

  testWidgets("取消态：取消键变红、顶部白光熄灭", (tester) async {
    await renderCase(tester, "voice_breath_cancel", level: 0.0, cancelMix: 1);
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
