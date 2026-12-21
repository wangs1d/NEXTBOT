/// 手机端附件面板交互锁（2026-12-14 第四次定稿）。
///
/// 事故形态与定稿过程：
/// - 11-20 版本：底部弹窗 + 勾选 + 「添加 N 张」两步确认；
/// - 12-14 上午：内联形态，但点一张即转帧并收起，第二轮点击无反馈；
/// - 12-14 中午：还原 11-20 弹窗版；
/// - 12-14 晚：就地展开 + 点图直入待发送条；
/// - 12-14 深夜（本版）：点图用缓存缩略图占位秒出、后台换高清；格子按
///   点击顺序标 1/2/3…（不限 4 张，与服务端 16 帧上限对齐）；再点一次
///   即撤回；相册数据走 DeviceAlbumCache，滑到底自动续页。
///
/// 锁死语义：
///  1. 面板就地展开（`_attachOpen`），不是模态弹窗，输入框保持可见；
///  2. 一排三个入口：相册 / 本地文件 / 打电话，不得增删；拍照已于
///     2026-12-21 撤出本面板（输入框最左已有独立相机直拍按钮，同功能
///     不再在两处出现）；
///  3. 点照片直接经 `onFrame` 进待发送条，`addedSourceIds` 为唯一序号
///     事实源，`onRemoveFrame` 支持撤回；不得退回勾选态/「添加」确认；
///  4. 待发送条渲染不得复制帧字节（会击不中 ImageCache，删除照片卡顿）；
///     打电话提示文案为「还未开放，正在测试」。
library;

import "dart:io";

import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/mobile_ui/mobile_attach_panel.dart";

Widget _host() {
  return MaterialApp(
    home: Scaffold(
      body: MobileAttachPanel(
        onCall: () {},
        onFrame: (_) {},
        onRemoveFrame: (_) {},
        addedSourceIds: const <String>[],
      ),
    ),
  );
}

void main() {
  testWidgets("三个功能入口：相册/本地文件/打电话，拍照已撤出", (WidgetTester tester) async {
    await tester.pumpWidget(_host());
    await tester.pump();

    expect(find.text("相册"), findsOneWidget);
    expect(find.text("本地文件"), findsOneWidget);
    expect(find.text("打电话"), findsOneWidget);
    expect(find.text("拍照"), findsNothing,
        reason: "拍照入口只在输入框左侧的相机按钮，面板里不得重复出现");
    expect(find.byIcon(Icons.photo_camera_outlined), findsNothing,
        reason: "面板里不得残留相机图标");
    expect(find.text("技能"), findsNothing);
  });

  test("结构闸：就地展开 + 点图直入待发送条 + 打电话占位提示", () {
    final String panel = File("lib/mobile_ui/mobile_attach_panel.dart")
        .readAsStringSync();
    expect(panel.contains("onFrame"), isTrue,
        reason: "点照片必须直接经 onFrame 交给外层进待发送条");
    expect(panel.contains("onRemoveFrame"), isTrue,
        reason: "已加入的图再点一次必须能撤回");
    expect(panel.contains("addedSourceIds"), isTrue,
        reason: "序号角标/撤回态以待发送条为唯一事实源");
    expect(panel.contains("_selectedIds"), isFalse,
        reason: "不允许退回勾选态两步确认");
    expect(panel.contains(r"添加 ${"), isFalse,
        reason: "不允许「添加 N 张」按钮");
    expect(panel.contains("选择要添加的照片"), isFalse,
        reason: "不允许两步确认的提示文案");
    expect(panel.contains("DeviceAlbumCache"), isTrue,
        reason: "相册枚举与缩略图必须走共享缓存，避免重复平台请求卡顿");
    expect(panel.contains("pickCameraVisionWireFrame"), isFalse,
        reason: "面板不得再拉起相机（拍照只在输入框左侧相机按钮）");
    expect(panel.contains("_takePhoto"), isFalse,
        reason: "面板不得残留拍照回调");

    final String page =
        File("lib/mobile_ui/mobile_chat_page.dart").readAsStringSync();
    expect(page.contains("_attachOpen"), isTrue,
        reason: "面板必须就地展开在输入框下方，输入框保持可见");
    expect(page.contains("MobileAttachPanel("), isTrue,
        reason: "聊天页内嵌面板组件");
    expect(page.contains("_takePhotoDirect"), isTrue,
        reason: "输入框左侧相机直拍按钮必须保留（拍照唯一入口）");
    expect(page.contains("_removeAttachFrame"), isTrue,
        reason: "面板撤回必须能同步移除待发送条里的图");
    expect(page.contains("onPointerDown: (_) => _closeAttachPanel()"), isTrue,
        reason: "触碰主对话界面（指针按下）必须立刻收起面板，不能被消息区手势吞掉");
    expect(page.contains("MobileAttachPanel.show("), isFalse,
        reason: "不得退回模态弹窗形态（会盖住输入框）");
    expect(page.contains("还未开放，正在测试"), isTrue,
        reason: "打电话占位提示文案");
    expect(page.contains("Uint8List.fromList(_pendingFrames"), isFalse,
        reason: "待发送条不得每次 rebuild 复制帧字节，否则删除照片重新解码卡顿");
  });
}
