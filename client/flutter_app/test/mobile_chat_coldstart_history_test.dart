/// 冷启动凭据竞态集成测试（2026-12-13 P1 防回归，覆盖 12-13 主会话历史根修）。
///
/// 事故路径复现：App 冷启动 → 历史拉取先于凭据就绪发出 → 服务端按 guest
/// 裁决 → 返回「200 + 空」→ 旧一次性闸门视为成功 → 空历史固化。
///
/// 本测试用真实 HTTP/WS 端到端跑通控制器同步链路，锁死四条语义：
///  1. 凭据未就绪时允许发出 guest 拉取（身份就是安装标识），但不许固化；
///  2. 登录（凭据变更）后必须自动重新对账，且请求带上 Bearer；
///  3. 服务端身份回执与期望不一致 → 按失败退避重试，不合并任何消息；
///  4. 回执一致的全量响应 → 历史完整回填进对话流。
library;

import "dart:async";
import "dart:convert";
import "dart:io";

import "package:flutter_test/flutter_test.dart";

import "package:nextbot/core/config/api_config.dart";
import "package:nextbot/core/db/local_history_store.dart";
import "package:nextbot/core/models/chat_models.dart";
import "package:nextbot/core/services/access_auth_api.dart";
import "package:nextbot/mobile_ui/mobile_chat_controller.dart";

/// 空历史存储：不碰本机共享 Isar（共享库会残留旧消息，污染断言）。
/// 偏好项走内存 Map——游标等同步状态在测试里保持真实读写语义。
class _EmptyHistoryStore implements LocalHistoryStore {
  final Map<String, dynamic> preferences = <String, dynamic>{};

  @override
  Future<void> init() async {}

  @override
  Future<void> saveSession(ChatSession session) async {}

  @override
  Future<void> saveMessage(ChatMessage message) async {}

  @override
  Future<List<ChatSession>> listSessions() async => <ChatSession>[];

  @override
  Future<List<ChatMessage>> listMessages(String sessionId) async =>
      <ChatMessage>[];

  @override
  Future<int> migrateAssistantTimestampFrames() async => 0;

  @override
  Future<void> deleteMessage(String messageId) async {}

  @override
  Future<void> deleteMessagesForSession(String sessionId) async {}

  @override
  Future<void> clearAllMessages() async {}

  @override
  Future<dynamic> getPreference(String key) async => preferences[key];

  @override
  Future<void> savePreference(String key, dynamic value) async {
    preferences[key] = value;
  }

  @override
  Future<List<Map<String, dynamic>>> listPendingUserMessages() async =>
      <Map<String, dynamic>>[];

  @override
  Future<void> enqueuePendingUserMessage(Map<String, dynamic> payload) async {}

  @override
  Future<void> dequeuePendingUserMessage(String messageId) async {}

  @override
  Future<bool> getBiometricRegistrationStatus() async => false;

  @override
  Future<void> saveBiometricRegistrationStatus(bool isRegistered) async {}
}

class _HistoryRequestLog {
  final String? authorization;
  final String userIdClaim;
  final String? afterSeq;
  _HistoryRequestLog(this.authorization, this.userIdClaim, this.afterSeq);
}

/// 脚本化假服务端：按请求序号回放 /api/chat-data/history 响应，并记录
/// 每次请求的 Authorization 与 userId 自报值。
class _ScriptedHistoryServer {
  final HttpServer server;
  final List<_HistoryRequestLog> requests = <_HistoryRequestLog>[];
  final List<Map<String, dynamic>> script = <Map<String, dynamic>>[];

  _ScriptedHistoryServer._(this.server);

  static Future<_ScriptedHistoryServer> start() async {
    final HttpServer server = await HttpServer.bind("127.0.0.1", 0);
    final _ScriptedHistoryServer self = _ScriptedHistoryServer._(server);
    server.listen((HttpRequest req) async {
      if (req.uri.path == "/api/chat-data/history") {
        final _HistoryRequestLog log = _HistoryRequestLog(
          req.headers.value("authorization"),
          req.uri.queryParameters["userId"] ?? "",
          req.uri.queryParameters["afterSeq"],
        );
        self.requests.add(log);
        final int idx = self.requests.length - 1;
        final Map<String, dynamic> body = idx < self.script.length
            ? self.script[idx]
            : <String, dynamic>{"ok": true, "messages": <dynamic>[]};
        req.response.headers.contentType = ContentType.json;
        req.response.write(jsonEncode(body));
        await req.response.flush();
        await req.response.close();
        return;
      }
      await req.response.close();
    });
    return self;
  }

  String get base => "http://127.0.0.1:${server.port}";
}

/// 端口重写（HttpOverrides）：桌面端 `ApiConfig.httpBase` 被
/// `_isDesktopLocalBackend` 硬钉在 `http://127.0.0.1:3000`（凌驾于一切远程
/// 覆盖）。测试不与之对抗——请求仍按真实形态发往 3000，由这里在 socket 层
/// 改写到脚本化假服务端的实际端口，桌面行为保持零Mock。
class _PortRewriteOverrides extends HttpOverrides {
  _PortRewriteOverrides(this.realPort);

  final int realPort;

  @override
  HttpClient createHttpClient(SecurityContext? context) {
    final HttpClient client = super.createHttpClient(context);
    client.connectionFactory = (Uri uri, String? proxyHost, int? proxyPort) {
      final Uri rewritten =
          uri.port == 3000 ? uri.replace(port: realPort) : uri;
      return Socket.startConnect(rewritten.host, rewritten.port);
    };
    return client;
  }
}

HttpServer? _wsServer;
int? _historyRealPort;

void main() {
  // 注意：**不要** TestWidgetsFlutterBinding.ensureInitialized()。
  // 绑定会把测试 zone 内所有 HttpClient 劫持成 400 假响应，而本测试的
  // 根心正是「真实 HTTP socket + 脚本化服务端」的端到端链路。凭据加载
  // 走不到 path_provider 会被 AccessCredentialStore 自己捕获降级，恰好
  // 构成「冷启动凭据未就绪」的真实模拟。
  setUpAll(() async {
    _wsServer = await HttpServer.bind("127.0.0.1", 0);
    _wsServer!.listen((HttpRequest req) async {
      if (WebSocketTransformer.isUpgradeRequest(req)) {
        final WebSocket ws = await WebSocketTransformer.upgrade(req);
        ws.listen((_) {});
      } else {
        await req.response.close();
      }
    });
  });

  tearDownAll(() async {
    await _wsServer?.close(force: true);
  });

  tearDown(() async {
    // 单例状态复位：先摘监听（dispose 后回调已无副作用）再清凭据。
    await AccessCredentialStore.instance.clear();
    ApiConfig.applyRemoteOverrides(httpBase: null);
    HttpOverrides.global = null;
    _historyRealPort = null;
  });

  test("冷启动竞态：guest 空响应不固化，登录后自动对账回填", () async {
    final _ScriptedHistoryServer http =
        await _ScriptedHistoryServer.start();
    _historyRealPort = http.server.port;
    HttpOverrides.global = _PortRewriteOverrides(http.server.port);

    // 脚本（按请求序号回放）：
    //  R1 冷启动 guest 空响应（服务端把 guest 身份隔离成空历史）；
    //  R2 登录后第一拉：回执与他人身份不一致 → 必须按失败重试、不合并；
    //  R3 退避重试：回执一致的全量响应 → 回填。
    http.script.addAll(<Map<String, dynamic>>[
      <String, dynamic>{
        "ok": true,
        "actorId": "inst_testdevice",
        "sessionId": "inst_testdevice",
        "source": "wal",
        "messages": <dynamic>[],
        "nextAfterSeq": null,
        "latestSeq": 0,
        "hasMore": false,
        "hasMoreOlder": false,
        "oldestCursor": null,
        "resync": false,
      },
      <String, dynamic>{
        "ok": true,
        "actorId": "someone-else@test.local",
        "sessionId": "someone-else@test.local",
        "source": "wal",
        "messages": <Map<String, dynamic>>[
          <String, dynamic>{
            "role": "user",
            "text": "这是别人的对话，绝不能并进来",
            "ts": 1765412000000,
          },
        ],
        "nextAfterSeq": null,
        "latestSeq": 0,
        "hasMore": false,
        "hasMoreOlder": false,
        "oldestCursor": null,
        "resync": false,
      },
      <String, dynamic>{
        "ok": true,
        "actorId": "user@test.local",
        "sessionId": "user@test.local",
        "source": "wal",
        "messages": <Map<String, dynamic>>[
          <String, dynamic>{
            "role": "user",
            "text": "冷启动竞态回归：这条必须出现在对话流",
            "ts": 1765412100000,
            "clientMessageId": "cm-coldstart-1",
          },
          <String, dynamic>{
            "role": "assistant",
            "text": "大哥，历史回填链路是好的。",
            "ts": 1765412101000,
          },
        ],
        "nextAfterSeq": null,
        "latestSeq": 0,
        "hasMore": false,
        "hasMoreOlder": false,
        "oldestCursor": null,
        "resync": false,
      },
    ]);

    final MobileChatController controller = MobileChatController(
      wsBaseUrl: "ws://127.0.0.1:${_wsServer!.port}",
      historyStore: _EmptyHistoryStore(),
    );

    try {
      // 等冷启动首拉（凭据未就绪 → guest 空响应，脚本 R1）。
      final DateTime deadline = DateTime.now().add(const Duration(seconds: 8));
      while (http.requests.isEmpty && DateTime.now().isBefore(deadline)) {
        await Future<void>.delayed(const Duration(milliseconds: 100));
      }
      expect(http.requests, hasLength(1), reason: "冷启动应恰好发出一次历史拉取");
      expect(
        http.requests[0].authorization,
        isNull,
        reason: "凭据未就绪时首拉不得携带 Bearer（正是事故现场形态）",
      );

      // 等待 guest 空响应被消费（状态机收敛），随后模拟登录成功。
      await Future<void>.delayed(const Duration(milliseconds: 300));
      await AccessCredentialStore.instance.save(
        AccessDeviceBinding(
          token: "test-token-1",
          userId: "user@test.local",
          expiresAt: 0,
        ),
      );

      // 登录触发重新对账：R2（回执不一致 → 失败）→ 2s 退避 → R3（成功回填）。
      // 轮询等待合并完成，封顶 12s 覆盖 2s 退避窗口。
      bool merged = false;
      final DateTime deadline2 = DateTime.now().add(const Duration(seconds: 12));
      while (DateTime.now().isBefore(deadline2)) {
        final List<ChatMessage> bucket = controller.messages;
        merged = bucket.any((m) =>
            m.messageId == "cm-coldstart-1" ||
            m.text.contains("冷启动竞态回归"));
        if (merged) break;
        await Future<void>.delayed(const Duration(milliseconds: 250));
      }

      expect(http.requests.length, greaterThanOrEqualTo(3),
          reason: "登录后应先拉一次（R2 回执不一致），再退避重试（R3 成功）");
      // 登录后的所有拉取必须带 Bearer。
      for (int i = 1; i < http.requests.length; i++) {
        expect(http.requests[i].authorization, startsWith("Bearer "),
            reason: "第 ${i + 1} 次拉取（已登录）必须携带凭据");
      }
      expect(merged, isTrue, reason: "回执一致的全量响应必须回填进对话流");
      // R2 的「别人的对话」绝不能被合并。
      expect(
        controller.messages.any((m) => m.text.contains("别人的对话")),
        isFalse,
        reason: "身份回执不一致的响应内容不得进入对话流",
      );
    } finally {
      controller.dispose();
      await http.server.close(force: true);
    }
  });

  test("共享游标已被别的通道推过：本机空缓存仍先取首屏，历史不空", () async {
    // 事故形态（2026-12-14）：登录瞬间别的通道把共享游标推到最后序号，
    // 手机控制器随后启动时读到已推进的游标、只做增量——服务端没有更大序号，
    // 返回空，整场会话对话历史都是空的。
    // 2026-12-21 两向同步模型从结构上消灭了这个形态：**本地空缓存一定先取
    // 首屏**（不带 afterSeq 的最近一页），前进游标只用于追新，不再决定
    // 「要不要显示历史」。本用例锁死这条语义。
    final _ScriptedHistoryServer http =
        await _ScriptedHistoryServer.start();
    _historyRealPort = http.server.port;
    HttpOverrides.global = _PortRewriteOverrides(http.server.port);

    const int ts = 1765414000000;
    http.script.addAll(<Map<String, dynamic>>[
      // R1 首屏（本地空 ⇒ 不带 afterSeq）：最近一页必须回真实历史
      <String, dynamic>{
        "ok": true,
        "actorId": "user@test.local",
        "sessionId": "user@test.local",
        "source": "wal",
        "messages": <Map<String, dynamic>>[
          <String, dynamic>{
            "role": "user",
            "text": "游标自愈回归：这条必须出现",
            "ts": ts,
            "clientMessageId": "cm-cursor-heal-1",
          },
          <String, dynamic>{
            "role": "assistant",
            "text": "大哥，首屏把历史找回来了。",
            "ts": ts + 1000,
            "messageId": "assistant-cm-cursor-heal-1",
          },
        ],
        "nextAfterSeq": 12,
        "latestSeq": 12,
        "hasMore": false,
        "hasMoreOlder": false,
        "oldestCursor": null,
        "resync": false,
      },
      // R2 随后按首屏给到的序号做前进增量：没有更新 → 空
      <String, dynamic>{
        "ok": true,
        "actorId": "user@test.local",
        "sessionId": "user@test.local",
        "source": "wal",
        "messages": <dynamic>[],
        "nextAfterSeq": 12,
        "latestSeq": 12,
        "hasMore": false,
        "resync": false,
      },
    ]);

    // 模拟「登录已完成」：凭据先就绪（load 已跑过再 save），
    // 共享游标被别的通道推进到 12（fresh install 本地没有任何消息）。
    await AccessCredentialStore.instance.ensureLoaded();
    await AccessCredentialStore.instance.save(
      AccessDeviceBinding(
        token: "test-token-cursor",
        userId: "user@test.local",
        expiresAt: 0,
      ),
    );
    ApiConfig.runtimeUserId = "user@test.local";
    final _EmptyHistoryStore store = _EmptyHistoryStore();
    await store.savePreference("chat_wal_after_seq:user@test.local", 12);

    final MobileChatController controller = MobileChatController(
      wsBaseUrl: "ws://127.0.0.1:${_wsServer!.port}",
      historyStore: store,
    );

    try {
      bool shown = false;
      final DateTime deadline = DateTime.now().add(const Duration(seconds: 12));
      while (DateTime.now().isBefore(deadline)) {
        shown = controller.messages.any(
            (ChatMessage m) => m.text.contains("游标自愈回归"));
        if (shown) break;
        await Future<void>.delayed(const Duration(milliseconds: 250));
      }
      expect(shown, isTrue, reason: "本地空缓存必须先取首屏，历史不能被共享游标吞掉");
      expect(http.requests.first.afterSeq, isNull,
          reason: "本地空时第一次请求必须是首屏（不带 afterSeq），不是增量");
      expect(store.preferences["chat_wal_after_seq:user@test.local"], 12,
          reason: "首屏给到的序号只作为前进起点，游标保持最新值");
      expect(controller.messages.any((ChatMessage m) => m.role == "assistant"),
          isTrue);
    } finally {
      controller.dispose();
      ApiConfig.runtimeUserId = null;
      await http.server.close(force: true);
    }
  });

  test("回复后到 + 半截回复：重开回填不吞回复，定稿到达后升级为全文", () async {
    final _ScriptedHistoryServer http =
        await _ScriptedHistoryServer.start();
    _historyRealPort = http.server.port;
    HttpOverrides.global = _PortRewriteOverrides(http.server.port);

    const int ts = 1765413000000;
    final Map<String, dynamic> userItem = <String, dynamic>{
      "role": "user",
      "text": "明天早上叫我",
      "ts": ts,
      "clientMessageId": "cm-swallow-1",
    };
    http.script.addAll(<Map<String, dynamic>>[
      // R1 冷启动 guest 空响应（回执与客户端 guest 身份一致，不进重试）
      <String, dynamic>{
        "ok": true,
        "actorId": "guest_local",
        "sessionId": "guest_local",
        "source": "wal",
        "messages": <dynamic>[],
        "nextAfterSeq": null,
        "latestSeq": 0,
        "hasMore": false,
        "hasMoreOlder": false,
        "oldestCursor": null,
        "resync": false,
      },
      // R2 登录后：入口行先到，回了一半（流式中途被杀的真实形态）
      <String, dynamic>{
        "ok": true,
        "actorId": "user@test.local",
        "sessionId": "user@test.local",
        "source": "wal",
        "messages": <Map<String, dynamic>>[
          userItem,
          <String, dynamic>{
            "role": "assistant",
            "text": "好的，我先帮你查一下。",
            "ts": ts + 1000,
            // 稳定 id 与直播流同口径（assistant-<用户消息 id>）：第二次合并
            // 按 id 命中并原地升级，不依赖文本包含关系。
            "messageId": "assistant-cm-swallow-1",
          },
        ],
        "nextAfterSeq": 5,
        "latestSeq": 5,
        "hasMore": false,
        "hasMoreOlder": false,
        "oldestCursor": null,
        "resync": false,
      },
      // R3 再次对账：定稿全文，本地必须升级而不是再叠一条
      <String, dynamic>{
        "ok": true,
        "actorId": "user@test.local",
        "sessionId": "user@test.local",
        "source": "wal",
        "messages": <Map<String, dynamic>>[
          userItem,
          <String, dynamic>{
            "role": "assistant",
            "text": "好的，我先帮你查一下。明天早上八点叫你。",
            "ts": ts + 1000,
            "messageId": "assistant-cm-swallow-1",
          },
        ],
        "nextAfterSeq": 9,
        "latestSeq": 9,
        "hasMore": false,
        "resync": false,
      },
    ]);

    final MobileChatController controller = MobileChatController(
      wsBaseUrl: "ws://127.0.0.1:${_wsServer!.port}",
      historyStore: _EmptyHistoryStore(),
    );

    Future<bool> waitFor(bool Function() cond, Duration timeout) async {
      final DateTime deadline = DateTime.now().add(timeout);
      while (DateTime.now().isBefore(deadline)) {
        if (cond()) return true;
        await Future<void>.delayed(const Duration(milliseconds: 100));
      }
      return cond();
    }

    try {
      // 冷启动首拉（guest 空响应）消费后登录 → R2
      final bool firstPull = await waitFor(
          () => http.requests.isNotEmpty, const Duration(seconds: 8));
      expect(firstPull, isTrue, reason: "冷启动应发出历史拉取");
      await Future<void>.delayed(const Duration(milliseconds: 300));
      await AccessCredentialStore.instance.save(
        AccessDeviceBinding(
          token: "test-token-1",
          userId: "user@test.local",
          expiresAt: 0,
        ),
      );
      final bool partialMerged = await waitFor(
        () => controller.messages.any(
            (ChatMessage m) => m.text.contains("我先帮你查一下")),
        const Duration(seconds: 10),
      );
      expect(partialMerged, isTrue, reason: "入口行与回复都应回填进对话流");

      // 再次对账（模拟重开/回前台拉到定稿）
      await AccessCredentialStore.instance.save(
        AccessDeviceBinding(
          token: "test-token-2",
          userId: "user@test.local",
          expiresAt: 0,
        ),
      );
      final bool fullArrived = await waitFor(
        () => controller.messages.any(
            (ChatMessage m) => m.text.contains("明天早上八点叫你")),
        const Duration(seconds: 10),
      );
      expect(fullArrived, isTrue, reason: "补全的回复必须能回填进来");

      final List<ChatMessage> assistants = controller.messages
          .where((ChatMessage m) => m.role == "assistant")
          .toList();
      expect(assistants, hasLength(1),
          reason: "半截回复应原地升级为定稿，不能再叠一条");
      expect(assistants.single.text,
          "好的，我先帮你查一下。明天早上八点叫你。");
      expect(
        controller.messages
            .where((ChatMessage m) => m.role == "user")
            .length,
        1,
        reason: "用户轮锚不重复",
      );
    } finally {
      controller.dispose();
      await http.server.close(force: true);
    }
  });

  test("旧服务端（响应无 hasMoreOlder）：首屏兜底把历史补齐，不只剩最近一页", () async {
    // 灰度期形态（2026-12-21）：服务端还没上分页能力，只回最近一页、且响应里
    // 没有 hasMoreOlder。若客户端按新协议理解，换设备/清数据后就「只剩 30 条」。
    // 契约：识别到旧服务端 → 用一次「从头窗口」把历史补齐，并收敛为
    // hasMoreOlder=false（上滑不再发请求）。
    final _ScriptedHistoryServer http = await _ScriptedHistoryServer.start();
    _historyRealPort = http.server.port;
    HttpOverrides.global = _PortRewriteOverrides(http.server.port);

    const int ts = 1765415000000;
    Map<String, dynamic> userRow(String text, int t, String id) =>
        <String, dynamic>{
          "role": "user",
          "text": text,
          "ts": t,
          "clientMessageId": id,
        };
    Map<String, dynamic> replyRow(String text, int t, String baseId) =>
        <String, dynamic>{
          "role": "assistant",
          "text": text,
          "ts": t,
          "messageId": "assistant-$baseId",
        };
    http.script.addAll(<Map<String, dynamic>>[
      // R1 首屏（旧服务端形态：无 hasMoreOlder / oldestCursor）
      <String, dynamic>{
        "ok": true,
        "actorId": "user@test.local",
        "sessionId": "user@test.local",
        "source": "wal",
        "messages": <Map<String, dynamic>>[
          userRow("最近一页的问题", ts + 8000, "cm-legacy-new"),
          replyRow("最近一页的回答", ts + 8100, "cm-legacy-new"),
        ],
        "nextAfterSeq": 100,
        "latestSeq": 100,
        "hasMore": false,
        "resync": false,
      },
      // R2 兜底从头窗口：更早的一段
      <String, dynamic>{
        "ok": true,
        "actorId": "user@test.local",
        "sessionId": "user@test.local",
        "source": "wal",
        "messages": <Map<String, dynamic>>[
          userRow("更早的问题", ts + 4000, "cm-legacy-mid"),
          replyRow("更早的回答", ts + 4100, "cm-legacy-mid"),
        ],
        "nextAfterSeq": 50,
        "latestSeq": 100,
        "hasMore": true,
        "resync": false,
      },
      // R3 兜底继续追平：最早的存量
      <String, dynamic>{
        "ok": true,
        "actorId": "user@test.local",
        "sessionId": "user@test.local",
        "source": "wal",
        "messages": <Map<String, dynamic>>[
          userRow("最早的问题", ts, "cm-legacy-old"),
          replyRow("最早的回答", ts + 100, "cm-legacy-old"),
        ],
        "nextAfterSeq": 100,
        "latestSeq": 100,
        "hasMore": false,
        "resync": false,
      },
    ]);

    await AccessCredentialStore.instance.ensureLoaded();
    await AccessCredentialStore.instance.save(
      AccessDeviceBinding(
        token: "test-token-legacy",
        userId: "user@test.local",
        expiresAt: 0,
      ),
    );
    ApiConfig.runtimeUserId = "user@test.local";
    final _EmptyHistoryStore store = _EmptyHistoryStore();
    final MobileChatController controller = MobileChatController(
      wsBaseUrl: "ws://127.0.0.1:${_wsServer!.port}",
      historyStore: store,
    );

    try {
      bool allShown = false;
      final DateTime deadline = DateTime.now().add(const Duration(seconds: 12));
      while (DateTime.now().isBefore(deadline)) {
        final Set<String> texts =
            controller.messages.map((ChatMessage m) => m.text).toSet();
        allShown = texts.contains("最近一页的问题") &&
            texts.contains("更早的问题") &&
            texts.contains("最早的问题");
        if (allShown) break;
        await Future<void>.delayed(const Duration(milliseconds: 200));
      }
      expect(allShown, isTrue,
          reason: "旧服务端下首屏必须把窗口之前的历史一并补齐");
      expect(http.requests.length, greaterThanOrEqualTo(3),
          reason: "识别到旧服务端后应发出从头窗口的兜底追平请求");
      expect(http.requests[1].afterSeq, "0",
          reason: "兜底必须从序号 0 起窗口拉，而不是继续用尾部游标");
      expect(controller.hasMoreOlderHistory, isFalse,
          reason: "旧服务端不宣称可翻更早，避免上滑无限重试同一页");

      // 上滑触发：旧服务端应直接收敛为 0 请求。
      final int before = http.requests.length;
      final int merged = await controller.loadOlderHistory();
      expect(merged, 0);
      expect(http.requests.length, before,
          reason: "hasMoreOlder 收敛后上滑不得再发请求");
    } finally {
      controller.dispose();
      ApiConfig.runtimeUserId = null;
      await http.server.close(force: true);
    }
  });
}
