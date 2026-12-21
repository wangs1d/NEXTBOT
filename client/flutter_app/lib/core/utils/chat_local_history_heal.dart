/// 本地聊天历史 ID 统一与自愈（2026-12-20，对齐主流 IM 单消息 ID）。
///
/// 规范（唯一口径）：
///   - 本轮第 1 条消息 → `assistant-<用户消息id>`（规范基础 id）
///   - 本轮第 N 条消息 → `assistant-<用户消息id>-b<N>`（N≥2）
/// 轮次关联只用 traceId/用户消息 id，不再派生 `-b1` / `-bf` / `-hist-N` 等别名。
///
/// 读盘自愈做两件事：
///   1) 同轮同槽位同文的旧别名重复（基础 id / -b1 / -hist-N）归并成一条；
///   2) 同轮保留的泡按时间线顺序重排成规范 id，旧 id 从本地库删除。
/// 真·分泡（同轮 `-b1` / `-b2` 等不同槽位）不会被吞并。
library;

import '../models/chat_models.dart';

/// 规范 id：第 index（0 起）条助手消息。
String canonicalAssistantBubbleId(String anchorUid, int index) =>
    index <= 0 ? "assistant-$anchorUid" : "assistant-$anchorUid-b${index + 1}";

/// 把任意助手消息 id（含旧 -b1/-bf/-hist-N）归一到所属轮的规范基础 id。
String assistantBaseIdOfAny(String id) {
  final String uid = assistantAnchorUidOfId(id);
  return uid.isEmpty ? "" : "assistant-$uid";
}

/// 助手消息 id → 所属轮的用户锚 uid：
/// 兼容旧数据 `assistant-<uid>` / `-bN` / `-bf` / `-hist-N`；非 assistant- 返回空。
String assistantAnchorUidOfId(String id) {
  const String prefix = "assistant-";
  if (!id.startsWith(prefix)) return "";
  return id
      .substring(prefix.length)
      .replaceFirst(RegExp(r"(?:-b\d+|-bf|-hist-\d+)$"), "");
}

/// 旧 id 后缀 → 槽位（-1 表示旧追加泡 -bf，后续按时间线顺延）。
int _slotOfId(String id, String uid) {
  final String tail = id.substring("assistant-".length + uid.length);
  if (tail.isEmpty) return 0;
  final Match? b = RegExp(r"^-b(\d+)$").firstMatch(tail);
  if (b != null) return (int.tryParse(b.group(1)!) ?? 1) - 1;
  if (RegExp(r"^-hist-\d+$").hasMatch(tail)) return 0;
  if (tail == "-bf") return -1;
  return -999; // 非规范形态：不处理
}

/// 同槽位同文冲突时的保留优先级：规范 id > -b1 > -hist > -bf。
int _variantRank(String id) {
  if (id.endsWith("-bf")) return 0;
  if (RegExp(r"-hist-\d+$").hasMatch(id)) return 1;
  if (RegExp(r"-b1$").hasMatch(id)) return 2;
  return 3;
}

({List<ChatMessage> kept, List<String> removedIds, List<ChatMessage> rewrites})
    healDuplicateAssistantVariants(List<ChatMessage> messages) {
  // 1) 同 (锚, 槽位, 文本) 冲突归并：只保留优先级最高的一条。
  final Map<String, List<int>> collision = <String, List<int>>{};
  for (int i = 0; i < messages.length; i++) {
    final ChatMessage m = messages[i];
    if (m.role != "assistant" || m.streaming) continue;
    final String text = m.text.trim();
    if (text.isEmpty) continue;
    final String uid = assistantAnchorUidOfId(m.messageId);
    if (uid.isEmpty) continue;
    final int slot = _slotOfId(m.messageId, uid);
    if (slot == -999) continue;
    // -bf（旧追加泡）：按序各占独立位，不参与槽位碰撞；同文另做去重见下。
    final String key = slot < 0
        ? "$uid\u0000bf\u0000${m.order ?? m.timestamp.millisecondsSinceEpoch}\u0000$i"
        : "$uid\u0000$slot\u0000$text";
    collision.putIfAbsent(key, () => <int>[]).add(i);
  }
  final Set<int> drop = <int>{};
  for (final List<int> idxs in collision.values) {
    if (idxs.length < 2) continue;
    int best = idxs.first;
    int bestRank = _variantRank(messages[best].messageId);
    for (final int i in idxs.skip(1)) {
      final int r = _variantRank(messages[i].messageId);
      if (r > bestRank) {
        best = i;
        bestRank = r;
      }
    }
    for (final int i in idxs) {
      if (i != best) drop.add(i);
    }
  }

  // 2) 分锚收集保留项，按时间线排序后重排为规范 id。
  final Map<String, List<int>> byAnchor = <String, List<int>>{};
  for (int i = 0; i < messages.length; i++) {
    if (drop.contains(i)) continue;
    final ChatMessage m = messages[i];
    if (m.role != "assistant" || m.streaming) continue;
    final String uid = assistantAnchorUidOfId(m.messageId);
    if (uid.isEmpty || _slotOfId(m.messageId, uid) == -999) continue;
    if (m.text.trim().isEmpty) continue;
    byAnchor.putIfAbsent(uid, () => <int>[]).add(i);
  }
  final List<ChatMessage> result = List<ChatMessage>.of(messages);
  final Set<int> superseded = <int>{};
  final List<ChatMessage> rewrites = <ChatMessage>[];
  for (final MapEntry<String, List<int>> entry in byAnchor.entries) {
    final String uid = entry.key;
    final List<int> idxs = entry.value;
    idxs.sort((int a, int b) {
      final int c = compareChatMessageTimeline(messages[a], messages[b]);
      return c != 0 ? c : a.compareTo(b);
    });
    for (int slot = 0; slot < idxs.length; slot++) {
      final int i = idxs[slot];
      final String canonical = canonicalAssistantBubbleId(uid, slot);
      if (messages[i].messageId != canonical) {
        superseded.add(i);
        final ChatMessage rewritten =
            messages[i].copyWith(messageId: canonical);
        result[i] = rewritten;
        rewrites.add(rewritten);
      }
    }
  }

  final List<ChatMessage> kept = <ChatMessage>[];
  final List<String> removedIds = <String>[];
  for (int i = 0; i < messages.length; i++) {
    if (drop.contains(i)) {
      removedIds.add(messages[i].messageId);
      continue;
    }
    if (superseded.contains(i)) {
      removedIds.add(messages[i].messageId);
    }
    kept.add(result[i]);
  }
  return (kept: kept, removedIds: removedIds, rewrites: rewrites);
}