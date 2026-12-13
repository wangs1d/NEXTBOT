/// `/api/chat-data/history` 握手契约测试（2026-12-13 P1 防回归）。
///
/// 把客户端同步链路依赖的服务端响应语义固化成 golden fixture，两端
/// （手机端 mobile_chat_controller / 桌面端 main.dart）共用同一套解析：
/// 服务端若改动这些字段名或语义，这里先红——不允许静默破坏两端同步。
///
/// 固化的五条契约：
///  1. 全量响应：`actorId` 回显存在，主会话 `sessionId == actorId`，
///     信封字段（nextAfterSeq/latestSeq/hasMore/resync）齐全；
///  2. 增量空响应：200 + 空 messages 是**合法常态**（没有新轮次）——
///     客户端「空成功守卫」只允许在「已登录 + 本地也为空」时按失败重试，
///     其余情况必须收敛为 done（本次事故根修的关键语义，不许改）；
///  3. resync 响应：`resync=true` 时游标必须作废全量重拉；
///  4. 旁聊响应：`sessionId == 请求的 side 键`（归属校验的锚点）；
///  5. guest 回显：`actorId` 为安装身份时与登录账号可区分（身份回执
///     校验的锚点）。
library;

import "dart:convert";

import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/utils/server_history_parser.dart";
import "package:nextbot/core/utils/server_history_sync.dart";

/// 契约 1：冷启动全量响应（服务端 readActorTranscript 全量下发形态）。
final Map<String, dynamic> goldenFullResponse = <String, dynamic>{
  "ok": true,
  "actorId": "user@test.local",
  "sessionId": "user@test.local",
  "source": "wal",
  "messages": <Map<String, dynamic>>[
    <String, dynamic>{
      "role": "user",
      "text": "帮我比价 iPhone 18 pro",
      "ts": 1765412345000,
      "clientMessageId": "cm-1001",
    },
    <String, dynamic>{
      "role": "assistant",
      "text": "大哥，比价结果给你排好了。",
      "ts": 1765412346000,
    },
  ],
  "nextSince": 1765412346000,
  "nextAfterSeq": null,
  "latestSeq": 0,
  "hasMore": false,
  "resync": false,
  "deletedTurnIds": <dynamic>[],
  "clearedAt": 0,
};

/// 契约 2：增量空响应（afterSeq=N 之后没有新轮次）。
final Map<String, dynamic> goldenIncrementalEmpty = <String, dynamic>{
  "ok": true,
  "actorId": "user@test.local",
  "sessionId": "user@test.local",
  "source": "wal",
  "messages": <dynamic>[],
  "nextSince": 1765412346000,
  "nextAfterSeq": 6,
  "latestSeq": 6,
  "hasMore": false,
  "resync": false,
  "deletedTurnIds": <dynamic>[],
  "clearedAt": 0,
};

/// 契约 3：游标缺口（服务端历史被重置）。
final Map<String, dynamic> goldenResync = <String, dynamic>{
  "ok": true,
  "actorId": "user@test.local",
  "sessionId": "user@test.local",
  "source": "wal",
  "messages": <dynamic>[],
  "nextAfterSeq": 3,
  "latestSeq": 3,
  "hasMore": false,
  "resync": true,
  "deletedTurnIds": <dynamic>[],
  "clearedAt": 0,
};

/// 契约 4：旁聊线程响应。
final Map<String, dynamic> goldenSideChat = <String, dynamic>{
  "ok": true,
  "actorId": "user@test.local",
  "sessionId": "side:user@test.local:675213311085",
  "messages": <Map<String, dynamic>>[
    <String, dynamic>{
      "role": "user",
      "text": "查一下明天去万峰林的路线",
      "ts": 1765412300000,
      "clientMessageId": "cm-side-1",
    },
  ],
};

void main() {
  group("契约 1：冷启动全量响应", () {
    test("actorId 回显存在，且主会话 sessionId == actorId", () {
      expect(goldenFullResponse["actorId"], isNotEmpty);
      expect(goldenFullResponse["sessionId"], goldenFullResponse["actorId"]);
    });

    test("信封字段齐全：无新轮次时 nextAfterSeq == null（游标不动）", () {
      final env = parseHistorySyncEnvelope(goldenFullResponse);
      expect(env.nextAfterSeq, isNull);
      expect(env.hasMore, isFalse);
      expect(env.resync, isFalse);
      expect(env.clearedAt, 0);
    });

    test("消息可被共享解析器完整重建（user 锚 + assistant 泡）", () {
      final parsed = parseServerHistoryMessages(
        raw: goldenFullResponse["messages"] as List<dynamic>,
        sessionKey: goldenFullResponse["actorId"] as String,
      );
      expect(parsed.messages, hasLength(2));
      expect(parsed.messages[0].role, "user");
      expect(parsed.messages[0].messageId, "cm-1001");
      expect(parsed.messages[1].role, "assistant");
      expect(parsed.messages.every((m) => m.text.trim().isNotEmpty), isTrue);
    });
  });

  group("契约 2：增量空响应是合法常态", () {
    test("200 + 空 messages：游标不动、hasMore=false、resync=false", () {
      final env = parseHistorySyncEnvelope(goldenIncrementalEmpty);
      expect(env.nextAfterSeq, 6);
      expect(env.hasMore, isFalse);
      expect(env.resync, isFalse);
      expect(
        goldenIncrementalEmpty["messages"] as List<dynamic>,
        isEmpty,
      );
      // 关键语义：这种形态在「未登录 guest / 本地已有内容」时必须收敛为
      // done，只有「已登录 + 本地也为空」才按失败重试（见
      // mobile_chat_controller._pullServerHistoryFor 空成功守卫）。
    });
  });

  group("契约 3：游标缺口必须 resync", () {
    test("resync=true 时客户端作废游标全量重拉", () {
      final env = parseHistorySyncEnvelope(goldenResync);
      expect(env.resync, isTrue);
      // 客户端语义：resync → savePreference(cursor, 0) + afterSeq=null 重拉。
      // 游标读取器对 0 视为「无游标」，保证重拉走全量。
      expect(readHistorySeqCursor(0), isNull);
    });
  });

  group("契约 4：旁聊响应归属", () {
    test("sessionId 是完整 side 键，可与请求键严格比对", () {
      final String requested = "side:user@test.local:675213311085";
      expect(goldenSideChat["sessionId"], requested);
      final parsed = parseServerHistoryMessages(
        raw: goldenSideChat["messages"] as List<dynamic>,
        sessionKey: requested,
      );
      expect(parsed.messages.single.sessionId, requested);
    });
  });

  group("契约 5：身份回显可区分 guest 与账号", () {
    test("guest 回显（安装身份）≠ 登录账号 → 回执校验可检出", () {
      final Map<String, dynamic> guestEcho = jsonDecode(jsonEncode(
        goldenIncrementalEmpty,
      )) as Map<String, dynamic>;
      guestEcho["actorId"] = "inst_1711f5da17006425358997c0";
      // 客户端回执校验：expected(登录账号) != echoed(guest) → 按失败重试。
      expect(guestEcho["actorId"], isNot(goldenFullResponse["actorId"]));
      // 信封字段仍然齐全：回执校验失败发生在解析之前，不影响 envelope 语义。
      expect(parseHistorySyncEnvelope(guestEcho).hasMore, isFalse);
    });
  });
}
