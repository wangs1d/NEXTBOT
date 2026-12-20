import "package:flutter_test/flutter_test.dart";

import "package:nextbot/app/inbox_unread_state.dart";
import "package:nextbot/core/services/inbox_api.dart";

InboxMessageItem _item(String id, {String title = "标题", bool read = false}) {
  return InboxMessageItem(
    messageId: id,
    title: title,
    body: "body",
    kind: "system",
    importance: "normal",
    createdAt: DateTime.utc(2026, 12, 18),
    read: read,
  );
}

/// 站内信未读状态机（事件驱动 + 快照校准）单测。
void main() {
  test("快照校准：以未读消息集合为准，unreadCount 优先", () {
    final InboxUnreadState s = InboxUnreadState();
    s.applySnapshot(<InboxMessageItem>[
      _item("a", title: "公告A"),
      _item("b", title: "公告B", read: true),
      _item("c", title: "公告C"),
    ]);
    expect(s.unreadCount, 2);
    expect(s.unreadIds, <String>{"a", "c"});
    expect(s.unreadTitles, <String>["公告A", "公告C"]);

    // 列表被 limit 截断时以服务端权威未读数为准
    s.applySnapshot(<InboxMessageItem>[_item("x")], unreadCount: 5);
    expect(s.unreadCount, 5);
    expect(s.unreadIds, <String>{"x"});
  });

  test("inbox.message（带权威 unreadCount）：直接采用，不重复计数", () {
    final InboxUnreadState s = InboxUnreadState();
    expect(
      s.applyPushedMessage(messageId: "m1", title: "第一条", unreadCount: 1),
      isTrue,
    );
    expect(s.unreadCount, 1);
    expect(s.unreadTitles, <String>["第一条"]);

    expect(
      s.applyPushedMessage(messageId: "m2", title: "第二条", unreadCount: 2),
      isTrue,
    );
    expect(s.unreadCount, 2);

    // 同一 messageId 重投（多连接/补投）：不重复加标题、不改数
    expect(
      s.applyPushedMessage(messageId: "m1", title: "第一条", unreadCount: 2),
      isFalse,
    );
    expect(s.unreadCount, 2);
    expect(s.unreadTitles.length, 2);
  });

  test("inbox.message（旧服务端无 unreadCount）：按 messageId 去重后 +1", () {
    final InboxUnreadState s = InboxUnreadState();
    expect(s.applyPushedMessage(messageId: "m1", title: "A", unreadCount: null), isTrue);
    expect(s.unreadCount, 1);
    expect(s.applyPushedMessage(messageId: "m2", title: "B", unreadCount: null), isTrue);
    expect(s.unreadCount, 2);
    // 重复事件不再 +1
    expect(s.applyPushedMessage(messageId: "m1", title: "A", unreadCount: null), isFalse);
    expect(s.unreadCount, 2);
  });

  test("inbox.read：按 ids 移除并用权威 unreadCount；缺省全部已读", () {
    final InboxUnreadState s = InboxUnreadState();
    s.applySnapshot(<InboxMessageItem>[
      _item("a", title: "A"),
      _item("b", title: "B"),
      _item("c", title: "C"),
    ]);
    expect(s.unreadCount, 3);

    expect(s.applyRead(ids: <String>["a"], unreadCount: 2), isTrue);
    expect(s.unreadCount, 2);
    expect(s.unreadIds, <String>{"b", "c"});
    expect(s.unreadTitles, <String>["B", "C"]);

    // 无 unreadCount 时按实际移除数扣减；未知 id 不扣
    expect(s.applyRead(ids: <String>["b", "zzz"]), isTrue);
    expect(s.unreadCount, 1);

    // ids 为 null = 全部已读
    expect(s.applyRead(ids: null, unreadCount: 0), isTrue);
    expect(s.unreadCount, 0);
    expect(s.unreadIds, isEmpty);
    expect(s.unreadTitles, isEmpty);
  });

  test("applyUnreadCount(0) 清空未读集合；reset 归零", () {
    final InboxUnreadState s = InboxUnreadState();
    s.applyPushedMessage(messageId: "m1", title: "A", unreadCount: 1);
    s.applyUnreadCount(0);
    expect(s.unreadCount, 0);
    expect(s.unreadIds, isEmpty);

    s.applyPushedMessage(messageId: "m2", title: "B", unreadCount: 4);
    expect(s.unreadCount, 4);
    s.reset();
    expect(s.unreadCount, 0);
    expect(s.unreadTitles, isEmpty);
  });
}