/// 跨端历史回填的载荷解析（2026-11-13）：`/api/chat-data/history` 的
/// messages 数组 → 客户端 ChatMessage 列表。纯函数，无 IO / 无状态，
/// 手机端 mobile_chat_controller 与桌面端 main.dart 共用同一份实现，
/// 保证两端回填形态一致（此前两端各写一份解析循环，已出现分叉风险）。
///
/// 真·分绿泡回填：assistant item 携带服务端透传的分泡对账数组（bubbles）
/// 时逐泡建消息，重装/换设备后历史形态与当轮实时一致；旧行/塌缩/单泡轮
/// 缺省 → 单泡路径（升级前行为）。fromBubbles 与 messages 等长平行，
/// 供调用方做「同文分泡是刻意形态、不互相吞并」的去重口径调整。
library;

import "dart:convert";

import "../models/chat_models.dart";
import "assistant_text_sanitizer.dart";
import "chat_local_history_heal.dart";

class ParsedServerHistory {
  const ParsedServerHistory({
    required this.messages,
    required this.fromBubbles,
    this.turnIndexOf = const <int>[],
  });

  final List<ChatMessage> messages;

  /// 与 [messages] 等长：第 i 条是否来自分泡对账数组（逐泡重建）。
  final List<bool> fromBubbles;

  /// 与 [messages] 等长：第 i 条属于服务端第几个原始 turn（raw item 一个序号，
  /// 分泡展开的多条共用同一序号）。
  ///
  /// 2026-12-07 定调：合并端「按 role 猜轮」会把无用户锚的主动消息轮（明日预览
  /// / 语音条 / 主动提醒）粘进上一轮——上一轮本地已存在就整轮跳过，卡片跟着
  /// 一起被吞，表现为「通知弹了、点进对话看不见」。轮边界只能来自服务端顺序。
  /// 旧调用方不传时为空表，合并端回退按 role 切轮（兼容）。
  final List<int> turnIndexOf;
}

/// 单条 assistant item 的 bubbles 字段解析：只收 text 非空串的泡；缺省 /
/// 脏结构返回 null（调用方降级单泡）。与手机端旧内联解析同一口径。
List<Map<String, dynamic>>? parseHistoryBubbles(Object? rawBubbles) {
  if (rawBubbles is! List<dynamic>) return null;
  final List<Map<String, dynamic>> cleaned = rawBubbles
      .whereType<Map<dynamic, dynamic>>()
      .map((Map<dynamic, dynamic> b) => Map<String, dynamic>.from(b))
      .where((Map<String, dynamic> b) =>
          (b["text"]?.toString() ?? "").trim().isNotEmpty)
      .toList();
  return cleaned.isEmpty ? null : cleaned;
}

/// 从 assistant 正文提取结构化卡标记块（含标记本身的完整原文，可多块）。
///
/// 只做提取不改写：标记块原样拼回泡文本后，渲染层的既有标记解析会重建
/// 卡片（天气/日程/钱包等场景卡都是这条通道）。无标记返回空串。
String extractCardMarkerBlocks(String text) {
  if (text.isEmpty || !text.contains("[AGENT_RESULT_CARD_START]")) return "";
  final RegExp blockRe = RegExp(
    r"\[AGENT_RESULT_CARD_START\][\s\S]*?\[AGENT_RESULT_CARD_END\]",
  );
  return blockRe
      .allMatches(text)
      .map((RegExpMatch m) => m.group(0) ?? "")
      .where((String b) => b.isNotEmpty)
      .join("\n\n");
}

/// 结构化卡数组（服务端中途推卡 summaryCard 之外的类型）→ 卡片标记块。
///
/// 历史回填只认正文标记/结构化字段；中途推卡（购物登录、支付扫码等）没有
/// 正文标记，重装/重启后只能靠这里按原 card JSON 重建标记，交给既有渲染层。
String cardMarkerBlocksFromCards(Object? rawCards) {
  if (rawCards is! List<dynamic>) return "";
  final List<String> blocks = <String>[];
  for (final Object? raw in rawCards) {
    if (raw is! Map) continue;
    final Map<String, dynamic> card = Map<String, dynamic>.from(raw);
    if (card.isEmpty) continue;
    blocks.add(
      "[AGENT_RESULT_CARD_START]\n${jsonEncode(card)}\n[AGENT_RESULT_CARD_END]",
    );
  }
  return blocks.join("\n\n");
}

int? _parseOrder(Object? raw) {
  if (raw is num) {
    final int v = raw.toInt();
    return v > 0 ? v : null;
  }
  return int.tryParse(raw?.toString() ?? "");
}

ParsedServerHistory parseServerHistoryMessages({
  required List<dynamic> raw,
  required String sessionKey,
}) {
  final List<ChatMessage> messages = <ChatMessage>[];
  final List<bool> fromBubbles = <bool>[];
  final List<int> turnIndexOf = <int>[];
  int turnSeq = 0;
  int fallbackSeq = 0;
  for (final dynamic item in raw) {
    if (item is! Map<String, dynamic>) continue;
    final String role = item["role"]?.toString() ?? "";
    if (role != "user" && role != "assistant") continue;
    // 每个合法 raw item = 服务端一个 turn：序号在消息展开前固定，分泡展开的
    // 多条共用同一序号（合并端据此切轮，不再靠 role 猜）。
    final int turnIndex = turnSeq++;
    final String text = stripAssistantProtocolFrames(
      item["text"]?.toString() ?? "",
    ).trim();
    final int? tsMs = item["ts"] is int ? item["ts"] as int : null;
    final int? itemOrder = _parseOrder(item["order"]) ?? tsMs;
    final DateTime ts = tsMs != null
        ? DateTime.fromMillisecondsSinceEpoch(tsMs)
        : (itemOrder != null
            ? DateTime.fromMillisecondsSinceEpoch(itemOrder)
            : DateTime.now());
    final String? clientMessageId = item["clientMessageId"]?.toString();
    final String? serverMessageId = item["messageId"]?.toString();
    final String messageId =
        role == "user" && (clientMessageId?.isNotEmpty ?? false)
            ? clientMessageId!
            : (serverMessageId?.isNotEmpty ?? false)
                ? serverMessageId!
                : "hist-$role-${ts.millisecondsSinceEpoch}-${fallbackSeq++}";
    final Object? rawEveningDigest = item["eveningDigest"];
    final Map<String, dynamic>? eveningDigest =
        role == "assistant" && rawEveningDigest is Map
            ? Map<String, dynamic>.from(rawEveningDigest)
            : null;
    final bool hasEveningDigest =
        eveningDigest != null && eveningDigest.isNotEmpty;
    // 媒体卡回填（2026-11-09）：服务端 WAL 透传本轮 mediaCards，重装/
    // 换设备后历史里的照片气泡才能重建（URL 指向服务端转存资产，可直接加载）。
    final List<Map<String, dynamic>>? mediaCards =
        (item["mediaCards"] as List<dynamic>?)
            ?.whereType<Map<dynamic, dynamic>>()
            .map((Map<dynamic, dynamic> c) => Map<String, dynamic>.from(c))
            .toList();
    // 摘要卡 / 中途推卡回填（2026-12-11 卡片历史统一）：服务端把出口的
    // side-channel 卡随历史下发，重装/重启后与当轮形态一致。
    final Map<String, dynamic>? summaryCard =
        role == "assistant" && item["summaryCard"] is Map
            ? Map<String, dynamic>.from(item["summaryCard"] as Map)
            : null;
    final String pushedCardMarkers = role == "assistant"
        ? cardMarkerBlocksFromCards(item["pushedCards"])
        : "";
    // 语音条回填（2026-12-16）：服务端 WAL 透传 voiceMessage 结构化载荷，
    // 重装/换设备/旁聊历史回填按同一 messageId 重建可重播语音气泡。
    final Map<String, dynamic>? voiceRaw =
        role == "assistant" && item["voiceMessage"] is Map
            ? Map<String, dynamic>.from(item["voiceMessage"] as Map)
            : null;
    final String voiceMediaUrl =
        (voiceRaw?["mediaUrl"]?.toString() ?? "").trim();
    final bool hasVoiceMessage = voiceMediaUrl.isNotEmpty;
    final String voiceTranscript =
        (voiceRaw?["transcript"]?.toString() ?? "").trim();
    // 有语音载荷但没有 mediaUrl（仅转写）：按文本兜底展示，绝不整条丢弃。
    final bool hasVoiceTranscriptOnly =
        !hasVoiceMessage && voiceTranscript.isNotEmpty;
    final int voiceDurationMs =
        (voiceRaw?["durationMs"] as num?)?.toInt() ?? 0;
    // 用户照片回填（2026-11-18）：服务端 WAL 透传本轮 userImageUrls，
    // 重装/换设备后按真实缩略图重建用户泡，替换旧的「配图 ×N」文案。
    // 2026-12-19：不再限定 /agent/images/ 前缀（换存储路径或 CDN 地址会被静默
    // 过滤掉，整条纯图消息随之消失），本地相对路径与 http(s) 一律保留。
    final List<String> userImageUrls = role == "user"
        ? (item["userImageUrls"] as List<dynamic>?)
                ?.whereType<String>()
                .map((String u) => u.trim())
                .where((String u) =>
                    u.isNotEmpty &&
                    (u.startsWith("/") ||
                        u.startsWith("http://") ||
                        u.startsWith("https://")))
                .toList() ??
            const <String>[]
        : const <String>[];
    // 结构化载荷兜底：服务端把未识别的扩展字段（以后新增的文件/贴纸/位置等
    // 消息类型）原样放在 extra 里透传。不认识具体类型也不能把整条丢掉。
    final Map<String, dynamic>? extraPayload =
        item["extra"] is Map
            ? Map<String, dynamic>.from(item["extra"] as Map)
            : null;
    final bool hasExtraPayload =
        extraPayload != null && extraPayload.isNotEmpty;
    // 真·分绿泡对账数组（2026-11-13）：真实分泡轮逐泡建消息；旧行/塌缩/
    // 单泡轮缺省（或仅一泡，形态等价）→ 单泡路径，行为与升级前一致。
    final List<Map<String, dynamic>>? histBubbles =
        role == "assistant" ? parseHistoryBubbles(item["bubbles"]) : null;
    // 消息 ID 统一（2026-12-20）：本轮助手消息的规范基础 id 为
    // `assistant-<用户消息id>`；服务端旧数据里的 -b1/-bf/-hist-N 一律在回填
    // 侧折叠为规范 id（首泡=基础 id，第 N 泡=-bN），与实时/WAL 完全同源。
    final String baseFromItemId = assistantBaseIdOfAny(serverMessageId ?? "");
    final String baseFromBubbles = histBubbles != null && histBubbles.isNotEmpty
        ? assistantBaseIdOfAny(histBubbles.first["id"]?.toString() ?? "")
        : "";
    final String canonicalBubbleBase = role == "assistant"
        ? (baseFromItemId.isNotEmpty ? baseFromItemId : baseFromBubbles)
        : "";
    final String bubblesText = histBubbles == null
        ? ""
        : histBubbles
            .map((Map<String, dynamic> b) =>
                stripAssistantProtocolFrames(b["text"]?.toString() ?? "").trim())
            .where((String t) => t.isNotEmpty)
            .join("\n");
    // 空正文 ≠ 空消息（2026-12-06 全链路根治）：
    // - assistant：媒体卡 / 明日预览 / 分泡文本任一存在就保留——纯图片卡轮
    //   的正文天然为空，丢掉就是「重装后搜照片的对话不见了」；
    // - user：视觉管线会把纯图轮的正文置空，有图即保留。
    // 只有“确实没有任何可展示内容”的轮次才跳过。
    final bool hasPayload = role == "assistant"
        ? ((mediaCards?.isNotEmpty ?? false) ||
            hasEveningDigest ||
            summaryCard != null ||
            pushedCardMarkers.isNotEmpty ||
            bubblesText.isNotEmpty ||
            hasVoiceMessage ||
            hasVoiceTranscriptOnly ||
            hasExtraPayload)
        : userImageUrls.isNotEmpty || hasExtraPayload;
    // 语音条只渲染为语音气泡（正文留空，转写在附件里），不再叠一条重复文字泡。
    final String resolvedTextBase = hasVoiceMessage
        ? ""
        : (text.isNotEmpty
            ? text
            : (hasVoiceTranscriptOnly ? voiceTranscript : bubblesText));
    final String resolvedText = pushedCardMarkers.isEmpty
        ? resolvedTextBase
        : (resolvedTextBase.isEmpty
            ? pushedCardMarkers
            : "$resolvedTextBase\n\n$pushedCardMarkers");
    if (resolvedText.isEmpty && !hasPayload) continue;
    final int attachmentCount = userImageUrls.isNotEmpty
        ? userImageUrls.length
        : ((item["attachmentImageCount"] as num?)?.toInt() ?? 0);
    // 结构化卡标记回填（2026-12-07）：天气/日程等场景卡由出口以
    // [AGENT_RESULT_CARD_START]{json}[AGENT_RESULT_CARD_END] 标记编在
    // assistantText 里落 WAL；分泡路径此前只读 bubbles[].text，把带标记的
    // assistantText 整段丢弃 →「当轮有天气卡、重开历史卡消失」。此处从
    // assistantText 提取卡标记块挂到末泡正文（与实时路径卡挂末泡同构），
    // 渲染层的标记解析会照常重建卡片。
    final String cardMarkerBlocks = role == "assistant"
        ? <String>[extractCardMarkerBlocks(text), pushedCardMarkers]
            .where((String b) => b.isNotEmpty)
            .join("\n\n")
        : "";
    if (histBubbles != null && histBubbles.length > 1) {
      for (int j = 0; j < histBubbles.length; j++) {
        String bubbleText = stripAssistantProtocolFrames(
          histBubbles[j]["text"]?.toString() ?? "",
        ).trim();
        // 卡标记块挂末泡（与媒体卡挂末泡同一口径）
        if (j == histBubbles.length - 1 && cardMarkerBlocks.isNotEmpty) {
          bubbleText = bubbleText.isEmpty
              ? cardMarkerBlocks
              : "$bubbleText\n\n$cardMarkerBlocks";
        }
        if (bubbleText.isEmpty) continue;
        // 泡 id 用服务端对账数组里的稳定 id（2026-12-12 重复回复根修）：
        // 此前每次回填都用 hist-bubble-<ts>-<seq> 现生成，客户端重叠窗口
        // （since-5min）每次重拉同一轮都拿到不同 id，messageId 去重全部失效；
        // 一旦轮锚（用户气泡）判定没命中，同一轮就被整段重复插入——短气泡
        // （"啥事？"）又因不足 8 字不参与包含去重，重复会在屏上越叠越多。
        final String serverBubbleId =
            histBubbles[j]["id"]?.toString().trim() ?? "";
        final int? bubbleOrder =
            _parseOrder(histBubbles[j]["order"]) ??
            (itemOrder != null ? itemOrder + j : null);
        final String canonicalBubbleId = canonicalBubbleBase.isEmpty
            ? ""
            : (j == 0
                ? canonicalBubbleBase
                : "$canonicalBubbleBase-b${j + 1}");
        messages.add(ChatMessage(
          messageId: canonicalBubbleId.isNotEmpty
              ? canonicalBubbleId
              : serverBubbleId.isNotEmpty
                  ? serverBubbleId
                  : "hist-bubble-${ts.millisecondsSinceEpoch}-${fallbackSeq++}",
          sessionId: sessionKey,
          role: "assistant",
          text: bubbleText,
          // 逐泡 +j ms 错开：同轮多泡同毫秒会在时间戳排序下不稳定翻序
          timestamp: ts.add(Duration(milliseconds: j)),
          order: bubbleOrder,
          // 媒体卡/摘要卡/明日预览挂末泡（与实时路径同构）；明日预览此前在分泡
            // 路径被整段丢弃，补到末泡避免卡片消失（2026-12-19）。
          mediaCards: j == histBubbles.length - 1 ? mediaCards : null,
          summaryCard: j == histBubbles.length - 1 ? summaryCard : null,
          eveningDigest: j == histBubbles.length - 1 ? eveningDigest : null,
          contentType: (j == histBubbles.length - 1 && hasEveningDigest)
              ? "evening_digest"
              : "text",
        ));
        fromBubbles.add(true);
        turnIndexOf.add(turnIndex);
      }
      continue;
    }
    if (hasVoiceMessage) {
      final String voiceMessageId =
          (serverMessageId?.isNotEmpty ?? false)
              ? serverMessageId!
              : (voiceRaw?["messageId"]?.toString().isNotEmpty ?? false)
                  ? voiceRaw!["messageId"].toString()
                  : messageId;
      messages.add(ChatMessage(
        messageId: voiceMessageId,
        sessionId: sessionKey,
        role: "assistant",
        text: "",
        timestamp: itemOrder != null
            ? DateTime.fromMillisecondsSinceEpoch(itemOrder)
            : ts,
        order: itemOrder,
        contentType: "audio",
        durationMs: voiceDurationMs > 0 ? voiceDurationMs : null,
        attachments: <MessageAttachment>[
          MessageAttachment(
            type: MessageAttachmentType.audio,
            url: voiceMediaUrl,
            durationMs: voiceDurationMs > 0 ? voiceDurationMs : null,
            transcript: voiceTranscript.isEmpty ? null : voiceTranscript,
            mimeType: "audio/mpeg",
          ),
        ],
      ));
      fromBubbles.add(false);
      turnIndexOf.add(turnIndex);
      continue;
    }
    // 单泡轮的 id/order 对齐（2026-12-20）：实时落屏的泡 id 恒为分泡车道 id
    // （`assistant-<用户消息id>-b1`），而 assistantItem.messageId 是基础 id
    // （`assistant-<用户消息id>`）。单泡若回退基础 id，重启合并时与本地已落盘
    // 的 `-b1` 对不上号 → 同一句话被当成新消息再插一遍（语音轮垫话/单泡回复
    // 重启后多渲染一遍的根因）。单泡存在时同样沿用对账数组里的稳定 id 与 order，
    // 让 WAL → 历史的 id 与实时车道完全同源（对齐主流 IM 按消息 id 去重）。
    final Map<String, dynamic>? singleHistBubble =
        (role == "assistant" && histBubbles != null && histBubbles.length == 1)
            ? histBubbles.first
            : null;
    final String singleHistBubbleId =
        singleHistBubble?["id"]?.toString().trim() ?? "";
    final int? singleHistBubbleOrder =
        _parseOrder(singleHistBubble?["order"]);
    final String canonicalSingleId = canonicalBubbleBase.isNotEmpty
        ? canonicalBubbleBase
        : (singleHistBubbleId.isNotEmpty
            ? assistantBaseIdOfAny(singleHistBubbleId)
            : "");
    messages.add(ChatMessage(
      messageId: canonicalSingleId.isNotEmpty
          ? canonicalSingleId
          : messageId,
      sessionId: sessionKey,
      role: role,
      text: resolvedText,
      timestamp: singleHistBubbleOrder != null
          ? DateTime.fromMillisecondsSinceEpoch(singleHistBubbleOrder)
          : ts,
      order: singleHistBubbleOrder ?? itemOrder,
      attachmentImageCount: role == "user" ? attachmentCount : 0,
      userImageUrls: userImageUrls,
      mediaCards:
          (mediaCards != null && mediaCards.isNotEmpty) ? mediaCards : null,
      contentType: hasEveningDigest ? "evening_digest" : "text",
      eveningDigest: eveningDigest,
      summaryCard: summaryCard,
    ));
    fromBubbles.add(false);
    turnIndexOf.add(turnIndex);
  }
  return ParsedServerHistory(
    messages: messages,
    fromBubbles: fromBubbles,
    turnIndexOf: turnIndexOf,
  );
}
