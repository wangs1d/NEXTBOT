import "notify_action.dart";

/// 消息附件类型。
enum MessageAttachmentType {
  audio,
  image,
  video,
}

/// 消息附件（语音 / 图片 / 视频）。
class MessageAttachment {
  MessageAttachment({
    required this.type,
    required this.url,
    this.durationMs,
    this.waveform,
    this.transcript,
    this.mimeType,
  });

  /// 附件类型。
  final MessageAttachmentType type;

  /// 可访问的 URL，如 `/agent/voice/messages/{actorId}/{msgId}.mp3`。
  final String url;

  /// 音频时长（毫秒），仅 type=audio 有效。
  final int? durationMs;

  /// 波形数据（0.0-1.0），仅 type=audio 有效；为 null 时用静默 placeholder 渲染。
  final List<double>? waveform;

  /// 文本备份（语音消息的转录文本），无障碍 / 不可播放时降级展示。
  final String? transcript;

  /// MIME 类型（如 `audio/mpeg`）。
  final String? mimeType;

  /// 从原始 JSON 构造（兼容服务端字段）。
  factory MessageAttachment.fromJson(Map<String, dynamic> json) {
    final typeStr = (json["type"] ?? "").toString().toLowerCase();
    MessageAttachmentType type;
    switch (typeStr) {
      case "audio":
        type = MessageAttachmentType.audio;
        break;
      case "image":
        type = MessageAttachmentType.image;
        break;
      case "video":
        type = MessageAttachmentType.video;
        break;
      default:
        // 默认按音频处理（语音消息主用场景）
        type = MessageAttachmentType.audio;
    }
    return MessageAttachment(
      type: type,
      url: (json["url"] ?? json["mediaUrl"] ?? "").toString(),
      durationMs: json["durationMs"] is int
          ? json["durationMs"] as int
          : (json["durationMs"] is num
              ? (json["durationMs"] as num).toInt()
              : null),
      waveform: json["waveform"] is List
          ? (json["waveform"] as List)
              .map((e) => (e as num).toDouble())
              .toList()
          : null,
      transcript: json["transcript"]?.toString(),
      mimeType: json["mimeType"]?.toString(),
    );
  }

  Map<String, dynamic> toJson() => {
        "type": type.name,
        "url": url,
        if (durationMs != null) "durationMs": durationMs,
        if (waveform != null) "waveform": waveform,
        if (transcript != null) "transcript": transcript,
        if (mimeType != null) "mimeType": mimeType,
      };
}

class ChatSession {
  ChatSession({
    required this.sessionId,
    required this.title,
    required this.createdAt,
  });

  final String sessionId;
  final String title;
  final DateTime createdAt;
}

class ChatMessage {
  ChatMessage({
    required this.messageId,
    required this.sessionId,
    required this.role,
    required this.text,
    required this.timestamp,
    this.attachmentImageCount = 0,
    this.userImageUrls = const [],
    this.localMediaPaths = const [],
    this.playUrl,
    this.attachments = const [],
    this.contentType = "text",
    this.durationMs,
    this.waveform,
    this.streaming = false,
    this.pendingDelivery = false,
    this.mediaCards,
    this.summaryCard,
    this.renderBlocks,
    this.replyBlocks,
    this.envelopeBlocks,
    this.pendingMediaCards,
    this.pendingStructuredCards,
    this.followUpPrompts,
    this.notifyActions,
    this.why,
    this.eveningDigest,
    this.transferReminder,
    this.nameChoices,
    this.nameCardTitle,
    this.taskId,
    this.taskState,
    this.taskGoal,
    this.taskProgress,
    this.taskStartedAt,
    this.order,
  });

  final String messageId;
  final String sessionId;
  final String role;
  final String text;
  final DateTime timestamp;
  /// 统一时间线排序键（epoch ms，2026-12-16 顺序统一）。
  ///
  /// 服务端在消息生成/落账时分配，实时 WS、历史接口、WAL 行共用同一值；
  /// 客户端本地新建消息（用户泡/占位泡）也走同一毫秒级单调分配器。
  /// 旧消息没有该字段时回退 timestamp（同为 epoch ms，可直接比较）。
  final int? order;
  /// 随本条用户消息发往服务端的配图张数（仅本地展示，不参与 WS 回包）。
  final int attachmentImageCount;
  /// 用户随消息发出的照片在服务端落盘后的稳定 URL（/agent/images/...）。
  /// 本会话内气泡优先用内存字节即时渲染；重启/换设备后历史回填靠这份 URL
  /// 重建真实缩略图，替换旧的「配图 ×N」文案。服务端未落盘的旧消息为空。
  final List<String> userImageUrls;
  /// 用户随消息发出的原图在本机持久图库（sent_media/）里的文件名（sha256）。
  /// 隐私方案（2026-11-22）：聊天记录只留手机、服务端 7 天 GC 删原图，
  /// 本机重启后靠这份本地路径重建用户照片泡，不依赖任何服务端 URL。
  final List<String> localMediaPaths;
  /// 对局入口（来自 tool.result 或回复文本解析）。
  final String? playUrl;

  /// 是否为「正在流式接收中」的 assistant 消息。
  /// 仅内存态标志：渲染层据此对整条消息做打字机逐字展示；
  /// 持久化/历史加载均为 false（存储层重建消息时不带此字段）。
  final bool streaming;

  /// 是否为「离线待发送」的用户消息。
  ///
  /// 断网时发送的消息照常落气泡，但先入本地待发队列（随消息一起持久化）；
  /// 联网后由控制器补发，发送成功才翻转此标志。重启后仍显示「离线待发送」。
  final bool pendingDelivery;

  /// 消息附件列表（语音 / 图片 / 视频）。
  /// agent 发的语音消息、用户上传的语音消息都会落到这里。
  final List<MessageAttachment> attachments;

  /// 消息内容类型：`text` / `audio`。
  /// 用于区分纯文本消息和语音消息（用户端录音上传时使用）。
  final String contentType;

  /// 当 contentType=audio 时的音频时长（毫秒）。
  final int? durationMs;

  /// 当 contentType=audio 时的波形数据（0.0-1.0）。
  final List<double>? waveform;

  /// 结构化媒体卡片（Coze 式架构）。
  ///
  /// 来自服务端 `chat.assistant_done` 的 `mediaCards` 字段，独立于 LLM 文本。
  /// 前端遍历此列表直接渲染缩略图，不再依赖从 LLM 文本中解析
  /// `[AGENT_RESULT_CARD_START]` 标记。
  ///
  /// 每条包含：
  ///   - type: "image" | "video"
  ///   - title: 标题
  ///   - thumbnailUrl: 缩略图（优先本地 PNG）
  ///   - mediaUrl: 媒体地址
  ///   - pageUrl: 来源页
  ///   - source: 来源名称
  final List<Map<String, dynamic>>? mediaCards;

  /// 结构化摘要卡（CONTENT_SUMMARY 通道迁移，2026-10-10）。
  ///
  /// 来自服务端 `chat.assistant_done` 的 `summaryCard` 字段：服务端已把正文中
  /// 的 `[CONTENT_SUMMARY_V2_*]` 块确定性摘出，文本通道不再携带 JSON。
  /// 前端优先按本字段渲染折叠卡；历史消息（迁移前落库）仍走正文标记解析
  /// 兼容路径，两者渲染等价。
  final Map<String, dynamic>? summaryCard;

  /// 交错渲染块（renderBlocks）。
  ///
  /// 来自服务端 `chat.assistant_done` 的 `renderBlocks` 字段，与 `mediaCards`
  /// 配套下发：服务端已按「分组关键词在正文中的出现位置」把正文切成有序的
  /// 文字段与媒体组，前端按块顺序渲染即可实现
  /// 「一段文字介绍 → 一组照片 → 再一段文字 → 再一组照片」的自然阅读流，
  /// 替代旧行为「全部照片一次性铺在最前面」。
  ///
  /// 每条块：
  ///   - { type: "text", text: "..." }
  ///   - { type: "media", groupTitle: "...", sideA: "...", sideB: "...",
  ///       cards: [ 与 mediaCards 条目同构 ] }
  ///
  /// 为空/缺失时前端回退到旧逻辑（mediaCards 图廊 + 正文）。
  final List<Map<String, dynamic>>? renderBlocks;

  /// 回复信封块（reply blocks）。
  ///
  /// 来自服务端 `chat.assistant_done` 的 `blocks` 字段：服务端把 finalText 里的
  /// `[AGENT_RESULT_CARD_START/END]` 标记确定性拆成的结构化序列——
  ///   - { type: "text", text: "..." }
  ///   - { type: "card", card: { 与文本标记内 JSON 同构 } }
  ///
  /// text 仍是唯一事实源（blocks 是派生视图）：本字段仅随 done 实时下发、
  /// 不持久化——历史消息由正文标记解析路径重建，两端渲染等价。
  /// 为空/缺失时回退到正文标记解析（旧服务端/旧消息兼容）。
  final List<Map<String, dynamic>>? replyBlocks;

  /// v2 统一渲染信封块（P4 双端归一，2026-11-07）。
  ///
  /// 来自服务端 `chat.assistant_done` 的 `renderEnvelope.blocks`：服务端渲染
  /// 出口的唯一权威序列，一条链按序承载 text / card / media / media_segments /
  /// summary / structured。前端渲染层**信封优先**：本字段非空时按块直读渲染，
  /// 为空或含客户端不认识的块时整体回退旧 7 层字段链（零回归）。
  ///
  /// 分泡轮只挂非 text 块（正文已在各气泡里），塌缩轮/单泡轮挂完整序列。
  /// 持久化随 isar 落盘，历史回放与新轮渲染走同一条 dispatcher。
  final List<Map<String, dynamic>>? envelopeBlocks;

  /// 边说边出图的临时媒体卡片（瞬态，不持久化）。
  ///
  /// 流式阶段收到 `chat.media_ready` 时，把已搜到的照片先挂到当前回复消息上，
  /// 前端把图插到正在打字的正文下方实时展示；`chat.assistant_done` 到达后
  /// 以 `renderBlocks` 的最终顺序渲染，此字段被清空。
  final List<Map<String, dynamic>>? pendingMediaCards;

  /// 流式阶段临时挂上的结构化结果卡（瞬态，不持久化）。
  ///
  /// 服务端工具一返回就把结构化卡（如购物比价候选卡）经 `chat.media_ready`
  /// 的 `cards` 里 `type:"card"` 项即时推来，不等 done 帧；前端按结果卡
  /// （气泡外独立卡）实时渲染，`chat.assistant_done` 到达后由 done 的
  /// 信封块定稿接管，此字段被清空。
  final List<Map<String, dynamic>>? pendingStructuredCards;

  /// 「接下来你可以」接续建议（NEXT_UP 协议，瞬态不持久化）。
  ///
  /// 来自服务端 `chat.assistant_done` 的 `followups` 字段：模型在回复末尾按需
  /// 生成的下一步任务句（1-3 条，用户口吻），服务端已从正文剥离标记。前端在
  /// 消息气泡下方渲染成可点击胶囊，点击即当作新消息发出。时机性内容——仅随
  /// done 实时下发，历史消息不带（对话推进后旧建议即失效）。
  final List<String>? followUpPrompts;

  /// 主动消息附带的动作数据（2026-11-13「通知即界面」）。
  ///
  /// 与通知栏共用同一个 actionId 与同一枚一次性 token，服务端统一验签并幂等
  /// 执行；对话气泡把它内联渲染成按钮（2026-12-03），不再走底部半屏页。
  ///
  /// 内存态不持久化：token 有有效期，重启后带着一枚可能已过期的 token 渲染按钮，
  /// 用户点下去只会得到「已过期」——那比不显示更糟。跨重启由补投事件把未过期的
  /// 按钮回挂到气泡上。
  final List<NotifyAction>? notifyActions;

  /// 「为什么是现在」一句话解释（需求 §3.10 可解释，2026-11-23）。
  ///
  /// 服务端 explainTiming 把引擎裁决链翻成人话（≤20 字，如「你设的 11:10
  /// 提醒时间到了。」），随 `agent.proactive_message` 载荷的 `why` 字段下发。
  /// 只有主动消息有它：普通对话回复恒为 null，长按不弹任何东西。
  /// 手机端按「真实消息」落本地历史（与正文同策略加密），重启后长按仍可解释。
  final String? why;

  /// 睡前备忘卡（contentType="evening_digest"，2026-10-22 定调）。
  ///
  /// 晚间 digest（evening.digest 事件）落对话流一张专属卡：结构化块
  /// （明日行程 / 次日天气穿衣 / 行程超支 / 今日回顾）由 EveningDigestCard
  /// 专属渲染，narrationText 保留为卡顶部的 agent 文案段。载荷与服务端
  /// EveningDigest 同构（ws payload.digest）。
  /// 持久化（手机端）：随消息落本地历史，重启后仍以卡片形态渲染
  /// （isar store 加密存储，同 summaryCard 模式）。
  final Map<String, dynamic>? eveningDigest;

  /// 接驳确认卡（contentType="transfer_reminder"）。
  ///
  /// 行程段临近到达（如高铁快到站）时服务端经 `agent.transfer_reminder`
  /// 下发，落对话流一张「接驳确认卡」：用户点「帮我叫车/不用了」后由
  /// 控制器以用户身份走原 chat 发送链路回复固定文本，并原地翻转终态。
  /// 内存态不持久化（重启后消失，时刻窗已过的确认卡无意义）。
  ///
  /// 载荷：
  ///   - message: 提醒文案
  ///   - segment: { type: "train" | "flight", no, arrTime, from, to, ... }
  ///   - minutesUntilArrival / planId
  ///   - state: "pending" | "accepted" | "declined"
  final Map<String, dynamic>? transferReminder;

  /// 首启引导·取名卡（2026-11-08）：服务端在当前轮回复之后下发三个候选名，
  /// 客户端把它们渲染成卡片挂在同一条回复气泡下方；用户点选/自己回答后清空。
  /// 仅内存态（重启后随引导阶段由服务端补发，不落本地历史）。
  final List<String>? nameChoices;

  /// 取名卡抬头文案（如「你想怎么称呼我？之后随时可以改。」）。
  final String? nameCardTitle;

  // ===== 后台任务回执（contentType="task_receipt" 专用，2026-09-08）=====
  //
  // 前后台分工：task.dispatch 派发后台任务后，服务端以 chat.task_update 推送
  // 生命周期变更，客户端在对话流内落一张轻量回执（原地更新，不持久化——
  // 任务结果本身以 assistant 消息落位并持久化，回执只是进行中的“状态屏”）。

  /// 后台任务 id（TaskHub taskId）。
  final String? taskId;

  /// 任务生命周期态：running / awaiting_input / done / failed / cancelled。
  final String? taskState;

  /// 任务目标（一句话自包含）。
  final String? taskGoal;

  /// 最近一条进度行（工具调用/排队提示）。
  final String? taskProgress;

  /// 任务提交时间 epoch ms（算“已运行 X 分钟”用）。
  final int? taskStartedAt;

  /// 字段级拷贝（不可变模型的标准出口）：仅覆盖显式传入的字段。
  /// 离线补发翻转 [pendingDelivery]、状态带原地更新等场景用。
  ChatMessage copyWith({
    String? messageId,
    String? sessionId,
    String? role,
    String? text,
    DateTime? timestamp,
    int? attachmentImageCount,
    List<String>? userImageUrls,
    List<String>? localMediaPaths,
    String? playUrl,
    bool? streaming,
    bool? pendingDelivery,
    List<MessageAttachment>? attachments,
    String? contentType,
    int? durationMs,
    List<double>? waveform,
    List<Map<String, dynamic>>? mediaCards,
    Map<String, dynamic>? summaryCard,
    List<Map<String, dynamic>>? renderBlocks,
    List<Map<String, dynamic>>? replyBlocks,
    List<Map<String, dynamic>>? envelopeBlocks,
    List<Map<String, dynamic>>? pendingMediaCards,
    List<Map<String, dynamic>>? pendingStructuredCards,
    bool clearPendingStructuredCards = false,
    List<String>? followUpPrompts,
    bool clearFollowUps = false,
    List<NotifyAction>? notifyActions,
    String? why,
    Map<String, dynamic>? eveningDigest,
    Map<String, dynamic>? transferReminder,
    List<String>? nameChoices,
    String? nameCardTitle,
    String? taskId,
    String? taskState,
    String? taskGoal,
    String? taskProgress,
    int? taskStartedAt,
    int? order,
  }) {
    return ChatMessage(
      messageId: messageId ?? this.messageId,
      sessionId: sessionId ?? this.sessionId,
      role: role ?? this.role,
      text: text ?? this.text,
      timestamp: timestamp ?? this.timestamp,
      attachmentImageCount: attachmentImageCount ?? this.attachmentImageCount,
      userImageUrls: userImageUrls ?? this.userImageUrls,
      localMediaPaths: localMediaPaths ?? this.localMediaPaths,
      playUrl: playUrl ?? this.playUrl,
      streaming: streaming ?? this.streaming,
      pendingDelivery: pendingDelivery ?? this.pendingDelivery,
      attachments: attachments ?? this.attachments,
      contentType: contentType ?? this.contentType,
      durationMs: durationMs ?? this.durationMs,
      waveform: waveform ?? this.waveform,
      mediaCards: mediaCards ?? this.mediaCards,
      summaryCard: summaryCard ?? this.summaryCard,
      renderBlocks: renderBlocks ?? this.renderBlocks,
      replyBlocks: replyBlocks ?? this.replyBlocks,
      envelopeBlocks: envelopeBlocks ?? this.envelopeBlocks,
      pendingMediaCards: pendingMediaCards ?? this.pendingMediaCards,
      pendingStructuredCards: clearPendingStructuredCards
          ? null
          : (pendingStructuredCards ?? this.pendingStructuredCards),
      followUpPrompts:
          clearFollowUps ? null : (followUpPrompts ?? this.followUpPrompts),
      notifyActions: notifyActions ?? this.notifyActions,
      why: why ?? this.why,
      eveningDigest: eveningDigest ?? this.eveningDigest,
      transferReminder: transferReminder ?? this.transferReminder,
      nameChoices: nameChoices ?? this.nameChoices,
      nameCardTitle: nameCardTitle ?? this.nameCardTitle,
      taskId: taskId ?? this.taskId,
      taskState: taskState ?? this.taskState,
      taskGoal: taskGoal ?? this.taskGoal,
      taskProgress: taskProgress ?? this.taskProgress,
      taskStartedAt: taskStartedAt ?? this.taskStartedAt,
      order: order ?? this.order,
    );
  }

  /// 是否终态（回执上不再显示取消入口）。
  bool get isTaskTerminal {
    final String? s = taskState;
    return s == "done" || s == "failed" || s == "cancelled";
  }
}

/// 消息在时间线上的统一排序键（epoch ms）：优先服务端 order，旧消息回退 timestamp。
int chatMessageTimelineKey(ChatMessage m) =>
    m.order ?? m.timestamp.millisecondsSinceEpoch;

/// 统一消息先后比较器（实时落位 / 历史合并 / 本地库读取 / 拉回自愈共用）。
///
/// 同毫秒时用微秒时间戳兜底；仍相同返回 0，由调用方保持原插入顺序。
int compareChatMessageTimeline(ChatMessage a, ChatMessage b) {
  final int ao = chatMessageTimelineKey(a);
  final int bo = chatMessageTimelineKey(b);
  if (ao != bo) return ao.compareTo(bo);
  final int au =
      a.order != null ? ao * 1000 : a.timestamp.microsecondsSinceEpoch;
  final int bu =
      b.order != null ? bo * 1000 : b.timestamp.microsecondsSinceEpoch;
  if (au != bu) return au.compareTo(bu);
  return 0;
}

/// 在升序消息列表中按统一比较器找插入位置。
int chatMessageInsertIndex(List<ChatMessage> list, ChatMessage incoming) {
  final int idx =
      list.indexWhere((m) => compareChatMessageTimeline(m, incoming) > 0);
  return idx < 0 ? list.length : idx;
}

/// 分泡 / 回填行消息 id 的轮次后缀：`assistant-<traceId>-b<N>`、
/// `assistant-<traceId>-hist-<N>`。
final RegExp _turnSuffixPattern = RegExp(r"^(.+?)(?:-b\d+|-hist-\d+)$");

/// 消息所属轮次的锚点（该轮 user 消息的 messageId）；不属于任何一轮返回 null。
///
/// 一轮里的回复气泡由服务端按轮次定型 id：`assistant-<userMsgId>`、
/// 分泡 `assistant-<userMsgId>-bN`（traceId 即 user 消息 id），跨端回填行同为
/// `assistant-<userMsgId>-hist-N`——归属因此可精确判定，不必再按「user 到
/// 下一条 user」的位置窗口推断。
/// 主动推送（`assistant-proactive-*`）、睡前备忘、后台任务结果不携带
/// 锚点——它们不属于任何一轮，删除某一轮时不得连带。
String? turnAnchorOfMessage(ChatMessage message) {
  if (message.role == "user") return message.messageId;
  if (message.role != "assistant") return null;
  const String prefix = "assistant-";
  if (!message.messageId.startsWith(prefix)) return null;
  final String trace = message.messageId.substring(prefix.length);
  return _turnSuffixPattern.firstMatch(trace)?.group(1) ?? trace;
}

/// 点某条消息时应当一并摘除的消息 id 集合（即 UI 的「删除这一轮」范围）。
///
/// 有轮次归属 → 同轮 user 消息 + 内嵌同一锚点的回复气泡；
/// 无轮次归属（主动推送 / 睡前备忘 / 后台任务结果）→ 只有它自己。
/// 返回顺序与 [messages] 一致，便于 UI 直接高亮。
List<String> turnMessageIdsFor(
  ChatMessage target,
  List<ChatMessage> messages,
) {
  final String? anchorId = turnAnchorOfMessage(target);
  if (anchorId == null) return <String>[target.messageId];
  final List<String> ids = messages
      .where((ChatMessage m) => turnAnchorOfMessage(m) == anchorId)
      .map((ChatMessage m) => m.messageId)
      .toList();
  if (ids.isEmpty) ids.add(target.messageId);
  return ids;
}
