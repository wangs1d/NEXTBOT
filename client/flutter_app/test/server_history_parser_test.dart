// 跨端历史回填载荷解析（server_history_parser）单测：
// - 真·分绿泡轮：assistant item 带 bubbles 对账数组 → 逐泡建消息、
//   时间戳逐泡 +j ms 错开、媒体卡挂末泡
// - 同文分泡是刻意形态：逐泡都保留（解析层不吞并）
// - 旧行/塌缩/单泡轮：无 bubbles 或仅一泡 → 单泡路径（升级前行为）
// - 脏结构静默降级：空 text 泡被过滤、非 List 结构忽略
// - user item 携带 clientMessageId 时 id 透传；user 的 bubbles 字段被忽略
import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/models/chat_models.dart";
import "package:nextbot/core/utils/server_history_parser.dart";

Map<String, dynamic> _assistantItem({
  required String text,
  List<Map<String, dynamic>>? bubbles,
  List<Map<String, dynamic>>? mediaCards,
  Map<String, dynamic>? summaryCard,
  List<Map<String, dynamic>>? pushedCards,
  int ts = 1799900000000,
}) =>
    <String, dynamic>{
      "role": "assistant",
      "text": text,
      "ts": ts,
      if (bubbles != null) "bubbles": bubbles,
      if (mediaCards != null) "mediaCards": mediaCards,
      if (summaryCard != null) "summaryCard": summaryCard,
      if (pushedCards != null) "pushedCards": pushedCards,
    };

void main() {
  group("parseServerHistoryMessages：分泡重建", () {
    test("带 bubbles 的 assistant item 逐泡建消息，fromBubbles 全 true", () {
      final ParsedServerHistory parsed = parseServerHistoryMessages(
        raw: <dynamic>[
          <String, dynamic>{
            "role": "user",
            "text": "明早叫我",
            "ts": 1799900000000,
            "clientMessageId": "msg-1"
          },
          _assistantItem(
            text: "好，到点叫你。\n\n不过你今晚得早点睡。",
            bubbles: <Map<String, dynamic>>[
              <String, dynamic>{"id": "assistant-t1-b1", "text": "好，到点叫你。"},
              <String, dynamic>{"id": "assistant-t1-b2", "text": "不过你今晚得早点睡。"},
            ],
          ),
        ],
        sessionKey: "actor-1",
      );

      expect(parsed.messages.length, 3);
      expect(parsed.fromBubbles, <bool>[false, true, true]);
      final ChatMessage b1 = parsed.messages[1];
      final ChatMessage b2 = parsed.messages[2];
      expect(b1.role, "assistant");
      expect(b1.text, "好，到点叫你。");
      expect(b2.text, "不过你今晚得早点睡。");
      // 分泡 id 用服务端对账数组的稳定 id（2026-12-12）：与实时落屏同一 id
      // 空间，重叠窗口重复拉取时按 messageId 去重，不再整段重复插入；
      // 时间戳逐泡 +j ms 错开（排序稳定不翻序）
      expect(b1.messageId, "assistant-t1-b1");
      expect(b2.messageId, "assistant-t1-b2");
      expect(b1.messageId == b2.messageId, isFalse);
      expect(
        b2.timestamp.isAfter(b1.timestamp),
        isTrue,
        reason: "同轮多泡同毫秒会在时间戳排序下不稳定翻序，必须逐泡错开",
      );
      expect(b1.sessionId, "actor-1");
    });

    test("同文分泡是刻意形态：解析层逐泡保留不吞并", () {
      final ParsedServerHistory parsed = parseServerHistoryMessages(
        raw: <dynamic>[
          _assistantItem(
            text: "好。\n\n好。",
            bubbles: <Map<String, dynamic>>[
              <String, dynamic>{"id": "assistant-t1-b1", "text": "好。"},
              <String, dynamic>{"id": "assistant-t1-b2", "text": "好。"},
            ],
          ),
        ],
        sessionKey: "actor-1",
      );

      expect(parsed.messages.length, 2);
      expect(parsed.messages[0].text, "好。");
      expect(parsed.messages[1].text, "好。");
      expect(parsed.fromBubbles, <bool>[true, true]);
    });

    test("媒体卡挂在末泡（与实时路径媒体挂当前流式末泡同构）", () {
      final List<Map<String, dynamic>> cards = <Map<String, dynamic>>[
        <String, dynamic>{"type": "image", "url": "/agent/images/a.png"},
      ];
      final ParsedServerHistory parsed = parseServerHistoryMessages(
        raw: <dynamic>[
          _assistantItem(
            text: "看这两张。\n\n第二张更好看。",
            bubbles: <Map<String, dynamic>>[
              <String, dynamic>{"id": "assistant-t1-b1", "text": "看这两张。"},
              <String, dynamic>{"id": "assistant-t1-b2", "text": "第二张更好看。"},
            ],
            mediaCards: cards,
          ),
        ],
        sessionKey: "actor-1",
      );

      expect(parsed.messages[0].mediaCards, isNull);
      expect(parsed.messages[1].mediaCards, isNotNull);
    });

    test("结构化卡标记挂末泡：分泡轮的天气卡从 assistantText 回填（2026-12-07）", () {
      const String cardJson =
          '{"avatar":"NB","title":"兴义 明日小雨","items":[{"type":"num","text":"小雨"}],"cardType":"weather","cardId":"w1"}';
      final ParsedServerHistory parsed = parseServerHistoryMessages(
        raw: <dynamic>[
          _assistantItem(
            // assistantText（WAL 定稿文本）带卡标记；bubbles 是流式分泡快照，
            // 天然不含标记（卡在 done 阶段才附加）
            text: "明天有雨，记得带伞。\n\n[AGENT_RESULT_CARD_START]\n$cardJson\n[AGENT_RESULT_CARD_END]",
            bubbles: <Map<String, dynamic>>[
              <String, dynamic>{"id": "assistant-t1-b1", "text": "明天有雨，记得带伞。"},
              <String, dynamic>{"id": "assistant-t1-b2", "text": "出门看下预报。"},
            ],
          ),
        ],
        sessionKey: "actor-1",
      );

      expect(parsed.messages.length, 2);
      // 卡标记挂末泡：渲染层的标记解析据此重建天气卡
      expect(parsed.messages[0].text.contains("AGENT_RESULT_CARD"), isFalse);
      expect(parsed.messages[1].text.contains("[AGENT_RESULT_CARD_START]"), isTrue);
      expect(parsed.messages[1].text.contains('"cardType":"weather"'), isTrue);
    });

    test("无卡标记的普通分泡轮：末泡正文不被污染", () {
      final ParsedServerHistory parsed = parseServerHistoryMessages(
        raw: <dynamic>[
          _assistantItem(
            text: "好的，记住了。",
            bubbles: <Map<String, dynamic>>[
              <String, dynamic>{"id": "assistant-t1-b1", "text": "好的，"},
              <String, dynamic>{"id": "assistant-t1-b2", "text": "记住了。"},
            ],
          ),
        ],
        sessionKey: "actor-1",
      );
      expect(parsed.messages.length, 2);
      expect(parsed.messages[1].text.contains("AGENT_RESULT_CARD"), isFalse);
    });

    test("空 text 泡被过滤；全空 → 降级单泡", () {      final ParsedServerHistory filtered = parseServerHistoryMessages(
        raw: <dynamic>[
          _assistantItem(
            text: "只有一条真的。",
            bubbles: <Map<String, dynamic>>[
              <String, dynamic>{"id": "assistant-t1-b1", "text": "  "},
              <String, dynamic>{"id": "assistant-t1-b2", "text": "只有一条真的。"},
            ],
          ),
        ],
        sessionKey: "actor-1",
      );
      expect(filtered.messages.length, 1);
      expect(filtered.fromBubbles, <bool>[false], reason: "只剩一泡 → 单泡路径");
    });

    test("缺 bubbles / 单泡轮 / 非 List 脏结构 → 单泡路径（旧行为）", () {
      final ParsedServerHistory noField = parseServerHistoryMessages(
        raw: <dynamic>[_assistantItem(text: "整轮单泡正文。")],
        sessionKey: "actor-1",
      );
      expect(noField.messages.length, 1);
      expect(noField.messages[0].text, "整轮单泡正文。");
      expect(noField.fromBubbles, <bool>[false]);

      final ParsedServerHistory single = parseServerHistoryMessages(
        raw: <dynamic>[
          _assistantItem(
            text: "单泡。",
            bubbles: <Map<String, dynamic>>[
              <String, dynamic>{"id": "assistant-t1-b1", "text": "单泡。"},
            ],
          ),
        ],
        sessionKey: "actor-1",
      );
      expect(single.messages.length, 1);
      expect(single.fromBubbles, <bool>[false]);

      final ParsedServerHistory dirty = parseServerHistoryMessages(
        raw: <dynamic>[
          _assistantItem(text: "脏结构。", bubbles: <Map<String, dynamic>>[]),
        ],
        sessionKey: "actor-1",
      );
      expect(dirty.messages.length, 1);
      expect(dirty.fromBubbles, <bool>[false]);
    });

    test("明日预览历史透传 messageId 与结构化 digest", () {
      final Map<String, dynamic> digest = <String, dynamic>{
        "date": "2026-11-28",
        "tomorrowWeather": <String, dynamic>{
          "text": "小雨",
          "minC": 15,
          "maxC": 19,
          "alerts": <String>[],
        },
        "narrationText": "明天有小雨，记得带伞。",
      };
      final ParsedServerHistory parsed = parseServerHistoryMessages(
        raw: <dynamic>[
          <String, dynamic>{
            "role": "assistant",
            "text": "明天有小雨，记得带伞。",
            "ts": 1799900000000,
            "messageId": "evening-digest-2026-11-28",
            "eveningDigest": digest,
          },
        ],
        sessionKey: "actor-1",
      );
      final ChatMessage message = parsed.messages.single;
      expect(message.messageId, "evening-digest-2026-11-28");
      expect(message.contentType, "evening_digest");
      expect(message.eveningDigest, digest);
    });

    test("WAL 里的 morningBriefing 遗留键被忽略：降级为纯文本（2026-12-02 晨报整体下线）", () {
      final ParsedServerHistory parsed = parseServerHistoryMessages(
        raw: <dynamic>[
          <String, dynamic>{
            "role": "assistant",
            "text": "早上好，今天有 3 件事。",
            "ts": 1799900000000,
            "messageId": "morning-briefing-2026-11-29",
            "morningBriefing": <String, dynamic>{
              "appellation": "小王",
              "narrationText": "早上好，今天有 3 件事。",
            },
          },
        ],
        sessionKey: "actor-1",
      );
      final ChatMessage message = parsed.messages.single;
      // 历史行仍在（文本气泡），只是不再以简报卡形态还原
      expect(message.messageId, "morning-briefing-2026-11-29");
      expect(message.contentType, "text");
    });

    test("纯媒体卡轮（正文为空）保留：重装后搜图对话不再只剩提问", () {
      final ParsedServerHistory parsed = parseServerHistoryMessages(
        raw: <dynamic>[
          <String, dynamic>{
            "role": "user",
            "text": "帮我搜几张照片",
            "ts": 1799900000000,
            "clientMessageId": "msg-photo",
          },
          _assistantItem(
            text: "",
            mediaCards: <Map<String, dynamic>>[
              <String, dynamic>{
                "type": "image",
                "mediaUrl": "/agent/images/p.png",
              },
            ],
            ts: 1799900000001,
          ),
        ],
        sessionKey: "actor-1",
      );
      expect(parsed.messages.length, 2);
      final ChatMessage assistant = parsed.messages[1];
      expect(assistant.role, "assistant");
      expect(assistant.text, "");
      expect(assistant.mediaCards?.length, 1);
    });

    test("user item 透传 clientMessageId；user 的 bubbles 字段被忽略", () {
      final ParsedServerHistory parsed = parseServerHistoryMessages(
        raw: <dynamic>[
          <String, dynamic>{
            "role": "user",
            "text": "在吗",
            "ts": 1799900000000,
            "clientMessageId": "msg-9",
            "bubbles": <Map<String, dynamic>>[
              <String, dynamic>{"id": "x", "text": "不该拆"},
            ],
          },
        ],
        sessionKey: "actor-1",
      );
      expect(parsed.messages.length, 1);
      expect(parsed.messages[0].messageId, "msg-9");
      expect(parsed.messages[0].role, "user");
      expect(parsed.fromBubbles, <bool>[false]);
    });
  });

  group("parseServerHistoryMessages：服务端轮边界", () {
    test("无用户锚的主动消息（明日预览）独立成轮，不并入上一轮", () {
      final ParsedServerHistory parsed = parseServerHistoryMessages(
        raw: <dynamic>[
          <String, dynamic>{
            "role": "user",
            "text": "没事",
            "ts": 1799900000000,
            "clientMessageId": "msg-1",
          },
          <String, dynamic>{
            "role": "assistant",
            "text": "行，那先不管了。",
            "ts": 1799900000001,
          },
          <String, dynamic>{
            "role": "assistant",
            "text": "明天11点去游泳。",
            "ts": 1799900100000,
            "messageId": "evening-digest-2026-12-07",
            "eveningDigest": <String, dynamic>{
              "date": "2026-12-07",
              "narrationText": "明天11点去游泳。",
            },
          },
        ],
        sessionKey: "actor-1",
      );
      // 每条 raw item 一个轮序号：卡片与上一轮回复必须分开
      expect(parsed.turnIndexOf, <int>[0, 1, 2]);
      expect(parsed.messages[2].contentType, "evening_digest");
      // 防回归：按 role 切轮会把 3 条并成 [user, assistant, assistant]
      expect(parsed.messages[2].messageId, "evening-digest-2026-12-07");
    });

    test("分泡展开的多条共用同一轮序号", () {
      final ParsedServerHistory parsed = parseServerHistoryMessages(
        raw: <dynamic>[
          <String, dynamic>{
            "role": "user",
            "text": "在吗",
            "ts": 1799900000000,
            "clientMessageId": "msg-1",
          },
          _assistantItem(
            text: "在。\\n\\n怎么了？",
            bubbles: <Map<String, dynamic>>[
              <String, dynamic>{"id": "a-b1", "text": "在。"},
              <String, dynamic>{"id": "a-b2", "text": "怎么了？"},
            ],
          ),
        ],
        sessionKey: "actor-1",
      );
      expect(parsed.turnIndexOf, <int>[0, 1, 1]);
    });
  });

  group("parseServerHistoryMessages：side-channel 卡回填（2026-12-11）", () {
    test("summaryCard 落到 ChatMessage.summaryCard（正文为空也保留）", () {
      final ParsedServerHistory parsed = parseServerHistoryMessages(
        raw: <dynamic>[
          _assistantItem(
            text: "",
            summaryCard: <String, dynamic>{"title": "今日速览", "items": <String>["a"]},
          ),
        ],
        sessionKey: "actor-1",
      );
      expect(parsed.messages.length, 1);
      expect(parsed.messages[0].summaryCard?["title"], "今日速览");
    });

    test("pushedCards 还原为卡片标记块，交给既有卡片渲染", () {
      final ParsedServerHistory parsed = parseServerHistoryMessages(
        raw: <dynamic>[
          _assistantItem(
            text: "扫这个码",
            pushedCards: <Map<String, dynamic>>[
              <String, dynamic>{
                "cardType": "shopping_login",
                "title": "登录淘宝",
              },
            ],
          ),
        ],
        sessionKey: "actor-1",
      );
      expect(parsed.messages.length, 1);
      final String text = parsed.messages[0].text;
      expect(text.contains("[AGENT_RESULT_CARD_START]"), isTrue);
      expect(text.contains("shopping_login"), isTrue);
      expect(text.contains("[AGENT_RESULT_CARD_END]"), isTrue);
    });

    test("分泡轮：pushedCards 标记与 summaryCard 都挂末泡", () {
      final ParsedServerHistory parsed = parseServerHistoryMessages(
        raw: <dynamic>[
          _assistantItem(
            text: "第一句\\n\\n第二句",
            bubbles: <Map<String, dynamic>>[
              <String, dynamic>{"id": "b1", "text": "第一句"},
              <String, dynamic>{"id": "b2", "text": "第二句"},
            ],
            summaryCard: <String, dynamic>{"title": "摘要"},
            pushedCards: <Map<String, dynamic>>[
              <String, dynamic>{"cardType": "shopping_login"},
            ],
          ),
        ],
        sessionKey: "actor-1",
      );
      expect(parsed.messages.length, 2);
      expect(parsed.messages[0].summaryCard, isNull);
      expect(parsed.messages[1].summaryCard?["title"], "摘要");
      expect(parsed.messages[1].text.contains("shopping_login"), isTrue);
    });
  });

  group("parseServerHistoryMessages：语音条回填（2026-12-16）", () {
    test("voiceMessage 还原为可重播语音气泡，messageId 与实时事件同源", () {
      final ParsedServerHistory parsed = parseServerHistoryMessages(
        raw: <dynamic>[
          <String, dynamic>{
            "role": "assistant",
            "text": "",
            "ts": 1799900000000,
            "messageId": "voice-msg-1",
            "voiceMessage": <String, dynamic>{
              "messageId": "voice-msg-1",
              "mediaUrl": "/agent/voice/messages/actor-1/voice-msg-1.mp3",
              "durationMs": 3200,
              "transcript": "晚安，早点睡",
            },
          },
        ],
        sessionKey: "actor-1",
      );
      expect(parsed.messages.length, 1);
      final ChatMessage m = parsed.messages.single;
      expect(m.messageId, "voice-msg-1");
      expect(m.contentType, "audio");
      expect(m.text, "");
      expect(m.durationMs, 3200);
      expect(m.attachments, hasLength(1));
      final MessageAttachment a = m.attachments.single;
      expect(a.type, MessageAttachmentType.audio);
      expect(a.url, "/agent/voice/messages/actor-1/voice-msg-1.mp3");
      expect(a.durationMs, 3200);
      expect(a.transcript, "晚安，早点睡");
      expect(a.mimeType, "audio/mpeg");
    });

    test("语音条不叠重复文字泡：即使正文带 transcript 也只渲染语音气泡", () {
      final ParsedServerHistory parsed = parseServerHistoryMessages(
        raw: <dynamic>[
          <String, dynamic>{
            "role": "assistant",
            "text": "晚安，早点睡",
            "ts": 1799900000000,
            "messageId": "voice-msg-2",
            "voiceMessage": <String, dynamic>{
              "messageId": "voice-msg-2",
              "mediaUrl": "/agent/voice/messages/actor-1/voice-msg-2.mp3",
              "durationMs": 1500,
              "transcript": "晚安，早点睡",
            },
          },
        ],
        sessionKey: "actor-1",
      );
      expect(parsed.messages.single.contentType, "audio");
      expect(parsed.messages.single.text, "");
    });
  });
}
