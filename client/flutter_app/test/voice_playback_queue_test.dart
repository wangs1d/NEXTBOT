/// 微信式未读语音连播单测（2026-12-16）。
///
/// 锁三件核心行为，不触碰真实音频栈：
///   1. fromMessages 按会话顺序抽出全部语音项（contentType=audio + audio 附件）；
///   2. 已读状态 markRead/isRead 的内存镜像与 revision 通知；
///   3. nextUnreadIndex：连播从下一条起跳过已读、找到第一条未读（微信语义）。
library;

import "package:flutter_test/flutter_test.dart";
import "package:nextbot/core/db/local_history_store.dart";
import "package:nextbot/core/models/chat_models.dart";
import "package:nextbot/core/services/voice_playback_queue.dart";

/// 内存 preference store：只实现 VoicePlaybackQueue 用到的 get/savePreference。
class _PrefStore implements LocalHistoryStore {
  final Map<String, dynamic> prefs = <String, dynamic>{};

  @override
  Future<dynamic> getPreference(String key) async => prefs[key];

  @override
  Future<void> savePreference(String key, dynamic value) async {
    prefs[key] = value;
  }

  @override
  Future<void> init() async {}
  @override
  Future<void> saveSession(ChatSession session) async {}
  @override
  Future<void> saveMessage(ChatMessage message) async {}
  @override
  Future<List<ChatSession>> listSessions() async => const <ChatSession>[];
  @override
  Future<List<ChatMessage>> listMessages(String sessionId) async =>
      const <ChatMessage>[];
  @override
  Future<int> migrateAssistantTimestampFrames() async => 0;
  @override
  Future<void> deleteMessage(String messageId) async {}
  @override
  Future<void> deleteMessagesForSession(String sessionId) async {}
  @override
  Future<void> clearAllMessages() async {}
  @override
  Future<List<Map<String, dynamic>>> listPendingUserMessages() async =>
      const <Map<String, dynamic>>[];
  @override
  Future<void> enqueuePendingUserMessage(Map<String, dynamic> payload) async {}
  @override
  Future<void> dequeuePendingUserMessage(String messageId) async {}
  @override
  Future<bool> getBiometricRegistrationStatus() async => false;
  @override
  Future<void> saveBiometricRegistrationStatus(bool isRegistered) async {}
}

ChatMessage voiceMsg(String id) => ChatMessage(
      messageId: id,
      sessionId: "main",
      role: "assistant",
      text: "",
      timestamp: DateTime(2026, 12, 16, 12, 0),
      contentType: "audio",
      attachments: <MessageAttachment>[
        MessageAttachment(
          type: MessageAttachmentType.audio,
          url: "/agent/voice/messages/a/$id.mp3",
        ),
      ],
    );

void main() {
  test("fromMessages：按会话顺序抽出全部语音项，忽略非语音/无 audio 附件", () {
    final text = ChatMessage(
      messageId: "t1",
      sessionId: "main",
      role: "user",
      text: "你好",
      timestamp: DateTime(2026, 12, 16, 12, 1),
    );
    final noAudio = ChatMessage(
      messageId: "t2",
      sessionId: "main",
      role: "assistant",
      text: "TTS 失败降级为文字",
      timestamp: DateTime(2026, 12, 16, 12, 2),
      contentType: "audio", // 有 contentType 但无 audio 附件
    );
    final List<VoicePlaybackItem> items = VoicePlaybackItem.fromMessages(
      <ChatMessage>[voiceMsg("v1"), text, noAudio, voiceMsg("v2")],
    );
    expect(
      items.map((VoicePlaybackItem e) => e.messageId).toList(),
      <String>["v1", "v2"],
    );
    expect(items.first.mediaUrl, "/agent/voice/messages/a/v1.mp3");
  });

  test("markRead / isRead：默认未读，标记后已读并落盘，revision 自增", () async {
    final VoicePlaybackQueue q = VoicePlaybackQueue.instance;
    q.reset();
    final _PrefStore store = _PrefStore();
    await q.attach(store);

    expect(q.isUnread("v1"), isTrue, reason: "未标记过 = 未读");
    final int rev = q.revision.value;
    q.markRead("v1");
    expect(q.isRead("v1"), isTrue);
    expect(q.revision.value, greaterThan(rev));
    // 落盘异步，等一帧让 savePreference 完成
    await Future<void>.delayed(Duration.zero);
    expect(store.prefs[VoicePlaybackQueue.readPrefKey], contains("v1"));

    // 重新 attach 新 store 模拟重启：已读状态读回
    final VoicePlaybackQueue q2 = VoicePlaybackQueue.instance;
    final _PrefStore store2 = _PrefStore()
      ..prefs[VoicePlaybackQueue.readPrefKey] = <String>["v1", "v3"];
    await q2.attach(store2);
    expect(q2.isRead("v1"), isTrue);
    expect(q2.isRead("v3"), isTrue);
    expect(q2.isUnread("v2"), isTrue);
    q2.reset();
  });

  test("reset 后重新 attach 同一份持久 store（重新登录）：已读状态读回不复发红点", () async {
    final VoicePlaybackQueue q = VoicePlaybackQueue.instance;
    q.reset();
    final _PrefStore store = _PrefStore();
    await q.attach(store);

    q.markRead("v1");
    await Future<void>.delayed(Duration.zero);
    expect(q.isRead("v1"), isTrue);

    // 模拟退出登录（reset 只清内存）→ 重新登录（同一份持久 store 重新 attach）
    q.reset();
    expect(q.isRead("v1"), isFalse, reason: "reset 后内存态清空，待从 store 读回");
    await q.attach(store);
    expect(q.isRead("v1"), isTrue, reason: "重新登录后已读必须从持久存储读回");
    expect(q.isUnread("v2"), isTrue);

    // attach 新 store 时不能把内存里已标记的已读回滚掉
    q.markRead("v2");
    final _PrefStore store2 = _PrefStore()
      ..prefs[VoicePlaybackQueue.readPrefKey] = <String>["v1"];
    await q.attach(store2);
    expect(q.isRead("v2"), isTrue);
    q.reset();
  });

  test("nextUnreadIndex：跳过已读，按会话顺序找到第一条未读；到尾返回 -1", () {
    final List<VoicePlaybackItem> queue = <VoicePlaybackItem>[
      const VoicePlaybackItem(messageId: "a", mediaUrl: "a.mp3"),
      const VoicePlaybackItem(messageId: "b", mediaUrl: "b.mp3"),
      const VoicePlaybackItem(messageId: "c", mediaUrl: "c.mp3"),
      const VoicePlaybackItem(messageId: "d", mediaUrl: "d.mp3"),
    ];
    final Set<String> read = <String>{"b", "c"};
    bool isRead(String id) => read.contains(id);

    // 从 a 播完 → b/c 已读跳过 → d
    expect(VoicePlaybackQueue.nextUnreadIndex(queue, 0, isRead), 3);
    // 从 d 播完 → 尾部无未读
    expect(VoicePlaybackQueue.nextUnreadIndex(queue, 3, isRead), -1);
    // 从 b 播完 → c 已读跳过 → d
    expect(VoicePlaybackQueue.nextUnreadIndex(queue, 1, isRead), 3);
    // 全部未读 → 紧邻下一条
    expect(
      VoicePlaybackQueue.nextUnreadIndex(queue, 0, (String _) => false),
      1,
    );
  });
}
