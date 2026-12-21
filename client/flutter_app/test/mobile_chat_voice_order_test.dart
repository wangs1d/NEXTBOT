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
    bool progressPreview = false,
  }) =>
      <String, dynamic>{
        "type": "chat.assistant_done",
        "payload": <String, dynamic>{
          "traceId": "trace-1",
          "finalText": finalText,
          if (bubbles != null) "bubbles": bubbles,
          if (progressPreview) "progressPreview": true,
        },
      };

  Map<String, dynamic> progress(String text) => <String, dynamic>{
        "type": "chat.turn_progress",
        "payload": <String, dynamic>{
          "traceId": "trace-1",
          "messageId": "assistant-trace-1",
          "chunk": text,
          "phase": "stream",
        },
      };

  Map<String, dynamic> streamReset() => <String, dynamic>{
        "type": "chat.stream_reset",
        "payload": <String, dynamic>{
          "traceId": "trace-1",
          "messageId": "assistant-trace-1",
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

  test("语音投递轮：模型在 tool_calls 前流出的垫话随 stream_reset 撤回，界面只剩语音条", () {
    final MobileChatController c = newController();
    c.debugHandleWsEvent(turnStarted(traceId: "trace-1"));
    c.debugHandleWsEvent(
        chunk("assistant-trace-1-b1", "大哥，这段话我给你读一遍。"));
    c.debugHandleWsEvent(voice("v1", "第一条"));
    c.debugHandleWsEvent(<String, dynamic>{
      "type": "chat.stream_reset",
      "payload": <String, dynamic>{
        "sessionId": "main",
        "messageId": "assistant-trace-1",
        "traceId": "trace-1",
      },
    });
    c.debugHandleWsEvent(done(finalText: ""));
    c.debugFlushBubbleReveals();

    expectIds(c, <String>["u1", "v1"]);
    expectTimestampsMonotonic(c);
  });

  test("重启合并：单泡历史沿用分泡 id（assistant-u1-b1），与本地直播落盘对账不重复渲染", () {
    final int base = DateTime(2026, 12, 20, 20, 14).millisecondsSinceEpoch;
    final MobileChatController c = MobileChatController(
      wsBaseUrl: wsUrl(),
      historyStore: EmptyHistoryStoreForTest(),
    );
    addTearDown(c.dispose);
    // 本地直播落盘：用户提问、垫话单泡（分泡车道 id）、两条语音条
    c.messages.addAll(<ChatMessage>[
      ChatMessage(
        messageId: "msg-1",
        sessionId: "main",
        role: "user",
        text: "把这段话用语音给我读一遍",
        timestamp: DateTime.fromMillisecondsSinceEpoch(base + 100),
        order: base + 100,
      ),
      ChatMessage(
        messageId: "assistant-msg-1-b1",
        sessionId: "main",
        role: "assistant",
        text: "大哥，这段话我给你读一遍。",
        timestamp: DateTime.fromMillisecondsSinceEpoch(base + 250),
        order: base + 250,
      ),
      ChatMessage(
        messageId: "v1",
        sessionId: "main",
        role: "assistant",
        text: "",
        contentType: "audio",
        timestamp: DateTime.fromMillisecondsSinceEpoch(base + 300),
        order: base + 300,
      ),
      ChatMessage(
        messageId: "v2",
        sessionId: "main",
        role: "assistant",
        text: "",
        contentType: "audio",
        timestamp: DateTime.fromMillisecondsSinceEpoch(base + 400),
        order: base + 400,
      ),
    ]);
    // 服务端历史：单泡 assistant item 基础 messageId=assistant-msg-1，bubbles 里带稳定分泡 id
    final ParsedServerHistory parsed = parseServerHistoryMessages(
      raw: <dynamic>[
        <String, dynamic>{
          "role": "user",
          "text": "把这段话用语音给我读一遍",
          "ts": base + 100,
          "order": base + 100,
          "messageId": "msg-1",
          "clientMessageId": "msg-1",
        },
        <String, dynamic>{
          "role": "assistant",
          "text": "",
          "ts": base + 250,
          "order": base + 250,
          "messageId": "assistant-msg-1",
          "bubbles": <Map<String, dynamic>>[
            <String, dynamic>{
              "id": "assistant-msg-1-b1",
              "text": "大哥，这段话我给你读一遍。",
              "order": base + 250,
            },
          ],
        },
        <String, dynamic>{
          "role": "assistant",
          "text": "",
          "ts": base + 300,
          "order": base + 300,
          "messageId": "v1",
          "voiceMessage": <String, dynamic>{
            "messageId": "v1",
            "mediaUrl": "/v1.mp3",
            "durationMs": 1200,
            "transcript": "第一条",
          },
        },
        <String, dynamic>{
          "role": "assistant",
          "text": "",
          "ts": base + 400,
          "order": base + 400,
          "messageId": "v2",
          "voiceMessage": <String, dynamic>{
            "messageId": "v2",
            "mediaUrl": "/v2.mp3",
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
      <String>["msg-1", "assistant-msg-1-b1", "v1", "v2"],
      reason: "同一句话不能因为历史回填 id 错位再渲染一遍",
    );
    expectTimestampsMonotonic(c);
  });

  test("重启合并：旧版基础 id 本地消息与新分泡 id 历史消息按 id 等价互认，不重复", () {
    final int base = DateTime(2026, 12, 20, 20, 14).millisecondsSinceEpoch;
    final MobileChatController c = MobileChatController(
      wsBaseUrl: wsUrl(),
      historyStore: EmptyHistoryStoreForTest(),
    );
    addTearDown(c.dispose);
    c.messages.addAll(<ChatMessage>[
      ChatMessage(
        messageId: "u1",
        sessionId: "main",
        role: "user",
        text: "在吗",
        timestamp: DateTime.fromMillisecondsSinceEpoch(base + 100),
        order: base + 100,
      ),
      ChatMessage(
        messageId: "assistant-u1",
        sessionId: "main",
        role: "assistant",
        text: "嗯，我在。",
        timestamp: DateTime.fromMillisecondsSinceEpoch(base + 200),
        order: base + 200,
      ),
    ]);
    final List<ChatMessage> incoming = <ChatMessage>[
      ChatMessage(
        messageId: "assistant-u1-b1",
        sessionId: "main",
        role: "assistant",
        text: "嗯，我在。",
        timestamp: DateTime.fromMillisecondsSinceEpoch(base + 200),
        order: base + 200,
      ),
    ];
    c.debugMergeServerHistory(incoming, turnIndexOf: const <int>[-1]);
    expect(
      c.messages.map((ChatMessage m) => m.messageId).toList(),
      <String>["u1", "assistant-u1"],
    );
  });

  test("重启合并：服务端已撤回垫话（历史只剩用户锚与语音条）时，本地残留垫话泡一并清掉", () {
    final int base = DateTime(2026, 12, 20, 20, 14).millisecondsSinceEpoch;
    final MobileChatController c = MobileChatController(
      wsBaseUrl: wsUrl(),
      historyStore: EmptyHistoryStoreForTest(),
    );
    addTearDown(c.dispose);
    c.messages.addAll(<ChatMessage>[
      ChatMessage(
        messageId: "msg-1",
        sessionId: "main",
        role: "user",
        text: "把这段话用语音给我读一遍",
        timestamp: DateTime.fromMillisecondsSinceEpoch(base + 100),
        order: base + 100,
      ),
      ChatMessage(
        messageId: "assistant-msg-1-b1",
        sessionId: "main",
        role: "assistant",
        text: "大哥，这段话我给你读一遍。",
        timestamp: DateTime.fromMillisecondsSinceEpoch(base + 250),
        order: base + 250,
      ),
      ChatMessage(
        messageId: "v1",
        sessionId: "main",
        role: "assistant",
        text: "",
        contentType: "audio",
        timestamp: DateTime.fromMillisecondsSinceEpoch(base + 300),
        order: base + 300,
      ),
    ]);
    final ParsedServerHistory parsed = parseServerHistoryMessages(
      raw: <dynamic>[
        <String, dynamic>{
          "role": "user",
          "text": "把这段话用语音给我读一遍",
          "ts": base + 100,
          "order": base + 100,
          "messageId": "msg-1",
          "clientMessageId": "msg-1",
        },
        <String, dynamic>{
          "role": "assistant",
          "text": "",
          "ts": base + 300,
          "order": base + 300,
          "messageId": "v1",
          "voiceMessage": <String, dynamic>{
            "messageId": "v1",
            "mediaUrl": "/v1.mp3",
            "durationMs": 1200,
            "transcript": "第一条",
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
      <String>["msg-1", "v1"],
      reason: "语音投递轮历史里没有文字成品，本地残留的垫话泡必须清掉",
    );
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

  test("重启合并：旧回填 -hist-N 形态的本地垫话泡同样按同轮锚清掉", () {
    final int base = DateTime(2026, 12, 20, 20, 14).millisecondsSinceEpoch;
    final MobileChatController c = MobileChatController(
      wsBaseUrl: wsUrl(),
      historyStore: EmptyHistoryStoreForTest(),
    );
    addTearDown(c.dispose);
    c.messages.addAll(<ChatMessage>[
      ChatMessage(
        messageId: "msg-1",
        sessionId: "main",
        role: "user",
        text: "把这段话用语音给我读一遍",
        timestamp: DateTime.fromMillisecondsSinceEpoch(base + 100),
        order: base + 100,
      ),
      ChatMessage(
        messageId: "assistant-msg-1-hist-0",
        sessionId: "main",
        role: "assistant",
        text: "大哥，这段话我给你读一遍。",
        timestamp: DateTime.fromMillisecondsSinceEpoch(base + 250),
        order: base + 250,
      ),
    ]);
    c.debugMergeServerHistory(
      <ChatMessage>[
        ChatMessage(
          messageId: "msg-1",
          sessionId: "main",
          role: "user",
          text: "把这段话用语音给我读一遍",
          timestamp: DateTime.fromMillisecondsSinceEpoch(base + 100),
          order: base + 100,
        ),
      ],
      turnIndexOf: const <int>[0],
    );
    expect(
      c.messages.map((ChatMessage m) => m.messageId).toList(),
      <String>["msg-1"],
    );
  });

  test("协议分层：过程预览随工具边界 stream_reset 清空，语音轮 done 只剩语音条", () {
    final MobileChatController c = newController();
    c.debugHandleWsEvent(turnStarted());
    // 模型在调语音工具前流出的文字只进入临时占位预览（streaming、不落正式消息）
    c.debugHandleWsEvent(progress("大哥，这段话我给你读一遍。"));
    expect(c.messages.last.streaming, isTrue);
    expect(c.messages.last.text, "大哥，这段话我给你读一遍。");
    // 工具开始执行 → 服务端在工具边界作废过程预览（占位预览被撤回/清空）
    c.debugHandleWsEvent(streamReset());
    expect(
      c.messages.any((ChatMessage m) =>
          m.role == "assistant" && m.text.contains("读一遍")),
      isFalse,
    );
    // 语音条落正式消息轨道
    c.debugHandleWsEvent(voice("v1", "第一条"));
    c.debugHandleWsEvent(voice("v2", "第二条"));
    // 语音投递轮 done 无正文/无气泡 → 占位泡撤掉，不留任何垫话文字
    c.debugHandleWsEvent(done(progressPreview: true));
    expectIds(c, <String>["u1", "v1", "v2"]);
  });

  test("协议分层：done 正式正文替换预览，不把预览当第二份正文", () {
    final MobileChatController c = newController();
    c.debugHandleWsEvent(turnStarted());
    c.debugHandleWsEvent(progress("我先查一下。"));
    c.debugHandleWsEvent(done(finalText: "查到了：明天晴。", progressPreview: true));
    expectIds(c, <String>["u1", "assistant-trace-1"]);
    expect(c.messages.last.text, "查到了：明天晴。");
  });

  test("协议分层：done 带正式分泡时，带预览文字的占位泡必须让位（防预览+正文并存）", () {
    final MobileChatController c = newController();
    c.debugHandleWsEvent(turnStarted());
    c.debugHandleWsEvent(progress("大哥，这段话我给你读一遍。"));
    c.debugHandleWsEvent(done(
      progressPreview: true,
      bubbles: <Map<String, dynamic>>[
        <String, dynamic>{
          "id": "assistant-trace-1",
          "text": "第一泡",
          "order": DateTime(2026, 12, 16, 10, 0, 1).millisecondsSinceEpoch,
        },
        <String, dynamic>{
          "id": "assistant-trace-1-b2",
          "text": "第二泡",
          "order": DateTime(2026, 12, 16, 10, 0, 2).millisecondsSinceEpoch,
        },
      ],
    ));
    c.debugFlushBubbleReveals();
    expect(
      c.messages.map((ChatMessage m) => m.messageId).toList(),
      <String>["u1", "assistant-trace-1", "assistant-trace-1-b2"],
    );
    expect(c.messages.any((ChatMessage m) => m.text.contains("读一遍")), isFalse);
  });

  test("消息 ID 统一：done 分泡首泡=基础 id、后续=-b2，无 -b1 别名且无重复", () {
    final MobileChatController c = newController();
    c.debugHandleWsEvent(turnStarted());
    c.debugHandleWsEvent(progress("过程预览"));
    c.debugHandleWsEvent(done(
      progressPreview: true,
      finalText: "第一句\n第二句",
      bubbles: <Map<String, dynamic>>[
        <String, dynamic>{
          "id": "assistant-trace-1",
          "text": "第一句",
          "order": DateTime(2026, 12, 16, 10, 0, 1).millisecondsSinceEpoch,
        },
        <String, dynamic>{
          "id": "assistant-trace-1-b2",
          "text": "第二句",
          "order": DateTime(2026, 12, 16, 10, 0, 2).millisecondsSinceEpoch,
        },
      ],
    ));
    c.debugFlushBubbleReveals();
    expect(
      c.messages.map((ChatMessage m) => m.messageId).toList(),
      <String>["u1", "assistant-trace-1", "assistant-trace-1-b2"],
    );
    expect(c.messages.map((ChatMessage m) => m.text).toList(),
        <String>["发两条语音给我", "第一句", "第二句"]);
    expect(
      c.messages.where((ChatMessage m) => m.messageId.endsWith("-b1")).isEmpty,
      isTrue,
    );
  });
}