import "dart:async";

import "package:flutter/foundation.dart"
    show ValueListenable, ValueNotifier, debugPrint;

import "../db/local_history_store.dart";
import "../models/chat_models.dart";
import "../../features/chat/voice_local_playback.dart";
import "tts_player.dart";

/// 一条「可连播的语音消息」在播放队列里的快照。
///
/// 由两端宿主在渲染消息列表时把「本会话语音序列」（会话时间正序）喂给
/// [VoicePlaybackQueue]；气泡点击后用 messageId 在队列里定位自己，播完一条后
/// 按队列顺序续播下一条未读语音——即微信式「未读语音连播」。
class VoicePlaybackItem {
  const VoicePlaybackItem({
    required this.messageId,
    required this.mediaUrl,
  });

  final String messageId;
  final String mediaUrl;

  /// 从会话消息（会话时间正序）里提取语音项：contentType=audio 且带 audio 附件。
  /// 两端共用，保证连播顺序与对话流渲染顺序一致。
  static List<VoicePlaybackItem> fromMessages(List<ChatMessage> messages) {
    final List<VoicePlaybackItem> out = <VoicePlaybackItem>[];
    for (final ChatMessage m in messages) {
      if (m.contentType != "audio") continue;
      MessageAttachment? audio;
      for (final MessageAttachment a in m.attachments) {
        if (a.type == MessageAttachmentType.audio && a.url.isNotEmpty) {
          audio = a;
          break;
        }
      }
      if (audio != null) {
        out.add(VoicePlaybackItem(messageId: m.messageId, mediaUrl: audio.url));
      }
    }
    return out;
  }
}

/// 微信式「未读语音连播」协调器（手机端 / 桌面端共用单例）。
///
/// 设计要点：
///   - 已读状态按 messageId 记在 [LocalHistoryStore] preference 里，跟随 PIN
///     加密落盘，重启后红点/连播起点不丢；「已读」一标记就异步落盘，抗进程被杀。
///   - [setQueue] 由两端在消息列表变化时喂入「本会话语音序列」（时间正序）。
///     点击一条 → 从它开始，自然播完后按队列续播后面所有未读语音。
///   - 完成推进只认 [TtsCompletionEvent] 中「owner 是我、natural=true、代次匹配」
///     的那一次，来电播报 / 简报 / 主动 stop 的完成都不会误推队列。
///   - owner 由本协调器按 messageId 统一分配（[ownerFor]），气泡据此高亮播放态，
///     与连播播放的归属天然一致。
///   - [revision] 每次已读集合变化时自增，气泡据此 setState 刷新喇叭红点。
class VoicePlaybackQueue {
  VoicePlaybackQueue._();

  static final VoicePlaybackQueue instance = VoicePlaybackQueue._();

  /// preference key：已读语音 messageId 列表。
  /// 存「已读」而非「未读」：历史遗留消息默认未读，升级后不会突然全变已读。
  static const String readPrefKey = "voicePlaybackReadIds";

  final ValueNotifier<int> revision = ValueNotifier<int>(0);
  ValueListenable<int> get changes => revision;

  LocalHistoryStore? _store;
  Future<void>? _ready;

  /// 本会话语音队列（会话时间正序）。
  List<VoicePlaybackItem> _queue = const <VoicePlaybackItem>[];

  /// 已读 messageId 集合（内存镜像，与 preference 同步）。
  final Set<String> _readIds = <String>{};

  /// 每条语音的稳定播放归属 token：气泡与连播共用，保证播放态高亮一致。
  final Map<String, Object> _owners = <String, Object>{};

  /// 当前连播游标（指向 [_queue] 的下标；-1 = 无连播）。
  int _cursor = -1;

  /// 本次是否为「连播模式」：被点语音未读=true（往后续播所有未读），
  /// 被点语音已读=false（只播这一条）。
  bool _cascade = false;

  /// 当前这条期望的播放代次（playFromUrl 会 ++currentSeq）。
  int? _expectedSeq;

  /// 一次性完成监听（只在有连播时挂，随 cancel 摘除）。
  StreamSubscription<TtsCompletionEvent>? _completionSub;

  /// 注入持久化 store 并装载已读集合。两端在 store init 之后各调一次；
  /// 幂等（同一 store 重复 attach 只装载一次）。
  Future<void> attach(LocalHistoryStore store) {
    if (identical(_store, store) && _ready != null) return _ready!;
    _store = store;
    _ready = _load();
    return _ready!;
  }

  Future<void> _load() async {
    final LocalHistoryStore? store = _store;
    if (store == null) return;
    try {
      final Object? raw = await store.getPreference(readPrefKey);
      if (raw is List) {
        // 并集而非清空覆盖：装载期间若有新标记已读的语音（或attach 切换
        // store 前内存里刚标记的），不能被旧快照回滚成未读。
        final int before = _readIds.length;
        _readIds.addAll(raw.map((Object? e) => e.toString()));
        if (_readIds.length != before) revision.value++;
      }
    } catch (e) {
      // 存储层异常不影响内存态连播，按全未读兜底（记录便于排查持久化问题）。
      debugPrint("[VoicePlaybackQueue] 读取已读集合失败: $e");
    }
  }

  /// 该语音是否已读（未读 = 不在已读集合里）。
  bool isRead(String messageId) => _readIds.contains(messageId);
  bool isUnread(String messageId) => !_readIds.contains(messageId);

  /// 语音气泡与连播共用的播放归属 token。
  Object ownerFor(String messageId) =>
      _owners.putIfAbsent(messageId, () => Object());

  /// 标记已读并落盘（不 await：红点即时消失，落盘异步跟随）。
  void markRead(String messageId) {
    if (!_readIds.add(messageId)) return;
    revision.value++;
    _persist();
  }

  void _persist() {
    final LocalHistoryStore? store = _store;
    if (store == null) return;
    // 快照当前集合再异步落盘；失败只记录不抛（未捕获的异步异常会污染 zone）。
    final List<String> snapshot = List<String>.of(_readIds);
    unawaited(store.savePreference(readPrefKey, snapshot).catchError((Object e) {
      debugPrint("[VoicePlaybackQueue] 已读集合落盘失败: $e");
    }));
  }

  /// 两端宿主在消息列表变化时调用：喂入本会话语音（会话时间正序）。
  /// 队列变更时若当前连播下标越界则自动收尾。
  void setQueue(List<VoicePlaybackItem> items) {
    // 幂等：两端在 build 里高频调用，队列内容不变就不要重建/复位游标。
    if (_queue.length == items.length) {
      bool same = true;
      for (int i = 0; i < items.length; i++) {
        if (_queue[i].messageId != items[i].messageId ||
            _queue[i].mediaUrl != items[i].mediaUrl) {
          same = false;
          break;
        }
      }
      if (same) return;
    }
    _queue = List<VoicePlaybackItem>.unmodifiable(items);
    if (_cursor >= _queue.length) cancel();
  }

  /// 当前是否有一条连播正在进行。
  bool get isCascading => _cursor >= 0;

  /// 点击语音气泡的统一入口。
  ///
  /// 返回 true = 开始/续播了一条；false = 点的是正在播放那条（做了暂停）
  /// 或队列里找不到该 messageId。
  Future<bool> toggle(String messageId) async {
    await _ready;
    final int idx = _queue.indexWhere(
      (VoicePlaybackItem e) => e.messageId == messageId,
    );
    if (idx < 0) return false;

    // 再点正在播放的那条 = 暂停：停掉并取消连播游标。
    if (_cursor == idx && TtsPlayer.instance.isPlaying) {
      cancel();
      await TtsPlayer.instance.stop();
      return false;
    }

    // 未读语音进入连播模式；已读语音只播单条（与微信一致）。
    _cascade = isUnread(messageId);
    _cursor = idx;
    _armCompletionListener();
    return _playCurrent();
  }

  void _armCompletionListener() {
    _completionSub ??= TtsPlayer.instance.onCompletionEvent.listen(_onCompletion);
  }

  Future<bool> _playCurrent() async {
    if (_cursor < 0 || _cursor >= _queue.length) {
      cancel();
      return false;
    }
    final VoicePlaybackItem item = _queue[_cursor];
    // playFromUrl 内部会 ++currentSeq；提前记下即将开始的代次，避免极短音频
    // 的完成回调早于 await 返回导致漏匹配。
    _expectedSeq = TtsPlayer.instance.currentSeq + 1;
    // 本地归档优先（2026-12-21）：与单条气泡同一实现，连播也走本地文件，
    // 离线/服务端文件异常时整段语音照样能顺序播完。
    final bool ok = await playVoiceLocalFirst(
      item.mediaUrl,
      owner: ownerFor(item.messageId),
    );
    if (!ok) {
      // 加载失败：停在本条、不静默跳过一串语音；红点保留（用户还没听到）。
      _expectedSeq = null;
      cancel();
      return false;
    }
    // 开播成功才标已读并消红点（微信「点开即读」，但没播成不消）。
    markRead(item.messageId);
    return true;
  }

  void _onCompletion(TtsCompletionEvent event) {
    if (_cursor < 0) return;
    final VoicePlaybackItem current = _queue[_cursor];
    // 只认「自己这条、自然播完、代次匹配」；来电/简报/主动 stop 的完成不推进。
    if (!event.natural) return;
    if (!identical(event.owner, ownerFor(current.messageId))) return;
    final int? expected = _expectedSeq;
    if (expected != null && event.seq != expected) return;

    _expectedSeq = null;
    if (!_cascade) {
      // 单条模式（被点的是已读语音）：播完即止。
      cancel();
      return;
    }
    // 连播模式：从下一条起，跳过已读，找到第一条未读语音续播。
    final int next = nextUnreadIndex(_queue, _cursor, isRead);
    if (next < 0) {
      cancel();
      return;
    }
    _cursor = next;
    unawaited(_playCurrent());
  }

  /// 连播推进的纯决策：从 [cursor] 之后找第一条未读语音下标；没有返回 -1。
  /// 抽成顶层可测函数，便于单测「跳过已读、按会话顺序续播」而不需要真实音频栈。
  static int nextUnreadIndex(
    List<VoicePlaybackItem> queue,
    int cursor,
    bool Function(String messageId) isRead,
  ) {
    for (int i = cursor + 1; i < queue.length; i++) {
      if (!isRead(queue[i].messageId)) return i;
    }
    return -1;
  }

  /// 取消连播游标并摘掉完成监听（不主动停播放器，交给调用方决定是否 stop）。
  void cancel() {
    _cursor = -1;
    _cascade = false;
    _expectedSeq = null;
    _completionSub?.cancel();
    _completionSub = null;
  }

  /// 页面退出 / 登出时清理。
  void reset() {
    cancel();
    _readIds.clear();
    _queue = const <VoicePlaybackItem>[];
    _owners.clear();
    _ready = null;
    _store = null;
    revision.value++;
  }
}
