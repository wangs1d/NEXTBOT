/// 明日预览后台横幅（2026-12-02 验收）：
/// 切后台但进程存活时 WS 仍在线，服务端 offline-event-pusher 判
/// mobileDelivered=true 不会走厂商推送兜底——客户端必须在后台收到
/// EveningDigest 帧时补本地系统横幅（类微信，对齐 _finalizeReply 模式）。
/// 口径：前台不弹（卡片进聊天流即可）；后台+新鲜帧弹；后台+旧帧（透传
/// 写穿回前台取件）不弹；同 messageId 去重/升级路径不重复弹。
library;

import "dart:convert";
import "dart:io";

import "package:flutter_test/flutter_test.dart";

import "package:nextbot/app/ambient_feeds_controller.dart";
import "package:nextbot/core/config/api_config.dart";
import "package:nextbot/core/models/chat_models.dart";
import "package:nextbot/core/services/local_notification_service.dart";
import "package:nextbot/mobile_ui/mobile_chat_controller.dart";

import "mobile_chat_intro_pacing_test.dart" show EmptyHistoryStoreForTest;

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  HttpServer? wsServer;

  /// show() 调用记录（showHook 注入）
  final List<Map<String, String>> shown = <Map<String, String>>[];

  setUpAll(() async {
    wsServer = await HttpServer.bind("127.0.0.1", 0);
    wsServer!.listen((HttpRequest req) async {
      if (WebSocketTransformer.isUpgradeRequest(req)) {
        final WebSocket ws = await WebSocketTransformer.upgrade(req);
        ws.listen((_) {});
      } else {
        await req.response.close();
      }
    });
  });
  tearDownAll(() async {
    await wsServer?.close(force: true);
  });

  setUp(() {
    shown.clear();
    LocalNotificationService.showHook = ({
      required String title,
      required String body,
      String? deliveryId,
      String? intentId,
      List<NotifyAction> actions = const <NotifyAction>[],
      String? why,
    }) async {
      shown.add(<String, String>{
        "title": title,
        "body": body,
        "deliveryId": deliveryId ?? "",
      });
    };
  });
  tearDown(() {
    LocalNotificationService.showHook = null;
    AmbientFeedsController.instance.isAppBackgrounded = null;
  });

  Future<MobileChatController> newController(
      {List<ChatMessage> preloaded = const []}) async {
    final MobileChatController c = MobileChatController(
      wsBaseUrl: "ws://127.0.0.1:${wsServer!.port}",
      historyStore: _EmptyStore(preloaded),
    );
    for (int i = 0; i < 100 && !c.debugHistoryReady; i++) {
      await Future<void>.delayed(const Duration(milliseconds: 5));
    }
    return c;
  }

  Map<String, dynamic> pushedDigest({
    required String messageId,
    required int tsMs,
  }) {
    final Map<String, dynamic> digest = <String, dynamic>{
      "date": "2026-12-02",
      "tomorrowWeather": <String, dynamic>{
        "text": "小雨",
        "minC": 15,
        "maxC": 19,
        "alerts": <String>[],
      },
      "narrationText": "明天有小雨，记得带伞。",
    };
    return <String, dynamic>{
      "type": "evening.digest",
      "body": "明天有小雨，记得带伞。",
      "stableKey": messageId,
      "deliveryId": messageId,
      "ts": tsMs,
      "wire": jsonEncode(<String, dynamic>{
        "type": "evening.digest",
        "payload": <String, dynamic>{
          "sessionId": ApiConfig.effectiveActorId,
          "messageId": messageId,
          "ts": tsMs,
          "narrationText": "明天有小雨，记得带伞。",
          "digest": digest,
        },
      }),
    };
  }

  test("后台 + 新鲜帧：弹「明日速览」横幅，卡片照常落地", () async {
    AmbientFeedsController.instance.isAppBackgrounded = () => true;
    final MobileChatController c = await newController();
    addTearDown(c.dispose);

    final int nowMs = DateTime.now().millisecondsSinceEpoch;
    c.ingestPushedMessages(<Map<String, dynamic>>[
      pushedDigest(messageId: "evening-digest-2026-12-02", tsMs: nowMs),
    ]);

    final List<ChatMessage> cards = c.messages
        .where((ChatMessage m) => m.messageId == "evening-digest-2026-12-02")
        .toList();
    expect(cards.length, 1);
    expect(cards.single.contentType, "evening_digest");

    expect(shown.length, 1);
    expect(shown.single["title"], "明日速览");
    expect(shown.single["body"], "明天有小雨，记得带伞。");
    expect(shown.single["deliveryId"], "evening-digest-2026-12-02");
  });

  test("前台：不弹横幅，卡片照常落地", () async {
    AmbientFeedsController.instance.isAppBackgrounded = () => false;
    final MobileChatController c = await newController();
    addTearDown(c.dispose);

    final int nowMs = DateTime.now().millisecondsSinceEpoch;
    c.ingestPushedMessages(<Map<String, dynamic>>[
      pushedDigest(messageId: "evening-digest-2026-12-02", tsMs: nowMs),
    ]);

    expect(
        c.messages.any(
            (ChatMessage m) => m.messageId == "evening-digest-2026-12-02"),
        isTrue);
    expect(shown, isEmpty);
  });

  test("后台 + 旧帧（>120s，回前台透传写穿取件）：不弹横幅，卡片照常落地", () async {
    AmbientFeedsController.instance.isAppBackgrounded = () => true;
    final MobileChatController c = await newController();
    addTearDown(c.dispose);

    final int staleMs =
        DateTime.now().millisecondsSinceEpoch - 10 * 60 * 1000;
    c.ingestPushedMessages(<Map<String, dynamic>>[
      pushedDigest(messageId: "evening-digest-2026-12-02", tsMs: staleMs),
    ]);

    expect(
        c.messages.any(
            (ChatMessage m) => m.messageId == "evening-digest-2026-12-02"),
        isTrue);
    expect(shown, isEmpty);
  });

  test("升级路径（已有同 id 文本泡）不重复弹横幅", () async {
    AmbientFeedsController.instance.isAppBackgrounded = () => true;
    final ChatMessage existing = ChatMessage(
      messageId: "evening-digest-2026-12-02",
      sessionId: ApiConfig.effectiveActorId,
      role: "assistant",
      text: "明天有小雨，记得带伞。",
      timestamp: DateTime.now(),
    );
    final MobileChatController c =
        await newController(preloaded: <ChatMessage>[existing]);
    addTearDown(c.dispose);

    final int nowMs = DateTime.now().millisecondsSinceEpoch;
    c.ingestPushedMessages(<Map<String, dynamic>>[
      pushedDigest(messageId: "evening-digest-2026-12-02", tsMs: nowMs),
    ]);

    final List<ChatMessage> cards = c.messages
        .where((ChatMessage m) => m.messageId == "evening-digest-2026-12-02")
        .toList();
    expect(cards.length, 1);
    expect(cards.single.contentType, "evening_digest");
    expect(shown, isEmpty);
  });
}

class _EmptyStore extends EmptyHistoryStoreForTest {
  _EmptyStore(this.preloaded);
  final List<ChatMessage> preloaded;

  @override
  Future<List<ChatMessage>> listMessages(String sessionId) async =>
      preloaded.where((ChatMessage m) => m.sessionId == sessionId).toList();
}
