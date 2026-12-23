/// 历史分页契约（2026-12-21，对齐主流 IM）：
///
/// - 首屏固定条数，更早的历史靠上滑逐页翻（不再登录即全量拉回）；
/// - 翻页游标是键值（order/seq/index），能持久化、能续翻；
/// - 翻到头（hasMoreOlder=false）后不再发请求；
/// - 距「更早一端」阈值内才预取，且串行（正在加载不重复触发）。
///
/// 这些是两端（手机端 / 桌面端）共用的纯函数，任何一端漂移都会在这里挂掉。
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/core/utils/server_history_sync.dart";

void main() {
  group("HistoryOlderCursor", () {
    test("编码/解码往返一致（持久化后可续翻）", () {
      const HistoryOlderCursor cursor =
          HistoryOlderCursor(order: 1766300000000, seq: 354, index: 42);
      final String encoded = cursor.encode();
      expect(encoded, "1766300000000:354:42");
      final HistoryOlderCursor? decoded = HistoryOlderCursor.decode(encoded);
      expect(decoded, isNotNull);
      expect(decoded!.order, cursor.order);
      expect(decoded.seq, cursor.seq);
      expect(decoded.index, cursor.index);
    });

    test("非法/残缺编码一律拒绝（不能让坏游标把翻页卡死）", () {
      expect(HistoryOlderCursor.decode(null), isNull);
      expect(HistoryOlderCursor.decode(""), isNull);
      expect(HistoryOlderCursor.decode("1:2"), isNull);
      expect(HistoryOlderCursor.decode("abc:2:3"), isNull);
      // order 必须为正：0/负数代表「没有游标」，不能当成有效边界
      expect(HistoryOlderCursor.decode("0:0:0"), isNull);
      expect(HistoryOlderCursor.decode("-5:0:1"), isNull);
      // index 必须是有效下标
      expect(HistoryOlderCursor.decode("1766300000000:0:-1"), isNull);
    });

    test("查询参数三件套齐全（服务端靠它们定位键值边界）", () {
      const HistoryOlderCursor cursor =
          HistoryOlderCursor(order: 1766300000000, seq: 0, index: 7);
      final Map<String, String> query = cursor.toQuery();
      expect(query["beforeOrder"], "1766300000000");
      expect(query["beforeSeq"], "0");
      expect(query["beforeIndex"], "7");
    });
  });

  group("shouldLoadOlderHistory", () {
    test("滚到更早一端附近才预取", () {
      expect(
        shouldLoadOlderHistory(
          hasMoreOlder: true,
          loading: false,
          extentAfter: 10,
        ),
        isTrue,
      );
      expect(
        shouldLoadOlderHistory(
          hasMoreOlder: true,
          loading: false,
          extentAfter: historyLoadOlderThresholdPx - 1,
        ),
        isTrue,
      );
      expect(
        shouldLoadOlderHistory(
          hasMoreOlder: true,
          loading: false,
          extentAfter: historyLoadOlderThresholdPx + 1,
        ),
        isFalse,
      );
    });

    test("已翻到头 / 正在加载 / 指标异常时不重复请求", () {
      expect(
        shouldLoadOlderHistory(
          hasMoreOlder: false,
          loading: false,
          extentAfter: 0,
        ),
        isFalse,
      );
      expect(
        shouldLoadOlderHistory(
          hasMoreOlder: true,
          loading: true,
          extentAfter: 0,
        ),
        isFalse,
      );
      expect(
        shouldLoadOlderHistory(
          hasMoreOlder: true,
          loading: false,
          extentAfter: double.infinity,
        ),
        isFalse,
      );
    });
  });

  group("parseHistorySyncEnvelope", () {
    test("首屏响应解析出 hasMoreOlder 与下一页游标", () {
      final HistorySyncEnvelope env = parseHistorySyncEnvelope(<String, dynamic>{
        "nextAfterSeq": 371,
        "hasMore": false,
        "hasMoreOlder": true,
        "oldestCursor": <String, dynamic>{"order": 1766300000000, "seq": 354, "index": 12},
      });
      expect(env.hasMore, isFalse);
      expect(env.hasMoreOlder, isTrue);
      expect(env.oldestCursor?.order, 1766300000000);
      expect(env.oldestCursor?.seq, 354);
      expect(env.oldestCursor?.index, 12);
      expect(env.nextAfterSeq, 371);
    });

    test("翻到头的响应：hasMoreOlder=false，游标为空", () {
      final HistorySyncEnvelope env = parseHistorySyncEnvelope(<String, dynamic>{
        "hasMoreOlder": false,
        "oldestCursor": null,
      });
      expect(env.hasMoreOlder, isFalse);
      expect(env.oldestCursor, isNull);
    });

    test("旧服务端（不认分页）不会被误判成「还有更早」", () {
      final HistorySyncEnvelope env = parseHistorySyncEnvelope(<String, dynamic>{
        "messages": <dynamic>[],
      });
      expect(env.hasMoreOlder, isFalse);
      expect(env.oldestCursor, isNull);
    });
  });

  group("旧服务端兜底的行去重键（historyRowDedupeKey）", () {
    test("用户轮认 clientMessageId：同一轮两次回传键相同", () {
      final Map<String, dynamic> row = <String, dynamic>{
        "role": "user",
        "text": "明天早上叫我",
        "ts": 1765413000000,
        "clientMessageId": "cm-1",
        "messageId": "srv-1",
      };
      expect(historyRowDedupeKey(row),
          historyRowDedupeKey(Map<String, dynamic>.from(row)));
      expect(historyRowDedupeKey(row), "cm:cm-1");
    });

    test("助手轮认 messageId，且与用户轮不同键（不会互相吞并）", () {
      final String assistant = historyRowDedupeKey(<String, dynamic>{
        "role": "assistant",
        "text": "好的",
        "messageId": "assistant-cm-1",
      });
      final String user = historyRowDedupeKey(<String, dynamic>{
        "role": "user",
        "text": "明天早上叫我",
        "clientMessageId": "cm-1",
      });
      expect(assistant, "id:assistant-cm-1");
      expect(user, "cm:cm-1");
      expect(assistant == user, isFalse);
    });

    test("分泡/旧数据 id 不同也要能对上同一行", () {
      // 旧数据里同一轮可能带 -b1 / -bf 后缀，但同一行两次回传取值一致。
      expect(
        historyRowDedupeKey(<String, dynamic>{
          "role": "assistant",
          "messageId": "assistant-cm-1-b1",
        }),
        "id:assistant-cm-1-b1",
      );
    });

    test("无任何 id 的存量行退回 (order/ts, role)，宁可不去重也不丢行", () {
      expect(
        historyRowDedupeKey(<String, dynamic>{
          "role": "user",
          "text": "存量行",
          "ts": 1765000000000,
        }),
        "or:1765000000000:user",
      );
      expect(
        historyRowDedupeKey(<String, dynamic>{
          "role": "assistant",
          "text": "存量行",
          "order": 1765000001000,
        }),
        "or:1765000001000:assistant",
      );
    });

    test("空 clientMessageId / 空 messageId 不产生空键", () {
      final String key = historyRowDedupeKey(<String, dynamic>{
        "role": "assistant",
        "clientMessageId": "   ",
        "messageId": "",
        "ts": 1,
      });
      expect(key, "or:1:assistant");
    });
  });
}
