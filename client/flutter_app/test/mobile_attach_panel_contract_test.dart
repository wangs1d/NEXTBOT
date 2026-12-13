/// 手机端附件面板交互锁（2026-12-14 用户定稿）。
///
/// 事故形态：设计稿是「输入栏上方常驻、面板在输入框下方展开；点一张照片
/// 直接进输入框上方的待发送条」。2026-11-20 的 `a5ddb17b`（一个名义上
/// 移除美团跑腿的重构提交）把它顺手改成了「点照片只是勾选 + 底部
/// 『添加 N 张』二次确认」；面板又是用底部弹窗呈现，盖住了输入框。
///
/// 锁死四条语义：
///  1. 入口只有「相册」「技能」，不得出现任何「添加 / 清空 / 取消多选」按钮；
///  2. 点「相册」选完图直接回传（onFrames），不再走二次确认；
///  3. 面板不自行导航（关闭由外层负责），选图后由外层收起并回填；
///  4. 结构上不得退回 `showModalBottomSheet` 与勾选集合两段式。
library;

import "dart:io";

import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/vision/vision_wire_frame.dart";
import "package:nextbot/mobile_ui/mobile_attach_panel.dart";

VisionWireFrame _frame(int seed) => VisionWireFrame(
      sourceKind: "agent_attachment",
      mimeType: "image/jpeg",
      bytes: <int>[0xff, 0xd8, 0xff, seed],
    );

Widget _host({
  ValueChanged<List<VisionWireFrame>>? onFrames,
  VoidCallback? onSkill,
  VoidCallback? onClose,
  Future<List<VisionWireFrame>> Function()? pickGallery,
}) {
  return MaterialApp(
    home: Scaffold(
      body: MobileAttachPanel(
        onFrames: onFrames ?? (List<VisionWireFrame> _) {},
        onSkill: onSkill ?? () {},
        onClose: onClose ?? () {},
        debugPickGallery: pickGallery,
      ),
    ),
  );
}

void main() {
  testWidgets("入口只剩相册/技能，没有任何两段式按钮", (WidgetTester tester) async {
    await tester.pumpWidget(_host());
    await tester.pump();
    await tester.pump();

    expect(find.text("相册"), findsOneWidget);
    expect(find.text("技能"), findsOneWidget);
    expect(find.textContaining("添加"), findsNothing);
    expect(find.textContaining("清空"), findsNothing);
    expect(find.textContaining("取消多选"), findsNothing);
    expect(find.byType(ElevatedButton), findsNothing);
    expect(find.byType(FilledButton), findsNothing);
  });

  testWidgets("点相册：选完直接回传全部帧，不经过二次确认",
      (WidgetTester tester) async {
    List<VisionWireFrame>? got;
    await tester.pumpWidget(_host(
      pickGallery: () async =>
          <VisionWireFrame>[_frame(1), _frame(2)],
      onFrames: (List<VisionWireFrame> frames) => got = frames,
    ));
    await tester.pump();

    await tester.tap(find.text("相册"));
    await tester.pump();
    await tester.pump();

    expect(got, isNotNull);
    expect(got!.length, 2);
  });

  testWidgets("点技能：交给外层拉起选择器", (WidgetTester tester) async {
    int skillCalls = 0;
    await tester.pumpWidget(_host(onSkill: () => skillCalls += 1));
    await tester.pump();

    await tester.tap(find.text("技能"));
    await tester.pump();

    expect(skillCalls, 1);
  });

  test("结构闸：附件面板不得退回底部弹窗或勾选+添加两段式", () {
    final String panel = File("lib/mobile_ui/mobile_attach_panel.dart")
        .readAsStringSync();
    expect(panel.contains("showModalBottomSheet("), isFalse,
        reason: "面板必须内联在输入栏下方，不能用底部弹窗盖住输入框");
    expect(panel.contains("_selectedIds"), isFalse,
        reason: "不得恢复勾选集合 + 添加按钮的两段式");
    expect(panel.contains('"添加'), isFalse);
    expect(panel.contains('"清空'), isFalse);

    final String page =
        File("lib/mobile_ui/mobile_chat_page.dart").readAsStringSync();
    expect(page.contains("_showAttachPanel"), isFalse,
        reason: "面板不再走独立弹窗入口");
    expect(page.contains("onFrames: _onAttachFrames"), isTrue,
        reason: "选图必须直接回填输入框上方的待发送条");
    expect(page.contains("composer-right-close"), isTrue,
        reason: "面板打开时输入栏右侧必须是「×」（关闭 = 取消）");
  });
}
