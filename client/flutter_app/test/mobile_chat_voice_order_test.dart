/// 手机端语音条与正文的先后顺序回归（2026-12-16）。
///
/// 事故形态：Agent 在对话里先发两条语音、后出文字，手机端落屏却变成
/// 「文字在前、语音条在最后」（重启后本地库按 timestamp 排序仍是错序）。
/// 根因两处：
///  1. 直播：chat.turn_started 先建空占位泡，语音事件 append 到占位泡后面，
///     正文随后流进占位泡 → 占位泡排到了语音条前面；
///  2. 历史回填：WAL 里正文回填在原入口行（ts=用户提问时刻），语音条是
///     入口行之后的独立行（ts 更晚），历史接口给正文的 ts=入口 ts+1，
///     客户端按 ts 排序会把语音条排到正文后面。
/// 修复后本测试锁住：直播（单泡 / 分泡）与历史合并都按真实先后落位，
/// 且 timestamp 单调不减（本地库排序不翻序）。
library;

import "dart:io";

import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/models/chat_models.dart";
import "package:nextbot/core/utils/server_history_parser.dart";
import "package:nextbot/mobile_ui/mobile_chat_controller.dart";
import "mobile_chat_intro_pacing_test.dart" show EmptyHistoryStoreForTest;

HttpServer? _wsServer;

void main() {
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

  Map<String, dynamic> turnStarted({String traceId = "trace-1"}) =>
      <String, dynamic>{
        "type": "chat.turn_started",
        "payload": <String, dynamic>{"traceId": traceId},
      };

  Map<String, dynamic> voice(String id, String transcript) =>
      <String, dynamic>{
        "type": "agent.voice.message",
        "payload": <String, dynamic>{
          "messageId": id,
          "text": transcript,
          "transcript": transcript,
          "mediaUrl": "/agent/voice/messages/actor-1/$id.mp3",
          "durationMs": 1200,
          "traceId": "trace-1",
        },
      };

  Map<String, dynamic> chunk(String messageId, String text) =>
      <String, dynamic>{
        "type": "chat.assistant_chunk",
        "payload": <String, dynamic>{
          "messageId": messageId,
          "traceId": "trace-1",
          "chunk": text,
          "phase": "stream",
        },
      };

  Map<String, dynamic> done({
    String finalText = "",
    List<Map<String, dynamic>>? bubbles,
  }) =>
      <String, dynamic>{
        "type": "chat.assistant_done",
        "payload": <String, dynamic>{
          "traceId": "trace-1",
          "finalText": finalText,
          if (bubbles != null) "bubbles": bubbles,
        },
      };

  MobileChatController newController() {
    final MobileChatController c = MobileChatController(
      wsBaseUrl: wsUrl(),
      historyStore: EmptyHistoryStoreForTest(),
    );
    addTearDown(c.dispose);
    c.messages.add(ChatMessage(
      messageId: "u1",
      sessionId: "main",
      role: "user",
      text: "发两条语音给我",
      timestamp: DateTime(2026, 12, 16, 10, 0),
    ));
    return c;
  }

  void expectIds(MobileChatController c, List<String> ids) {
    expect(c.messages.map((ChatMessage m) => m.messageId).toList(), ids);
  }

  void expectTimestampsMonotonic(MobileChatController c) {
    final List<ChatMessage> list = c.messages;
    for (int i = 0; i + 1 < list.length; i++) {
      expect(
        !list[i].timestamp.isAfter(list[i + 1].timestamp),
        isTrue,
        reason: "第 $i 条与第 ${i + 1} 条 timestamp 乱序，重启后本地库按时间排序会翻序",
      );
    }
  }

  test("直播单泡：先发两条语音再出文字，语音条在文字前面", () {
    final MobileChatController c = newController();
    c.debugHandleWsEvent(turnStarted());
    c.debugHandleWsEvent(voice("v1", "第一条"));
    c.debugHandleWsEvent(voice("v2", "第二条"));
    c.debugHandleWsEvent(chunk("assistant-trace-1", "好，发你啦"));
    c.debugHandleWsEvent(done(finalText: "好，发你啦"));

    expectIds(c, <String>["u1", "v1", "v2", "assistant-trace-1"]);
    expectTimestampsMonotonic(c);
  });

  test("直播分泡：先发语音后出分泡文字，语音条在文字泡前面", () {
    final MobileChatController c = newController();
    c.debugHandleWsEvent(turnStarted());
    c.debugHandleWsEvent(voice("v1", "第一条"));
    c.debugHandleWsEvent(voice("v2", "第二条"));
    c.debugHandleWsEvent(chunk("assistant-trace-1-b1", "好，发你啦"));
    c.debugHandleWsEvent(done(
      finalText: "好，发你啦",
      bubbles: <Map<String, dynamic>>[
        <String, dynamic>{"id": "assistant-trace-1-b1", "text": "好，发你啦"},
      ],
    ));
    c.debugFlushBubbleReveals();

    expectIds(c, <String>["u1", "v1", "v2", "assistant-trace-1-b1"]);
    expectTimestampsMonotonic(c);
  });

  test("直播分泡：先出文字再发语音，语音条排在文字泡后面", () {
    final MobileChatController c = newController();
    c.debugHandleWsEvent(turnStarted());
    c.debugHandleWsEvent(chunk("assistant-trace-1-b1", "我先说一句"));
    c.debugHandleWsEvent(voice("v1", "然后发条语音"));
    c.debugHandleWsEvent(done(
      finalText: "我先说一句",
      bubbles: <Map<String, dynamic>>[
        <String, dynamic>{"id": "assistant-trace-1-b1", "text": "我先说一句"},
      ],
    ));
    c.debugFlushBubbleReveals();

    expectIds(c, <String>["u1", "assistant-trace-1-b1", "v1"]);
    expectTimestampsMonotonic(c);
  });

  test("历史回填：先语音后文字的 WAL 行合并后仍按真实先后排序", () {
    final MobileChatController c = MobileChatController(
      wsBaseUrl: wsUrl(),
      historyStore: EmptyHistoryStoreForTest(),
    );
    addTearDown(c.dispose);
    final ParsedServerHistory parsed = parseServerHistoryMessages(
      raw: <dynamic>[
        <String, dynamic>{
          "role": "user",
          "text": "发两条语音给我",
          "ts": 1000,
          "clientMessageId": "u1",
        },
        <String, dynamic>{
          "role": "assistant",
          "text": "好，发你啦",
          "ts": 5000,
          "messageId": "assistant-u1",
        },
        <String, dynamic>{
          "role": "assistant",
          "text": "",
          "ts": 2000,
          "messageId": "v1",
          "voiceMessage": <String, dynamic>{
            "messageId": "v1",
            "mediaUrl": "/agent/voice/messages/actor-1/v1.mp3",
            "durationMs": 1200,
            "transcript": "第一条",
          },
        },
        <String, dynamic>{
          "role": "assistant",
          "text": "",
          "ts": 3000,
          "messageId": "v2",
          "voiceMessage": <String, dynamic>{
            "messageId": "v2",
            "mediaUrl": "/agent/voice/messages/actor-1/v2.mp3",
            "durationMs": 1200,
            "transcript": "第二条",
          },
        },
      ],
      sessionKey: "main",
    );
    c.debugMergeServerHistory(
      parsed.messages,
      turnIndexOf: parsed.turnIndexOf,
    );
    expect(
      c.messages.map((ChatMessage m) => m.messageId).toList(),
      <String>["u1", "v1", "v2", "assistant-u1"],
    );
  });

  test("历史回填：存量错序（本地文字在语音条前）按服务端权威时间自愈", () {
    final MobileChatController c = MobileChatController(
      wsBaseUrl: wsUrl(),
      historyStore: EmptyHistoryStoreForTest(),
    );
    addTearDown(c.dispose);
    // 旧版本直播落下的错序 + 旧 timestamp：文字占位泡创建时刻早于语音条
    c.messages.addAll(<ChatMessage>[
      ChatMessage(
        messageId: "u1",
        sessionId: "main",
        role: "user",
        text: "发两条语音给我",
        timestamp: DateTime.fromMillisecondsSinceEpoch(1000),
      ),
      ChatMessage(
        messageId: "assistant-u1",
        sessionId: "main",
        role: "assistant",
        text: "好，发你啦",
        timestamp: DateTime.fromMillisecondsSinceEpoch(1500),
      ),
      ChatMessage(
        messageId: "v1",
        sessionId: "main",
        role: "assistant",
        text: "",
        contentType: "audio",
        timestamp: DateTime.fromMillisecondsSinceEpoch(2000),
      ),
      ChatMessage(
        messageId: "v2",
        sessionId: "main",
        role: "assistant",
        text: "",
        contentType: "audio",
        timestamp: DateTime.fromMillisecondsSinceEpoch(3000),
      ),
    ]);
    // 服务端修复后下发的正文 ts 是正文实际出现时刻（晚于语音条）
    final List<ChatMessage> incoming = <ChatMessage>[
      ChatMessage(
        messageId: "assistant-u1",
        sessionId: "main",
        role: "assistant",
        text: "好，发你啦",
        timestamp: DateTime.fromMillisecondsSinceEpoch(5000),
      ),
    ];
    c.debugMergeServerHistory(incoming, turnIndexOf: const <int>[-1]);
    expect(
      c.messages.map((ChatMessage m) => m.messageId).toList(),
      <String>["u1", "v1", "v2", "assistant-u1"],
    );
    expectTimestampsMonotonic(c);
  });

  test("统一排序键：直播期语音带更早服务端 order 晚到，也会按 order 插回正文前", () {
    final MobileChatController c = newController();
    final int base = DateTime(2026, 12, 16, 10, 0).millisecondsSinceEpoch;
    c.debugHandleWsEvent(turnStarted(traceId: "trace-2"));
    // 正文先到（服务端 order 更大）
    c.debugHandleWsEvent(<String, dynamic>{
      "type": "chat.assistant_chunk",
      "payload": <String, dynamic>{
        "messageId": "assistant-trace-2",
        "traceId": "trace-2",
        "chunk": "好，发你啦",
        "order": base + 300,
        "phase": "stream",
      },
    });
    // 语音条后到，但服务端分配的 order 早于正文
    c.debugHandleWsEvent(<String, dynamic>{
      "type": "agent.voice.message",
      "payload": <String, dynamic>{
        "messageId": "v-order",
        "text": "第一条语音",
        "transcript": "第一条语音",
        "mediaUrl": "/agent/voice/messages/actor-1/v-order.mp3",
        "durationMs": 1200,
        "traceId": "trace-2",
        "order": base + 200,
      },
    });
    expectIds(c, <String>["u1", "v-order", "assistant-trace-2"]);
  });

  test("统一排序键：历史解析保留服务端 order（新旧消息同数值域）", () {
    final int base = DateTime(2026, 12, 16, 10, 0).millisecondsSinceEpoch;
    final ParsedServerHistory parsed = parseServerHistoryMessages(
      raw: <Map<String, dynamic>>[
        <String, dynamic>{
          "role": "user",
          "text": "发两条语音",
          "ts": base + 900000,
          "order": base + 100,
          "messageId": "u1",
        },
        <String, dynamic>{
          "role": "assistant",
          "text": "",
          "ts": base + 900000,
          "order": base + 200,
          "messageId": "v1",
          "voiceMessage": <String, dynamic>{
            "messageId": "v1",
            "mediaUrl": "/v1.mp3",
            "durationMs": 1000,
            "transcript": "晚安",
          },
        },
        <String, dynamic>{
          "role": "assistant",
          "text": "好，发你啦",
          "ts": base + 900000,
          "order": base + 300,
          "messageId": "assistant-u1",
        },
      ],
      sessionKey: "main",
    );
    // timestamp（展示时刻）故意造得同轮晚一些，排序只看 order
    final List<ChatMessage> sorted = parsed.messages.toList()
      ..sort(compareChatMessageTimeline);
    expect(sorted.map((ChatMessage m) => m.messageId).toList(),
        <String>["u1", "v1", "assistant-u1"]);
    expect(sorted.map((ChatMessage m) => m.order).toList(),
        <int>[base + 100, base + 200, base + 300]);
  });
}