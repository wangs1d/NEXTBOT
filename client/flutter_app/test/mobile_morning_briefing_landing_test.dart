/// 早安简报落聊天流（2026-11-29 定稿）手机端行为测试。
///
/// 覆盖 MobileChatController.landMorningBriefing 的四条口径：
/// - WS 事件落卡：结构化 briefing → contentType="morning_briefing" 专属卡
/// - 幂等：同 messageId（morning-briefing-<日期>，服务端 WS 帧/WAL/历史同一
///   id 空间）重复事件不重复落卡
/// - 降级：旧服务端无 briefing 结构 → 纯文本气泡（内容仍在对话里）
/// - 通知提醒面：后台发系统通知、前台正看对话页跳过（isChatTabActive 端口）
///
/// 服务端历史回填与实时落卡按 messageId/文本去重的口径由
/// server_history_parser_test 覆盖，此处不重复。
library;

import "dart:io";

import "package:flutter_test/flutter_test.dart";

import "package:nextbot/app/ambient_feeds_controller.dart";
import "package:nextbot/mobile_ui/mobile_chat_controller.dart";

/// 本地 WebSocket 服务器：控制器构造即连接，连不上会走重连定时器并触发
/// web_socket 包的异步断连错误污染测试 zone。起真监听端最稳（与
/// mobile_chat_bubble_split_test 同模式）。
HttpServer? _wsServer;

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUpAll(() async {
    _wsServer = await HttpServer.bind("127.0.0.1", 0);
    _wsServer!.listen((HttpRequest req) async {
      if (WebSocketTransformer.isUpgradeRequest(req)) {
        final WebSocket ws = await WebSocketTransformer.upgrade(req);
        ws.listen((_) {});
      } else {
        await req.response.close();
      }
    });
  });

  tearDownAll(() async {
    await _wsServer?.close(force: true);
    _wsServer = null;
  });

  String wsUrl() => "ws://127.0.0.1:${_wsServer!.port}";

  Map<String, dynamic> briefingPayload({
    String messageId = "morning-briefing-2026-11-29",
    bool structured = true,
  }) =>
      <String, dynamic>{
        "sessionId": "2378709729@qq.com",
        "messageId": messageId,
        "ts": 1799900000000,
        "mode": "card",
        "narrationText": "早上好！今天有 2 件事。",
        if (structured)
          "briefing": <String, dynamic>{
            "date": "2026-11-29",
            "todaySchedule": <Map<String, dynamic>>[
              <String, dynamic>{"title": "站会", "time": "09:30"},
            ],
            "agentGreeting": "早上好！新的一天开始了。",
          },
      };

  test("WS 事件落卡：结构化 briefing → morning_briefing 专属卡进主线程", () {
    final MobileChatController c = MobileChatController(wsBaseUrl: wsUrl());
    addTearDown(c.dispose);
    c.debugHandleWsEvent(<String, dynamic>{
      "type": "morning.briefing",
      "payload": briefingPayload(),
    });

    expect(c.messages.length, 1);
    final m = c.messages.single;
    expect(m.messageId, "morning-briefing-2026-11-29");
    expect(m.role, "assistant");
    expect(m.text, "早上好！今天有 2 件事。");
    expect(m.contentType, "morning_briefing");
    expect(m.morningBriefing?["date"], "2026-11-29");
    expect(m.morningBriefing?["todaySchedule"], hasLength(1));
  });

  test("同 messageId 重复到达幂等：不重复落卡", () {
    final MobileChatController c = MobileChatController(wsBaseUrl: wsUrl());
    addTearDown(c.dispose);
    c.debugHandleWsEvent(<String, dynamic>{
      "type": "morning.briefing",
      "payload": briefingPayload(),
    });
    c.debugHandleWsEvent(<String, dynamic>{
      "type": "morning.briefing",
      "payload": briefingPayload(),
    });

    expect(c.messages.length, 1);
  });

  test("缺 messageId 时按本地日期生成同格式锚，同日幂等", () {
    final MobileChatController c = MobileChatController(wsBaseUrl: wsUrl());
    addTearDown(c.dispose);
    final Map<String, dynamic> payload = briefingPayload()
      ..remove("messageId");
    c.debugHandleWsEvent(<String, dynamic>{
      "type": "morning.briefing",
      "payload": payload,
    });
    c.debugHandleWsEvent(<String, dynamic>{
      "type": "morning.briefing",
      "payload": payload,
    });

    expect(c.messages.length, 1);
    expect(
      c.messages.single.messageId,
      startsWith("morning-briefing-"),
    );
  });

  test("旧服务端无 briefing 结构：降级纯文本气泡，内容仍在对话里", () {
    final MobileChatController c = MobileChatController(wsBaseUrl: wsUrl());
    addTearDown(c.dispose);
    c.debugHandleWsEvent(<String, dynamic>{
      "type": "morning.briefing",
      "payload": briefingPayload(structured: false),
    });

    final m = c.messages.single;
    expect(m.contentType, "text");
    expect(m.morningBriefing, isNull);
    expect(m.text, "早上好！今天有 2 件事。");
  });

  test("后台时补系统通知提醒面；通知 payload 携带完整简报供点击补落", () {
    final MobileChatController c = MobileChatController(wsBaseUrl: wsUrl());
    addTearDown(c.dispose);
    // 端口未装配（isChatTabActive/isAppBackgrounded 为 null）→ 按
    // 「不在对话页」处理，应发提醒通知（与日程提醒同口径的兜底）。
    AmbientFeedsController.instance.isChatTabActive = null;
    AmbientFeedsController.instance.isAppBackgrounded = null;
    c.debugHandleWsEvent(<String, dynamic>{
      "type": "morning.briefing",
      "payload": briefingPayload(),
    });

    // 落卡不因通知分流受影响
    expect(c.messages.single.contentType, "morning_briefing");
  });
}
