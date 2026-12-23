/// 服务端历史同步的游标与信封（2026-12-13，对齐主流 IM 的两向同步模型）。
///
/// 手机端 mobile_chat_controller 与桌面端 main.dart 共用同一份实现：
/// - **前进增量**：游标 = 服务端在消息落库时分配的单调递增序号（seq），
///   `afterSeq=N` 只取序号大于 N 的整轮，`hasMore=true` 时用新的游标接着拉，
///   直到追平，中间不漏轮次，也不需要重叠窗口；
/// - **向后翻旧**：`beforeOrder/beforeSeq/beforeIndex` 是上一页最老一组的键值
///   游标（keyset，不是 offset），每次固定 [historyOlderPageLimit] 条，
///   服务端用 `hasMoreOlder` 告知「前面还有没有」；
/// - 首屏只取最近 [historyFirstPageLimit] 条（主流 IM 做法）：登录时不把整段
///   历史一次性拉回，用户上滑再逐页翻；
/// - `resync=true` 表示本地游标已越过服务端最新序号（服务端历史被重置），
///   调用方应作废游标重拉；
/// - `deletedTurnIds` / `clearedAt` 是删除与清空标记：别的设备删掉的轮次，
///   本机同步时一并移除。
///
/// 旧服务端（不认识 before*）不会回 hasMoreOlder/oldestCursor：按「没有更早
/// 历史」处理，行为与升级前一致。
library;

const String historySeqCursorPrefKeyPrefix = "chat_wal_after_seq:";
const String historyOldestCursorPrefKeyPrefix = "chat_oldest_cursor:";
const String historyClearedAtPrefKeyPrefix = "chat_wal_cleared_at:";

/// 首屏条数（2026-12-21，对齐主流 IM）：进入会话只回最近一页。
/// 不再「冷启动全量对账」——整段历史一次性拉回是导出，不是聊天。
const int historyFirstPageLimit = 30;

/// 上滑加载更早：每次固定条数（服务端按整轮截，可能略多几条）。
const int historyOlderPageLimit = 30;

/// 前进增量单页上限：追平新消息用，与分页无关（服务端封顶 200）。
const int historyForwardPageLimit = 200;

/// 前进增量最多连续拉几页（200 × 6 = 1200 条，覆盖长时间离线后的追平）。
const int historySyncMaxPages = 6;

/// 距「更早一端」还剩多少像素时预取上一页。
///
/// 聊天列表是 reverse 列表（index 0 = 最新），更早的消息在滚动正方向尽头，
/// 对应 `ScrollPosition.extentAfter` 趋近 0——两端共用同一判定。
const double historyLoadOlderThresholdPx = 800;

/// 是否该预取更早一页（手机端 / 桌面端共用，避免两端漂移）。
///
/// - 服务端已经说没有了（[hasMoreOlder] = false）→ 不再请求；
/// - 正在加载 → 让当前这次跑完，避免同一次滚动连发多页；
/// - 还没滚到「更早一端」附近 → 等用户继续上滑。
bool shouldLoadOlderHistory({
  required bool hasMoreOlder,
  required bool loading,
  required double extentAfter,
}) {
  if (!hasMoreOlder || loading) return false;
  if (extentAfter.isNaN || extentAfter.isInfinite) return false;
  return extentAfter < historyLoadOlderThresholdPx;
}

/// 更早一页的键值游标（与服务端 `selectOlderHistoryPage` 一一对应）。
///
/// `index` 是同口径列表里的下标：命中即 O(1)，并能区分 key/seq 完全相同的
/// 存量旧行（旧行没有 order，可能同 ts）。服务端在下标漂移（WAL 裁剪）时
/// 会退回按 (order, seq) 定位，所以三个字段要整体回传。
class HistoryOlderCursor {
  const HistoryOlderCursor({
    required this.order,
    required this.seq,
    required this.index,
  });

  final int order;
  final int seq;
  final int index;

  bool get isValid => order > 0 && index >= 0;

  /// 持久化编码：`order:seq:index`（轻量、可读、无 JSON 依赖）。
  String encode() => "$order:$seq:$index";

  Map<String, String> toQuery() => <String, String>{
        "beforeOrder": "$order",
        "beforeSeq": "$seq",
        "beforeIndex": "$index",
      };

  static HistoryOlderCursor? decode(Object? raw) {
    if (raw is HistoryOlderCursor) return raw;
    final String text = raw?.toString().trim() ?? "";
    if (text.isEmpty) return null;
    final List<String> parts = text.split(":");
    if (parts.length != 3) return null;
    final int? order = int.tryParse(parts[0]);
    final int? seq = int.tryParse(parts[1]);
    final int? index = int.tryParse(parts[2]);
    if (order == null || seq == null || index == null) return null;
    final HistoryOlderCursor cursor =
        HistoryOlderCursor(order: order, seq: seq, index: index);
    return cursor.isValid ? cursor : null;
  }

  static HistoryOlderCursor? fromJson(Object? raw) {
    if (raw is! Map) return null;
    final int order = _asInt(raw["order"]);
    final int seq = _asInt(raw["seq"]);
    final int index = raw["index"] == null ? -1 : _asInt(raw["index"]);
    final HistoryOlderCursor cursor =
        HistoryOlderCursor(order: order, seq: seq, index: index);
    return cursor.isValid ? cursor : null;
  }
}

String historySeqCursorPrefKey(String actorId, [String? threadKey]) {
  final String thread = (threadKey ?? "").trim();
  // 主会话沿用旧的按账号键（升级设备不丢已有游标）；旁聊/笔记等独立
  // 线程各用一份游标，互不影响（2026-12-14 统一消息日志）。
  if (thread.isEmpty || thread == actorId) {
    return "$historySeqCursorPrefKeyPrefix$actorId";
  }
  return "$historySeqCursorPrefKeyPrefix$actorId:$thread";
}

String historyOldestCursorPrefKey(String actorId, [String? threadKey]) {
  final String thread = (threadKey ?? "").trim();
  if (thread.isEmpty || thread == actorId) {
    return "$historyOldestCursorPrefKeyPrefix$actorId";
  }
  return "$historyOldestCursorPrefKeyPrefix$actorId:$thread";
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
    this.hasMoreOlder = false,
    this.oldestCursor,
  });

  /// 本次真正回传到的最后一个整轮的序号；未回传新轮次时为 null（游标不动）。
  final int? nextAfterSeq;

  /// 前进方向还有未同步轮次：用新的游标再拉一次即可连续追平。
  final bool hasMore;

  /// 更早方向还有历史：用 [oldestCursor] 再取一页（上滑加载）。
  final bool hasMoreOlder;

  /// 更早一页的键值游标；null = 已经翻到服务端最早一条。
  final HistoryOlderCursor? oldestCursor;

  /// 本地游标已越过服务端最新序号 = 服务端历史被重置，应作废游标重拉。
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
    hasMoreOlder: body["hasMoreOlder"] == true,
    oldestCursor: HistoryOlderCursor.fromJson(body["oldestCursor"]),
  );
}

/// 服务端历史行的稳定去重键（2026-12-21，旧服务端兜底用，两端共用）。
///
/// 旧服务端不认识分页：首屏只回最近一页，客户端只能再用「从头窗口」把更早
/// 的历史补齐，两个窗口必然重叠。这里给出同一行（同一轮）的身份键：
///
/// - 用户轮认 `clientMessageId`——与 [parseServerHistoryMessages] 的消息 id
///   口径一致，客户端发出去的那条在两端是同一条；
/// - 助手轮认 `messageId`（旧数据里可能是 `-b1/-bf/hist-*`，同一行两次回传
///   取值相同，照样能对上）；
/// - 两者都没有的存量行退回 `(order/ts, role)`，宁可不去重也不能丢行。
///
/// 只用于「同一服务端版本两次回传」的重叠去重；跨端幂等合并仍由
/// messageId 锚（`_mergeServerTurnsFor`）负责。
String historyRowDedupeKey(Map<String, dynamic> row) {
  final String cm = (row["clientMessageId"]?.toString() ?? "").trim();
  if (cm.isNotEmpty) return "cm:$cm";
  final String id = (row["messageId"]?.toString() ??
          row["id"]?.toString() ??
          "")
      .trim();
  if (id.isNotEmpty) return "id:$id";
  return "or:${row["order"] ?? row["ts"] ?? ""}:${row["role"] ?? ""}";
}