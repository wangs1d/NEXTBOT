import "../core/services/inbox_api.dart";

/// 站内信未读状态（2026-12-19：事件驱动为主，HTTP 快照只做兜底校准）。
///
/// 主流做法（IM/收件箱）是「连接层推送即状态」：
/// - WS `inbox.message`：新站内信到达，服务端随事件下发权威 `unreadCount`；
///   旧服务端缺该字段时按 messageId 去重后本地 +1；
/// - WS `inbox.read`：任一设备置已读后服务端广播（ids + unreadCount），
///   其余在线设备即时清角标；
/// - HTTP 快照（启动 / WS 重连 / 回前台 / 断线兜底）：只在上述时机全量校准，
///   不再 15 秒轮询。
///
/// 纯 Dart（不依赖 Flutter），便于单测。
class InboxUnreadState {
  final Set<String> _unreadIds = <String>{};
  final Map<String, String> _titles = <String, String>{};
  int _count = 0;

  /// 未读条数（服务端权威值优先）。
  int get unreadCount => _count;

  /// 未读标题（灵动岛等展示用；最多等于已跟踪的未读条数）。
  List<String> get unreadTitles => List<String>.unmodifiable(_titles.values);

  /// 已跟踪的未读 messageId。
  Set<String> get unreadIds => Set<String>.unmodifiable(_unreadIds);

  /// 全量快照校准（GET /api/inbox/messages 的结果）。
  void applySnapshot(List<InboxMessageItem> messages, {int? unreadCount}) {
    _unreadIds.clear();
    _titles.clear();
    for (final InboxMessageItem m in messages) {
      if (m.messageId.isEmpty || m.read) continue;
      _unreadIds.add(m.messageId);
      _titles[m.messageId] = m.title;
    }
    _count = unreadCount != null && unreadCount >= 0
        ? unreadCount
        : _unreadIds.length;
  }

  /// WS `inbox.message`。返回状态是否发生变化。
  bool applyPushedMessage({
    required String messageId,
    required String title,
    int? unreadCount,
  }) {
    final int beforeCount = _count;
    final int beforeTitles = _titles.length;
    final bool newlyTracked =
        messageId.isNotEmpty && _unreadIds.add(messageId);
    if (newlyTracked) {
      _titles[messageId] = title.isEmpty ? "新消息" : title;
    }
    if (unreadCount != null) {
      _count = unreadCount < 0 ? 0 : unreadCount;
    } else if (newlyTracked) {
      _count = _count + 1;
    }
    return _count != beforeCount || _titles.length != beforeTitles;
  }

  /// WS `inbox.read`（或本端置已读后的本地先行扣减）。
  /// [ids] 为 null 表示全部已读。返回状态是否发生变化。
  bool applyRead({List<String>? ids, int? unreadCount}) {
    final int beforeCount = _count;
    final int beforeTitles = _titles.length;
    int removed = 0;
    if (ids == null) {
      removed = _unreadIds.length;
      _unreadIds.clear();
      _titles.clear();
    } else {
      for (final String id in ids) {
        if (_unreadIds.remove(id)) removed++;
        _titles.remove(id);
      }
    }
    if (unreadCount != null) {
      _count = unreadCount < 0 ? 0 : unreadCount;
    } else if (ids == null) {
      _count = 0;
    } else {
      _count = _count - removed < 0 ? 0 : _count - removed;
    }
    return _count != beforeCount || _titles.length != beforeTitles;
  }

  /// 仅同步未读数（邮箱页拉完自己的列表后回报）。
  void applyUnreadCount(int count) {
    _count = count < 0 ? 0 : count;
    if (_count == 0) {
      _unreadIds.clear();
      _titles.clear();
    }
  }

  void reset() {
    _unreadIds.clear();
    _titles.clear();
    _count = 0;
  }
}