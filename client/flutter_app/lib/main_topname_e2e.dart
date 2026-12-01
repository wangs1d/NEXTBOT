// 顶栏名字（去壳独立组件 + 滚动渐隐）效果图 E2E 入口（独立 main，不改生产入口）：
// 窗口里自动驱动三态并自截图（RepaintBoundary.toImage，无需外部截图脚本）：
//   1_visible.png   停在最新消息锚点：名字显示，裸文字直接浮在背景上（无胶囊壳）
//   2_hidden.png    上翻历史：名字上移+渐隐，背后背景直接透出
//   3_restored.png  滚回锚点：名字缓缓恢复
//
// 用法：client/flutter_app 下
//   flutter build windows --debug -t lib/main_topname_e2e.dart
//   然后在仓库根目录直跑 build/windows/x64/runner/Debug/*.exe
// （工作目录决定截图落点 .tmp_shot/topname_e2e/；跑完进程自动退出）
//
// mock 数据全本地：WS 指死端口（不连真服务），历史库为内存空实现。
import "dart:async";
import "dart:io";
import "dart:typed_data";
import "dart:ui" as ui;

import "package:flutter/gestures.dart";
import "package:flutter/material.dart";
import "package:flutter/rendering.dart";
import "package:window_manager/window_manager.dart";

import "core/db/local_history_store.dart";
import "core/models/chat_models.dart";
import "core/services/agent_name_store.dart";
import "mobile_ui/mobile_chat_controller.dart";
import "mobile_ui/mobile_chat_page.dart";
import "mobile_ui/mobile_theme.dart";

Future<void> main() async {
  WidgetsFlutterBinding.ensureInitialized();
  await windowManager.ensureInitialized();
  WidgetsBinding.instance.addPostFrameCallback((_) {
    windowManager.setSize(const Size(430, 900));
    windowManager.center();
  });
  AgentNameStore.instance.set("小助");
  final MobileChatController controller = MobileChatController(
    // 指死端口：纯本地 mock，绝不吃到真服务/真会话消息。
    wsBaseUrl: "ws://127.0.0.1:9",
    historyStore: _NoopStore(),
  );
  controller.messages.add(ChatMessage(
    messageId: "demo-user-0",
    sessionId: "demo",
    role: "user",
    text: "帮我把明天的行程捋一遍，重点看航班和接驳",
    timestamp: DateTime(2026, 11, 29, 9),
  ));
  const List<String> demoTurns = <String>[
    "好的，先给你过一遍整体安排：12/1 兴义出发，昆明长水转吉隆坡，全程 3 段航程。",
    "去程 12/1 → 马累：昆明长水 02:30 起飞，亚航经吉隆坡，票价 ¥2270。",
    "备选：川航经成都天府 07:40 起飞，¥3226 含餐；东航经上海浦东 07:10 起飞，¥3557。",
    "接驳建议：吉隆坡落地后转水上飞机，Klook 上提前订比现场便宜约 200 元。",
    "酒店按你上次的偏好选了水屋两晚 + 沙屋两晚，确认后我直接帮你锁定价格。",
    "回程 12/7 马累 → 兴义：经吉隆坡中转，到达时间 21:40，当晚住昆明再回家。",
    "签证材料我列了清单：护照首页、返程机票单、酒店确认单，需要的话发你邮箱。",
    "汇率提示：马累收小费用美元现金更划算，建议换 100 刀零钱备用。",
    "当地天气 12 月均温 28°C，浮潜装备酒店免费租，不需要自己带。",
    "最后是预算合计：机票 ¥2270 + 住宿 ¥3120 + 接驳 ¥640，人均约 ¥6030。",
    "如果预算要压到 5000 以内，我可以把水屋换成沙屋四晚，你再拍板。",
    "以上就是完整方案，想调整哪一段直接说，我按新的约束重新比价。",
  ];
  for (int i = 0; i < demoTurns.length; i++) {
    controller.messages.add(ChatMessage(
      messageId: "demo-$i",
      sessionId: "demo",
      role: i.isEven ? "assistant" : "user",
      text: demoTurns[i],
      timestamp: DateTime(2026, 11, 29, 9, i * 7),
    ));
  }
  runApp(_TopNameShotApp(controller: controller));
}

class _TopNameShotApp extends StatelessWidget {
  const _TopNameShotApp({required this.controller});

  final MobileChatController controller;

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      debugShowCheckedModeBanner: false,
      theme: MobileTheme.dark,
      home: _ShotDriver(controller: controller),
    );
  }
}

class _ShotDriver extends StatefulWidget {
  const _ShotDriver({required this.controller});

  final MobileChatController controller;

  @override
  State<_ShotDriver> createState() => _ShotDriverState();
}

class _ShotDriverState extends State<_ShotDriver> {
  final GlobalKey _boundary = GlobalKey();

  @override
  void initState() {
    super.initState();
    // 等首帧+字体渲染稳定后开始三态驱动。
    WidgetsBinding.instance.addPostFrameCallback((_) {
      unawaited(_run());
    });
  }

  Future<void> _run() async {
    final Directory out = Directory(".tmp_shot/topname_e2e");
    if (!out.existsSync()) out.createSync(recursive: true);
    await Future<void>.delayed(const Duration(milliseconds: 2000));
    await _shot("1_visible.png");
    _flick(const Offset(0, -300));
    await Future<void>.delayed(const Duration(milliseconds: 1500));
    await _shot("2_hidden.png");
    _flick(const Offset(0, 400));
    await Future<void>.delayed(const Duration(milliseconds: 2000));
    await _shot("3_restored.png");
    debugPrint("[topname_e2e] done");
    exit(0);
  }

  /// 把整页渲染成 PNG 落盘。
  Future<void> _shot(String name) async {
    final BuildContext? ctx = _boundary.currentContext;
    if (ctx == null) return;
    final RenderRepaintBoundary ro =
        ctx.findRenderObject()! as RenderRepaintBoundary;
    final ui.Image img = await ro.toImage(pixelRatio: 2.0);
    final ByteData? bytes =
        await img.toByteData(format: ui.ImageByteFormat.png);
    img.dispose();
    if (bytes == null) return;
    final File f = File(".tmp_shot/topname_e2e/$name");
    await f.writeAsBytes(bytes.buffer.asUint8List(), flush: true);
    debugPrint("[topname_e2e] saved $name");
  }

  /// 合成一次拖拽手势（经 hit-test 走真实滚动链路）：
  /// 上滑 = 翻历史（offset 离开 0 锚点 → 名字渐隐）；下滑 = 滚回锚点。
  void _flick(Offset delta) {
    const Offset origin = Offset(215, 450);
    GestureBinding.instance
        .handlePointerEvent(PointerDownEvent(
      position: origin,
      kind: PointerDeviceKind.touch,
    ));
    for (int i = 1; i <= 8; i++) {
      GestureBinding.instance
          .handlePointerEvent(PointerMoveEvent(
        position: origin + delta * (i / 8),
        kind: PointerDeviceKind.touch,
        timeStamp: Duration(milliseconds: i * 12),
      ));
    }
    GestureBinding.instance
        .handlePointerEvent(PointerUpEvent(
      position: origin + delta,
      kind: PointerDeviceKind.touch,
      timeStamp: const Duration(milliseconds: 100),
    ));
  }

  @override
  Widget build(BuildContext context) {
    // 深色下生产壳层是渐变辉光背景，本页透明承载——演示里直接铺一段
    // 类似渐变，让「去壳后名字直接浮在背景上」一眼可见。
    return RepaintBoundary(
      key: _boundary,
      child: DecoratedBox(
        decoration: const BoxDecoration(
          gradient: LinearGradient(
            begin: Alignment.topLeft,
            end: Alignment.bottomRight,
            colors: <Color>[
              Color(0xFF161B26),
              Color(0xFF1C2231),
              Color(0xFF232B3E),
            ],
          ),
        ),
        child: MobileChatPage(controller: widget.controller),
      ),
    );
  }
}

/// 内存空历史库：E2E 截图不落任何真实本地数据。
class _NoopStore implements LocalHistoryStore {
  @override
  Future<void> init() async {}

  @override
  Future<void> saveSession(ChatSession session) async {}

  @override
  Future<void> saveMessage(ChatMessage message) async {}

  @override
  Future<List<ChatSession>> listSessions() async => <ChatSession>[];

  @override
  Future<List<ChatMessage>> listMessages(String sessionId) async =>
      <ChatMessage>[];

  @override
  Future<int> migrateAssistantTimestampFrames() async => 0;

  @override
  Future<void> deleteMessage(String messageId) async {}

  @override
  Future<void> deleteMessagesForSession(String sessionId) async {}

  @override
  Future<void> clearAllMessages() async {}

  @override
  Future<dynamic> getPreference(String key) async => null;

  @override
  Future<void> savePreference(String key, dynamic value) async {}

  @override
  Future<List<Map<String, dynamic>>> listPendingUserMessages() async =>
      <Map<String, dynamic>>[];

  @override
  Future<void> enqueuePendingUserMessage(Map<String, dynamic> payload) async {}

  @override
  Future<void> dequeuePendingUserMessage(String messageId) async {}

  @override
  Future<bool> getBiometricRegistrationStatus() async => false;

  @override
  Future<void> saveBiometricRegistrationStatus(bool isRegistered) async {}
}
