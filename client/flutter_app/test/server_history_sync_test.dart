import "package:flutter_test/flutter_test.dart";
import "package:nextbot/core/utils/server_history_sync.dart";

/// 序号游标与同步信封（2026-12-13，对齐主流 IM「按序号增量同步」）。
void main() {
  group("序号游标", () {
    test("无游标 / 0 / 脏值 → null（调用方走全量）", () {
      expect(readHistorySeqCursor(null), isNull);
      expect(readHistorySeqCursor(0), isNull);
      expect(readHistorySeqCursor("abc"), isNull);
    });

    test("int / num / 数字字符串都能读出", () {
      expect(readHistorySeqCursor(42), 42);
      expect(readHistorySeqCursor(42.0), 42);
      expect(readHistorySeqCursor("42"), 42);
    });

    test("游标键按 actor 隔离", () {
      expect(historySeqCursorPrefKey("u1"), "chat_wal_after_seq:u1");
      expect(historyClearedAtPrefKey("u1"), "chat_wal_cleared_at:u1");
    });
  });

  group("同步信封", () {
    test("增量响应：游标推进到整轮序号，hasMore 触发续拉", () {
      final env = parseHistorySyncEnvelope(<String, dynamic>{
        "nextAfterSeq": 128,
        "latestSeq": 300,
        "hasMore": true,
        "resync": false,
        "deletedTurnIds": <dynamic>["m-1", "m-2"],
        "clearedAt": 0,
      });
      expect(env.nextAfterSeq, 128);
      expect(env.hasMore, isTrue);
      expect(env.resync, isFalse);
      expect(env.deletedTurnIds, <String>["m-1", "m-2"]);
      expect(env.clearedAt, 0);
    });

    test("没有新轮次：游标不动、不需要续拉", () {
      final env = parseHistorySyncEnvelope(<String, dynamic>{
        "nextAfterSeq": 128,
        "latestSeq": 128,
        "hasMore": false,
        "resync": false,
        "deletedTurnIds": <dynamic>[],
      });
      expect(env.nextAfterSeq, 128);
      expect(env.hasMore, isFalse);
    });

    test("服务端历史被重置：resync=true", () {
      final env = parseHistorySyncEnvelope(<String, dynamic>{
        "nextAfterSeq": 900,
        "latestSeq": 12,
        "hasMore": false,
        "resync": true,
        "clearedAt": 1700000000000,
      });
      expect(env.resync, isTrue);
      expect(env.clearedAt, 1700000000000);
    });

    test("旧服务端（没有这些字段）：单页、无增量", () {
      final env = parseHistorySyncEnvelope(<String, dynamic>{
        "ok": true,
        "messages": <dynamic>[],
      });
      expect(env.nextAfterSeq, isNull);
      expect(env.hasMore, isFalse);
      expect(env.resync, isFalse);
      expect(env.deletedTurnIds, isEmpty);
      expect(env.clearedAt, 0);
    });
  });
}
