/// 服务端历史同步的游标与信封（2026-12-13，对齐主流 IM「按序号增量同步」）。
///
/// 手机端 mobile_chat_controller 与桌面端 main.dart 共用同一份实现：
/// - 游标 = 服务端在消息落库时分配的单调递增序号（seq），不是内容时间戳；
/// - `afterSeq=N` 只取序号大于 N 的整轮，`hasMore=true` 时用新的游标接着拉，
///   直到追平，中间不漏轮次，也不需要重叠窗口；
/// - `resync=true` 表示本地游标已越过服务端最新序号（服务端历史被重置），
///   调用方应作废游标全量重拉；
/// - `deletedTurnIds` / `clearedAt` 是删除与清空标记：别的设备删掉的轮次，
///   本机同步时一并移除。
///
/// 旧服务端（不认识 afterSeq）不会回这些字段：按「单页、无增量」处理，
/// 行为与升级前一致。
library;

const String historySeqCursorPrefKeyPrefix = "chat_wal_after_seq:";
const String historyClearedAtPrefKeyPrefix = "chat_wal_cleared_at:";

/// 单次增量拉取的上限页数（每页 200 条消息）；正常追平 1～2 页即可。
const int historySyncMaxPages = 6;

/// 冷启动全量回捞的页数上限（2026-12-14 统一消息日志）：无游标时先取
/// 「最近窗口」，再从序号 0 向前逐页扫到尾，90 天 WAL 内所有轮次都可回放。
/// 20 页 × 200 条 = 4000 条，足够覆盖重度账号，防止无限拉爆。
const int historyColdStartSweepMaxPages = 20;

String historySeqCursorPrefKey(String actorId, [String? threadKey]) {
  final String thread = (threadKey ?? "").trim();
  // 主会话沿用旧的按账号键（升级设备不丢已有游标）；旁聊/笔记等独立
  // 线程各用一份游标，互不影响（2026-12-14 统一消息日志）。
  if (thread.isEmpty || thread == actorId) {
    return "$historySeqCursorPrefKeyPrefix$actorId";
  }
  return "$historySeqCursorPrefKeyPrefix$actorId:$thread";
}

String historyClearedAtPrefKey(String actorId) =>
    "$historyClearedAtPrefKeyPrefix$actorId";

/// 本地持久化的序号游标；无游标（冷启动 / 换设备 / 清数据）返回 null → 全量。
int? readHistorySeqCursor(Object? raw) {
  final int? value = raw is int
      ? raw
      : raw is num
          ? raw.toInt()
          : int.tryParse(raw?.toString() ?? "");
  return value != null && value > 0 ? value : null;
}

class HistorySyncEnvelope {
  const HistorySyncEnvelope({
    required this.nextAfterSeq,
    required this.hasMore,
    required this.resync,
    required this.deletedTurnIds,
    required this.clearedAt,
  });

  /// 本次真正回传到的最后一个整轮的序号；未回传新轮次时为 null（游标不动）。
  final int? nextAfterSeq;

  /// 还有更早于本次范围的未同步轮次：用新的游标再拉一次即可连续追平。
  final bool hasMore;

  /// 本地游标已越过服务端最新序号 = 服务端历史被重置，应作废游标全量重拉。
  final bool resync;

  /// 别的设备删除的轮次 id（用户消息锚 id）。
  final List<String> deletedTurnIds;

  /// 别的设备「清空历史」的时间点（epoch ms）；0 表示没有清空过。
  final int clearedAt;
}

int _asInt(Object? raw) {
  if (raw is int) return raw;
  if (raw is num) return raw.toInt();
  return int.tryParse(raw?.toString() ?? "") ?? 0;
}

HistorySyncEnvelope parseHistorySyncEnvelope(Map<String, dynamic> body) {
  final Object? rawDeleted = body["deletedTurnIds"];
  return HistorySyncEnvelope(
    nextAfterSeq: body["nextAfterSeq"] == null
        ? null
        : readHistorySeqCursor(body["nextAfterSeq"]),
    hasMore: body["hasMore"] == true,
    resync: body["resync"] == true,
    deletedTurnIds: rawDeleted is List<dynamic>
        ? rawDeleted
            .map((Object? e) => e?.toString() ?? "")
            .where((String e) => e.isNotEmpty)
            .toList()
        : const <String>[],
    clearedAt: _asInt(body["clearedAt"]),
  );
}
