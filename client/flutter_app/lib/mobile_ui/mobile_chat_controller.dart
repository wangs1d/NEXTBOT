import "dart:async";
import "dart:convert";
import "dart:io" show Platform;

import "package:flutter/foundation.dart";
import "package:flutter/scheduler.dart";
import "package:flutter/services.dart" show Clipboard, ClipboardData;
import "package:http/http.dart" as http;
import "../core/services/nb_http.dart";
import "package:url_launcher/url_launcher.dart";

import "../app/ambient_feeds_controller.dart";
import "../app/phone_call_controller.dart";
import "../core/config/api_config.dart";
import "../core/services/phone_dial_invoker.dart";
import "../core/db/isar_local_history_store.dart";
import "../core/db/local_history_store.dart";
import "../core/models/chat_models.dart";
import "../core/services/access_auth_api.dart";
import "../core/services/analytics.dart";
import "../core/services/agent_name_store.dart";
import "../core/services/attention_api.dart";
import "../core/services/client_clock_service.dart";
import "../core/services/chat_turn_telemetry.dart";
import "../core/services/client_telemetry.dart";
import "../core/services/client_geofence_service.dart";
import "../core/services/client_location_service.dart";
import "../core/services/local_notification_service.dart";
import "../core/services/local_notification_actions.dart";
import "../core/services/ongoing_status_service.dart";
import "../core/services/tts_player.dart";
import "../core/services/voice_playback_queue.dart";
import "../core/services/travel_plan_session_store.dart";
import "../core/services/ws_chat_service.dart";
import "../core/services/ws_event_router.dart";
import "../core/utils/agent_activity_label.dart";
import "../core/utils/agent_result_parser.dart";
import "../core/utils/assistant_text_sanitizer.dart";
import "../core/utils/chat_local_history_heal.dart";
import "../core/utils/server_history_parser.dart";
import "../core/utils/server_history_sync.dart";
import "../core/vision/vision_wire_frame.dart";
import "../features/chat/history_media_warmer.dart";
import "../features/chat/render_envelope_dispatcher.dart"
    show extractEnvelopeBlocks;
import "../features/chat/travel_plan_launcher.dart";
import "../features/chat/travel_plan_archive.dart";

// ===== 消息 ID 统一（2026-12-20，与桌面端 main.dart / 服务端同口径）=====
// 每条助手消息只有一个持久化 id：
//   - 本轮第 1 条 → `assistant-<用户消息id>`（规范基础 id）
//   - 本轮第 N 条 → `assistant-<用户消息id>-b<N>`（N≥2，旧 -b1 别名不再生成）
final RegExp _bubbleIdPattern = RegExp(r"^assistant-(.+?)(?:-b(\d+))?$");

/// 是否为（规范）助手消息 id。
bool _isBubbleId(String messageId) {
  if (messageId == "assistant-streaming" || messageId == "assistant-final") {
    return false;
  }
  final RegExpMatch? m = _bubbleIdPattern.firstMatch(messageId);
  if (m == null) return false;
  final String trace = m.group(1) ?? "";
  return trace.isNotEmpty && !trace.startsWith("interim-");
}

/// 从助手消息 id 提取轮次 traceId；非助手 id 返回 null。
String? _bubbleTraceOf(String messageId) =>
    _isBubbleId(messageId) ? _bubbleIdPattern.firstMatch(messageId)?.group(1) : null;

/// 分泡揭示队列条目（2026-11-10）：泡完成才整泡落屏的排队单元。
class _PendingBubbleReveal {
  _PendingBubbleReveal({
    required this.bubbleId,
    required this.traceId,
    required this.sessionId,
  });

  final String bubbleId;
  final String traceId;
  final String sessionId;
}

/// 一个线程（主会话 / 某条旁聊）一轮对话的运行态（2026-11-12 P1 多会话并发）。
///
/// 此前这些状态是控制器全局单份：旁聊生成中锁死会话切换（canSwitchSession），
/// 用户必须等回复收口才能回主会话。改为按线程键各一份后，多线程可同时各跑
/// 各的 turn，流式事件按 threadId 落回各自的线程桶，切换不再被锁。
class _ThreadTurnState {
  /// Agent 是否正在该线程思考 / 生成中。
  bool processing = false;

  /// 该线程当前流式助手消息 id（占位泡锚点）。
  String? streamingMessageId;

  /// 当前正在调用的工具名（`tool.call` 置位、`tool.result`/收尾清空）。
  String? currentToolName;

  /// 服务端 `chat.agent_status` 的口语化进度。
  String? agentStatusLine;

  /// 长工具心跳推进的百分比（0-100，服务端封顶 90）。
  int? agentStatusPercent;

  /// 本轮已进入「拆解计划」阶段（v2 `chat.intent_detected` 且带 plan）。
  bool planPhase = false;

  /// 本轮已派出子 Agent（v2 且带 subAgents / agent_status delegate_start）。
  bool delegatePhase = false;

  /// 本轮首个正文 chunk 是否已到（决定「快说完了」文案）。
  bool sawChunk = false;

  /// 当前正在缓冲的分泡 id（null = 没有正在收 chunk 的泡）。
  String? activeBubbleId;

  /// 当前正在缓冲的泡所属 trace。
  String? activeBubbleTrace;

  /// 投递无响应看门狗（每线程一份：旁聊与主会话可各自在途）。
  Timer? deliveryStallTimer;
  bool deliveryStallNotified = false;

  /// 清空「正在干什么」的全部状态（不动 [deliveryStallTimer]，由调用方管理）。
  void resetActivity() {
    currentToolName = null;
    agentStatusLine = null;
    agentStatusPercent = null;
    planPhase = false;
    delegatePhase = false;
    sawChunk = false;
    processing = false;
  }
}

/// 服务端历史同步状态（2026-12-13 根修，对齐主流 IM 的同步生命周期）。
enum _ServerHistorySyncPhase { idle, syncing, done, failed }

class _ServerHistorySync {
  _ServerHistorySyncPhase phase = _ServerHistorySyncPhase.idle;
  int retries = 0;
}

/// 手机端对话控制器：复用 [WsChatService] 连接与桌面端同一后端，数据/会话自动同步。
///
/// 协议(与桌面端一致)：
/// - 连接成功 → `session.init`(携带 userId/sessionId,后端按 userId 绑定 actor,两端同步)
/// - 发送 → `chat.user_message`(messageId/text/timestamp/userId/agentAccessMode)
/// - 接收 → `chat.turn_started/interim`(思考态)、`chat.assistant_chunk`(流式正文)、
///   `chat.media_ready`(边说边出图临时照片)、`chat.assistant_done`(收尾最终文本,
///   含结构化 mediaCards/renderBlocks 字段,与桌面端一致)
class MobileChatController extends ChangeNotifier {
  /// 是否跑在 flutter_test 里（框架注入 FLUTTER_TEST=true）。
  /// 测试必须自建连接：共享连接会连真实地址，把网络异步异常灌进全局流，
  /// 让本该纯内存的单测成片失败。
  static bool get _isFlutterTest =>
      !kIsWeb && Platform.environment["FLUTTER_TEST"] == "true";

  /// 外部入口（资料库空态示例指令 / 全屏看图「改图」）往对话输入区预填：
  /// 主壳只写这两个 notifier，[MobileChatPage] 监听后搬进输入框与待发图片
  /// 列表并立即清空（一次性信号）。不直接调 send()，发出与否仍由用户点发送。
  final ValueNotifier<String> composerPrefill = ValueNotifier<String>("");
  final ValueNotifier<List<VisionWireFrame>> composerAttachments =
      ValueNotifier<List<VisionWireFrame>>(const <VisionWireFrame>[]);

  /// 预填输入框文字（空串 = 忽略）。
  void prefillComposer(String text) {
    if (text.isEmpty) return;
    composerPrefill.value = text;
  }

  /// 往输入区附带一张待发图（走与相册选图同一条 VisionWireFrame 通道）。
  void attachToComposer(VisionWireFrame frame) {
    composerAttachments.value = <VisionWireFrame>[
      ...composerAttachments.value,
      frame,
    ];
  }

  MobileChatController({
    String? wsBaseUrl,
    LocalHistoryStore? historyStore,
    bool awaitServerHistoryOnEmpty = true,
  })  : _ownsConnection = wsBaseUrl != null || _isFlutterTest,
        _awaitServerHistoryOnEmpty = awaitServerHistoryOnEmpty {
    // 生产形态复用进程内唯一连接（WsChatService.shared）：服务端只登记一条
    // 连接，心跳/重连/在途重投只有一份。只有测试注入 wsBaseUrl / 跑在
    // flutter_test 里时才自建独立连接——否则单测会连生产地址、把异步异常
    // 灌进全局流。
    _service = _ownsConnection
        ? WsChatService(url: wsBaseUrl ?? ApiConfig.wsUrl)
        : WsChatService.shared;
    // 事件走路由器 chat 通道（ws_event_router.dart 归属表）：只收 chatOnly /
    // both，本控制器是这批业务事件的唯一 owner。测试自建连接时直连自己的事件流。
    _subscription = _ownsConnection
        ? _service.events.listen(_onWsEvent)
        : WsEventRouter.instance.chatEvents.listen(_onWsEvent);
    // 连接态镜像（2026-11-25「一直正在连接服务器」根修）：连接态必须当
    // **状态**读，不能只信路由器那一次 `ws_connected` 事件——手机端首帧就
    // 建本控制器并 `_service.connect()`，而根组件 `_bootstrap()` 要跑完十几个
    // await 才 bindPlatform/attach 路由器，窗口期内发出的 `ws_connected` 在
    // chat 通道直接丢失（平台标志还是桌面，甚至路由器还没接上连接层）。
    // 直连连接层原始流只镜像状态，业务副作用仍由 [_onWsEvent] 走一次。
    if (!_ownsConnection) {
      _connStateSub = _service.events.listen(_mirrorConnectionState);
    }
    // 【订阅后同步连接状态】（2026-11-10「连接一直断开」误报根修）
    // shared 连接在 app 启动早期就建立（main.dart _bootstrap），`ws_connected`
    // 是一次性事件——发出时 chat 通道往往还没有监听者，被路由器的
    // no-listener 保护丢弃；错过这一次，本控制器 isConnected 永久 false，
    // 聊天页显示「已断开」而实际连接健康（服务端视角零重连）。与桌面端
    // main.dart `if (_ws.isConnected) _onWsConnected()` 同款补丁：订阅后
    // 立即查询一次，已连则本地重放 ws_connected（补定位/时钟/围栏装配）。
    if (!_ownsConnection && _service.isConnected) {
      _onWsEvent(<String, dynamic>{
        "type": "ws_connected",
        "payload": <String, dynamic>{
          "connectedAt": DateTime.now().toIso8601String(),
          "replayed": true,
        },
      });
    }
    _service.connect();
    _store = historyStore ?? IsarLocalHistoryStore(userPin: ApiConfig.localPin);
    // 未读语音连播：注入同一份本地 history store，已读状态跟随 PIN 加密落盘。
    unawaited(VoicePlaybackQueue.instance.attach(_store));
    // 凭据变更订阅（2026-12-13 根修）：登录/换号/登出后按新身份重新对账。
    // 测试（_ownsConnection）同样生效——凭据存取是纯本地文件，不连网络。
    _credentialsChangedRemover =
        AccessCredentialStore.instance.addChangeListener(_onCredentialsChanged);
    unawaited(_bootstrapHistory());
  }

  /// 是否自持连接：仅测试注入 `wsBaseUrl` 时为 true。共享连接归进程所有，
  /// 控制器销毁时只解订阅，绝不 close（否则根状态的闹钟/提醒链路一起断）。
  final bool _ownsConnection;
  late final WsChatService _service;
  StreamSubscription? _subscription;

  /// 凭据变更监听的解除函数（dispose 时摘除，避免悬挂回调）。
  void Function()? _credentialsChangedRemover;

  /// 共享连接上的连接态镜像订阅（见 [_mirrorConnectionState]）。
  StreamSubscription<Map<String, dynamic>>? _connStateSub;

  /// 本地历史存储（聊天气泡落盘，重启后恢复；测试可注入内存实现）。
  late final LocalHistoryStore _store;

  /// 服务端历史同步状态机（2026-12-13「主会话历史被固化成空」根修）。
  ///
  /// 此前是「每个线程只拉一次」的一次性闸门（Set）：冷启动若凭据未就绪，
  /// 请求会以 guest 身份被服务端裁决 → 返回 200 + 空 messages（不是错误），
  /// 闸门视为成功 → 空历史固化、永不重试。改为可重试状态机：
  /// idle → syncing → done / failed；failed（非 200、身份回执不一致、
  /// 「空成功但本地也为空」）一律允许重试，配合退避与凭据就绪门。
  final Map<String, _ServerHistorySync> _serverHistorySync =
      <String, _ServerHistorySync>{};

  /// 每个线程正在进行的服务端历史拉取（2026-12-16 预加载收口）。
  ///
  /// 预加载在后台先发起拉取、用户此时点进该旁聊：进入路径必须复用同一份
  /// 在途 Future 并等它收口。此前 `phase == syncing` 直接 return 0，进入
  /// 立刻结束、首帧空白，历史等后台请求回来才「跳」出来——正是「预加载了
  /// 但第一次点进去还要等」的根因。
  final Map<String, Future<int>> _serverHistoryInflight =
      <String, Future<int>>{};

  /// 上滑加载更早（2026-12-21 两向同步模型）：每线程一份键值游标 + 是否还有更早。
  ///
  /// 首屏只取最近 [historyFirstPageLimit] 条（本地有缓存则直接以缓存为准，
  /// 只补前进增量），更早的历史由用户上滑逐页翻（[loadOlderHistory]）——
  /// 这是主流 IM 的做法，也避免了「登录即把整段历史拉回」的流量与内存尖峰。
  final Map<String, HistoryOlderCursor?> _olderCursor =
      <String, HistoryOlderCursor?>{};
  final Map<String, bool> _hasMoreOlder = <String, bool>{};
  final Map<String, bool> _olderLoading = <String, bool>{};

  /// 界面是否正在加载更早的消息（弹顶部加载指示）。
  bool get isLoadingOlderHistory => _olderLoading[_activeSessionKey] == true;

  /// 服务端是否还有更早的历史（false = 已经翻到头，上滑不再请求）。
  bool get hasMoreOlderHistory => _hasMoreOlder[_activeSessionKey] == true;

  _ServerHistorySync _syncStateFor(String key) =>
      _serverHistorySync.putIfAbsent(key, _ServerHistorySync.new);

  /// 主会话 WAL 序号游标在本地 store 的键（按 actor 隔离）。
  ///
  /// 2026-12-13 起游标是服务端落库时分配的序号（见 server_history_sync.dart），
  /// 不再是内容时间戳，也不再需要重叠窗口。独立线程（旁聊/笔记）各用一份。
  String _walSeqCursorPrefKeyFor(String key) =>
      historySeqCursorPrefKey(ApiConfig.effectiveActorId, key);

  /// 更早一页的键值游标在本地 store 的键（按 actor + 线程隔离）。
  String _olderCursorPrefKeyFor(String key) =>
      historyOldestCursorPrefKey(ApiConfig.effectiveActorId, key);

  /// 本机已应用过的「清空历史」时间点（按 actor 隔离）。
  String get _walClearedAtPrefKey =>
      historyClearedAtPrefKey(ApiConfig.effectiveActorId);

  /// 本地历史是否已加载完（2026-11-24「每次进 App 同一张卡重复弹」根修）。
  ///
  /// WS 在构造函数里就 connect，补投事件常常**先于**本地历史加载到达；此前
  /// 直接按「内存里没有这条」判定，于是每次冷启动都把同一批补投消息再落一遍、
  /// 按钮再多挂一次（旧按钮还带着旧文案）。先压住 replay，等历史合完再按
  /// messageId 判重，才谈得上「补投只补缺」。
  bool _historyReady = false;
  final List<Map<String, dynamic>> _pendingReplays = <Map<String, dynamic>>[];

  /// 启动首屏闸门（2026-12-16 对齐主流：只等首屏元素；2026-12-18 补齐空缓存）：
  ///   · 本地历史非空：恢复完即完成，服务端增量后台合并补插（缓存优先秒开）；
  ///   · 本地历史为空（重装后重新登录 / 新账号首登）：等首次服务端历史回填
  ///     落地（上限 [_bootServerHistoryWaitMax]）再完成——否则黑层撤掉时主界面
  ///     是空的，历史过一会儿才整段「跳」出来。
  /// 根组件启动纯黑过渡等它放行，进主壳时首屏历史已可渲染。
  final Completer<void> _bootPreloadGate = Completer<void>();
  Future<void> get bootPreloadReady => _bootPreloadGate.future;

  /// 本地无缓存时，首屏闸门是否等首次服务端历史回填（默认等）。
  /// 全新注册账号（服务端本来就没有历史）传 false：不必空等一轮「空历史」
  /// 判失败重试的窗口，直接进主壳显示空态。
  final bool _awaitServerHistoryOnEmpty;

  /// 本地无缓存时，首屏闸门等首次服务端回填的上限。超时放行，回填继续进行，
  /// 到达后正常合并上屏（不因超时丢数据）。
  static const Duration _bootServerHistoryWaitMax = Duration(seconds: 4);

  /// 透传的 card.update 可能比原消息先到（冷启动取件早于历史合并），先排队。
  final List<Map<String, dynamic>> _pendingPushedCardUpdates =
      <Map<String, dynamic>>[];

  /// 是否已连上过一次（区分首连与重连：重连要做漏消息对账，见 ws_connected）。
  bool _everConnected = false;

  /// 路由通道是否处理过至少一条 `ws_connected`（重连对账判据）。
  ///
  /// 不能直接用 [_everConnected]：镜像侧可能先把状态补上（事件被路由丢掉
  /// 的场景），那会把本次首连误判成重连、启动时白拉一次历史。
  bool _routerSawWsConnected = false;

  /// 对话历史(含正在流式生成的助手消息)。
  ///
  /// 2026-11-07 旁聊：每个线程（主会话 / 各个旁聊）各自一份消息列表，
  /// [messages] 永远指向当前激活线程，切换会话只切指针、不搬消息。
  final Map<String, List<ChatMessage>> _sessionMessages =
      <String, List<ChatMessage>>{};

  /// 主会话本地线程键（服务端主线程 = 裸 actorId）。
  String get _mainSessionKey => ApiConfig.effectiveActorId;

  /// 主会话线程的消息桶（主动消息落流的唯一去处）。
  List<ChatMessage> get _mainThreadMessages =>
      _sessionMessages.putIfAbsent(_mainSessionKey, () => <ChatMessage>[]);

  List<ChatMessage> get messages => _sessionMessages.putIfAbsent(
        _activeSessionKey,
        () => <ChatMessage>[],
      );

  /// 手机端聊天内联规划流（null = 未在规划）。
  ///
  /// 2026-11-14：手机端不再跳转 TravelPlanArchivePage，命中规划意图后
  /// 在聊天流末尾内联渲染 plan-session 问答流（与桌面共用状态机）。
  TravelPlanFlowController? _planFlow;
  TravelPlanFlowController? get planFlow => _planFlow;
  bool get isPlanFlowActive => _planFlow != null && !_planFlow!.completed;
  /// 当前内联规划流绑定的线程键（主会话或旁聊）。线程切换时据此释放/恢复，
  /// 避免主线程的规划卡串进旁聊（2026-12-11：旁聊里点旅游技能也必须出卡）。
  String? _planFlowLaneKey;
  int _planFlowRevision = 0;
  bool _restoringPlanFlow = false;

  /// 内联规划流每次状态变化自增：聊天页据此保持贴底。
  int get planFlowRevision => _planFlowRevision;

  /// 发起内联规划流：seed 原话由 controller 发起 plan-session。
  void _startPlanFlow(String seed) {
    _planFlow?.removeListener(_onPlanFlowChanged);
    _planFlow?.dispose();
    late final TravelPlanFlowController flow;
    flow = TravelPlanFlowController(
      onActiveChanged: (String? id) {
        if (!identical(_planFlow, flow)) return;
        _rememberPlanSession(id);
      },
    );
    flow.addListener(_onPlanFlowChanged);
    _planFlow = flow;
    _planFlowLaneKey = _activeSessionKey;
    unawaited(flow.start(seed));
    notifyListeners();
  }

  /// 规划会话 id ↔ 当前线程绑定：重启/切回该线程时据此自动恢复内联规划流。
  void _rememberPlanSession(String? sessionId) {
    _rememberPlanSessionFor(_activeSessionKey, sessionId);
  }

  void _rememberPlanSessionFor(String laneKey, String? sessionId) {
    if (sessionId == null || sessionId.isEmpty) {
      unawaited(TravelPlanSessionStore.instance.clear(laneKey));
    } else {
      unawaited(TravelPlanSessionStore.instance.save(laneKey, sessionId));
    }
  }

  /// 启动/重连时自动恢复上次未结束（或已出方案）的规划流。
  ///
  /// plan-session 本身由服务端落盘，客户端只补「哪条线程绑了哪个会话」。
  /// 网络类失败保留绑定，等下次重连再试；会话不存在/过期才清绑定。
  Future<void> _restorePlanFlowSession() async {
    if (_disposed || _planFlow != null || _restoringPlanFlow) return;
    _restoringPlanFlow = true;
    final String laneKey = _activeSessionKey;
    try {
      final String? sessionId =
          await TravelPlanSessionStore.instance.load(laneKey);
      if (sessionId == null || _disposed || _planFlow != null) return;
      if (_activeSessionKey != laneKey) return;
      late final TravelPlanFlowController flow;
      flow = TravelPlanFlowController(
        onActiveChanged: (String? id) {
          if (!identical(_planFlow, flow)) return;
          _rememberPlanSessionFor(laneKey, id);
        },
      );
      flow.addListener(_onPlanFlowChanged);
      _planFlow = flow;
      _planFlowLaneKey = laneKey;
      notifyListeners();
      try {
        await flow.resume(sessionId);
      } catch (e) {
        if (!identical(_planFlow, flow)) return;
        flow.removeListener(_onPlanFlowChanged);
        flow.dispose();
        _planFlow = null;
        _planFlowLaneKey = null;
        notifyListeners();
        final String message = "$e";
        final bool expired = message.contains("会话不存在") ||
            message.contains("已过期") ||
            message.contains("HTTP 404");
        if (expired) {
          await TravelPlanSessionStore.instance.clear(laneKey);
        }
      }
    } finally {
      _restoringPlanFlow = false;
    }
  }

  void _onPlanFlowChanged() {
    _planFlowRevision++;
    notifyListeners();
  }

  /// 关闭内联规划流（「结束规划」/ 会话销毁）：聊天恢复普通发送。
  ///
  /// 用户主动结束 = 不再自动恢复；plan-session 数据仍在服务端规划档案里，
  /// 可从规划页继续。
  void closePlanFlow() {
    final TravelPlanFlowController? flow = _planFlow;
    if (flow == null) return;
    flow.removeListener(_onPlanFlowChanged);
    flow.dispose();
    _planFlow = null;
    _rememberPlanSessionFor(_planFlowLaneKey ?? _activeSessionKey, null);
    _planFlowLaneKey = null;
    notifyListeners();
  }

  /// 规划会话中的用户话术：进聊天气泡（本地留存），不进 WS。
  ChatMessage _appendPlanUserMessage(String text) {
    final stamp = _timelineStamp(_activeSessionKey);
    final ChatMessage m = ChatMessage(
      messageId: "msg-${DateTime.now().microsecondsSinceEpoch}",
      sessionId: _activeSessionKey,
      role: "user",
      text: text,
      timestamp: stamp.timestamp,
      order: stamp.order,
    );
    messages.add(m);
    _settleNameCards();
    notifyListeners();
    return m;
  }

  /// 当前激活会话的本地线程键（主会话 = actorId；旁聊 = `side:<actor>:<id>`）。
  String _activeSessionKey = ApiConfig.effectiveActorId;

  /// 当前激活会话发给服务端的 sessionId（主会话用连接级 sessionId）。
  String _activeServerSessionId = ApiConfig.effectiveActorId;

  /// 当前旁聊 id（null = 主会话）。
  String? _activeSideSessionId;

  /// 当前旁聊标题（顶栏展示）。
  String? _activeSideTitle;

  /// 当前是否处于旁聊（独立上下文）。
  bool get isSideChatActive => _activeSideSessionId != null;

  /// 当前旁聊线程键（null = 主会话）。
  String? get activeSideSessionId => _activeSideSessionId;

  /// 当前旁聊标题（null = 主会话）。
  String? get activeSideTitle => _activeSideTitle;

  /// 进入的旁聊「已知有历史、但消息还没落屏」。
  ///
  /// 为 true 时聊天页不能渲染空态问候（见 mobile_chat_page 的空态分支）——
  /// 否则每次进旁聊都会先闪一句「有什么能够帮你的？」，再被历史顶掉
  /// （2026-12-16 用户反馈「刚进先显示一段内容，然后才把历史拉出来」）。
  bool _activeSideHistoryPending = false;

  /// 当前刻意留白等历史落屏（不让空态问候抢先上屏）。
  ///
  /// 主会话同理：登录成功进主壳不再压黑层后，首帧时本地历史可能还没读完，
  /// 这里把主会话的 `!_historyReady` 也算进留白条件，避免先闪一句问候再被历史顶掉。
  bool get isActiveHistoryPending =>
      _activeSideHistoryPending ||
      (!_historyReady && _activeSessionKey == ApiConfig.effectiveActorId);

  /// 旁聊本地历史预取进行中的线程键（防重复读取 / 与进入时的读取竞态）。
  final Set<String> _sidePrefetching = <String>{};

  // ===== 线程级 turn 运行态（2026-11-12 P1 多会话并发）=====
  //
  // 每个线程键（主会话 = actorId；旁聊 = `side:<actor>:<id>`）一份
  // [_ThreadTurnState]：流式占位 / 工具状态 / 处理中标志全部随线程走。
  // 服务端 turn 级载荷带 threadId（2026-11-12 起），事件按它落回正确线程；
  // 旧服务端缺省时退回当前激活线程（与旧行为一致）。

  final Map<String, _ThreadTurnState> _turnStates =
      <String, _ThreadTurnState>{};

  _ThreadTurnState _turnOf(String key) =>
      _turnStates.putIfAbsent(key, _ThreadTurnState.new);

  /// 当前激活线程的 turn 运行态。
  _ThreadTurnState get _turn => _turnOf(_activeSessionKey);

  /// 当前激活线程正在调用的工具名（状态球用）。
  String? get currentToolName => _turn.currentToolName;

  /// 当前激活线程的长工具心跳百分比（状态球用）。
  int? get agentStatusPercent => _turn.agentStatusPercent;

  /// 当前激活线程是否正在生成（UI 状态条 / 滚动判断用）。
  bool get isProcessing => _turn.processing;

  /// 是否允许切换会话：多会话并发后恒为 true——流式事件按 threadId 落回
  /// 各自线程，切换不再有串线程风险（2026-11-12 P1 根治）。
  bool get canSwitchSession => true;

  // ===== Agent 浏览器工作悬浮窗（2026-11-12）=====
  //
  // 手机端没有可见内置浏览器（WebView2 仅 Windows）：agent_browser 在服务端
  // 无头 Chromium 里执行，每步动作后经 `agent.browser.preview` 推页面截图。
  // 浏览器族工具（agent_browser / shared_browser / browser.*）的 tool.call
  // 先点亮悬浮窗（首帧未到时显示「正在打开浏览器」），任务收口/出错时熄灭。

  /// 浏览器任务进行中（悬浮窗开关；预览帧全局唯一，后到的帧覆盖前一帧）。
  bool _browserTaskActive = false;

  /// 用户手动关闭后不再自动弹出（直到下一个浏览器任务重新点亮）。
  bool _browserPreviewDismissed = false;

  /// 最近一帧页面截图（JPEG base64；null = 尚未收到帧）。
  String? browserPreviewImage;

  /// 最近一帧对应的页面 URL（悬浮窗脚注）。
  String? browserPreviewUrl;

  /// 最近一帧对应的动作名（open/click/type/scroll/wait_for/screenshot）。
  String? browserPreviewAction;

  /// 最后一帧到达后多久自动熄灭（毫秒）。
  ///
  /// 2026-11-19 用户要求：「浏览器框要到最后信息给出再关闭，不要一 handoff
  /// 就关」。服务的显式 `action=end` 帧是主关闭信号；这个无帧 TTL 只是兜底
  /// （连接半断、服务端没来得及补 end 时不至于永久挂着一个死窗口）。
  ///
  /// 2026-11-20：4.5s 太短——留驻等扫码的登录页画面本就静止，帧间隔放宽到
  /// 数秒，且用户中途发消息时旧回合收口，稍一停顿窗口就没了。兜底拉长到
  /// 60s，真正关闭靠服务端页面释放时推的 end 帧。
  static const Duration _browserPreviewIdleTtl = Duration(seconds: 60);
  Timer? _browserPreviewIdleTimer;

  /// 仍在推流的浏览器会话 id（服务端每张页面一个）。
  ///
  /// 关闭按会话计：多平台登录时几家登录页同时留驻，先登录成功的那家收起
  /// 自己的流不能把还开着的另一家一起关掉。
  final Set<String> _browserPreviewSessions = <String>{};

  /// 右上角悬浮窗是否可见：浏览器任务进行中且未被用户手动关掉。
  bool get browserPreviewVisible =>
      _browserTaskActive && !_browserPreviewDismissed;

  /// 用户点悬浮窗关闭：只藏 UI，不中断任务；下一个浏览器任务会重新点亮。
  void dismissBrowserPreview() {
    if (!_browserPreviewDismissed) {
      _browserPreviewDismissed = true;
      notifyListeners();
    }
  }

  /// 工具名是否属于「会真开云端浏览器」的族（悬浮窗触发面）。
  ///
  /// 2026-11-14 扩到购物族：比价/搜索/下单/查单同样在服务端无头 Chromium 里跑，
  /// 手机端没有可见浏览器，也只能靠这个悬浮窗呈现 Agent 的工作画面。
  /// 纯数据动作不点亮（否则窗口会一直停在「正在打开浏览器」的占位态）：
  /// - `shopping.compare` 只有 prices/research 真开页面，watch_* 只是本地监控；
  /// - `shopping.order.list`、`shopping.pay.submit`、`shopping.suggest` 不开云端页面。
  static const Set<String> _cloudBrowserShoppingTools = <String>{
    "shopping.order.search",
    "shopping.order.place",
    "shopping.order.track",
    "shopping.order.cancel",
    "shopping.pay.check",
  };

  /// 工具入参没有 action 字段时，悬浮窗标题用的动作兜底（别让上一把工具的
  /// 动作名串到这一把上）。
  static const Map<String, String> _toolDefaultPreviewAction = <String, String>{
    "shopping.order.search": "search",
    "shopping.order.place": "place",
    "shopping.order.track": "track",
    "shopping.order.cancel": "cancel",
    "shopping.pay.check": "check",
    "browser.fetch_page": "open",
  };

  static bool _toolUsesCloudBrowser(String name, Object? input) {
    final String t = name.trim().toLowerCase();
    if (t.startsWith("agent_browser") || t.startsWith("shared_browser"))
      return true;
    if (t == "shopping.compare") {
      final String action = input is Map
          ? (input["action"]?.toString().trim().toLowerCase() ?? "")
          : "";
      // 缺省（模型不填 action）就是真去开页面比价：不点亮会让整轮比价
      // 完全没有画面（用户以为「浏览器没启动」）。只有 watch_* 是纯本地。
      if (action.isEmpty) return true;
      return action == "prices" || action == "research";
    }
    if (_cloudBrowserShoppingTools.contains(t)) return true;
    // browser.* 里只有 browser.session.list 是纯本地查询，不开页面。
    if (t.startsWith("browser")) return t != "browser.session.list";
    return false;
  }

  /// agent.browser.preview：服务端推来的页面画面帧。
  ///
  /// [action] 有两种来源：具体动作名（open/click/type/…，随动作回执推）和
  /// "stream"（CDP screencast 连续帧）。stream 帧只更新画面，动作短句保留
  /// 最近一个真实动作——标题条永远描述「在做哪一步」而不是「在推流」。
  ///
  /// "end"（2026-11-20）：服务端页面真正释放时补发，按 browserSessionId 摘掉
  /// 对应会话；最后一个会话结束才熄灭悬浮窗——多平台同时留驻时不会被先结束
  /// 的那一家提前关掉。
  void _handleBrowserPreview(Map<String, dynamic> payload) {
    final String action = payload["action"]?.toString() ?? "";
    final String sid = payload["browserSessionId"]?.toString().trim() ?? "";
    if (action == "end") {
      if (sid.isNotEmpty) {
        _browserPreviewSessions.remove(sid);
        if (_browserPreviewSessions.isNotEmpty) {
          _armBrowserPreviewIdleTtl();
          notifyListeners();
          return;
        }
      } else {
        _browserPreviewSessions.clear();
      }
      _extinguishBrowserPreview();
      return;
    }
    final String img = payload["imageBase64"]?.toString() ?? "";
    if (img.isEmpty) return;
    browserPreviewImage = img;
    browserPreviewUrl = payload["url"]?.toString();
    if (action.isNotEmpty && action != "stream") browserPreviewAction = action;
    // 新会话重新点亮（用户此前点 × 关掉后，只有新任务能再弹出来）；
    // 同一会话的后续帧不覆盖用户的关闭决定。
    final bool newSession =
        sid.isNotEmpty && !_browserPreviewSessions.contains(sid);
    if (sid.isNotEmpty) _browserPreviewSessions.add(sid);
    _browserTaskActive = true;
    if (newSession) _browserPreviewDismissed = false;
    _armBrowserPreviewIdleTtl();
    notifyListeners();
  }

  /// 兜底熄灭：连续 [_browserPreviewIdleTtl] 没有新帧才算任务真的结束。
  void _armBrowserPreviewIdleTtl() {
    _browserPreviewIdleTimer?.cancel();
    _browserPreviewIdleTimer = Timer(_browserPreviewIdleTtl, () {
      _browserPreviewIdleTimer = null;
      _extinguishBrowserPreview();
    });
  }

  /// 熄灭浏览器悬浮窗（无帧兜底 / 用户手动关 / 全部会话结束）。
  void _extinguishBrowserPreview() {
    _browserPreviewIdleTimer?.cancel();
    _browserPreviewIdleTimer = null;
    _browserPreviewSessions.clear();
    if (!_browserTaskActive && !_browserPreviewDismissed) return;
    _browserTaskActive = false;
    _browserPreviewDismissed = false;
    notifyListeners();
  }

  /// 服务端 turn 级载荷的归属线程键；旧服务端无 threadId 时退回激活线程。
  String _threadKeyOf(Map<String, dynamic> payload) {
    final String t = payload["threadId"]?.toString() ?? "";
    return t.isNotEmpty ? t : _activeSessionKey;
  }

  /// traceId → 线程键：turn_started / chunk 首到时登记，错误帧按 trace 归位。
  final Map<String, String> _traceThread = <String, String>{};

  void _rememberTraceThread(String? traceId, String threadKey) {
    if (traceId == null || traceId.isEmpty) return;
    _traceThread[traceId] = threadKey;
    if (_traceThread.length > 200) {
      _traceThread.remove(_traceThread.keys.first);
    }
  }

  /// 进入旁聊（独立线程）：切到该线程的消息桶 → 恢复本地历史 → 拉服务端线程历史。
  ///
  /// [hasHistory] 来自侧边栏列表的 messageCount：>0 表示这条旁聊确实有历史。
  /// 本地桶还没内容时先挂起空态问候（[isActiveHistoryPending]），等历史落屏
  /// 再显示——否则会先闪一句问候再被历史顶掉。
  Future<bool> enterSideChat({
    required String sessionId,
    bool hasHistory = false,
  }) async {
    if (sessionId.trim().isEmpty || sessionId == _activeSessionKey) return true;
    final String key = sessionId.trim();
    _activateSession(
      key,
      serverSessionId: key,
      sideSessionId: key,
    );
    _activeSideHistoryPending =
        hasHistory && (_sessionMessages[key]?.isEmpty ?? true);
    notifyListeners();
    // 历史同步必须 await：多会话并发下它与 WS 事件共享 trace 归属，
    // 后台fire-and-forget 会让 chunk 落错线程（side_chat_concurrent_turns_test）。
    // 不挡 UI 的做法在主壳 _openSideChat：动画/标题在 await 之前立即更新。
    try {
      await _loadSessionHistory(key);
    } finally {
      if (_activeSideHistoryPending && _activeSessionKey == key) {
        _activeSideHistoryPending = false;
        notifyListeners();
      }
    }
    return true;
  }

  /// 旁聊线程历史预取（2026-12-16）：侧边栏列表到手就把各线程的本地缓存
  /// 读进内存桶，点进旁聊首帧直接有历史，不必再等一次缓存落屏。
  ///
  /// [warmServer] 时对「本地桶为空」（换设备/清数据/存量老线程）且服务端
  /// 确有历史的旁聊提前发起服务端回填——此前只预热 `keys.first` 一条，
  /// 点其他旁聊仍要现场等网络。预热与进入共用同一份在途 Future，不会重复
  /// 拉取；[serverHistoryKeys] 缺省时对全部本地为空的前 [serverCap] 条预热。
  Future<void> prefetchSideChatThreads(
    Iterable<String> sessionIds, {
    int cap = 32,
    int serverCap = 8,
    bool warmServer = false,
    Set<String>? serverHistoryKeys,
  }) async {
    final List<String> keys = <String>[];
    for (final String raw in sessionIds) {
      final String key = raw.trim();
      if (key.isEmpty || keys.contains(key)) continue;
      keys.add(key);
      if (keys.length >= cap) break;
    }
    if (keys.isEmpty) return;
    // 本地缓存有界并发读入内存桶（原先逐条串行 await，长列表时后面的
    // 旁聊要排队等前面的读完）。
    int localCursor = 0;
    Future<void> localWorker() async {
      while (true) {
        final int i = localCursor++;
        if (i >= keys.length) return;
        await _prefetchSideChatLocal(keys[i]);
      }
    }

    final int localWorkers = keys.length < 4 ? keys.length : 4;
    await Future.wait(<Future<void>>[
      for (int i = 0; i < localWorkers; i++) localWorker(),
    ]);

    if (!warmServer) return;
    final List<String> needServer = <String>[];
    for (final String key in keys) {
      if (_sessionMessages[key]?.isNotEmpty ?? false) continue;
      if (serverHistoryKeys != null && !serverHistoryKeys.contains(key)) continue;
      if (needServer.length >= serverCap) break;
      needServer.add(key);
    }
    if (needServer.isEmpty) return;
    // 服务端预热有界并发（最多 4 条同时拉）。结果进同步状态机，进入旁聊
    // 时直接复用同一份在途请求，既不重复发也不提前返回空。
    int serverCursor = 0;
    Future<void> serverWorker() async {
      while (true) {
        final int i = serverCursor++;
        if (i >= needServer.length) return;
        await _pullServerHistoryFor(needServer[i]);
      }
    }

    final int serverWorkers = needServer.length < 4 ? needServer.length : 4;
    for (int i = 0; i < serverWorkers; i++) {
      unawaited(serverWorker());
    }
  }

  /// 单个旁聊线程的本地历史读入内存桶（预取用，幂等）。
  Future<void> _prefetchSideChatLocal(String key) async {
    if (_sessionMessages[key]?.isNotEmpty ?? false) return;
    if (!_sidePrefetching.add(key)) return;
    try {
      final List<ChatMessage> visible = (await _healLocalMessagesOnLoad(
        await _store.listMessages(key),
      ))
          .where((ChatMessage m) =>
              m.role != "assistant" ||
              stripRecapEchoBlocks(m.text).trim().isNotEmpty)
          .toList();
      if (visible.isEmpty) return;
      final List<ChatMessage> bucket =
          _sessionMessages.putIfAbsent(key, () => <ChatMessage>[]);
      final Set<String> ids = bucket.map((ChatMessage m) => m.messageId).toSet();
      final List<ChatMessage> missing = visible
          .where((ChatMessage m) => !ids.contains(m.messageId))
          .toList();
      if (missing.isEmpty) return;
      if (bucket.isEmpty) {
        bucket.addAll(missing);
      } else {
        bucket.insertAll(0, missing);
      }
      if (_activeSessionKey == key) notifyListeners();
    } catch (e) {
      debugPrint("[MobileChatController] 旁聊历史预取失败($key): $e");
    } finally {
      _sidePrefetching.remove(key);
    }
  }

  /// 删除旁聊后清本地痕迹：服务端线程已由 DELETE 清空，本地 store / 内存桶
  /// 也要同步移除；若删的是当前旁聊则先退回主会话。
  Future<void> forgetSideChat(String sessionId) async {
    if (sessionId.trim().isEmpty) return;
    if (_activeSessionKey == sessionId) {
      await returnToMain();
    }
    _sessionMessages.remove(sessionId);
    _serverHistorySync.remove(sessionId);
    _serverHistoryInflight.remove(sessionId);
    try {
      await _store.deleteMessagesForSession(sessionId);
    } catch (e) {
      debugPrint("[MobileChatController] 删除旁聊本地历史失败: $e");
    }
    notifyListeners();
  }

  /// 旁聊标题变化（列表重命名后同步顶栏）。
  void setActiveSideTitle(String? title) {
    _activeSideTitle = (title ?? "").trim().isEmpty ? null : title!.trim();
    notifyListeners();
  }

  /// 回到主会话（主线程消息原样保留）。
  Future<void> returnToMain() async {
    if (_activeSessionKey == _mainSessionKey) return;
    _activateSession(_mainSessionKey,
        serverSessionId: ApiConfig.effectiveActorId);
    notifyListeners();
    await _loadSessionHistory(_mainSessionKey);
  }

  void _activateSession(
    String key, {
    required String serverSessionId,
    String? sideSessionId,
  }) {
    _activeSessionKey = key;
    _activeServerSessionId = serverSessionId;
    _activeSideSessionId = sideSessionId;
    _activeSideTitle = null;
    // 切线程先撤掉「等历史」留白：由 enterSideChat 按目标线程重新判定。
    _activeSideHistoryPending = false;
    // 内联规划流按线程绑定（2026-12-11）：切线程时把旧线程的流收起（绑定已
    // 由 onActiveChanged 落库），目标线程的流由随后的 _loadSessionHistory 恢复。
    final TravelPlanFlowController? flow = _planFlow;
    if (flow != null && _planFlowLaneKey != key) {
      flow.removeListener(_onPlanFlowChanged);
      flow.dispose();
      _planFlow = null;
      _planFlowLaneKey = null;
      unawaited(_restorePlanFlowSession());
    }
    // 线程级运行态不再清（2026-11-12 P1）：各线程的流式占位 / 处理中标志
    // 随线程持久，切走再切回来 UI 状态无缝续显。旧服务端未带 threadId 的
    // 事件仍按 _threadKeyOf 退回激活线程，与旧行为一致。
    notifyListeners();
  }

  /// Agent 是否正在思考 / 生成中 —— 见 [_ThreadTurnState.processing]（按线程隔离）。

  /// 连接状态文案(用于顶栏状态点)。
  bool isConnected = false;

  /// 本次进程内是否成功连上过（区分「首连中」与「连过又断」）。
  ///
  /// 断线横幅据此选文案：冷启动首帧 `isConnected` 必为 false，旧实现一律显示
  /// 「连接断开，正在自动重连…」——那只是正常首连，却让人以为链路有问题
  /// （2026-11-22：手机端「老是连接断开」的观感主要来自这里）。
  bool get hasConnectedOnce => _everConnected;

  /// 连接状态通知器(「我的」页账号卡监听展示在线/离线)。
  final ValueNotifier<bool> connection = ValueNotifier<bool>(false);

  /// 底层 WS 服务(邮箱页等同源复用,避免双连接)。
  WsChatService get service => _service;

  /// 错误提示(轻提示用)。
  String? errorMessage;

  /// 错误提示自动消失定时器：报错条只临时展示，不再常驻输入框上方
  /// （此前「单帧超过 4194304 字节」这类原始报错会一直挂着）。
  Timer? _errorHintClearTimer;

  // ===== 分泡逐泡揭示（2026-11-10）：打字机下线后的新节奏 =====
  //
  // 分泡轮的流式 chunk 不再直接进 messages 打字，而是先攒进缓冲；
  // 泡完成（下一泡开 / done 收口）才入揭示队列，由定时器按固定间隔
  // 逐泡整条弹出——观感是助手像真人一样一条一条发消息，泡与泡之间
  // 有停顿，而不是第一泡打字机、第二泡瞬发。

  /// 两条揭示泡之间的最小间隔。
  // 逐条弹的节奏（2026-11-19 用户：「要一条一条弹出，不要一下全部发送」）：
  // 工具轮收口时两条信息常在 done 帧同时到，600ms 在真机上几乎看不出先后；
  // 拉到 850ms 才有「一句话说完再接下一句」的对话感。
  static const Duration _bubbleRevealGap = Duration(milliseconds: 850);

  /// 待揭示泡队列条目：泡 id + 所属 trace + 落屏目标会话（中途切会话时
  /// 泡仍落回它自己的线程，不窜到当前激活会话）。
  ///
  /// 定义在 MobileChatController 之外（库私有顶层），避免 this 绑定问题。
  final List<_PendingBubbleReveal> _revealQueue = <_PendingBubbleReveal>[];

  /// 流式中未落屏的泡正文缓冲（bubbleId -> 已缓冲正文）。
  final Map<String, String> _bubbleBuffers = <String, String>{};

  /// 每个泡首次收到 chunk 的时刻（揭示时作为气泡 timestamp，落屏/落盘按它排序）。
  ///
  /// 不能用揭示时刻：分泡在揭示队列里可能晚于同一轮里发出的语音条落屏，
  /// 用揭示时刻会把「先语音、后文字」的 timestamp 顺序翻成文字在后（重启
  /// 后本地库按时间排序会把顺序翻回去，2026-12-16）。
  final Map<String, DateTime> _bubbleStartedAt = <String, DateTime>{};

  /// 每个线程最近一次内容事件分配到的时刻（单调递增，微秒级）。
  ///
  /// Windows 等平台 DateTime.now() 粒度较粗，同一轮里「chunk 到达」与「语音条
  /// 到达」可能拿到完全相同的毫秒；时间戳相等时按时间插入/本地库排序会退化为
  /// 写入顺序，先后关系又翻了。统一用本表分配严格递增的时刻。
  final Map<String, DateTime> _threadLastEventAt = <String, DateTime>{};

  /// 每个线程最近分配到的统一时间线排序键（epoch ms，严格单调，2026-12-16）。
  ///
  /// 与服务端 TurnWalService.reserveOrder 同一数值域：实时消息带服务端 order
  /// 就直接认它；不带（旧服务端/本地占位）才用这里分配并记入同一张表。
  final Map<String, int> _threadLastOrder = <String, int>{};

  /// 每个流式泡的统一排序键（分泡 chunk / done 下发 order，揭示时沿用）。
  final Map<String, int> _bubbleOrder = <String, int>{};

  int? _payloadOrder(Map<String, dynamic> payload, [String key = "order"]) {
    final Object? raw = payload[key];
    if (raw is num) {
      final int v = raw.toInt();
      return v > 0 ? v : null;
    }
    final int? parsed = int.tryParse(raw?.toString() ?? "");
    return parsed != null && parsed > 0 ? parsed : null;
  }

  int _nextThreadOrder(String threadKey) {
    final int now = DateTime.now().millisecondsSinceEpoch;
    final int lastAt = _threadLastEventAt[threadKey]?.millisecondsSinceEpoch ?? 0;
    final int lastOrder = _threadLastOrder[threadKey] ?? 0;
    final int last = lastOrder > lastAt ? lastOrder : lastAt;
    final int next = now > last ? now : last + 1;
    _threadLastOrder[threadKey] = next;
    final DateTime dt = DateTime.fromMillisecondsSinceEpoch(next);
    final DateTime? prevAt = _threadLastEventAt[threadKey];
    if (prevAt == null || dt.isAfter(prevAt)) _threadLastEventAt[threadKey] = dt;
    return next;
  }

  void _rememberThreadOrder(String threadKey, int order) {
    if (order <= 0) return;
    final int last = _threadLastOrder[threadKey] ?? 0;
    if (order > last) _threadLastOrder[threadKey] = order;
    final DateTime dt = DateTime.fromMillisecondsSinceEpoch(order);
    final DateTime? prevAt = _threadLastEventAt[threadKey];
    if (prevAt == null || dt.isAfter(prevAt)) _threadLastEventAt[threadKey] = dt;
  }

  /// 统一分配一条消息的（order, timestamp）：order 是唯一排序依据，
  /// timestamp 只负责界面展示时刻（默认与 order 相同；带 firedAt/ts 时保留展示值）。
  ({int order, DateTime timestamp}) _timelineStamp(
    String threadKey, {
    int? serverOrder,
    int? displayTsMs,
  }) {
    final int order =
        serverOrder != null && serverOrder > 0
            ? serverOrder
            : _nextThreadOrder(threadKey);
    _rememberThreadOrder(threadKey, order);
    final DateTime ts = DateTime.fromMillisecondsSinceEpoch(
      displayTsMs != null && displayTsMs > 0 ? displayTsMs : order,
    );
    _rememberThreadEventAt(threadKey, ts);
    return (order: order, timestamp: ts);
  }

  void _rememberThreadEventAt(String threadKey, DateTime t) {
    final DateTime? last = _threadLastEventAt[threadKey];
    if (last == null || t.isAfter(last)) {
      _threadLastEventAt[threadKey] = t;
    }
  }

  /// 泡首次 chunk 到达时所在的会话线程键（揭示时按它落屏）。
  final Map<String, String> _bubbleSessionOf = <String, String>{};

  /// done 对账下发的最终文本覆盖（揭示时优先于缓冲文本）。
  final Map<String, String> _revealFinalText = <String, String>{};

  /// done 对账下发的末泡附件（mediaCards/summaryCard/块序列/followups）。
  final Map<String, Map<String, dynamic>> _revealAttachments =
      <String, Map<String, dynamic>>{};

  /// 当前正在缓冲的泡 id / trace —— 已并入各线程的 [_ThreadTurnState]
  /// （activeBubbleId / activeBubbleTrace），按线程隔离（2026-11-12 P1）。

  /// 揭示定时器与上一泡揭示时刻（实现泡间最小间隔）。
  Timer? _revealTimer;
  Timer? _streamNotifyTimer;
  final Set<String> _visibleTraces = <String>{};

  void _markVisibleAfterFrame(String trace) {
    if (!ChatTurnTelemetry.instance.isPending(trace, "visible")) return;
    // Controllers can also run headless (tests/background). Diagnostics must not
    // require a UI binding or fabricate a visible-frame measurement there.
    try {
      SchedulerBinding.instance.addPostFrameCallback((_) {
        if (!_disposed) ChatTurnTelemetry.instance.mark(trace, "visible");
      });
    } catch (_) { /* no frame scheduler: no visibility sample */ }
  }

  void _notifyStreamUpdate() {
    if (_disposed || _streamNotifyTimer != null) return;
    _streamNotifyTimer = Timer(const Duration(milliseconds: 16), () {
      _streamNotifyTimer = null;
      notifyListeners();
    });
  }

  @override
  void notifyListeners() {
    if (_disposed) return;
    _streamNotifyTimer?.cancel();
    _streamNotifyTimer = null;
    super.notifyListeners();
    for (final String trace in _visibleTraces) { _markVisibleAfterFrame(trace); }
    _visibleTraces.clear();
  }
  DateTime _lastBubbleRevealAt = DateTime.fromMillisecondsSinceEpoch(0);

  /// 输入框上方状态条要显示的文案；`null` = 当前没在干活，条不显示。
  ///
  /// 裁决逻辑见 `core/utils/agent_activity_label.dart`：工具族映射优先，
  /// 服务端口语化进度补位，最后按阶段兜底——保证任何任务都有话可说。
  /// 只反映**当前激活线程**的运行态（其他线程各自维护一份）。
  String? get activityLabel {
    final String tool = _turn.currentToolName?.trim() ?? "";
    final bool hasLive = (_turn.agentStatusLine?.trim().isNotEmpty ?? false);
    if (!_turn.processing && tool.isEmpty && !hasLive) return null;
    return resolveAgentActivityLabel(
      toolName: tool,
      liveLine: _turn.agentStatusLine,
      planning: _turn.planPhase,
      delegating: _turn.delegatePhase,
      streaming: _turn.sawChunk,
    );
  }

  /// 清空指定线程「正在干什么」的全部状态（工具名 / 口语化进度 / 百分比 / 阶段）。
  void _resetActivityState(String threadKey) {
    final _ThreadTurnState t = _turnOf(threadKey);
    t.deliveryStallTimer?.cancel();
    t.deliveryStallTimer = null;
    t.deliveryStallNotified = false;
    t.resetActivity();
    // 注意（2026-11-19）：这里**不再**熄灭浏览器悬浮窗。工具轮收口时登录页
    // 往往还停在浏览器里等用户扫码（服务端继续推流），一收口就关会让用户
    // 在扫码期间看不到任何画面。改为「无帧 4.5s 自动熄灭」。
  }

  /// 离线补发进行中闸（防 ws_connected 风暴期间并发 flush 乱序重复发送）。
  bool _flushingPending = false;

  /// 投递无响应的看门狗（UI 侧）：发出后长时间连协议级 ack 都没回来，
  /// 界面必须从「我看看」切到一句能解释的话，而不是无限转圈。
  /// 每线程一份（2026-11-12 P1）：旁聊与主会话可各自在途互不干扰。
  static const String _deliveryStallHint = "网络似乎不太顺，正在自动重试…";

  /// 服务端拒收后的过渡提示（连接层正在补发 session.init 并重投）。
  static const String _identityResyncHint = "正在重新同步账号身份，消息会自动重发…";

  void _armDeliveryStallWatch(String threadKey) {
    final _ThreadTurnState t = _turnOf(threadKey);
    t.deliveryStallTimer?.cancel();
    t.deliveryStallNotified = false;
    t.deliveryStallTimer = Timer(const Duration(seconds: 12), () {
      if (!t.processing || t.sawChunk) return;
      t.deliveryStallNotified = true;
      errorMessage = _deliveryStallHint;
      notifyListeners();
    });
  }

  void _clearDeliveryStallWatch() {
    // 入站事件说明链路有回应：清掉当前激活线程的看门狗即可；
    // 其他线程的看门狗由各自线程的入站事件 / 收口负责。
    final _ThreadTurnState t = _turn;
    t.deliveryStallTimer?.cancel();
    t.deliveryStallTimer = null;
    if (t.deliveryStallNotified) {
      t.deliveryStallNotified = false;
      if (errorMessage == _deliveryStallHint) errorMessage = null;
    }
  }

  /// 时区变化侦测定时器（15 分钟）。
  ///
  /// 只是一次内存比对（读系统时区 + `DateTime.timeZoneOffset`），不触发定位、
  /// 不联网，耗电可忽略。真正兜底的是「每条消息随行带 clientClock」，这个
  /// 定时器只覆盖「用户长时间不发消息但 Agent 会主动说话」的场景。
  Timer? _clockWatchTimer;

  /// 打开一个新会话：仅清空本地内存，仍连接同一后端。
  void reset() {
    messages.clear();
    for (final _ThreadTurnState t in _turnStates.values) {
      t.deliveryStallTimer?.cancel();
      t.deliveryStallTimer = null;
      t.resetActivity();
      t.streamingMessageId = null;
      t.activeBubbleId = null;
      t.activeBubbleTrace = null;
    }
    _traceThread.clear();
    _discardRevealState();
    notifyListeners();
  }

  /// 清空分泡揭示的全部状态（缓冲 / 队列 / 附件 / 活跃泡）。
  void _discardRevealState() {
    _revealTimer?.cancel();
    _streamNotifyTimer?.cancel();
    _revealTimer = null;
    _revealQueue.clear();
    _bubbleBuffers.clear();
    _bubbleStartedAt.clear();
    _bubbleOrder.clear();
    _bubbleSessionOf.clear();
    _revealFinalText.clear();
    _revealAttachments.clear();
    for (final _ThreadTurnState t in _turnStates.values) {
      t.activeBubbleId = null;
      t.activeBubbleTrace = null;
    }
  }

  // ===== 聊天历史持久化（2026-10-08）：本地落盘 + 服务端线程漫游回填 =====

  /// 启动加载：本地 store 恢复历史 → 再拉服务端线程回填跨端消息。
  /// 全程静默容错（存储不可写/网络不可达都只降级为内存态，不阻塞聊天）。
  Future<void> _bootstrapHistory() async {
    try {
      await _store.init();
      try {
        await _store.saveSession(ChatSession(
          sessionId: _activeSessionKey,
          title: "默认会话",
          createdAt: DateTime.now(),
        ));
      } catch (_) {
        // 会话头写失败不影响消息恢复
      }
      final List<ChatMessage> loaded = await _healLocalMessagesOnLoad(
        await _store.listMessages(ApiConfig.effectiveActorId),
      );
      // recap 回显过滤（2026-10-12）：本地库已落盘的「摘要整块复述」气泡在加载层
      // 剔除（非破坏性——store 数据不动，仅不再显示）。与服务端 isRecapEchoText 同判据。
      final List<ChatMessage> visible = loaded
          .where((m) =>
              m.role != "assistant" ||
              stripRecapEchoBlocks(m.text).trim().isNotEmpty)
          .toList();
      if (visible.isNotEmpty) {
        _hasRestoredLocalHistory = true;
        _mergeLoadedMessages(visible);
        notifyListeners();
        // 冷启动媒体预热（2026-10-12 预缓存）：历史照片提前并发落盘到磁盘
        // 缓存，滚到对应消息直接命中秒出——这是「重开后照片要重新缓存一段
        // 时间」问题的根治半边（渲染端已统一走 CachedMediaImage）。
        _warmHistoryMedia(visible);
      }
    } catch (e) {
      debugPrint("[MobileChatController] 本地历史加载失败(降级内存态): $e");
    }
    // 历史已就绪（含加载失败→内存态）：放行之前压住的补投，逐条按 messageId
    // 判重后才落屏——已存在的消息直接跳过，按钮不再复活。
    _historyReady = true;
    _flushPendingReplays();
    // 本地有缓存：本地首屏就绪即放行启动黑层；服务端增量回填写后台，不挡入场。
    // 本地为空（重装/重新登录）：等首次服务端回填落地（有上限）再放行，
    // 保证黑层撤掉时主界面已经带着历史内容。
    final Future<int> serverPull = _pullServerHistory();
    if (_hasRestoredLocalHistory || !_awaitServerHistoryOnEmpty) {
      if (!_bootPreloadGate.isCompleted) _bootPreloadGate.complete();
      unawaited(serverPull);
    } else {
      unawaited(() async {
        try {
          await serverPull.timeout(_bootServerHistoryWaitMax);
        } catch (_) {
          // 超时/异常不挡入场：回填继续在后台跑，到了照常合并上屏
        }
        if (!_bootPreloadGate.isCompleted) _bootPreloadGate.complete();
      }());
    }
    // 内联规划流恢复（2026-12-11）：本地历史与本机规划绑定就绪后，按
    // sessionId 从服务端拉回整条问答流（含最终行程卡），重启不再丢卡。
    unawaited(_restorePlanFlowSession());
  }

  /// 本次启动是否从本地恢复了至少一条可见消息（决定首屏闸门要不要等网络）。
  bool _hasRestoredLocalHistory = false;

  /// 放行本地历史加载期间压住的补投事件（见 [_pendingReplays]）。
  void _flushPendingReplays() {
    final List<Map<String, dynamic>> pending =
        List<Map<String, dynamic>>.of(_pendingReplays);
    _pendingReplays.clear();
    for (final Map<String, dynamic> payload in pending) {
      _handleProactiveMessageEvent(payload);
    }
    final bool hadCards = _pendingPushedCardUpdates.isNotEmpty;
    if (hadCards) {
      final List<Map<String, dynamic>> cards =
          List<Map<String, dynamic>>.of(_pendingPushedCardUpdates);
      _pendingPushedCardUpdates.clear();
      for (final Map<String, dynamic> card in cards) {
        _applyCardUpdate(card);
      }
    }
    if (pending.isNotEmpty || hadCards) notifyListeners();
  }

  /// 补投命中已有气泡时，把仍未过期的按钮挂回去（2026-11-24）。
  ///
  /// 本地历史不持久化 notifyActions，冷启动后旧卡片只剩正文；如果此时决策
  /// 还没拍板、意图也没过期，整条跳过补投会让它**再也点不动**。这里只回挂
  /// 按钮、**不弹任何浮层**——按钮直接画在对话气泡上，和正常对话同形。
  /// 返回是否命中并更新了某条消息。
  bool _reattachReplayActions(String messageId, Map<String, dynamic> payload) {
    if (payload["replay"] != true || messageId.isEmpty) return false;
    final Object? rawIntent = payload["actionIntent"];
    if (rawIntent is! Map<String, dynamic>) return false;
    final Object? rawExpires = rawIntent["expiresAt"];
    final int? expires = rawExpires is num
        ? rawExpires.toInt()
        : int.tryParse(rawExpires?.toString() ?? "");
    if (expires != null && expires <= DateTime.now().millisecondsSinceEpoch)
      return false;
    final List<NotifyAction> actions = NotifyAction.listFromIntent(rawIntent);
    if (actions.isEmpty) return false;
    final List<ChatMessage> thread = _mainThreadMessages;
    for (int i = 0; i < thread.length; i++) {
      final ChatMessage m = thread[i];
      if (m.messageId != messageId) continue;
      if (m.notifyActions != null && m.notifyActions!.isNotEmpty) return true;
      thread[i] = m.copyWith(notifyActions: actions);
      notifyListeners();
      return true;
    }
    return false;
  }

  /// 本地历史读盘自愈 + ID 统一（2026-12-20）：
  /// 旧基础 id / -b1 / -bf / -hist-N 等别名归并去重，并按时间线重排为该轮
  /// 唯一的规范 id（首泡=assistant-<uid>，后续=-b2/-b3…）；旧 id 同步删库。
  Future<List<ChatMessage>> _healLocalMessagesOnLoad(
    List<ChatMessage> loaded,
  ) async {
    final ({
      List<ChatMessage> kept,
      List<String> removedIds,
      List<ChatMessage> rewrites,
    }) healed = healDuplicateAssistantVariants(loaded);
    for (final String id in healed.removedIds) {
      try {
        await _store.deleteMessage(id);
        debugPrint("[MobileChatController] 本地历史自愈清理旧/重复 id: $id");
      } catch (e) {
        debugPrint("[MobileChatController] 清理旧/重复 id 失败($id): $e");
      }
    }
    for (final ChatMessage m in healed.rewrites) {
      try {
        await _store.saveMessage(m);
      } catch (e) {
        debugPrint("[MobileChatController] 规范 id 回写失败(${m.messageId}): $e");
      }
    }
    return healed.kept;
  }

  /// 当前会话历史加载（本地 store → 服务端线程回填）；已加载过的线程直接跳过。
  Future<void> _loadSessionHistory(String key) async {
    final List<ChatMessage> bucket = _sessionMessages.putIfAbsent(
      key,
      () => <ChatMessage>[],
    );
    if (bucket.isEmpty) {
      try {
        final List<ChatMessage> loaded =
            await _healLocalMessagesOnLoad(await _store.listMessages(key));
        final List<ChatMessage> visible = loaded
            .where((m) =>
                m.role != "assistant" ||
                stripRecapEchoBlocks(m.text).trim().isNotEmpty)
            .toList();
        if (visible.isNotEmpty) {
          if (bucket.isEmpty) {
            bucket.addAll(visible);
          } else {
            final Set<String> memoryIds =
                bucket.map((m) => m.messageId).toSet();
            bucket.insertAll(
              0,
              visible.where((m) => !memoryIds.contains(m.messageId)).toList(),
            );
          }
          if (_activeSessionKey == key) notifyListeners();
          _warmHistoryMedia(visible);
        }
      } catch (e) {
        debugPrint("[MobileChatController] 线程本地历史加载失败: $e");
      }
    } else {
      // 预取/之前进过已有内容：媒体仍在进入时预热一次（磁盘已命中的直接跳过）。
      _warmHistoryMedia(bucket);
    }
    await _pullServerHistoryFor(key);
  }

  /// 把本地加载的历史并入内存：无内存消息直接铺入；已有消息（加载期间
  /// 用户已发消息的竞态窗口）按 messageId 去重后前置旧消息，保序不覆盖。
  void _mergeLoadedMessages(List<ChatMessage> loaded) {
    final List<ChatMessage> target = messages;
    if (target.isEmpty) {
      target.addAll(loaded);
      return;
    }
    final Set<String> memoryIds = target.map((m) => m.messageId).toSet();
    final List<ChatMessage> older =
        loaded.where((m) => !memoryIds.contains(m.messageId)).toList();
    if (older.isEmpty) return;
    target.insertAll(0, older);
  }

  /// 冷启动媒体预热：收集历史消息里全部媒体卡地址（mediaCards / renderBlocks
  /// 媒体块 / 瞬态 pendingMediaCards），归一为绝对 URL 后交给磁盘缓存有界
  /// 并发预热。全程静默，不阻塞聊天恢复。
  ///
  /// 实现已抽到 [warmChatHistoryMedia]，与桌面端 main.dart 启动恢复共用同一份
  /// 采集口径（2026-11-12：桌面端此前完全没有预热，冷启动历史照片全靠现下）。
  void _warmHistoryMedia(List<ChatMessage> msgs) {
    warmChatHistoryMedia(msgs);
    // 语音条单独预热（2026-12-21）：图片走 LRU 派生缓存，语音要落永久归档，
    // 两条通道不同，不能混在一个采集函数里。
    warmHistoryVoiceMedia(msgs);
  }

  /// 卡片就地更新（card.update）——把服务端回传的新卡写回**同一条消息**。
  ///
  /// 为什么改 text 标记而不是另存一份卡片对象：客户端的历史回放、复制、落盘
  /// 都以 text 里的 [AGENT_RESULT_CARD_START] 块为唯一真相源。只替换标记块，
  /// 当轮显示、重启后回放、复制出的文本三处同时一致，不需要第四份状态。
  bool _applyCardUpdate(Map<String, dynamic> payload) {
    final String messageId = (payload["messageId"] ?? "").toString();
    if (messageId.isEmpty) return false;
    final int idx =
        messages.indexWhere((ChatMessage m) => m.messageId == messageId);
    if (idx < 0) return false;
    final ChatMessage msg = messages[idx];
    final Object? card = payload["card"];
    if (card is! Map) {
      // 服务端明确报错：卡片停在原态，只用一条提示告知，不伪造新卡
      final String err = (payload["error"] ?? "").toString().trim();
      if (err.isNotEmpty) {
        errorMessage = _friendlyErrorText(err);
        _armErrorHintAutoClear();
        notifyListeners();
      }
      return false;
    }
    final Map<String, dynamic> cardMap = Map<String, dynamic>.from(card);
    final String block =
        "[AGENT_RESULT_CARD_START]\n${jsonEncode(cardMap)}\n[AGENT_RESULT_CARD_END]";
    final RegExp marker =
        RegExp(r"\[AGENT_RESULT_CARD_START\][\s\S]*?\[AGENT_RESULT_CARD_END\]");
    // text 是气泡正文，卡只活在结构化块（envelopeBlocks/replyBlocks/
    // renderBlocks）里。无标记块时**绝不**把卡 JSON 追加进 text：分泡轮的信封
    // 没有 text 块，渲染层只能回退直读 text——写进去标记和 JSON 就整块漏进
    // 气泡（2026-11-15 删除提醒后卡片原地变「已取消」即此形态）。
    // 唯一例外是历史消息的 text 本身携带标记块：原位换新，保持文本投影同步。
    final String nextText = marker.hasMatch(msg.text)
        ? msg.text.replaceFirst(marker, block)
        : msg.text;
    final ChatMessage replaced = msg.copyWith(
      text: nextText,
      renderBlocks: msg.renderBlocks == null
          ? null
          : _swapCardBlock(msg.renderBlocks!, cardMap),
      replyBlocks: msg.replyBlocks == null
          ? null
          : _swapCardBlock(msg.replyBlocks!, cardMap),
      // v2 信封块（P4）：同一张卡的三条视图同步换新，渲染层信封优先才不会
      // 把旧态卡再画回来。
      envelopeBlocks: msg.envelopeBlocks == null
          ? null
          : _swapCardBlock(msg.envelopeBlocks!, cardMap),
    );
    messages[idx] = replaced;
    _persist(replaced);
    notifyListeners();
    return true;
  }

  /// 把块序列里的第一张卡换成新卡；没有卡块就补在末尾（保序，不动文字/媒体）。
  List<Map<String, dynamic>> _swapCardBlock(
    List<Map<String, dynamic>> blocks,
    Map<String, dynamic> card,
  ) {
    final List<Map<String, dynamic>> next = <Map<String, dynamic>>[];
    bool swapped = false;
    for (final Map<String, dynamic> b in blocks) {
      if (!swapped && (b["type"]?.toString() ?? "") == "card") {
        next.add(<String, dynamic>{"type": "card", "card": card});
        swapped = true;
      } else {
        next.add(b);
      }
    }
    if (!swapped) next.add(<String, dynamic>{"type": "card", "card": card});
    return next;
  }

  /// 取名卡挂载（onboarding.name_choices）：服务端只给候选名与抬头，卡片归属
  /// 是本轮最后一条回复气泡（messageId 命中）。开场白第二泡还在排队等揭示时
  /// 卡会先到——先暂存，气泡落屏那一刻再补挂（见 [_attachPendingNameCard]）。
  void _applyNameChoices(Map<String, dynamic> payload) {
    final String messageId = (payload["messageId"] ?? "").toString();
    if (messageId.isEmpty) return;
    final int idx =
        messages.indexWhere((ChatMessage m) => m.messageId == messageId);
    if (idx < 0) {
      // 泡还没揭示（首启引导依次到达）：暂存，等它落屏再挂。
      if (_introQueue.any((ChatMessage q) => q.messageId == messageId)) {
        _pendingNameCards[messageId] = payload;
      }
      return;
    }
    final List<String> choices =
        (payload["choices"] as List<dynamic>? ?? const <dynamic>[])
            .map((Object? e) => (e ?? "").toString().trim())
            .where((String e) => e.isNotEmpty)
            .toList(growable: false);
    if (choices.isEmpty) return;
    messages[idx] = messages[idx].copyWith(
      nameChoices: choices,
      nameCardTitle: (payload["title"] ?? "").toString(),
    );
    // 落盘 + 立即刷新：开场白取名卡随主动消息下发时，后续没有 done 帧
    // 触发重建，不主动 notify 用户要等下一次交互才能看到卡。
    _persist(messages[idx]);
    notifyListeners();
  }

  /// 早到没处挂的取名卡（第二泡还在排队时先到）：气泡落屏那一刻补挂。
  void _attachPendingNameCard(String messageId) {
    final Map<String, dynamic>? payload = _pendingNameCards.remove(messageId);
    if (payload == null) return;
    _applyNameChoices(payload);
  }

  /// 用户一开口（点选候选名或自己打字）就收起取名卡：答复已发出，卡不再有效。
  /// 仍在排队的卡一并丢弃，避免用户说完名字后又冒出一张过期的卡。
  void _settleNameCards() {
    _pendingNameCards.clear();
    for (int i = 0; i < messages.length; i++) {
      final ChatMessage m = messages[i];
      if (m.nameChoices == null || m.nameChoices!.isEmpty) continue;
      messages[i] = m.copyWith(nameChoices: const <String>[]);
    }
  }

  /// 把用户发图的本地图库文件名挂到对应消息（2026-11-22 隐私方案）。
  /// 落盘由 UI 层异步完成后回调；这里只做消息字段更新 + 重新持久化，
  /// 不影响发送主链路。找不到消息时静默跳过（消息可能已被清/删）。
  ///
  /// 2026-12-14：回调可能在用户切走线程之后才到（旁聊/主会话来回切），
  /// 只查当前激活线程会挂不上——这里按 messageId 扫全部线程桶。
  void attachLocalMedia(String messageId, List<String> paths) {
    if (paths.isEmpty) return;
    for (final List<ChatMessage> bucket in _sessionMessages.values) {
      final int idx = bucket.indexWhere((m) => m.messageId == messageId);
      if (idx < 0) continue;
      bucket[idx] = bucket[idx].copyWith(localMediaPaths: paths);
      _persist(bucket[idx]);
      notifyListeners();
      return;
    }
  }

  /// 消息落盘（fire-and-forget；失败静默，聊天主链路绝不因存储阻塞）。
  void _persist(ChatMessage message) {
    unawaited(
      _store.saveMessage(message).catchError((Object e) {
        debugPrint("[MobileChatController] 消息落盘失败: $e");
      }),
    );
  }

  /// 本地删除单条消息（2026-11-20 语音条长按菜单「删除」接线）：
  /// 从当前线程移除 + 本地历史落盘同步删除（fire-and-forget）。
  ///
  /// 2026-11-22 隐私/同步闭环：删除必须同步服务端 WAL 墓碑，否则换设备/重连
  /// 拉 ?full=1 时这条会从云端复活。走与桌面端相同的 delete-turn 接口。
  void removeMessage(String messageId) {
    // 删前取出原文与轮次锚点：WAL 的 messageId 是 user 消息的 id，助手泡要
    // 换算成锚点才能命中；text 供旧行（无 clientMessageId）兜底定位。
    String? userText;
    String? anchorId;
    final List<String> turnMessageIds = <String>[];
    try {
      final int idx =
          messages.indexWhere((ChatMessage m) => m.messageId == messageId);
      if (idx >= 0) {
        anchorId = turnAnchorOfMessage(messages[idx]);
        // 同一轮的全部消息 id（用户锚 + 助手分泡 + 语音条等派生泡）一并交给
        // 服务端记墓碑（2026-12-19）：此前只传锚 id，语音条按独立 messageId
        // 落 WAL，删轮后换设备回填会复活。
        final String anchor = anchorId ?? messages[idx].messageId;
        for (final ChatMessage m in messages) {
          final String? a = turnAnchorOfMessage(m);
          if (m.messageId == anchor || (a != null && a == anchor)) {
            if (m.messageId.isNotEmpty) turnMessageIds.add(m.messageId);
          }
        }
        // 按文本兜底只用于有轮次锚的旧轮次（旧行没有 clientMessageId）。主动消息
        // （明日预览 / 提醒 / 主动触达）不属于任何一轮，但它的气泡 id 就是服务端
        // 对话历史里的 messageId——只按 id 删，不拿正文去匹配，避免误删同文的其他消息。
        userText = anchorId != null ? messages[idx].text : null;
      }
    } catch (_) {}
    messages.removeWhere((ChatMessage m) => m.messageId == messageId);
    unawaited(
      _store.deleteMessage(messageId).catchError((Object e) {
        debugPrint("[MobileChatController] 消息删除落盘失败: $e");
      }),
    );
    unawaited(_notifyServerDeleteTurn(anchorId ?? messageId, userText,
        messageIds: turnMessageIds));
    notifyListeners();
  }

  /// 通知服务端删除单轮（chat thread 摘除 + WAL 墓碑）。失败不打断本地删除。
  Future<void> _notifyServerDeleteTurn(
      String userMessageId, String? userText,
      {List<String>? messageIds}) async {
    try {
      final String sessionId = _activeSessionKey == _mainSessionKey
          ? ApiConfig.effectiveActorId
          : _activeSessionKey;
      final http.Response res = await NbHttp.post(
        Uri.parse("${ApiConfig.httpBase}/api/chat-data/delete-turn"),
        headers: <String, String>{
          "Content-Type": "application/json",
          ...AccessCredentialStore.instance.authHeaders,
        },
        body: jsonEncode(<String, dynamic>{
          "sessionId": sessionId,
          "messageId": userMessageId,
          if (messageIds != null && messageIds.isNotEmpty)
            "messageIds": messageIds,
          if (userText != null && userText.trim().isNotEmpty)
            "text": userText.trim().length > 4000
                ? userText.trim().substring(0, 4000)
                : userText.trim(),
        }),
      ).timeout(const Duration(seconds: 10));
      if (res.statusCode != 200) {
        debugPrint(
            "[MobileChatController] delete-turn HTTP ${res.statusCode}: ${res.body}");
      }
    } catch (e) {
      debugPrint("[MobileChatController] delete-turn 请求失败: $e");
    }
  }

  /// 服务端线程历史拉取（2026-12-14 统一消息日志）：所有线程（主会话 /
  /// 旁聊 / 笔记）都从同一份 WAL 回放——入口即写、按服务端序号收口。
  /// - 有游标：只拉序号更大的新轮次，`hasMore` 时用新游标连续追平；
  /// - 无游标（冷启动 / 换设备）：先取最近窗口 + 旧行，再从序号 0 向前
  ///   逐页扫到尾，全部轮次（含照片 URL）都能拉出。
  /// 按 user 锚去重后落本地。
  /// 服务端线程历史拉取入口：同一线程键共享在途 Future（2026-12-16）。
  ///
  /// 预加载先发起、进入再调一次时复用同一份请求并一起等待收口，不再出现
  /// 「见到 syncing 就返回 0 → 首帧空白 → 后台回来才跳出历史」。
  Future<int> _pullServerHistoryFor(String key) {
    final Future<int>? running = _serverHistoryInflight[key];
    if (running != null) return running;
    late final Future<int> job;
    job = _pullServerHistoryForImpl(key).whenComplete(() {
      if (identical(_serverHistoryInflight[key], job)) {
        _serverHistoryInflight.remove(key);
      }
    });
    _serverHistoryInflight[key] = job;
    return job;
  }

  Future<int> _pullServerHistoryForImpl(String key) async {
    // 凭据就绪门（2026-12-13 根修）：账号级同步必须等本机凭据加载完成。
    // 冷启动凭据未就绪时请求会以 guest 身份被服务端裁决（数据与账号隔离），
    // 拿到「200 + 空」后一旦被旧闸门当成功，空历史就永久固化。真正未登录
    // 的设备在 ensureLoaded 后仍无凭据，按 guest 视角继续（其数据本来就隔离）。
    await AccessCredentialStore.instance.ensureLoaded();
    final _ServerHistorySync sync = _syncStateFor(key);
    if (sync.phase == _ServerHistorySyncPhase.done) {
      return 0;
    }
    sync.phase = _ServerHistorySyncPhase.syncing;
    final bool isMain = key == _mainSessionKey;
    final String cursorPrefKey = _walSeqCursorPrefKeyFor(key);
    try {
      // 序号增量同步（2026-12-13，对齐主流 IM）：本地按线程持久化上次同步到的
      // 服务端序号，回前台/点通知只拉序号更大的轮次；无游标（冷启动/换设备/
      // 清数据）才全量。序号由服务端在落库时分配、严格递增，所以增量不依赖
      // 内容时间戳，也不需要重叠窗口；重复仍由合并层按 messageId/原文去重。
      // 一次性历史自愈重拉（2026-12-20）：旧版 App 可能已把游标推过被清理
      int? afterSeq =
          readHistorySeqCursor(await _store.getPreference(cursorPrefKey));
      // 两向同步模型（2026-12-21，对齐主流 IM）：首屏只取最近一页，更早的
      // 历史由用户上滑逐页翻（[loadOlderHistory]）。本地已有缓存 + 键值游标时
      // 直接用缓存秒开、只补前进增量；本地空（换设备/重装）或还没有游标
      // （从单向下拉的旧版本升级）才补一次首屏。
      final HistoryOlderCursor? storedOlderCursor = HistoryOlderCursor.decode(
          await _store.getPreference(_olderCursorPrefKeyFor(key)));
      final int localCount =
          (_sessionMessages[key] ?? const <ChatMessage>[]).length;
      final bool needFirstPage = localCount == 0 || storedOlderCursor == null;
      _olderCursor[key] = storedOlderCursor;
      final Object? storedHasMore =
          await _store.getPreference(_olderHasMorePrefKeyFor(key));
      _hasMoreOlder[key] = storedOlderCursor != null &&
          (storedHasMore is int
              ? storedHasMore != 0
              : storedHasMore == true || storedHasMore == "1");
      final List<dynamic> raw = <dynamic>[];
      bool resynced = false;
      bool firstPageDone = !needFirstPage;
      // 首屏 1 页 + 前进增量最多 historySyncMaxPages 页（追平新消息）。
      final int pageCap = historySyncMaxPages + 1;
      for (int page = 0; page < pageCap; page++) {
        final bool tailPage = !firstPageDone;
        final Uri uri = Uri.parse("${ApiConfig.httpBase}/api/chat-data/history")
            .replace(queryParameters: <String, String>{
          "userId": ApiConfig.effectiveActorId,
          "limit":
              "${tailPage ? historyFirstPageLimit : historyForwardPageLimit}",
          if (!isMain) "sessionId": key,
          "full": "1",
          if (!tailPage && afterSeq != null) "afterSeq": "$afterSeq",
        });
        final http.Response res = await NbHttp.get(uri,
                headers: AccessCredentialStore.instance.authHeaders)
            .timeout(const Duration(seconds: 15));
        if (res.statusCode != 200) {
          // 拉取失败必须退闸（2026-12-07「重开后最近一段历史迟迟不渲染」根修）：
          // 否则冷启动赶上网络不顺拉空一次，这段历史就只能等「掉线再重连」
          // 才有机会补——首连不做对账，WS 一次连上就永远缺着。退闸后由
          // ws_connected 分支的首连补偿立即重试（已成功则闸照常挡掉）。
          sync.phase = _ServerHistorySyncPhase.failed;
          _scheduleServerHistoryRetry(key);
          return 0;
        }
        final Map<String, dynamic> body =
            jsonDecode(res.body) as Map<String, dynamic>;
        // 身份回执校验（2026-12-13 根修，对齐主流多端同步）：服务端按凭据
        // 裁决身份并在响应里回显 actorId。若与本机期望身份不一致（典型：
        // 凭据未就绪被裁决成 guest / 换号后旧凭据），这次拉到的不是当前
        // 身份的历史——按失败处理，凭据就绪后重试，绝不能把别人的空/错
        // 数据当成功固化。
        final String expectedActor = AccessCredentialStore
                .instance.hasCredentials
            ? (AccessCredentialStore.instance.userId?.isNotEmpty ?? false)
                ? AccessCredentialStore.instance.userId!
                : ApiConfig.effectiveActorId
            : ApiConfig.effectiveActorId;
        final String echoedActor = body["actorId"]?.toString() ?? "";
        if (echoedActor.isNotEmpty && echoedActor != expectedActor) {
          debugPrint(
            "[MobileChatController] 历史响应身份回执不一致，按失败重试: "
            "expected=$expectedActor actual=$echoedActor",
          );
          // 遥测（2026-12-13 P1）：身份竞态/凭据异常的可视化信号，回归会先在
          // 面板显形而不是等用户报障。fail-open，不拖业务。
          ClientEventTelemetry.track(
            "history_identity_mismatch",
            props: <String, Object>{"kind": isMain ? "main" : "thread"},
          );
          sync.phase = _ServerHistorySyncPhase.failed;
          _scheduleServerHistoryRetry(key);
          return 0;
        }
        // 独立线程历史必须严格属于请求的会话键。服务端一旦把请求钉到别的线程
        // （周界身份改写 / 路由缺陷），合并进来的就是主会话历史，且
        // _mergeServerTurnsFor 会逐条 _persist 落盘，污染会永久留在这条线程里。
        // 宁可本次不回填，也不能把别人的对话写进新会话（2026-11-11 回归）。
        final String returnedSessionId = body["sessionId"]?.toString() ?? "";
        if (!isMain && returnedSessionId != key) {
          debugPrint(
            "[MobileChatController] 线程历史响应 sessionId 不匹配，丢弃: "
            "expected=$key actual=$returnedSessionId",
          );
          // 状态机收尾（2026-12-13）：置 failed 而非留在 syncing，让后续
          // 触发面（重连/前台）还能重试；不排定时重试——键归属错误重试无用。
          sync.phase = _ServerHistorySyncPhase.failed;
          return 0;
        }
        raw.addAll(body["messages"] as List<dynamic>? ?? const <dynamic>[]);

        final HistorySyncEnvelope env = parseHistorySyncEnvelope(body);
        // 服务端历史被重置（本机游标越过服务端最新序号）：作废游标，重新取首屏。
        if (env.resync && !resynced) {
          resynced = true;
          afterSeq = null;
          raw.clear();
          firstPageDone = false;
          await _store.savePreference(cursorPrefKey, 0);
          // 遥测（2026-12-13 P1）：游标与服务端序号出现缺口（服务端重置/换号/
          // 数据迁移），首屏重拉自愈。常态化非零说明游标生命周期有问题。
          ClientEventTelemetry.track(
            "history_cursor_gap_resync",
            props: <String, Object>{"kind": isMain ? "main" : "thread"},
          );
          continue;
        }
        // 删除 / 清空标记：别的设备删掉的轮次，本机一并移除。
        await _applyServerHistoryMarks(key, env);
        final int? nextAfterSeq = env.nextAfterSeq;
        if (tailPage) {
          // 旧服务端兼容（灰度期，2026-12-21）：响应里没有 hasMoreOlder 说明
          // 服务端还没上分页能力，此时只回最近一页会让换设备/清数据后「只剩
          // 最近 30 条」。用一次「从头窗口」兜底把历史补齐；新服务端不会走这里。
          if (!body.containsKey("hasMoreOlder")) {
            // 尾部页的窗口与「从头窗口」必然重叠，但**不能**清掉尾部页：
            // 存量超过兜底窗口上限（200×6）时，从头窗口覆盖不到最新的尾部。
            // 按行身份键去重，既保住尾部又不重复。
            final Set<String> legacySeen = <String>{
              for (final dynamic row in raw)
                if (row is Map<String, dynamic>) historyRowDedupeKey(row),
            };
            int legacyAfterSeq = 0;
            for (int i = 0; i < historySyncMaxPages; i++) {
              final Uri legacyUri =
                  Uri.parse("${ApiConfig.httpBase}/api/chat-data/history")
                      .replace(queryParameters: <String, String>{
                "userId": ApiConfig.effectiveActorId,
                "limit": "$historyForwardPageLimit",
                if (!isMain) "sessionId": key,
                "full": "1",
                "afterSeq": "$legacyAfterSeq",
              });
              final http.Response legacyRes = await NbHttp.get(legacyUri,
                      headers: AccessCredentialStore.instance.authHeaders)
                  .timeout(const Duration(seconds: 15));
              if (legacyRes.statusCode != 200) break;
              final Map<String, dynamic> legacyBody =
                  jsonDecode(legacyRes.body) as Map<String, dynamic>;
              // 兜底请求也必须过身份 / 线程归属校验：这条路径不进主循环的
              // 回执检查，漏掉就会把别的身份的窗口写进当前线程。
              final String legacyActor =
                  legacyBody["actorId"]?.toString() ?? "";
              if (legacyActor.isNotEmpty && legacyActor != expectedActor) {
                break;
              }
              final String legacySession =
                  legacyBody["sessionId"]?.toString() ?? "";
              if (!isMain && legacySession != key) break;
              final List<dynamic> legacyRows =
                  legacyBody["messages"] as List<dynamic>? ?? const <dynamic>[];
              for (final dynamic legacyRow in legacyRows) {
                if (legacyRow is! Map<String, dynamic>) continue;
                if (!legacySeen.add(historyRowDedupeKey(legacyRow))) continue;
                raw.add(legacyRow);
              }
              final HistorySyncEnvelope legacyEnv =
                  parseHistorySyncEnvelope(legacyBody);
              final int? legacyNext = legacyEnv.nextAfterSeq;
              if (!legacyEnv.hasMore ||
                  legacyNext == null ||
                  legacyNext <= legacyAfterSeq) {
                break;
              }
              legacyAfterSeq = legacyNext;
            }
          }
          // 首屏（2026-12-21，对齐主流 IM）：只记「更早一页」的游标，之后由
          // 用户上滑逐页翻。窗口尾序号仅作为前进增量的起点——更早的历史由
          // 键值游标负责，不能用它宣称「窗口之前都已同步」。
          await _persistOlderCursor(key, env);
          firstPageDone = true;
          if (nextAfterSeq != null && nextAfterSeq > (afterSeq ?? 0)) {
            afterSeq = nextAfterSeq;
            await _store.savePreference(cursorPrefKey, nextAfterSeq);
          }
          // 旧服务端不给序号：没有前进增量可做，首屏即完成。
          if (afterSeq == null) break;
          continue;
        }
        if (nextAfterSeq != null && nextAfterSeq > (afterSeq ?? 0)) {
          afterSeq = nextAfterSeq;
          await _store.savePreference(cursorPrefKey, nextAfterSeq);
        }
        // 还有未同步的轮次：用新的游标接着拉，连续追平（中间不漏轮次）。
        if (env.hasMore && nextAfterSeq != null) continue;
        break;
      }
      // 载荷解析走共享纯函数（2026-11-13）：与桌面端 main.dart 同一份实现，
      // 真·分绿泡轮逐泡建消息，重装后历史形态与当轮实时一致。
      final ParsedServerHistory parsed = parseServerHistoryMessages(
        raw: raw,
        sessionKey: key,
      );
      final List<ChatMessage> incoming = parsed.messages;
      // 分泡重建消息的 id 集合，供 _mergeServerTurnsFor 调整去重口径
      // （同文分泡是刻意形态，不互相吞并）。
      final Set<String> bubbleBackfillIds = <String>{
        for (int i = 0; i < incoming.length; i++)
          if (parsed.fromBubbles[i]) incoming[i].messageId,
      };
      if (incoming.isEmpty) {
        // 空成功守卫（2026-12-13 根修）：已登录设备的「200 + 空历史 + 本地
        // 也为空」不允许是终态——这正是「凭据竞态被裁决成 guest」「服务端
        // 瞬时异常」的表象。按失败重试（有退避上限）；本地已有内容或新建
        // 独立线程（天然为空）则正常收敛为 done。
        final bool localEmpty = (_sessionMessages[key] ?? const <ChatMessage>[]).isEmpty;
        if (isMain &&
            AccessCredentialStore.instance.hasCredentials &&
            localEmpty) {
          // 游标越过本地可见范围（2026-12-14 根修）：共享游标已被别的通道
          // （桌面根状态通道/上一会话）推进时，增量永远拉不到任何东西，
          // 重试只会反复空转。作废游标，下一次按全量冷启动重拉——「写入了
          // 就能被拉出」不依赖任何一方先到。
          if (afterSeq != null) {
            await _store.savePreference(cursorPrefKey, 0);
          }
          debugPrint(
            "[MobileChatController] 已登录但历史为空且本地也为空，按失败重试: $key",
          );
          // 遥测（2026-12-13 P1）：「空成功固化」是本根修覆盖的核心事故形态，
          // 单独计数便于区分「真没历史（新号）」与「同步链路异常」。
          ClientEventTelemetry.track(
            "history_empty_after_full",
            props: <String, Object>{
              "kind": "main",
              if (afterSeq != null) "cursorReset": true,
            },
          );
          sync.phase = _ServerHistorySyncPhase.failed;
          _scheduleServerHistoryRetry(key);
          return 0;
        }
        sync.phase = _ServerHistorySyncPhase.done;
        sync.retries = 0;
        return 0;
      }
      final int merged = _mergeServerTurnsFor(
        key,
        incoming,
        bubbleBackfillIds: bubbleBackfillIds,
        turnIndexOf: parsed.turnIndexOf,
      );
      sync.phase = _ServerHistorySyncPhase.done;
      sync.retries = 0;
      return merged;
    } catch (e) {
      debugPrint("[MobileChatController] 服务端历史拉取失败(跳过回填): $e");
      // 失败退闸：与上方非 200 同理，失败必须允许重试，否则启动时网络不顺
      // 拉空一次后这段历史要等下次断线重连才有机会补（首连不触发对账）。
      sync.phase = _ServerHistorySyncPhase.failed;
      _scheduleServerHistoryRetry(key);
      return 0;
    }
  }

  /// 「更早一页」游标与「还有更早」的持久化键（按 actor + 线程隔离）。
  String _olderHasMorePrefKeyFor(String key) =>
      "chat_older_has_more:${ApiConfig.effectiveActorId}:$key";

  /// 落盘「更早一页」的游标：重启后上滑沿用同一位置继续翻，不重下已翻过的页。
  Future<void> _persistOlderCursor(String key, HistorySyncEnvelope env) async {
    final HistoryOlderCursor? cursor = env.oldestCursor;
    if (cursor != null) {
      _olderCursor[key] = cursor;
      await _store.savePreference(_olderCursorPrefKeyFor(key), cursor.encode());
    }
    _hasMoreOlder[key] = env.hasMoreOlder;
    await _store.savePreference(
        _olderHasMorePrefKeyFor(key), env.hasMoreOlder ? 1 : 0);
  }

  /// 上滑加载更早一页（2026-12-21，对齐主流 IM 的历史分页）。
  ///
  /// - 每次固定 [historyOlderPageLimit] 条（服务端按整轮截，可能略多几条）；
  /// - 游标是键值（order/seq/index），翻页期间不断有新消息落库也不会错位；
  /// - 翻到头（hasMoreOlder=false）后置位，之后不再发请求；
  /// - 与首屏/增量共用 [_mergeServerTurnsFor]：按 messageId 幂等去重，
  ///   重复页只补缺、不产生双份；旧服务端不认 before* 时直接收敛为「没有了」。
  Future<int> loadOlderHistory({String? threadKey}) async {
    final String key = (threadKey ?? _activeSessionKey).trim();
    if (key.isEmpty) return 0;
    if (_olderLoading[key] == true) return 0;
    if (_hasMoreOlder[key] != true) return 0;
    final HistoryOlderCursor? cursor = _olderCursor[key];
    if (cursor == null) return 0;
    _olderLoading[key] = true;
    notifyListeners();
    int mergedTotal = 0;
    try {
      await AccessCredentialStore.instance.ensureLoaded();
      final bool isMain = key == _mainSessionKey;
      // 整页都已在本地时继续往前翻（升级前已缓存全量历史的老用户）：否则
      // 用户滑到本地缓存尽头会「看不到任何变化」，以为历史断在这里。
      for (int guard = 0; guard < _olderSkipCachedMaxPages; guard++) {
        final HistoryOlderCursor? cursor = _olderCursor[key];
        if (cursor == null || _hasMoreOlder[key] != true) break;
        final Uri uri = Uri.parse("${ApiConfig.httpBase}/api/chat-data/history")
            .replace(queryParameters: <String, String>{
          "userId": ApiConfig.effectiveActorId,
          "limit": "$historyOlderPageLimit",
          if (!isMain) "sessionId": key,
          "full": "1",
          ...cursor.toQuery(),
        });
        final http.Response res = await NbHttp.get(uri,
                headers: AccessCredentialStore.instance.authHeaders)
            .timeout(const Duration(seconds: 15));
        if (res.statusCode != 200) break;
        final Map<String, dynamic> body =
            jsonDecode(res.body) as Map<String, dynamic>;
        // 身份 / 线程归属回执校验（与首屏同一套，防止翻页翻到别人的线程）：
        // 身份不一致或线程不匹配时丢弃本页，不写进本地库。
        final String expectedActor =
            AccessCredentialStore.instance.hasCredentials &&
                    (AccessCredentialStore.instance.userId?.isNotEmpty ?? false)
                ? AccessCredentialStore.instance.userId!
                : ApiConfig.effectiveActorId;
        final String echoedActor = body["actorId"]?.toString() ?? "";
        if (echoedActor.isNotEmpty && echoedActor != expectedActor) break;
        final String returnedSessionId = body["sessionId"]?.toString() ?? "";
        if (!isMain && returnedSessionId != key) break;
        final List<dynamic> raw =
            body["messages"] as List<dynamic>? ?? const <dynamic>[];
        final HistorySyncEnvelope env = parseHistorySyncEnvelope(body);
        final ParsedServerHistory parsed =
            parseServerHistoryMessages(raw: raw, sessionKey: key);
        final Set<String> bubbleBackfillIds = <String>{
          for (int i = 0; i < parsed.messages.length; i++)
            if (parsed.fromBubbles[i]) parsed.messages[i].messageId,
        };
        final int merged = _mergeServerTurnsFor(
          key,
          parsed.messages,
          bubbleBackfillIds: bubbleBackfillIds,
          turnIndexOf: parsed.turnIndexOf,
        );
        // 服务端说没有了就置位；旧服务端不回 hasMoreOlder 时也收敛（否则上滑
        // 会无限重试同一页）。游标不动 → 下次调用直接返回 0。
        await _persistOlderCursor(key, env);
        mergedTotal += merged;
        if (merged > 0) {
          // 「优先本地为主」（2026-12-21）：翻出来的更早历史要就地归档其
          // 图片/语音。服务端窗口只有 30 天，翻到过却没落本地的媒体，
          // 窗口一过就永久没有副本了。预热幂等，已归档的直接跳过。
          _warmHistoryMedia(parsed.messages);
          break;
        }
      }
      return mergedTotal;
    } catch (e) {
      debugPrint("[MobileChatController] 加载更早历史失败: $e");
      return mergedTotal;
    } finally {
      _olderLoading[key] = false;
      notifyListeners();
    }
  }

  /// 「整页都已在本地」时一次调用最多往前跳过几页（防止循环拉爆）。
  static const int _olderSkipCachedMaxPages = 8;

  /// 同步失败退避重试（2026-12-13 根修）：2s / 4s / 8s 三次，封顶后交给
  /// 既有触发面（回前台 / WS 重连补偿 / 点通知对账）。成功后计数清零。
  static const int _serverHistorySyncMaxRetries = 3;

  void _scheduleServerHistoryRetry(String key) {
    final _ServerHistorySync sync = _syncStateFor(key);
    if (sync.retries >= _serverHistorySyncMaxRetries) return;
    sync.retries += 1;
    final int delaySec = 2 << (sync.retries - 1);
    unawaited(Future<void>.delayed(Duration(seconds: delaySec)).then((_) {
      if (_disposed) return;
      final _ServerHistorySync cur = _syncStateFor(key);
      if (cur.phase == _ServerHistorySyncPhase.done ||
          cur.phase == _ServerHistorySyncPhase.syncing) {
        return;
      }
      unawaited(_pullServerHistoryFor(key));
    }));
  }

  /// 凭据变更回调（2026-12-13 根修）：登录 / 换号 / 登出后，guest 期间的
  /// 同步状态全部作废，按新身份重新对账（否则登录后账号历史永远不回填）。
  void _onCredentialsChanged() {
    if (_disposed) return;
    _serverHistorySync.clear();
    _serverHistoryInflight.clear();
    unawaited(_pullServerHistory());
  }

  /// 应用服务端下发的删除 / 清空标记（2026-12-13，对齐主流 IM 的多端删除同步）。
  ///
  /// 只作用于主会话（WAL 的标记就是主会话线程的）。[deletedTurnIds] 是被删掉的
  /// 轮次的用户消息锚 id：命中锚本身的用户泡、以及换算后锚点相同的助手泡，
  /// 一并从当前线程与本地库移除（不回通知服务端，那是它告诉我们的）。
  /// [clearedAt] 是别的设备「清空历史」的时间点，只应用比本机已应用过更新的那一次。
  Future<void> _applyServerHistoryMarks(
      String key, HistorySyncEnvelope env) async {
    if (key != _mainSessionKey) return;
    bool changed = false;
    final Set<String> deleted = env.deletedTurnIds.toSet();
    final int appliedClearedAt =
        readHistorySeqCursor(await _store.getPreference(_walClearedAtPrefKey)) ??
            0;
    final int clearBefore =
        env.clearedAt > appliedClearedAt ? env.clearedAt : 0;
    if (deleted.isNotEmpty || clearBefore > 0) {
      final List<String> doomed = <String>[];
      for (final ChatMessage m in messages) {
        final String? anchor = turnAnchorOfMessage(m);
        final bool hit = deleted.contains(m.messageId) ||
            (anchor != null && deleted.contains(anchor)) ||
            (clearBefore > 0 && chatMessageTimelineKey(m) <= clearBefore);
        if (hit) doomed.add(m.messageId);
      }
      for (final String id in doomed) {
        messages.removeWhere((ChatMessage m) => m.messageId == id);
        await _store.deleteMessage(id).catchError((Object e) {
          debugPrint("[MobileChatController] 同步删除落盘失败: $e");
        });
        changed = true;
      }
    }
    if (clearBefore > appliedClearedAt && appliedClearedAt != clearBefore) {
      await _store.savePreference(_walClearedAtPrefKey, clearBefore);
    }
    if (changed) notifyListeners();
  }

  /// 兼容入口：主会话首次启动加载；重连对账复用（返回回填条数）。
  Future<int> _pullServerHistory() async {
    final int backfilled = await _pullServerHistoryFor(_mainSessionKey);
    // WAL 回填后，之前找不到 messageId 的 card.update 现在可以原地换卡了。
    if (_pendingPushedCardUpdates.isNotEmpty) {
      final List<Map<String, dynamic>> cards =
          List<Map<String, dynamic>>.of(_pendingPushedCardUpdates);
      _pendingPushedCardUpdates.clear();
      for (final Map<String, dynamic> card in cards) {
        _applyCardUpdate(card);
      }
    }
    // 权威消息已合入：移除点通知时先落的临时气泡（同源 messageId 已存在才移）。
    _dropProvisionalMessages();
    return backfilled;
  }

  /// 统一「推送 → 对话历史」入口（2026-12-09 用户定调）：
  /// 点通知 / 回前台时强制做一次服务端 WAL 对账，保证**所有推送过的内容**都能
  /// 从历史里被拉出来——即使厂商推送是通知型（原生透传队列为空）、透传丢帧、
  /// 或进程被杀时队列已被系统取走。
  ///
  /// 服务端已把每条主动内容写进 turn WAL（proactive-pipeline.recordSpoken /
  /// offline-event-pusher 的 appendProactiveTranscriptTurn），所以 WAL 是
  /// 「推送必达历史」的唯一兜底真相源。原生透传队列是第二条来源，由调用方
  /// 先 `_drainPushedInbox` 写穿；两条来源在 [_mergeServerTurnsFor] /
  /// [ingestPushedMessages] 里按 messageId / 正文去重，不会双份。
  Future<void> syncPushedHistory() async {
    // 强制清闸：首启拉过一次后闸会一直挡着，点通知时的对账不能再被它吞掉。
    // （2026-12-13 状态机化：done/failed 都允许本次对账重拉。）
    _syncStateFor(_mainSessionKey).phase = _ServerHistorySyncPhase.idle;
    await _pullServerHistory();
  }

  /// 点通知即时落流（2026-12-09 R3「点开即见」）：通知载荷自带稳定 messageId
  /// 与正文，先本地幂等 upsert 一条临时气泡立即渲染，不等网络；随后
  /// [syncPushedHistory] 增量对账拉到权威消息（含卡片/按钮）后，临时气泡由
  /// [_dropProvisionalMessages] 原地替换。临时气泡只存内存、不落盘，避免
  /// 对账失败时把残缺形态固化进历史。
  void upsertFromPushPayload(Map<String, dynamic> data) {
    // 账号隔离（2026-12-12）：推送载荷带 actorId 时先比对当前登录账号。
    // 同一台手机换号后，服务端旧归属的推送可能仍到达——绝不能把它写进
    // 当前账号的对话线程（用户隔离的第一道闸）。
    if (!_pushBelongsToCurrentActor(data)) return;
    final String mid =
        data["messageId"]?.toString() ?? data["deliveryId"]?.toString() ?? "";
    final String text = data["body"]?.toString().trim() ?? "";
    if (mid.isEmpty || text.isEmpty) return;
    final String provisionalId = "pending-push-$mid";
    if (_mainThreadMessages.any((ChatMessage m) =>
        m.messageId == mid || m.messageId == provisionalId)) {
      return;
    }
    final pushStamp = _timelineStamp(_mainSessionKey);
    _mainThreadMessages.add(ChatMessage(
      messageId: provisionalId,
      sessionId: _mainSessionKey,
      role: "assistant",
      text: text,
      timestamp: pushStamp.timestamp,
      order: pushStamp.order,
    ));
    notifyListeners();
  }

  /// 推送载荷是否属于当前登录账号（2026-12-12 用户隔离）。
  ///
  /// 缺省 actorId（旧服务端 / 旧透传帧）按当前账号处理，保持兼容；一旦带了
  /// 且与当前账号不一致，一律丢弃——绝不把别的账号的内容写进本账号线程。
  bool _pushBelongsToCurrentActor(Map<String, dynamic> data) {
    final String actorId = (data["actorId"] ?? "").toString().trim();
    if (actorId.isEmpty) return true;
    return actorId == ApiConfig.effectiveActorId;
  }

  /// 权威消息到达后移除对应临时气泡（只移「已有同源 messageId」的，避免
  /// 对账没拉到就提前消失）。
  void _dropProvisionalMessages() {
    const String prefix = "pending-push-";
    final Set<String> ids =
        _mainThreadMessages.map((ChatMessage m) => m.messageId).toSet();
    final int before = _mainThreadMessages.length;
    _mainThreadMessages.removeWhere((ChatMessage m) =>
        m.messageId.startsWith(prefix) &&
        ids.contains(m.messageId.substring(prefix.length)));
    if (_mainThreadMessages.length != before) notifyListeners();
  }

  /// 重连对账：补拉服务端历史并回填漏掉的轮次；App 在后台时把漏收的
  /// 回复/主动消息按最后一条补系统通知（横幅触达）。
  Future<void> _reconcileAfterReconnect() async {
    final int backfilled = await _pullServerHistory();
    if (backfilled <= 0) return;
    debugPrint("[MobileChatController] 重连对账回填 $backfilled 条漏收消息");
    final List<ChatMessage> list =
        _sessionMessages[_mainSessionKey] ?? const <ChatMessage>[];
    for (final ChatMessage m in list.reversed) {
      if (m.role == "assistant" && m.text.trim().isNotEmpty) {
        _notifyIfBackgrounded(title: "有新消息", body: m.text.trim());
        break;
      }
    }
  }

  /// 跨端回填合并（turn 级锚定去重）：
  /// - 锚 = 用户消息。服务端轮与本机重复的判定：clientMessageId 命中本地 id、
  ///   用户原文精确命中、纯图占位（服务端「（用户发送了…」↔ 本地「（见图）」）。
  /// - 助手消息随锚走：锚轮已存在 → 整轮跳过（分泡/塌缩形态差异不再制造双份）；
  ///   无锚的孤儿助手消息按正文包含关系去重后插入。
  /// - [bubbleBackfillIds]：服务端分泡对账数组重建的消息 id（2026-11-13）。
  ///   这些消息跳过「批量内精确文本去重」，且包含去重只对回填前已存在的本地
  ///   消息做——同轮两个分泡恰好同文（如「好。」「好。」连发）或互为片段
  ///   是刻意形态，必须逐泡都落屏。
  /// - 插入位置按时间戳落位，回填后逐条写进本地 store（下次启动直接命中）。
  /// 返回实际回填（新增落盘）的消息条数——重连对账据此判断有无漏收。
  int _mergeServerTurnsFor(
    String key,
    List<ChatMessage> incoming, {
    Set<String> bubbleBackfillIds = const <String>{},
    List<int> turnIndexOf = const <int>[],
  }) {
    final List<ChatMessage> target = _sessionMessages.putIfAbsent(
      key,
      () => <ChatMessage>[],
    );
    // 切轮（2026-12-07 根修）：轮边界以服务端原始 turn 序号为准。
    // 旧实现「user 起新轮、其余 appends 到上一轮」会把无用户锚的主动消息
    // （明日预览 / 语音条 / 主动提醒）粘到前一轮上——前一轮本地已存在就
    // 整轮 continue，卡片被一起吞掉：通知弹了、点进对话看不到内容。
    // turnIndexOf 缺失（旧调用方）时回退按 role 切轮，行为与升级前一致。
    final bool hasTurnIndex = turnIndexOf.length == incoming.length;
    final List<List<ChatMessage>> turns = <List<ChatMessage>>[];
    int lastTurnIndex = -1;
    for (int i = 0; i < incoming.length; i++) {
      final ChatMessage m = incoming[i];
      if (!hasTurnIndex) {
        if (m.role == "user" || turns.isEmpty) {
          turns.add(<ChatMessage>[m]);
        } else {
          turns.last.add(m);
        }
        continue;
      }
      final int t = turnIndexOf[i];
      if (turns.isEmpty || t != lastTurnIndex) {
        turns.add(<ChatMessage>[m]);
        lastTurnIndex = t;
      } else {
        turns.last.add(m);
      }
    }

    final Set<String> localUserIds = <String>{};
    final Set<String> localUserTexts = <String>{};
    final Set<String> localAssistantIds = <String>{};
    final List<ChatMessage> localAssistants = <ChatMessage>[];
    for (final ChatMessage m in target) {
      if (m.role == "user") {
        localUserIds.add(m.messageId);
        localUserTexts.add(m.text.trim());
      } else if (m.role == "assistant") {
        // 纯媒体卡轮正文为空（工具只产图），仍要按 messageId 记住它——
        // 否则重连对账会把同一条图片消息再插一遍。
        if (m.messageId.isNotEmpty) localAssistantIds.add(m.messageId);
        if (m.text.trim().isNotEmpty) localAssistants.add(m);
      }
    }
    final Set<String> backfilledAssistantTexts = <String>{};
    // 回填批次开始前已存在的本地助手消息条数：分泡回填消息的包含去重只
    // 对这个前缀范围做（批次内新插入的分泡不算——同文/互为片段是刻意形态）。
    final int preexistingAssistantCount = localAssistants.length;

    // 锚 id 是否权威（服务端/客户端真实消息 id）。旧线程存储兜底生成的历史 id
    // 以 hist- 开头，只有这种才允许按原文兜底匹配；新 WAL 轮次一律按 id 对齐。
    bool isAuthoritativeAnchorId(String id) =>
        id.isNotEmpty && !id.startsWith("hist-");

    bool turnExistsLocally(List<ChatMessage> turn) {
      final ChatMessage anchor = turn.first;
      if (anchor.role != "user") return false;
      final String anchorId = anchor.messageId.trim();
      final String anchorText = anchor.text.trim();
      if (anchorId.isNotEmpty && localUserIds.contains(anchorId)) return true;
      // 权威锚 id 匹配不上就是新的一轮：同一句「在吗/嗯」发过多次是不同轮，
      // 按文本兜底会把新轮误判成已存在 → 它的回复永远不回填（2026-12-19 根修）。
      if (isAuthoritativeAnchorId(anchorId)) return false;
      if (anchorText.isNotEmpty && localUserTexts.contains(anchorText)) {
        return true;
      }
      // 纯图轮：本地气泡文案与服务端视觉占位文案不同，视为同一轮
      if (anchorText == "（见图）" && localUserTexts.any((t) => t == "（见图）")) {
        return true;
      }
      return false;
    }

    List<ChatMessage> localTurnOf(ChatMessage anchor) {
      int start = -1;
      final String anchorId = anchor.messageId.trim();
      if (anchorId.isNotEmpty) {
        start = target.indexWhere(
          (m) => m.role == "user" && m.messageId == anchorId,
        );
      }
      // 权威 id 没命中 = 这轮本地没有；按文本兜底只会指到历史里同文的另一轮，
      // 把本轮回复补到旧轮下面（2026-12-19 根修）。只有 hist- 旧行才按文本找。
      if (start < 0 && !isAuthoritativeAnchorId(anchorId)) {
        start = target.indexWhere(
          (m) => m.role == "user" && m.text.trim() == anchor.text.trim(),
        );
      }
      if (start < 0) return const <ChatMessage>[];
      int end = target.indexWhere((m) => m.role == "user", start + 1);
      if (end < 0) end = target.length;
      return target.sublist(start, end);
    }

    // 分泡 id 与单泡基础 id 等价：`assistant-<mid>-bN` ↔ `assistant-<mid>`。
    // 旧版历史回填把单泡存成基础 id，新版实时/回填均为 `-bN`，两侧互认防重复。
    final RegExp bubbleSuffixRe = RegExp(r"(?:-b\d+|-bf|-hist-\d+)$");
    bool assistantIdMatchesLocal(String id) {
      if (id.isEmpty) return false;
      if (localAssistantIds.contains(id)) return true;
      final String base = id.replaceFirst(bubbleSuffixRe, "");
      if (base != id && localAssistantIds.contains(base)) return true;
      for (final String lid in localAssistantIds) {
        if (lid.replaceFirst(bubbleSuffixRe, "") == id) return true;
      }
      return false;
    }

    bool assistantKnown(ChatMessage m, {ChatMessage? anchor}) {
      final String text = m.text.trim();
      // 透传写穿已用服务端 messageId 落过同一条：历史回填不再插双份。
      if (m.messageId.isNotEmpty && assistantIdMatchesLocal(m.messageId))
        return true;
      // 纯媒体卡轮正文为空：不能按文本判重（所有空正文都会被看成同一条），
      // 是否重复交给上面的轮锚 / messageId 判定。
      if (text.isEmpty) {
        return false;
      }
      // 带结构化卡的历史消息是权威呈现（2026-12-12 明日预览卡片根修）：
      // 推送点开先用正文落了 pending-push-* 临时泡时，下面的「正文包含」
      // 会把权威卡整条判重跳过——通知弹了、点进去只有一句话、没有卡片。
      // 结构化差异不靠正文判重，只认 messageId（同 id 由 upgrade 路径原地升级）。
      if (m.eveningDigest != null ||
          m.summaryCard != null ||
          (m.mediaCards?.isNotEmpty ?? false)) {
        return false;
      }
      final bool fromBubbles = bubbleBackfillIds.contains(m.messageId);
      // 分泡回填消息跳过批量内精确文本去重：同文分泡是刻意形态，逐泡都要落。
      if (!fromBubbles && backfilledAssistantTexts.contains(text)) return true;
      // 注：不再拿「助手正文 == 某条用户原文」判重——同文问答会被整条吞掉（2026-12-19）。
      Iterable<ChatMessage> dedupeScope = fromBubbles
          ? localAssistants.take(preexistingAssistantCount)
          : localAssistants;
      // 包含关系去重只认同一轮内的本地助手消息：跨轮比较会把「同一句话问两遍
      // → 同样的短回复」第二条误判为重复吞掉（2026-12-19 根修）。权威锚的新轮
      // 本地没有任何同轮消息，直接不做包含去重，只认 messageId 精确命中。
      if (anchor != null) {
        final Iterable<ChatMessage> sameTurn = localTurnOf(anchor)
            .where((x) => x.role == "assistant" && x.text.trim().isNotEmpty);
        dedupeScope = isAuthoritativeAnchorId(anchor.messageId.trim())
            ? sameTurn
            : sameTurn.isNotEmpty
                ? sameTurn
                : dedupeScope;
      }
      for (final ChatMessage local in dedupeScope) {
        final String lt = local.text.trim();
        // 包含关系去重：服务端合并正文 ↔ 本地分泡互为片段时视为同一条回复
        if (lt.length >= 8 && text.contains(lt)) return true;
        if (text.length >= 8 && lt.contains(text)) return true;
      }
      return false;
    }

    void insertByTimestamp(ChatMessage m) {
      // 名称沿用旧调用点，实际已统一为服务端 order / timestamp 同一比较器。
      final int idx = chatMessageInsertIndex(target, m);
      target.insert(idx, m);
      _persist(m);
    }

    // 存量错序修复（2026-12-16 语音条顺序根修）：旧版本把「先语音后文字」
// 落成 [文字, 语音条...]（本地文字 timestamp 仍是占位泡创建时刻，早于
// 语音条）。服务端回填的正文 ts 已改为正文实际出现时刻（晚于语音条）时，
// 把正文按权威 ts 挪到语音条后面，老对话重开也能自愈，而不是只修新消息。
    bool repairAssistantOrderAfterVoice(ChatMessage incoming) {
      if (incoming.role != "assistant" ||
          incoming.messageId.isEmpty ||
          incoming.text.trim().isEmpty) {
        return false;
      }
      final int idx =
          target.indexWhere((m) => m.messageId == incoming.messageId);
      if (idx < 0) return false;
      final ChatMessage local = target[idx];
      if (chatMessageTimelineKey(incoming) <= chatMessageTimelineKey(local)) {
        return false;
      }
      int end = target.indexWhere((m) => m.role == "user", idx + 1);
      if (end < 0) end = target.length;
      bool hasEarlierVoiceAfter = false;
      for (int i = idx + 1; i < end; i++) {
        final ChatMessage m = target[i];
        if (m.contentType == "audio" &&
            chatMessageTimelineKey(m) <= chatMessageTimelineKey(incoming)) {
          hasEarlierVoiceAfter = true;
          break;
        }
      }
      if (!hasEarlierVoiceAfter) return false;
      final ChatMessage moved = local.copyWith(
        timestamp: incoming.timestamp,
        order: incoming.order ?? chatMessageTimelineKey(incoming),
      );
      target.removeAt(idx);
      target.insert(chatMessageInsertIndex(target, moved), moved);
      _persist(moved);
      return true;
    }

    // 统一时间线对齐（2026-12-16）：实时落屏的本地消息可能只有本地占位
    // order，历史回填拿到服务端权威 order 后原地同步并重新按统一比较器落位。
    bool syncAssistantTimelineFromHistory(ChatMessage incoming) {
      if (incoming.role != "assistant" || incoming.messageId.isEmpty) {
        return false;
      }
      final int idx =
          target.indexWhere((m) => m.messageId == incoming.messageId);
      if (idx < 0) return false;
      final ChatMessage local = target[idx];
      final int? incomingOrder = incoming.order;
      if (incomingOrder == null) return false;
      if (local.order == incomingOrder &&
          local.timestamp == incoming.timestamp) {
        return false;
      }
      final ChatMessage synced = local.copyWith(
        order: incomingOrder,
        timestamp: incoming.timestamp,
      );
      target.removeAt(idx);
      target.insert(chatMessageInsertIndex(target, synced), synced);
      _persist(synced);
      return true;
    }

    // 历史补卡（2026-12-10）：本地已存在该轮用户消息时，旧实现直接 continue，
    // 服务端 assistantText 里的卡片标记再也进不来。旁聊重启后本地若只存了
    // 正文（旧版 replyBlocks 未落盘），卡片就永久消失。这里在「本地该轮没有
    // 任何结构化卡块」时，把服务端卡标记补到末条助手正文并落盘。
    final RegExp cardBlockRe =
        RegExp(r"\[AGENT_RESULT_CARD_START\][\s\S]*?\[AGENT_RESULT_CARD_END\]");

    bool repairTurnCards(List<ChatMessage> turn) {
      if (turn.isEmpty || turn.first.role != "user") return false;
      final List<String> incomingBlocks = <String>[];
      for (final ChatMessage m in turn) {
        if (m.role != "assistant") continue;
        for (final RegExpMatch match in cardBlockRe.allMatches(m.text)) {
          final String block = match.group(0)?.trim() ?? "";
          if (block.isNotEmpty) incomingBlocks.add(block);
        }
      }
      if (incomingBlocks.isEmpty) return false;
      final List<ChatMessage> localTurn = localTurnOf(turn.first);
      final List<ChatMessage> localAssistants = localTurn
          .where((m) => m.role == "assistant" && m.text.trim().isNotEmpty)
          .toList();
      if (localAssistants.isEmpty) {
        // 本地只剩用户泡：整条助手回复（含卡）补插
        bool inserted = false;
        for (final ChatMessage m in turn) {
          if (m.role != "assistant" || m.text.trim().isEmpty) continue;
          insertByTimestamp(m);
          inserted = true;
        }
        return inserted;
      }
      // 已有结构化卡块（信封/渲染/旧帧）说明卡没丢，不能重复补
      final bool hasStructuredCards = localAssistants.any(
        (m) =>
            (m.envelopeBlocks?.isNotEmpty ?? false) ||
            (m.replyBlocks?.isNotEmpty ?? false) ||
            (m.renderBlocks?.isNotEmpty ?? false),
      );
      if (hasStructuredCards) return false;
      final String localText = localAssistants.map((m) => m.text).join("\n");
      final List<String> missing =
          incomingBlocks.where((b) => !localText.contains(b)).toList();
      if (missing.isEmpty) return false;
      final ChatMessage last = localAssistants.last;
      final int idx = target.indexWhere((m) => m.messageId == last.messageId);
      if (idx < 0) return false;
      final ChatMessage updated =
          last.copyWith(text: "${last.text}\n\n${missing.join("\n\n")}");
      target[idx] = updated;
      _persist(updated);
      return true;
    }

    // 同 id 的历史权威版本比本地纯文本版本结构化更全时原地升级（2026-12-12）：
    // 明日预览此前先以纯文本落过（推送正文/旧帧），历史回填的 eveningDigest
    // 被 messageId 判重挡在外面，卡片永远不出现。只在本地缺结构化字段时升级，
    // 不覆盖已定稿的正文。
    bool upgradeAssistantInPlace(ChatMessage incoming) {
      if (incoming.role != "assistant" || incoming.messageId.isEmpty) {
        return false;
      }
      final int idx =
          target.indexWhere((m) => m.messageId == incoming.messageId);
      if (idx < 0) return false;
      final ChatMessage local = target[idx];
      final bool needDigest =
          local.eveningDigest == null && incoming.eveningDigest != null;
      final bool needSummary =
          local.summaryCard == null && incoming.summaryCard != null;
      final bool needMedia = (local.mediaCards?.isEmpty ?? true) &&
          (incoming.mediaCards?.isNotEmpty ?? false);
      // 同 id = 同一条消息，服务端定稿正文比本地长（流式半截/旧帧截断）时
      // 以服务端为准原地升级——这是按消息 id 去重的主路径，不再靠文本包含。
      final bool needText =
          incoming.text.trim().length > local.text.trim().length;
      if (!needDigest && !needSummary && !needMedia && !needText) return false;
      final ChatMessage upgraded = local.copyWith(
        text: incoming.text.trim().length > local.text.trim().length
            ? incoming.text
            : local.text,
        contentType: needDigest ? "evening_digest" : local.contentType,
        eveningDigest: needDigest ? incoming.eveningDigest : null,
        summaryCard: needSummary ? incoming.summaryCard : null,
        mediaCards: needMedia ? incoming.mediaCards : null,
        // 服务端历史带权威时间线顺序时一并同步，升级后按统一比较器归位。
        order: incoming.order ?? local.order,
        timestamp: incoming.order != null ? incoming.timestamp : local.timestamp,
      );
      if (chatMessageTimelineKey(upgraded) != chatMessageTimelineKey(local)) {
        target.removeAt(idx);
        target.insert(chatMessageInsertIndex(target, upgraded), upgraded);
      } else {
        target[idx] = upgraded;
      }
      _persist(upgraded);
      return true;
    }

    // 半截回复升级（2026-12-14 统一消息日志）：「本地流式中途被杀留下半截、
    // 服务端定稿包含这半截」会被 assistantKnown 的包含关系判成重复直接跳过，
    // 纯文本又没有升级路径——最简单的一句回复也会永远停在半截（被吞一句）。
    // 只升级「时间上紧邻本条的更短本地泡」，避免跨轮误覆盖。
    bool upgradePartialAssistant(ChatMessage incoming) {
      if (incoming.role != "assistant") return false;
      final String text = incoming.text.trim();
      if (text.length < 8) return false;
      int best = -1;
      int candidates = 0;
      for (int i = 0; i < target.length; i++) {
        final ChatMessage local = target[i];
        if (local.role != "assistant") continue;
        final String lt = local.text.trim();
        if (lt.length < 4 || lt.length >= text.length) continue;
        if (!text.contains(lt)) continue;
        if (chatMessageTimelineKey(local) > chatMessageTimelineKey(incoming)) {
          continue;
        }
        if (chatMessageTimelineKey(incoming) - chatMessageTimelineKey(local) >
            10 * 60 * 1000) {
          continue;
        }
        candidates += 1;
        best = i;
      }
      // 同窗多条被包含的本地泡 = 刻意分泡（合并正文天然包含每一泡），
      // 整段覆盖会抹掉分泡形态，宁可不升级。
      if (best < 0 || candidates > 1) return false;
      final ChatMessage upgraded = target[best].copyWith(
        text: incoming.text,
        order: incoming.order ?? target[best].order,
        timestamp:
            incoming.order != null ? incoming.timestamp : target[best].timestamp,
      );
      target[best] = upgraded;
      _persist(upgraded);
      return true;
    }

    // 用户照片回填（2026-12-14 统一消息日志）：本地该轮用户泡缺图（旧版本
    // 未落 URLs / 换设备后本机 sent_media 被系统清理）时，用服务端 WAL 行随行
    // 的 userImageUrls 补齐——「照片发出去了、重开又没了」的恢复路径。
    bool repairTurnUserImages(List<ChatMessage> turn) {
      if (turn.isEmpty || turn.first.role != "user") return false;
      final ChatMessage anchor = turn.first;
      final List<String> urls = anchor.userImageUrls;
      if (urls.isEmpty) return false;
      int idx = -1;
      if (anchor.messageId.isNotEmpty) {
        idx = target.indexWhere(
            (ChatMessage m) => m.role == "user" && m.messageId == anchor.messageId);
      }
      final String anchorText = anchor.text.trim();
      if (idx < 0 && anchorText.isNotEmpty) {
        idx = target.indexWhere(
            (ChatMessage m) => m.role == "user" && m.text.trim() == anchorText);
      }
      if (idx < 0) {
        // 纯图轮的本地占位文案（「（见图）」）与服务端落盘文案不同，按时间
        // 最近的未补图用户泡配对（多轮照片逐轮最近邻，不互相串图）。
        int best = -1;
        int bestDelta = 1 << 62;
        for (int i = 0; i < target.length; i++) {
          final ChatMessage m = target[i];
          if (m.role != "user" || m.userImageUrls.isNotEmpty) continue;
          final String t = m.text.trim();
          if (t.isNotEmpty && t != "（见图）" && !t.contains("发送了")) continue;
          final int delta =
              m.timestamp.difference(anchor.timestamp).inMilliseconds.abs();
          if (delta < bestDelta) {
            bestDelta = delta;
            best = i;
          }
        }
        // 只在同一轮的时间窗口内配对（跨轮次太远宁可不补，避免张冠李戴）
        if (best >= 0 && bestDelta <= 10 * 60 * 1000) idx = best;
      }
      if (idx < 0) return false;
      final ChatMessage local = target[idx];
      final bool needUrls = local.userImageUrls.isEmpty;
      final bool needCount = local.attachmentImageCount < urls.length;
      if (!needUrls && !needCount) return false;
      final ChatMessage repaired = local.copyWith(
        userImageUrls: needUrls ? urls : null,
        attachmentImageCount:
            needCount ? urls.length : local.attachmentImageCount,
      );
      target[idx] = repaired;
      _persist(repaired);
      return true;
    }

    // 回复回填（2026-12-14 统一消息日志）：本地该轮只剩用户泡（杀进程/断流/
    // 旧版本没落回复）时，整轮 continue 会把服务端的助手回复整句吞掉。
    bool repairTurnAssistantReplies(List<ChatMessage> turn) {
      if (turn.isEmpty || turn.first.role != "user") return false;
      final List<ChatMessage> incoming = turn.where((m) {
        if (m.role != "assistant") return false;
        return m.text.trim().isNotEmpty ||
            (m.mediaCards?.isNotEmpty ?? false) ||
            m.eveningDigest != null ||
            m.summaryCard != null;
      }).toList();
      if (incoming.isEmpty) return false;
      final List<ChatMessage> localTurn = localTurnOf(turn.first);
      final List<ChatMessage> localAssistants =
          localTurn.where((m) => m.role == "assistant").toList();
      if (localAssistants.isEmpty) {
        // 本地只剩用户泡：把整轮回复（含纯媒体卡回复）补插落盘
        for (final ChatMessage m in incoming) {
          insertByTimestamp(m);
        }
        return true;
      }
      final List<ChatMessage> localTexts = localAssistants
          .where((m) => m.text.trim().isNotEmpty)
          .toList();
      if (localTexts.isEmpty) {
        // 本地只有纯媒体泡：补正文回复（媒体回复本地已有，不重复插）
        bool inserted = false;
        for (final ChatMessage m in incoming) {
          final bool hasText = m.text.trim().isNotEmpty ||
              m.eveningDigest != null ||
              m.summaryCard != null;
          if (!hasText) continue;
          insertByTimestamp(m);
          inserted = true;
        }
        return inserted;
      }
      final String localJoined =
          localTexts.map((m) => m.text.trim()).join("\n\n");
      final String serverJoined = incoming
          .where((m) => m.text.trim().isNotEmpty)
          .map((m) => m.text.trim())
          .join("\n\n");
      if (serverJoined.isEmpty) return false;
      if (localJoined == serverJoined) return false;
      if (localJoined.length < serverJoined.length &&
          serverJoined.contains(localJoined)) {
        // 单泡且本地正文是服务端定稿的严格前缀：流式中途被杀留下的半截
        // 回复 → 以服务端定稿为准升级（多泡拼接形态不整泡覆盖）
        if (localTexts.length == 1 && localJoined.length >= 4) {
          final ChatMessage last = localTexts.single;
          final int idx = target.indexOf(last);
          if (idx < 0) return false;
          final ChatMessage upgraded = last.copyWith(text: serverJoined);
          target[idx] = upgraded;
          _persist(upgraded);
          return true;
        }
        return false;
      }
      if (serverJoined.contains(localJoined) ||
          localJoined.contains(serverJoined)) {
        return false;
      }
      // 完全不相交：把本地没有的回复补插（同一次回填内逐条判包含关系）
      bool inserted = false;
      for (final ChatMessage m in incoming) {
        final String t = m.text.trim();
        if (t.isNotEmpty &&
            (localJoined.contains(t) || t.contains(localJoined))) {
          continue;
        }
        insertByTimestamp(m);
        inserted = true;
      }
      return inserted;
    }

    bool mutated = false;
    int insertedCount = 0;
    // 助手消息 id → 所属轮的用户锚 id：`assistant-<uid>` / `assistant-<uid>-bN`。
    // 服务端每个 raw item 各自成组，助手独立成行（分泡/语音轮垫话/主动消息）时
    // turn 里没有 user 锚；从消息 id 反推用户锚，才能在本地定位到同一轮做去重。
    // 旧实现把助手自己当锚传给 assistantKnown，localTurnOf 找「同 id 的用户消息」
    // 永远落空 → 去重范围变空集 → 重启后同一句话多渲染一遍（2026-12-20 根修）。
    String userAnchorIdOfAssistant(String assistantId) {
      if (!assistantId.startsWith("assistant-")) return "";
      return assistantId
          .substring("assistant-".length)
          .replaceFirst(RegExp(r"(?:-b(f|\d+)|-hist-\d+)$"), "");
    }

    // 服务端已撤回的泡不在本地留残影（2026-12-20）：本批历史带了某个用户锚
    // uid 的权威记录，但该锚下没有任何助手成品（`assistant-<uid>` / `-bN`）——
    // 说明该轮服务端只有语音条等无正文回复（语音投递轮已在 done 前 stream_reset
    // 撤回垫话）。本地若还留着当时直播落盘的 `assistant-<uid>-bN` 垫话泡，一并
    // 清掉（对齐主流 IM：服务端撤回，历史拉回后各端都不再有这条）。
    final Set<String> authoritativeUserAnchors = <String>{};
    final Set<String> anchorsWithServerAssistant = <String>{};
    for (final ChatMessage m in incoming) {
      if (m.role == "user" && m.messageId.isNotEmpty) {
        authoritativeUserAnchors.add(m.messageId);
      } else if (m.role == "assistant") {
        final String uid = userAnchorIdOfAssistant(m.messageId);
        if (uid.isNotEmpty) anchorsWithServerAssistant.add(uid);
      }
    }
    final List<ChatMessage> staleRetracted = <ChatMessage>[];
    final String activeStreamId = _turnOf(key).streamingMessageId ?? "";
    for (final ChatMessage m in target) {
      if (m.role != "assistant" || m.text.trim().isEmpty) continue;
      // 正在流式生成的泡（含本轮占位泡）不是「已撤回」：本轮回复还没落 WAL，
      // 历史自然看不到 assistant，不能把它清掉。
      if (m.streaming) continue;
      final String uid = userAnchorIdOfAssistant(m.messageId);
      if (uid.isEmpty) continue;
      if (activeStreamId.isNotEmpty &&
          userAnchorIdOfAssistant(activeStreamId) == uid) {
        continue;
      }
      if (!authoritativeUserAnchors.contains(uid)) continue;
      if (anchorsWithServerAssistant.contains(uid)) continue;
      staleRetracted.add(m);
    }
    if (staleRetracted.isNotEmpty) {
      for (final ChatMessage m in staleRetracted) {
        target.removeWhere((x) => x.messageId == m.messageId);
        localAssistantIds.remove(m.messageId);
        localAssistants.removeWhere((x) => x.messageId == m.messageId);
        unawaited(_store.deleteMessage(m.messageId).catchError((Object e) {
          debugPrint("[MobileChatController] 清理服务端已撤回泡失败: $e");
        }));
      }
      mutated = true;
    }

    for (final List<ChatMessage> turn in turns) {
      if (turnExistsLocally(turn)) {
        if (repairTurnCards(turn)) mutated = true;
        if (repairTurnAssistantReplies(turn)) mutated = true;
        if (repairTurnUserImages(turn)) mutated = true;
        continue;
      }
      final ChatMessage? turnAnchor =
          turn.first.role == "user" ? turn.first : null;
      for (final ChatMessage m in turn) {
        ChatMessage? anchor = turnAnchor;
        if (anchor == null && m.role == "assistant") {
          final String uid = userAnchorIdOfAssistant(m.messageId);
          if (uid.isNotEmpty && localUserIds.contains(uid)) {
            anchor = ChatMessage(
              messageId: uid,
              sessionId: key,
              role: "user",
              text: "",
              timestamp: m.timestamp,
            );
          }
        }
        if (m.role == "assistant" && assistantKnown(m, anchor: anchor)) {
          if (syncAssistantTimelineFromHistory(m)) mutated = true;
          if (repairAssistantOrderAfterVoice(m)) mutated = true;
          if (upgradeAssistantInPlace(m)) mutated = true;
          if (upgradePartialAssistant(m)) mutated = true;
          continue;
        }
        if (m.role == "assistant" && m.text.trim().isNotEmpty) {
          backfilledAssistantTexts.add(m.text.trim());
        }
        insertByTimestamp(m);
        mutated = true;
        insertedCount++;
        if (m.role == "user") {
          localUserIds.add(m.messageId);
          localUserTexts.add(m.text.trim());
        } else {
          if (m.messageId.isNotEmpty) localAssistantIds.add(m.messageId);
          localAssistants.add(m);
        }
      }
    }
    if (mutated && _activeSessionKey == key) notifyListeners();
    return insertedCount;
  }

  /// 发送一条用户消息(空文本+无图忽略)。携带 [visionFrames] 时与桌面端
  /// 同协议走 `chat.user_message.visionFrames`(base64,服务端视觉管线)。
  /// 返回落库的用户消息 id(未发送返回 null),供调用方挂气泡缩略图。
  ///
  /// 离线可发（2026-10-12）：断网时消息照常落气泡并持久化，同时把完整
  /// `chat.user_message` 载荷存进本地待发队列；联网后由
  /// [_flushPendingUserMessages] 按序补发。服务端按 messageId 幂等去重，
  /// 补发重复无害。
  Future<String?> send(String raw,
      {List<VisionWireFrame>? visionFrames, List<String>? forcedSkills}) async {
    final String text = raw.trim();
    final bool hasFrames = visionFrames != null && visionFrames.isNotEmpty;
    final bool hasForcedSkills = forcedSkills != null && forcedSkills.isNotEmpty;
    if (text.isEmpty && !hasFrames) return null;
    // 新消息一发出就撤掉旧轮次的接续建议（过期会诱导误点）。
    _clearStaleFollowUps();
    // 旅游规划技能（2026-12-11 用户定稿）：只有显式点选「旅游行程规划」技能
    // 胶囊才进入 plan-session。该会话由 Agent 按用户每轮原话动态推进，景点/
    // 住宿筛选卡只是流程中的一步，不是一次调用直出最终行程。
    // 普通文字不做任何本地意图判定——是否在规划、下一步问什么，全部交给 Agent。
    // 旁聊同样走规划流（2026-12-11 根修）：技能胶囊在旁聊里也点得到，若旁聊
    // 绕过 plan-session，用户点名的技能会退化成自由 tool-loop，且后台不再出
    // 种草/行程/住宿选择卡——正是「卡片没出来」的根因。规划流按线程绑定。
    final bool forcedTravelPlan =
        forcedSkills?.contains("travel.plan-itinerary") ?? false;
    if (!hasFrames && (!hasForcedSkills || forcedTravelPlan)) {
      final TravelPlanFlowController? flow = _planFlow;
      // 进行中的规划流接管所有普通消息（含出草案前的补充与调整）。
      // 已出方案（completed）后不再拦截：此时用户可能聊别的，普通消息回到
      // Agent 车道；要继续改行程由用户重新点选技能胶囊（forcedTravelPlan）开新流。
      if (flow != null && !flow.completed) {
        if (flow.busy) return null;
        _appendPlanUserMessage(text);
        unawaited(flow.sendContinuation(text));
        return "plan-${DateTime.now().microsecondsSinceEpoch}";
      }
      if (forcedTravelPlan && _service.isConnected) {
        // 已出过方案的旧流先收掉，再按新原话开一条新会话。
        if (_planFlow != null) closePlanFlow();
        _appendPlanUserMessage(text);
        _startPlanFlow(text);
        return "plan-${DateTime.now().microsecondsSinceEpoch}";
      }
    }
    final bool offline = !_service.isConnected;
    final userStamp = _timelineStamp(_activeSessionKey);
    final ChatMessage userMsg = ChatMessage(
      messageId: "msg-${DateTime.now().microsecondsSinceEpoch}",
      sessionId: _activeSessionKey,
      role: "user",
      // 纯图无文字时气泡显示「（见图）」,与桌面端一致
      text: text.isEmpty && hasFrames ? "（见图）" : text,
      timestamp: userStamp.timestamp,
      order: userStamp.order,
      attachmentImageCount: hasFrames ? visionFrames.length : 0,
      pendingDelivery: offline,
    );
    final Map<String, dynamic> payload = <String, dynamic>{
      // 主会话用连接级 sessionId；旁聊透传 `side:<actor>:<id>`（服务端按归属校验）
      "sessionId": _activeServerSessionId,
      "messageId": userMsg.messageId,
      // 纯图轮 text 置空(服务端按 visionFrames 走视觉分档),与桌面端一致
      "text": text,
      // 绝对时刻（带 Z）：裸本地时间在服务端会被按服务器时区解析，跨时区错数小时
      "timestamp": DateTime.now().toUtc().toIso8601String(),
      // 每条消息随行上报设备时区：跨时区飞行落地后立刻生效，不靠常驻侦测
      "clientClock": await ClientClockService.snapshot(),
      "agentAccessMode": "full",
      // 与 session.init 同源：登录邮箱优先，保证消息落在本账号车道
      "userId": ApiConfig.effectiveActorId,
    };
    if (hasFrames) {
      payload["visionFrames"] =
          visionFrames.map((VisionWireFrame f) => f.toJson()).toList();
    }
    if (hasForcedSkills) {
      // 显式技能调用：服务端据此强制工具可见并注入本轮指定技能指令。
      payload["forcedSkills"] = forcedSkills;
    }
    messages.add(userMsg);
    _settleNameCards();
    _persist(userMsg);
    notifyListeners();

    if (offline) {
      // 离线：入队（fire-and-forget，存储失败只丢补发不丢气泡）+ 触发重连
      unawaited(
        _store.enqueuePendingUserMessage(payload).catchError((Object e) {
          debugPrint("[MobileChatController] 离线消息入队失败: $e");
        }),
      );
      _service.retryConnect();
      errorMessage = "当前离线,消息已存入待发队列,联网后自动发送";
      notifyListeners();
      return userMsg.messageId;
    }
    // 处理中标志按当前线程标记（2026-11-12 P1）：主会话与旁聊可各自在途。
    final String threadKey = _activeSessionKey;
    _turnOf(threadKey).processing = true;
    errorMessage = null;
    notifyListeners();
    final bool accepted = _service.sendEvent("chat.user_message", payload);
    if (!accepted) {
      // 连接层未受理（当前不在连接上）：消息已进它的待发队列，连上后自动补发。
      // 必须显式告诉用户，否则界面停在「我看看」上无限等待——用户无法区分
      // 「正在想」和「根本没发出去」（2026-11-11 真机）。
      errorMessage = "正在连接服务器，消息会在连上后自动发出";
      notifyListeners();
    }
    // 无论受理与否都上表：12s 内连 acks 都没有，就把「我看看」换成可解释的状态。
    _armDeliveryStallWatch(threadKey);
    return userMsg.messageId;
  }

  /// 卡片动作（选择型卡按钮 / chips 效果卡点击）：与桌面端 main.dart
  /// `_handleCardAction` 同协议——经 `chat.user_action` 发出，后端转写为
  /// 等价 chat.user_message（携带 cardAction 元数据供审计/路由）走原聊天
  /// 流程，Agent 据此衔接回复（如支付确认卡的「我已完成支付，帮我确认」、
  /// chips 标签追问）。断线时提示并触发重连（与桌面端同样不发送）。
  bool sendCardAction(
    AgentResultAction action, {
    required AgentResultData cardData,
    String? messageId,
  }) {
    final String label = action.label.trim();
    if (label.isEmpty) return false;
    // 本地卡内动作（2026-12-13）：`local.*` 不产生消息、不依赖服务端，当场执行。
    // 放在断线判定之前——复制取件码、拨快递员电话、拉起导航在离线时也该能用。
    final String localAction =
        (action.payload["cardAction"] ?? "").toString().trim();
    if (localAction.startsWith("local.")) {
      return _runLocalCardAction(localAction, action, cardData, messageId);
    }
    if (!_service.isConnected) {
      _service.retryConnect();
      errorMessage = "正在连接服务器，请稍后再试";
      notifyListeners();
      return false;
    }
    // 卡内动作分流（2026-11-06 定稿）：payload.cardAction 存在 = 走「只换这张卡」
    // 的通道，不产生任何消息；否则维持老路（chat.user_action → 一轮问答）。
    // 判据放在数据里而不是客户端硬编码按钮名，服务端换动作只需改卡面。
    final String cardAction =
        (action.payload["cardAction"] ?? "").toString().trim();
    if (cardAction.isNotEmpty) {
      final String boundId = (messageId ?? "").trim();
      if (boundId.isEmpty) {
        // 没有消息锚点就无法回写这张卡：宁可什么都不做，也不要错改别的卡
        errorMessage = "这张卡已经不在对话里了";
        notifyListeners();
        return false;
      }
      final Map<String, dynamic> data = <String, dynamic>{
        for (final MapEntry<String, dynamic> e in action.payload.entries)
          if (e.key != "cardAction") e.key: e.value,
      };
      return _service.sendCardActionEvent(
        sessionId: _activeServerSessionId,
        messageId: boundId,
        actionId: cardAction,
        cardId: cardData.cardId,
        stage: (cardData.extra?["shopping"] is Map)
            ? ((cardData.extra!["shopping"] as Map)["stage"] ?? "").toString()
            : "",
        payload: data,
      );
    }
    final bool sent = _service.sendCardAction(
      sessionId: _activeServerSessionId,
      messageId: "action-${DateTime.now().microsecondsSinceEpoch}",
      actionId: action.id,
      label: label,
      cardId: cardData.cardId,
      variant: action.variant,
      actionPayload: action.payload,
      cardTitle: cardData.title,
      cardItems: cardData.items
          .map((AgentResultItem it) => it.text)
          .toList(growable: false),
      userId: ApiConfig.effectiveActorId,
    );
    if (sent) {
      _turn.processing = true;
      errorMessage = null;
      notifyListeners();
    }
    return sent;
  }

  /// 联网补发离线待发消息（`ws_connected` 后触发；此时 `session.init` 已由
  /// onConnected 同步先行发出，载荷落在已绑定的账号车道上）。
  ///
  /// 按队列顺序逐条补发；发送成功才出队并翻转气泡「离线待发送」状态。
  /// 中途断线/发送失败立即停手，剩余留队等下次 ws_connected。
  Future<void> _flushPendingUserMessages() async {
    if (_flushingPending) return;
    _flushingPending = true;
    try {
      final List<Map<String, dynamic>> pending =
          await _store.listPendingUserMessages();
      if (pending.isEmpty) return;
      for (final Map<String, dynamic> payload in pending) {
        if (!_service.isConnected) return;
        final String messageId = payload["messageId"]?.toString() ?? "";
        if (messageId.isEmpty) continue;
        if (!_send("chat.user_message", payload)) return;
        await _store.dequeuePendingUserMessage(messageId);
        final int idx = messages.indexWhere((m) => m.messageId == messageId);
        if (idx >= 0 && messages[idx].pendingDelivery) {
          final ChatMessage settled =
              messages[idx].copyWith(pendingDelivery: false);
          messages[idx] = settled;
          _persist(settled);
        }
        notifyListeners();
      }
      errorMessage = null;
    } catch (e) {
      debugPrint("[MobileChatController] 离线消息补发失败(留队重试): $e");
    } finally {
      _flushingPending = false;
      notifyListeners();
    }
  }

  /// 测试入口：直接驱动 WS 事件（生产路径走 [_subscription] → 本方法）。
  @visibleForTesting
  void debugHandleWsEvent(Map<String, dynamic> event) => _onWsEvent(event);

  /// 测试观测点：本地历史是否已加载完（补投放行闸，见 [_historyReady]）。
  @visibleForTesting
  bool get debugHistoryReady => _historyReady;

  /// 测试入口：驱动服务端历史合并（生产路径走 [_pullServerHistoryFor]）。
  /// `turnIndexOf` 是服务端原始轮序号（见 parseServerHistoryMessages）。
  @visibleForTesting
  int debugMergeServerHistory(
    List<ChatMessage> incoming, {
    List<int> turnIndexOf = const <int>[],
  }) =>
      _mergeServerTurnsFor(
        _mainSessionKey,
        incoming,
        turnIndexOf: turnIndexOf,
      );

  /// 测试入口：跳过揭示间隔，把缓冲/队列里的分泡立即整泡落屏（同步断言用）。
  @visibleForTesting
  void debugFlushBubbleReveals() => _flushHiddenBubblesNow();

  /// 测试注入点：定位解析器（生产为 null → 走 ClientLocationService 实时定位）。
  @visibleForTesting
  static Future<ClientLocationPayload?> Function()? debugLocationResolver;

  /// 测试开关：置 true 时 [_send] 把发出的事件记录进 [debugSentEvents]。
  @visibleForTesting
  bool debugCaptureSentEvents = false;

  /// 测试观测点：经 [_send] 发出的事件（type, payload）按序记录。
  @visibleForTesting
  final List<MapEntry<String, Map<String, dynamic>>> debugSentEvents =
      <MapEntry<String, Map<String, dynamic>>>[];

  /// 出站统一入口：生产直发；测试开启 [debugCaptureSentEvents] 时留观测记录。
  bool _send(String type, Map<String, dynamic> payload) {
    if (debugCaptureSentEvents) {
      debugSentEvents
          .add(MapEntry<String, Map<String, dynamic>>(type, payload));
    }
    return _service.sendEvent(type, payload);
  }

  /// 服务端按需定位应答（与桌面端 main.dart 同协议）：Agent 需要位置时
  /// （天气/时钟等工具）下发 `agent.location_request`，本端拉纯坐标秒回
  /// `client.location_report`（服务端拿到坐标后自行逆地理）。
  ///
  /// 手机端此前没有这条应答链——服务端 locationCoordinator 绑定的是该 actor
  /// 最后一条完成 session.init 的连接，手机聊天 WS 与桌面根 WS 同 actor 竞绑
  /// （聊天 WS 后建常胜出），请求落在无人应答的聊天 WS 上就恒超时，agent
  /// 便「不知道用户的地址」。本端补齐后无论绑定落在哪条连接都能闭环。
  Future<void> _handleLocationRequest(Map<String, dynamic> payload) async {
    final String jobId = payload["jobId"]?.toString() ?? "";
    final String reason = payload["reason"]?.toString() ?? "";
    ClientLocationPayload? loc;
    try {
      // 每轮位置钩子（reason=turn:*）：走快路径，优先复用最近 fix、短预算取新，
      // 服务端只等约 2s，不能按工具路径的 8s GPS 预算回包。工具按需定位
      // （无 reason / 其他 reason）仍走原有的精确定位链。
      loc = reason.startsWith("turn")
          ? await _resolveTurnLocation()
          : await _resolveLocation();
    } catch (_) {
      loc = null;
    }
    debugPrint(
      "[MobileChatController] 按需定位回包 jobId=$jobId lat=${loc?.latitude ?? "无"}",
    );
    // 拿不到坐标也回 jobId 空包：让服务端立即结算（resolve null），不白等超时。
    _send("client.location_report", <String, dynamic>{
      if (jobId.isNotEmpty) "jobId": jobId,
      ...?loc?.toJson(),
    });
  }

  /// 连接就绪即静默上报一次定位（无 jobId 纯上报，与桌面端启动上报同语义）：
  /// 填充服务端 actor 位置缓存，首条消息的 prompt 注入才有位置背景可用。
  /// 登录后 actor 身份才落定，桌面根 WS 的启动上报可能落在匿名 actor 上，
  /// 本连接（登录后创建）的上报正好补上登录身份的缓存。
  Future<void> _reportStartupLocation() async {
    try {
      final ClientLocationPayload? loc = await _resolveLocation();
      if (loc == null) return;
      debugPrint(
        "[MobileChatController] 启动定位上报 lat=${loc.latitude} city=${loc.city ?? "-"}",
      );
      _send("client.location_report", loc.toJson());
    } catch (_) {
      // 定位失败静默：Agent 运行中需要位置时会走 agent.location_request 按需再拉
    }
  }

  /// 时区变化时主动补报（常驻连接期间跨时区：飞行/高铁落地系统切时区）。
  ///
  /// 只比对内存里的 IANA 时区与 UTC 偏移，**不定位、不联网、不申请权限**——
  /// 即使定位权限被拒或室内无 fix，时间感知也照常工作。
  Future<void> _reportClockIfChanged() async {
    try {
      if (!await ClientClockService.hasTimezoneChanged()) return;
      final Map<String, dynamic> clock =
          await ClientClockService.snapshot(source: "event");
      _send("client.clock_report", clock);
      debugPrint("[MobileChatController] 时区变化已补报: ${clock["timezone"]}");
    } catch (e) {
      debugPrint("[MobileChatController] 时钟补报失败(忽略): $e");
    }
  }

  /// 系统围栏触发（App 存活时的实时通道）：立刻上报一次位置。
  ///
  /// 服务端拿到真实坐标后，软围栏状态机自然收敛（此前 outside → 现在 inside
  /// 就产生 enter 事件），不需要端上执行任何业务动作。
  void _handleGeofenceEvent(Map<String, dynamic> event) {
    unawaited(_reportGeofencePosition(event));
  }

  /// 注册系统围栏并上报回执（client.geofence_report）。
  ///
  /// 此前注册结果被整体丢弃：权限被拒、系统定位关闭、ROM 拦截都只留一条
  /// debugPrint，服务端完全不知道端上有没有围栏。现在把原生回执原样上报，
  /// 服务端落库（geofence.list 的 clientSync）并写日志。
  Future<void> _syncClientGeofences(List<Map<String, dynamic>> fences) async {
    final Map<String, dynamic>? report =
        await ClientGeofenceService.sync(fences);
    final Map<String, dynamic> payload = <String, dynamic>{
      "ok": false,
      "requested": fences.length,
      "registered": 0,
      ...?report,
      "platform": report?["platform"] ?? "android",
      "at": report?["at"] ?? DateTime.now().toUtc().toIso8601String(),
    };
    final bool sent = _send("client.geofence_report", payload);
    if (!sent) {
      // 回执丢失不阻塞主链路：下次连接服务端会重新下发 sync，届时再回执
      debugPrint("[MobileChatController] 围栏回执未送达（连接不可用）");
    }
  }

  /// 补报 App 未运行期间积压的围栏事件（原生队列 → 取走 → 逐条上报）。
  Future<void> _flushPendingGeofenceEvents() async {
    try {
      final List<Map<String, dynamic>> pending =
          await ClientGeofenceService.drainPending();
      for (final Map<String, dynamic> event in pending) {
        await _reportGeofencePosition(event);
      }
      if (pending.isNotEmpty) {
        debugPrint("[MobileChatController] 补报积压围栏事件 ${pending.length} 条");
      }
    } catch (e) {
      debugPrint("[MobileChatController] 围栏事件补报失败(忽略): $e");
    }
  }

  Future<void> _reportGeofencePosition(Map<String, dynamic> event) async {
    try {
      // 2026-11-13：**优先采信原生围栏事件自带的触发点坐标**。
      // 系统在触发围栏时会一并给出当时的经纬度与精度（GeofenceReceiver 已解出），
      // 那是「真正跨过边界那一刻」的位置。此前这里无条件重新拉一次实时 GPS ——
      // App 被杀数小时后补报时，人早已离开，拉到的是当前位置而非触发点，
      // 服务端据此判围栏就会误判。
      // 只有原生事件没带坐标（老版本事件体）时，才回落到实时 GPS 兜底。
      final num? evLat = event["latitude"];
      final num? evLng = event["longitude"];
      final bool hasEventCoords = evLat != null &&
          evLng != null &&
          evLat.isFinite &&
          evLng.isFinite &&
          evLat >= -90 &&
          evLat <= 90 &&
          evLng >= -180 &&
          evLng <= 180;

      if (hasEventCoords) {
        _send("client.location_report", <String, dynamic>{
          "latitude": evLat,
          "longitude": evLng,
          if (event["accuracyMeters"] != null)
            "accuracyMeters": event["accuracyMeters"],
          if (event["altitudeMeters"] != null)
            "altitudeMeters": event["altitudeMeters"],
          if (event["speedMps"] != null) "speedMps": event["speedMps"],
          if (event["headingDegrees"] != null)
            "headingDegrees": event["headingDegrees"],
          if (event["capturedAt"] != null) "capturedAt": event["capturedAt"],
          "source": "report",
          "trigger": "geofence",
          if (event["fenceId"] != null) "fenceId": event["fenceId"],
          if (event["at"] != null) "triggeredAt": event["at"],
        });
        return;
      }

      final ClientLocationPayload? loc =
          await ClientLocationService.getCurrentLocationForAgentReply();
      if (loc == null) return;
      _send("client.location_report", <String, dynamic>{
        ...loc.toJson(),
        "source": "report",
        "trigger": "geofence",
        if (event["fenceId"] != null) "fenceId": event["fenceId"],
        if (event["at"] != null) "triggeredAt": event["at"],
      });
    } catch (e) {
      debugPrint("[MobileChatController] 围栏位置上报失败(忽略): $e");
    }
  }

  Future<ClientLocationPayload?> _resolveLocation() {
    final resolver = debugLocationResolver;
    if (resolver != null) return resolver();
    return ClientLocationService.getCurrentLocationForAgentReply();
  }

  /// 每轮位置钩子专用（服务端 reason=turn:*）：快路径，永远在服务端预算内回包。
  Future<ClientLocationPayload?> _resolveTurnLocation() {
    final resolver = debugLocationResolver;
    if (resolver != null) return resolver();
    return ClientLocationService.getCurrentLocationForTurn();
  }

  /// 连接态镜像（仅共享连接）：把「连上/断开」当状态读，而不是当一次性事件读。
  ///
  /// 事故形态（2026-11-25）：手机端首帧就 new 出本控制器并 `_service.connect()`，
  /// 而根组件 `_bootstrap()` 要跑完十几个 await 才 `bindPlatform/attach` 路由器
  /// ——窗口期内发出的 `ws_connected` 在 chat 通道根本没人接，`isConnected`
  /// 永久停在 false：聊天页顶部「正在连接服务器…」再也不消失（消息其实发得
  /// 出去，发送判据走的是连接层真值）。
  ///
  /// 这里只镜像三个布尔量；`ws_connected` 分支的业务副作用（启动定位、围栏、
  /// 离线补发、重连对账）仍只在 [_onWsEvent] 里执行一次。
  void _mirrorConnectionState(Map<String, dynamic> event) {
    final ({bool connected, bool everConnected}) next = mirroredConnectionState(
      type: event["type"]?.toString() ?? "",
      connected: isConnected,
      everConnected: _everConnected,
    );
    final bool changed = next.connected != isConnected;
    _everConnected = next.everConnected;
    if (!changed) return;
    isConnected = next.connected;
    connection.value = next.connected;
    notifyListeners();
  }

  void _onWsEvent(Map<String, dynamic> event) {
    final String type = event["type"]?.toString() ?? "";
    final Map<String, dynamic> payload = event["payload"] is Map
        ? event["payload"] as Map<String, dynamic>
        : const {};
    // 任何入站都说明链路有回应：撤掉「无响应」提示（下一次发送会重新上表）。
    _clearDeliveryStallWatch();
    // 身份重同步只是过渡态：重投成功后收到任何聊天事件即视为已恢复。
    if (errorMessage == _identityResyncHint &&
        type.startsWith("chat.") &&
        type != "chat.error") {
      errorMessage = null;
    }
    switch (type) {
      case "ws_connected":
        isConnected = true;
        connection.value = true;
        notifyListeners();
        // 连接就绪即静默上报一次定位（无 jobId）：填充服务端位置缓存，
        // 首条消息的 prompt 注入才有位置背景。与桌面端启动上报同语义。
        unawaited(_reportStartupLocation());
        // 时钟补报：连接时才区可能已与上次不同（重连前跨了时区）
        unawaited(_reportClockIfChanged());
        // 围栏事件流 + 积压补报（App 被杀期间系统围栏触发的事件在这里补交）
        ClientGeofenceService.listen(_handleGeofenceEvent);
        unawaited(_flushPendingGeofenceEvents());
        // 启动时网络不可达导致规划流恢复失败 → 重连成功后再试一次。
        unawaited(_restorePlanFlowSession());
        _clockWatchTimer ??= Timer.periodic(
          const Duration(minutes: 15),
          (_) => unawaited(_reportClockIfChanged()),
        );
        // 离线待发消息补发（session.init 已由 onConnected 同步先行发出）
        unawaited(_flushPendingUserMessages());
        // 重连对账（2026-11-10）：后台被冻结期间服务端的回复/主动消息已落
        // 服务端 WAL，但本机 WS 收不到——重连后清一次历史拉取闸并补拉主
        // 线程，漏掉的轮次按 turn 级锚定去重回填对话流；旁聊线程在下次
        // 打开时经同一闸补拉。后台时按最后一条漏收消息补横幅触达。
        // 重连对账判据只认路由通道真正处理过的连接：镜像可能已先把状态
        // 补上（[_mirrorConnectionState]），不能把首连误判成重连。
        final bool isReconnect = _routerSawWsConnected;
        _routerSawWsConnected = true;
        _everConnected = true;
        // 首连补偿（2026-12-07）：启动时 `_pullServerHistory` 因网络不顺失败
        // 会退闸（见 `_pullServerHistoryFor`），但重连对账只认「掉线再重连」
        // ——冷启动后第一次连上不算，缺的那段历史会一直缺到下次断线。这里
        // 补上：主线程还没拉成功过就补拉一次；启动拉取仍在飞行或已成功时，
        // 拉取闸直接挡掉，不会重复请求。
        if (!_ownsConnection &&
            _syncStateFor(_mainSessionKey).phase !=
                _ServerHistorySyncPhase.done) {
          unawaited(_pullServerHistory());
        }
        if (isReconnect && !_ownsConnection) {
          _serverHistorySync.clear();
          _serverHistoryInflight.clear();
          unawaited(_reconcileAfterReconnect());
        }
      case "agent.location_request":
        unawaited(_handleLocationRequest(payload));
      case "agent.geofence_sync":
        // 服务端下发围栏 → 注册为系统围栏（App 被杀也能触发到达/离开），
        // 并把原生注册结果作为回执上报（服务端可观测，见 client.geofence_report）
        final List<Map<String, dynamic>> fences = payload["fences"] is List
            ? (payload["fences"] as List)
                .whereType<Map>()
                .map((Map e) => e.cast<String, dynamic>())
                .toList(growable: false)
            : const <Map<String, dynamic>>[];
        unawaited(_syncClientGeofences(fences));
      case "reminder_popup":
        // 提醒升级链 popup 级（2026-10-14 与桌面端对齐）：决策卡落对话流。
        // 后台时应用内卡片看不见，补一条系统通知触达（点开回前台后卡在流里）。
        _handleReminderPopupEvent(payload);
      case "action_intent.resolved":
        // 跨面同步（§4.5）：同一件事在别的端（桌面卡片 / 小组件 / 对话内按钮）已经
        // 办完或已过期，服务端广播回执。手机这边收起那条还挂着按钮的通知——
        // 按钮点了只会拿到「已完成」，留着比收起更打扰。
        {
          final String intentKey =
              (payload["intentId"]?.toString() ?? "").isNotEmpty
                  ? payload["intentId"].toString()
                  : (payload["deliveryId"]?.toString() ?? "");
          if (intentKey.isNotEmpty) {
            unawaited(LocalNotificationService.dismissIfPending(intentKey));
          }
        }
      case "agent.proactive_message":
        // 主动性消息（2026-11-07）：引导开场白等告知类文本落文字气泡，
        // 服务端按分泡节奏连推两条即两泡。
        _handleProactiveMessageEvent(payload);
      case "agent.shopping_auto_ready":
        // 比价登录自动闭环（2026-11-21）：后台检测到扫码登录成功 → 自动续跑
        // 比价 → 服务端主动推来结果卡。落一条完整 assistant 消息（正文 + 卡），
        // 与正常比价回复同形态，用户不用回来点任何按钮。
        _handleShoppingAutoReady(payload);
      case "agent.proactive_voice":
        // Agent 语音联系：手机端唯一 owner——TTS 播放、落对话流与后台系统
        // 通知都在这里完成（桌面端由根分发器处理，见归属表）。
        _playEventTts(payload);
        _appendVoiceProactiveBubble(payload);
        _notifyIfBackgrounded(
          title: payload["title"]?.toString() ?? "Agent 语音联系",
          body: payload["text"]?.toString() ?? "",
          messageId: payload["messageId"]?.toString(),
          payload: payload,
        );
      case "agent.voice.alarm":
        // 语音提醒：同上（唯一 owner）——先落对话流，后台再补系统横幅。
        _playEventTts(payload);
        _appendVoiceProactiveBubble(payload);
        final String vTitle = payload["title"]?.toString() ?? "语音提醒";
        _notifyIfBackgrounded(
          title: payload["priority"]?.toString() == "urgent"
              ? "[紧急] $vTitle"
              : vTitle,
          body: payload["text"]?.toString() ?? "",
          messageId: payload["messageId"]?.toString(),
          payload: payload,
        );
      case "agent.voice.speak":
        // 底层 voice.speak 工具触发的即时播报：轻量事件，只出声不建卡。
        _playEventTts(payload);
      case "agent.voice.message":
        // 底层 voice.send_message 工具触发的语音条（微信式可重播气泡）。
        // 手机端唯一 owner：落主线程消息列表 + 本地历史，实时出现在对话流。
        _handleVoiceMessageEvent(payload);
      case "identity_renamed":
        // 对话中用户给 agent 取名：服务端统一改名管道（账号 + agent.name KV
        // + prefs 三处同写）成功后广播，顶栏胶囊当场更新，无需重进应用。
        AgentNameStore.instance.set(payload["displayName"]?.toString());
      case "evening.digest":
        // 睡前提醒（2026-10-16 接线）：narrationText 是唯一文案源，落文字气泡。
        // 后台不发系统通知（离线兜底已由服务端 proactivePipeline 承担）。
        _handleEveningDigestEvent(payload);
      case "agent.transfer_reminder":
        // 接驳提醒（行程段临近到达）：落对话流确认卡，一键回复帮我叫车。
        _handleTransferReminderEvent(payload);
      case "ws_disconnected":
      case "connection_error":
        isConnected = false;
        connection.value = false;
        // 断连兜底：缓冲/队列里的泡立即整泡落屏，正文不因断连凭空消失
        _flushHiddenBubblesNow();
        notifyListeners();
      case "card.update":
        // 卡片就地更新（2026-11-06）：服务端把这条消息里的卡换掉，客户端只重建
        // 这张卡、不追加消息。判据是 messageId 命中——找不到（消息被删/被滚出
        // 窗口）就静默丢弃，绝不新建气泡。
        _applyCardUpdate(payload);
      case "onboarding.name_choices":
        // 首启引导·取名卡（2026-11-08）：挂在指定回复气泡下方（先 done 后卡）。
        _applyNameChoices(payload);
        notifyListeners();
      case "chat.message_received":
        _handleMessageReceived(payload);
      case "chat.turn_started":
      case "chat.assistant_interim":
        _handleTurnBegin(payload);
        notifyListeners();
      case "chat.intent_detected":
        // v2 阶段 1（默认关闭）：只取「拆解 / 派活」两个事实来换文案，
        // 结构化面板手机端不做，避免为灰度协议背一套 UI。
        _handleIntentDetected(payload);
        notifyListeners();
      case "chat.agent_status":
        _handleAgentStatus(payload);
        notifyListeners();
      case "chat.assistant_chunk":
        _handleChunkEvent(payload);
      case "chat.turn_progress":
        // 生成中过程预览（2026-12-20 协议分层）：瞬态文本只更新本轮占位泡
        // 的展示，不建正式消息、不落本地库；stream_reset/done 时丢弃。
        _handleTurnProgress(payload);
      case "chat.stream_reset":
        _handleStreamReset(payload, _threadKeyOf(payload));
      case "chat.media_ready":
        _handleMediaReady(payload, _threadKeyOf(payload));
      case "tool.call":
        _handleToolCall(payload);
        notifyListeners();
      case "tool.result":
        _handleToolResult(payload);
        notifyListeners();
      case "agent.browser.preview":
        // Agent 浏览器工作预览帧：悬浮窗画面源（2026-11-12）。
        _handleBrowserPreview(payload);
      case "chat.assistant_done":
        _handleDoneEvent(payload);
      case "chat.error":
        _handleTurnError(payload, payload["message"]?.toString() ?? "出错了,请重试");
      case "error.event":
        // 服务端统一错误帧。桌面端由根分发器管窗口/toast，手机端必须在这里
        // 收口：`FORBIDDEN`/`SESSION_REQUIRED` 的成因只有一个——连接绑定的
        // actor 与本机当前身份不一致（启动期账号读盘晚于建连、登录/切换账号
        // 后没重新 init）。服务端会**直接丢弃且不落审计**，客户端只看得到
        // 「永远等不到回复」，这就是 2026-11-11「思考组件卡在我看看」的真身。
        // 连接层已在 _handleServerRejection 里补发 session.init 并按原
        // messageId 重投，所以这里只提示、不复位轮次——重投成功会照常由
        // turn_started/chunk/done 接手。
        final String errCode = payload["code"]?.toString() ?? "";
        if (errCode == "UNKNOWN_EVENT") {
          // 向前兼容：旧服务端不认识新客户端的事件（如 client.presence_state）
          // 会回这条。它不是用户可行动的故障，展示出来只会刷一条红色提示。
          debugPrint("[chat] ignore UNKNOWN_EVENT: ${payload["message"]}");
          return;
        }
        if (errCode == "FORBIDDEN" || errCode == "SESSION_REQUIRED") {
          errorMessage = _identityResyncHint;
          notifyListeners();
        } else {
          _handleTurnError(
            payload,
            payload["message"]?.toString() ?? "出错了,请重试",
          );
        }
      case "chat_delivery_failed":
        // 重投次数用尽（链路反复判死 / 服务端持续拒收）：如实告诉用户，
        // 绝不留在「处理中」骗人。
        _handleTurnError(
          payload,
          payload["message"]?.toString() ?? "消息没能送达服务器，请检查网络后重试",
        );
    }
  }

  /// 服务端受理 ack（chat.message_received）：把本地用户泡的本地占位 order
  /// 对齐到服务端统一时间线 order，保证用户消息与随后的语音条/回复同一口径。
  void _handleMessageReceived(Map<String, dynamic> payload) {
    final String messageId = payload["messageId"]?.toString() ?? "";
    final int? order = _payloadOrder(payload);
    if (messageId.isEmpty || order == null) return;
    for (final MapEntry<String, List<ChatMessage>> entry
        in _sessionMessages.entries) {
      final List<ChatMessage> list = entry.value;
      final int idx =
          list.indexWhere((m) => m.messageId == messageId && m.role == "user");
      if (idx < 0) continue;
      final ChatMessage prev = list[idx];
      _rememberThreadOrder(entry.key, order);
      if (prev.order == order) return;
      final ChatMessage synced = prev.copyWith(order: order);
      list.removeAt(idx);
      list.insert(chatMessageInsertIndex(list, synced), synced);
      _persist(synced);
      if (entry.key == _activeSessionKey) notifyListeners();
      return;
    }
  }

  /// turn 级事件（turn_started / interim）入口：按 threadId 开占位泡 + 状态复位。
  void _handleTurnBegin(Map<String, dynamic> payload) {
    final String threadKey = _threadKeyOf(payload);
    // 开轮即登记 trace→线程：只有语音条、没有任何正文 chunk 的轮次（旧服务端
    // 语音事件不带 threadId）也能按 traceId 找回正确线程。
    _rememberTraceThread(payload["traceId"]?.toString(), threadKey);
    _openStreamingMessage(payload, threadKey);
    _beginTurnActivity(threadKey);
  }

  /// chat.assistant_chunk 入口：按 threadId 分流到分泡缓冲 / 单泡追加。
  void _handleChunkEvent(Map<String, dynamic> payload) {
    final String threadKey = _threadKeyOf(payload);
    _appendChunk(payload, threadKey);
    final _ThreadTurnState t = _turnOf(threadKey);
    if (!t.sawChunk) {
      t.sawChunk = true;
      if (threadKey == _activeSessionKey) notifyListeners();
    }
  }

  /// chat.turn_progress 入口（2026-12-20 协议分层）：过程预览只活在内存中的
  /// 流式占位泡里，不分配正式 messageId/order、不写 Isar。工具调用开始时服务
  /// 端发 chat.stream_reset 清空预览；收口时 done 用正式正文/气泡替换占位。
  void _handleTurnProgress(Map<String, dynamic> payload) {
    final String threadKey = _threadKeyOf(payload);
    final String? traceId = payload["traceId"]?.toString();
    final String chunk =
        stripAssistantProtocolFrames(payload["chunk"]?.toString() ?? "");
    if (chunk.isEmpty) return;
    warmIncomingTextMedia(chunk);
    _rememberTraceThread(traceId, threadKey);
    _openStreamingMessage(<String, dynamic>{
      if (traceId != null && traceId.isNotEmpty) "traceId": traceId,
    }, threadKey);
    final _ThreadTurnState t = _turnOf(threadKey);
    final List<ChatMessage> list = _sessionMessages.putIfAbsent(
      threadKey,
      () => <ChatMessage>[],
    );
    final int idx = list.indexWhere(
      (m) => m.messageId == t.streamingMessageId,
    );
    if (idx < 0) return;
    final ChatMessage prev = list[idx];
    list[idx] = ChatMessage(
      messageId: prev.messageId,
      sessionId: prev.sessionId,
      role: prev.role,
      text: prev.text + chunk,
      timestamp: prev.timestamp,
      order: prev.order,
      streaming: true,
      pendingMediaCards: prev.pendingMediaCards,
      pendingStructuredCards: prev.pendingStructuredCards,
    );
    t.processing = true;
    if (threadKey == _activeSessionKey) {
      if (traceId != null && traceId.isNotEmpty) _visibleTraces.add(traceId);
      _notifyStreamUpdate();
    }
  }

  /// chat.assistant_done 入口：按 threadId 收口对应线程。
  void _handleDoneEvent(Map<String, dynamic> payload) {
    // 主动回合在对话契约上的附加语义（2026-11-25 表达层收口）：done.proactive
    // 携带 deliveryId/why/actionIntent/title。摊到顶层后，落泡/通知/长按详情
    // 与普通对话共用同一套字段，不再走 agent.proactive_message 的另一条旁路。
    final Object? proactive = payload["proactive"];
    if (proactive is Map) {
      payload["why"] = proactive["why"];
      payload["actionIntent"] = proactive["actionIntent"];
      payload["deliveryId"] = proactive["deliveryId"];
      payload["proactiveTitle"] = proactive["title"];
      payload["notifyOn"] = proactive["notifyOn"];
      // 通知栏回话的应答：用户那句原话只落一条气泡，id 与服务端落库 id 对齐。
      final Object? replyRaw = proactive["notificationReply"];
      if (replyRaw is Map) {
        final String root = replyRaw["rootIntentId"]?.toString() ?? "";
        final int? answeredRound =
            int.tryParse(replyRaw["round"]?.toString() ?? "");
        final String userText = (replyRaw["userText"]?.toString() ?? "").trim();
        if (root.isNotEmpty &&
            answeredRound != null &&
            answeredRound > 1 &&
            userText.isNotEmpty) {
          final String userMsgId =
              "notification-reply-$root-${answeredRound - 1}";
          if (!_mainThreadMessages
              .any((ChatMessage m) => m.messageId == userMsgId)) {
            final stamp = _timelineStamp(_mainSessionKey);
            final ChatMessage userMsg = ChatMessage(
              messageId: userMsgId,
              sessionId: _mainSessionKey,
              role: "user",
              text: userText,
              timestamp: stamp.timestamp,
              order: stamp.order,
            );
            _mainThreadMessages.add(userMsg);
            _persist(userMsg);
          }
        }
      }
      final String id = proactive["deliveryId"]?.toString() ?? "";
      if (id.isNotEmpty) {
        AmbientFeedsController.instance.sendProactiveOutcome(id, "viewed");
      }
    }
    final String threadKey = _threadKeyOf(payload);
    _finalizeReply(payload, threadKey);
    _maybeAutoOpenTravelCard(payload);
  }

  /// 主动回合的动作视图（与通知栏同一个 intent；对话轮无此字段 → null）
  List<NotifyAction>? _proactiveActionsOf(Map<String, dynamic> payload) {
    final Object? intent = payload["actionIntent"];
    if (intent is! Map<String, dynamic>) return null;
    final List<NotifyAction> actions = NotifyAction.listFromIntent(intent);
    return actions.isEmpty ? null : actions;
  }

  /// 已知服务端错误码 → 用户可读文案：原始报错（错误码 + 字节数）不该
  /// 直接怼给用户；客户端压缩后这些码只会在异常兜底时出现。
  static String _friendlyErrorText(String raw) {
    final String msg = raw.trim();
    if (msg.contains("VISION_IMAGE_TOO_LARGE")) {
      return "这张图太大了，没能发出去，换一张试试？";
    }
    if (msg.contains("VISION_TOO_MANY_FRAMES")) {
      return "一次最多发 4 张图，先挑几张发吧";
    }
    return msg;
  }

  /// 错误条自动消失：6 秒后清空。身份重同步提示（_identityResyncHint）
  /// 不走这里——它是「重发中」的状态提示，由后续事件自然覆盖。
  void _armErrorHintAutoClear() {
    _errorHintClearTimer?.cancel();
    _errorHintClearTimer = Timer(const Duration(seconds: 6), () {
      if (_disposed) return;
      if (errorMessage != null) {
        errorMessage = null;
        notifyListeners();
      }
    });
  }

  /// 错误帧统一收口：按 traceId 归位到出错线程（多轮并发时只复位那一轮）。
  ///
  /// 归位优先级：载荷 traceId → threadId → 唯一在处理中的线程 → 激活线程。
  /// 找不到归属时不盲目复位全部线程——另一线程可能还在正常出泡。
  void _handleTurnError(Map<String, dynamic> payload, String message) {
    errorMessage = _friendlyErrorText(message);
    _armErrorHintAutoClear();
    String threadKey = _threadKeyOf(payload);
    final String traceId = payload["traceId"]?.toString() ?? "";
    if (traceId.isNotEmpty && _traceThread.containsKey(traceId)) {
      threadKey = _traceThread[traceId] ?? threadKey;
    } else if (!_turnOf(threadKey).processing) {
      final List<String> processingKeys = _turnStates.entries
          .where((MapEntry<String, _ThreadTurnState> e) => e.value.processing)
          .map((MapEntry<String, _ThreadTurnState> e) => e.key)
          .toList(growable: false);
      if (processingKeys.length == 1) threadKey = processingKeys.first;
    }
    // 出错兜底：已流出的泡正文立即整泡落屏，不因报错凭空丢失
    _flushHiddenBubblesNow();
    _resetActivityState(threadKey);
    notifyListeners();
  }

  /// 新一轮开始：清掉上一轮残留的工具名 / 进度句，只保留「处理中」（按线程）。
  void _beginTurnActivity(String threadKey) {
    final _ThreadTurnState t = _turnOf(threadKey);
    t.currentToolName = null;
    t.agentStatusLine = null;
    t.agentStatusPercent = null;
    t.planPhase = false;
    t.delegatePhase = false;
    t.sawChunk = false;
    t.processing = true;
  }

  /// `chat.agent_status`：服务端口语化进度（含长工具心跳百分比）。
  ///
  /// 迟到的状态事件必须丢掉：收尾后再点亮状态条，会出现「状态条说在干活、
  /// 正文已经答完」的同框矛盾（桌面端同判据，只是那边按 traceId 过滤）。
  void _handleAgentStatus(Map<String, dynamic> payload) {
    final String threadKey = _threadKeyOf(payload);
    final _ThreadTurnState t = _turnOf(threadKey);
    if (!t.processing) return;
    final String line = payload["line"]?.toString().trim() ?? "";
    final String phase = payload["phase"]?.toString() ?? "";
    if (line.isNotEmpty) t.agentStatusLine = line;
    final Object? rawPercent = payload["percent"];
    if (rawPercent is num) {
      t.agentStatusPercent = rawPercent.toInt().clamp(0, 100);
    }
    if (phase == "delegate_start") {
      t.delegatePhase = true;
    } else if (phase == "delegate_done") {
      t.delegatePhase = false;
    }
  }

  /// `chat.intent_detected`：只提取阶段事实，不建结构化面板。
  void _handleIntentDetected(Map<String, dynamic> payload) {
    final String threadKey = _threadKeyOf(payload);
    final _ThreadTurnState t = _turnOf(threadKey);
    if (!t.processing) return;
    final Object? plan = payload["plan"];
    final Object? subAgents = payload["subAgents"];
    t.planPhase = plan is List && plan.isNotEmpty;
    t.delegatePhase = subAgents is List && subAgents.isNotEmpty;
  }

  /// tool.call：按线程置位工具名（并发轮次互不覆盖）。
  void _handleToolCall(Map<String, dynamic> payload) {
    final String threadKey = _threadKeyOf(payload);
    final _ThreadTurnState t = _turnOf(threadKey);
    t.currentToolName = payload["toolName"]?.toString().trim() ?? "";
    // 统一埋点：工具内部名记入功能偏好（fail-open，不影响渲染分支）。
    final String? trackedTool = t.currentToolName;
    if (trackedTool != null && trackedTool.isNotEmpty) {
      unawaited(Analytics.instance.trackFeature(trackedTool));
    }
    // 上一把工具的口语化进度不能挂到新工具头上：先清空，等服务端为
    // 新工具下发参数化文案（没有就退回工具族映射表）。
    t.agentStatusLine = null;
    t.agentStatusPercent = null;
    // 有具体工具在跑，「拆解/派活」的阶段话术让位给工具族文案。
    t.planPhase = false;
    t.processing = true;
    // 浏览器族工具（agent_browser / shopping.* / browser.*）：点亮右上角悬浮窗
    // （首帧未到先显示「正在打开浏览器」，修复「手机端跑浏览器任务全程无反馈」——
    // 2026-11-12；2026-11-14 扩到购物比价/下单）。
    final Object? input = payload["input"];
    if (_toolUsesCloudBrowser(t.currentToolName ?? "", input)) {
      _browserTaskActive = true;
      _browserPreviewDismissed = false;
      browserPreviewImage = null;
      browserPreviewUrl = null;
      final Object? action = input is Map ? input["action"] : null;
      final String actionText = action is String ? action.trim() : "";
      browserPreviewAction = actionText.isNotEmpty
          ? actionText
          : _toolDefaultPreviewAction[t.currentToolName ?? ""];
    }
  }

  /// tool.result：当前这把工具结束，让位给下一把
  /// （若链式调用，紧随的 tool.call 会重新置位）。
  void _handleToolResult(Map<String, dynamic> payload) {
    final String threadKey = _threadKeyOf(payload);
    _turnOf(threadKey).currentToolName = null;
  }

  // ===== 主动性消息触达（决策卡已删除，2026-11-04 定调：一律落文本气泡）=====

  /// 是否处于后台（MobileHomePage 装配进 AmbientFeedsController 端口）。
  bool get _appBackgrounded =>
      AmbientFeedsController.instance.isAppBackgrounded?.call() ?? false;

  /// 横幅归属端不是本机（2026-11-23 主动触达 M1，需求 §3.7「多端取打断成本最低的
  /// 那一端」）。服务端只在两端都在线时才下发 `notifyOn`：人在电脑前活跃时这条
  /// 只归桌面弹，本机静默落气泡——同一条消息两端各弹一次是双份打扰。
  bool _bannerOnOtherDevice(Map<String, dynamic> payload) {
    final String notifyOn = payload["notifyOn"]?.toString() ?? "";
    if (notifyOn.isEmpty) return false;
    return notifyOn !=
        (AmbientFeedsController.instance.isMobile ? "mobile" : "desktop");
  }

  /// 唯一的后台系统通知出口（2026-12-09 架构定调「归链」）。
  ///
  /// 所有主动内容都先把消息落进线程，再调用本方法触达；`是否前台` / `是否归属
  /// 本机` 的判定只在这里做，各 handler 不再各写一份 `if (_appBackgrounded)`——
  /// 新增推送类型只要走「落线程 → 本方法」，结构上就不可能漏判或前台误弹。
  void _notifyIfBackgrounded({
    required String title,
    required String body,
    String? deliveryId,
    String? intentId,
    String? messageId,
    String? notificationKey,
    List<NotifyAction> actions = const <NotifyAction>[],
    String? why,
    Map<String, dynamic>? payload,
  }) {
    if (!_appBackgrounded) return;
    // 多端归属：服务端指定只归另一端时，本机静默落线程不弹横幅。
    if (payload != null && _bannerOnOtherDevice(payload)) return;
    if (body.trim().isEmpty) return;
    unawaited(LocalNotificationService.show(
      title: title,
      body: body,
      deliveryId: deliveryId,
      intentId: intentId,
      messageId: messageId,
      notificationKey: notificationKey,
      actions: actions,
      why: why,
    ));
  }

  /// 提醒升级链 popup 级（reminder_popup）→ 对话流文本气泡（真实消息持久化）。
  /// 后台时补系统通知触达；落流即已触达，自动回传 attention ack 让服务端
  /// 升级链收敛——升级链此后只在投递失败（离线/杀进程）时逐级升级。
  void _handleReminderPopupEvent(Map<String, dynamic> payload) {
    final String title = payload["title"]?.toString() ?? "提醒";
    final String message = payload["message"]?.toString() ?? "";
    final String priority = payload["priority"]?.toString() ?? "normal";
    final String attentionId = payload["attentionId"]?.toString() ?? "";
    if (attentionId.isNotEmpty) {
      unawaited(() async {
        try {
          await AttentionApi().ack(attentionId, via: "chat_stream");
        } catch (e) {
          debugPrint("[mobile reminder-popup] attention ack failed: $e");
        }
      }());
    }
    final String body =
        message.trim().isNotEmpty ? message.trim() : title.trim();
    if (body.isEmpty) return;
    // 服务端主动触达只回主界面（2026-11-12 用户定调）：旁聊是用户主动开的
    // 旁支上下文，提醒/升级链弹窗与旁聊内容无关，落旁聊线程会「回错会话」。
    final String serverMessageId = payload["messageId"]?.toString() ?? "";
    final String reminderId = serverMessageId.isNotEmpty
        ? serverMessageId
        : "assistant-reminder-${DateTime.now().microsecondsSinceEpoch}";
    if (_mainThreadMessages.any((ChatMessage m) => m.messageId == reminderId)) {
      return;
    }
    final reminderStamp = _timelineStamp(
      _mainSessionKey,
      serverOrder: _payloadOrder(payload),
    );
    final ChatMessage reminder = ChatMessage(
      messageId: reminderId,
      sessionId: _mainSessionKey,
      role: "assistant",
      text: body,
      timestamp: reminderStamp.timestamp,
      order: reminderStamp.order,
    );
    _insertAssistantOutOfBand(_mainSessionKey, reminder);
    _persist(reminder);
    notifyListeners();
    // 先落泡再弹横幅（唯一出口负责前台/归属端判定）。
    _notifyIfBackgrounded(
      title: priority == "urgent" ? "[紧急] $title" : title,
      body: message,
      messageId: payload["messageId"]?.toString() ??
          payload["deliveryId"]?.toString(),
      payload: payload,
    );
  }

  /// 睡前提醒（evening.digest）→ 对话流专属卡片。
  /// 2026-10-22 定调升级：结构化块（明日行程/天气/超支/今日回顾）由
  /// EveningDigestCard 渲染，narrationText 保留为卡顶部 agent 文案段；
  /// 旧服务端无 digest 结构时回退纯文本气泡。同为「真实消息」落本地
  /// 历史（重启后仍以卡片形态渲染，结构化载荷随消息加密持久化）。
  void _handleEveningDigestEvent(Map<String, dynamic> payload) {
    final Object? rawDigest = payload["digest"];
    final Map<String, dynamic>? digestMap =
        rawDigest is Map ? rawDigest.cast<String, dynamic>() : null;
    String text = payload["narrationText"]?.toString() ?? "";
    if (text.trim().isEmpty) {
      text = digestMap?["narrationText"]?.toString() ?? "";
    }
    if (text.trim().isEmpty) return;
    final bool structured = digestMap != null && digestMap.isNotEmpty;
    final String serverMessageId =
        (payload["messageId"] ?? "").toString().trim();
    final String messageId = serverMessageId.isNotEmpty
        ? serverMessageId
        : "assistant-evening-digest-${DateTime.now().microsecondsSinceEpoch}";
    final int tsMs = payload["ts"] is num
        ? (payload["ts"] as num).toInt()
        : DateTime.now().millisecondsSinceEpoch;
    final int existingIndex = _mainThreadMessages
        .indexWhere((ChatMessage m) => m.messageId == messageId);
    if (existingIndex >= 0) {
      final ChatMessage existing = _mainThreadMessages[existingIndex];
      if (!structured || existing.contentType == "evening_digest") return;
      final ChatMessage upgraded = existing.copyWith(
        text: text.trim(),
        contentType: "evening_digest",
        eveningDigest: digestMap,
      );
      _mainThreadMessages[existingIndex] = upgraded;
      _persist(upgraded);
      notifyListeners();
      return;
    }
    // 睡前提醒同为「真实消息」（2026-10-21）：落本地历史，重启后仍在。
    // 只落主会话线程（2026-11-12）：睡前提醒与旁聊无关。
    final int? serverOrder = _payloadOrder(payload);
    final digestStamp = _timelineStamp(
      _mainSessionKey,
      serverOrder: serverOrder ?? tsMs,
      displayTsMs: tsMs,
    );
    final ChatMessage digest = ChatMessage(
      messageId: messageId,
      sessionId: _mainSessionKey,
      role: "assistant",
      text: text.trim(),
      timestamp: DateTime.fromMillisecondsSinceEpoch(tsMs),
      order: digestStamp.order,
      contentType: structured ? "evening_digest" : "text",
      eveningDigest: structured ? digestMap : null,
    );
    _mainThreadMessages
        .insert(chatMessageInsertIndex(_mainThreadMessages, digest), digest);
    _persist(digest);
    notifyListeners();
    // 后台触达（2026-12-02）：切后台但进程存活时聊天 WS 仍在线（KeepAlive
    // 前台服务保活），服务端 offline-event-pusher 判 mobileDelivered=true
    // 不会走厂商推送兜底——这里补本地系统横幅（类微信，与 _finalizeReply /
    // _handleReminderPopupEvent 同款模式）。透传写穿回前台取件落在前台不
    // 命中；旧帧由 ts 新鲜度（120s）挡住，不弹过期横幅。同 messageId 去重
    // / 升级路径已在上方 return，天然只对首投弹一次。
    final bool fresh = DateTime.now().millisecondsSinceEpoch - tsMs < 120000;
    if (fresh) {
      _notifyIfBackgrounded(
        title: "明日速览",
        body: text.trim(),
        deliveryId: messageId,
        messageId: messageId,
      );
    }
  }

  /// 把透传帧里的列表字段归一化成 ChatMessage 需要的 Map 列表。
  static List<Map<String, dynamic>>? _pushedMaps(Object? raw) {
    if (raw is! List) return null;
    final List<Map<String, dynamic>> out = <Map<String, dynamic>>[];
    for (final Object? element in raw) {
      if (element is Map) out.add(Map<String, dynamic>.from(element));
    }
    return out.isEmpty ? null : out;
  }

  /// 透传写穿（2026-11-25 → 2026-11-26 扩到普通消息 / 卡片 / 看板）：
  /// HMS 透传在 App 被杀/后台时由原生整包落队列，启动/回前台取件后按 type
  /// 分派到既有 handler。不点通知也能看到内容。
  ///
  /// 去重口径：① 服务端 messageId（与 WS 直投、WAL 历史同一 id 空间）；
  /// ② stableKey（推送重试 / 重连补投）；③ 正文包含（±15 分钟的兜底）。
  void ingestPushedMessages(List<Map<String, dynamic>> items) {
    if (items.isEmpty) return;
    final List<ChatMessage> list = _mainThreadMessages;
    bool changed = false;
    for (final Map<String, dynamic> item in items) {
      Map<String, dynamic>? frame;
      final String wire = (item["wire"] ?? "").toString();
      if (wire.isNotEmpty) {
        try {
          final Object? decoded = jsonDecode(wire);
          if (decoded is Map) frame = Map<String, dynamic>.from(decoded);
        } catch (_) {
          /* 坏帧当作纯文本透传处理 */
        }
      }
      final String eventType =
          (item["type"] ?? frame?["type"] ?? "").toString();
      final Map<String, dynamic> payload = frame?["payload"] is Map
          ? Map<String, dynamic>.from(frame!["payload"] as Map)
          : <String, dynamic>{};

      // 账号隔离（2026-12-12）：透传帧 / 推送 data 里的 actorId 与当前登录
      // 账号不一致 → 整条丢弃，不落泡、不换卡、不弹看板。
      final String pushActor =
          (item["actorId"] ?? payload["actorId"] ?? "").toString().trim();
      if (pushActor.isNotEmpty && pushActor != ApiConfig.effectiveActorId) {
        continue;
      }

      // 卡片原地更新：命中已有消息才换卡；冷启动取件早于历史合并时先排队。
      if (eventType == "card.update" && payload.isNotEmpty) {
        if (!_historyReady || !_applyCardUpdate(payload)) {
          // 原消息还没在本地（WAL 历史尚未回填）→ 留到历史合并后再换卡。
          _pendingPushedCardUpdates.add(payload);
        } else {
          changed = true;
        }
        continue;
      }
      // 看板变更：与 WS agent.today_board 走同一个应用入口，不另拼一套状态。
      if (eventType == "agent.today_board") {
        OngoingStatusService.instance.applyPushedBoard(
          payload.isNotEmpty ? payload : item,
        );
        continue;
      }
      // 明日预览必须恢复结构化卡片，不能退化成通知正文气泡。
      if (eventType == "evening.digest") {
        final String stableKey = (item["stableKey"] ?? "").toString().trim();
        final String fallbackId = stableKey.isNotEmpty
            ? stableKey
            : "push-${item["deliveryId"] ?? DateTime.now().microsecondsSinceEpoch}";
        final Map<String, dynamic> digestPayload = <String, dynamic>{
          ...payload,
          if ((payload["messageId"] ?? "").toString().trim().isEmpty)
            "messageId": fallbackId,
          if (!(payload["ts"] is num) && item["ts"] is num) "ts": item["ts"],
        };
        if (payload.isEmpty) {
          final String body =
              (item["text"] ?? item["body"] ?? "").toString().trim();
          // 超长帧由 WAL 历史补卡；坏帧/旧透传才降级为纯文本。
          if (item["needHistory"] == true || body.isEmpty) continue;
          digestPayload["narrationText"] = body;
        }
        _handleEveningDigestEvent(digestPayload);
        continue;
      }

      final String rawText =
          (payload["finalText"] ?? item["text"] ?? item["body"] ?? "")
              .toString()
              .trim();
      if (rawText.isEmpty) continue;
      // 消息身份统一（2026-12-13）：服务端随透传下发这条消息在对话历史里的
      // messageId —— 气泡、WAL 历史、删除同步认同一个 id，在哪台设备删掉它，
      // 其他设备同步时都能按同一个 id 移除。旧透传没有该字段时退回
      // wire 里的 messageId / `push-<stableKey>` 旧口径。
      final String serverMessageId = (payload["messageId"] ??
              item["messageId"] ??
              payload["traceId"] ??
              "")
          .toString()
          .trim();
      final String stableKey = (item["stableKey"] ?? "").toString().trim();
      final String messageId = serverMessageId.isNotEmpty
          ? serverMessageId
          : stableKey.isNotEmpty
              ? "push-$stableKey"
              : "push-${item["deliveryId"] ?? DateTime.now().microsecondsSinceEpoch}";
      // 旧透传使用 push-<stableKey>；两种 id 空间都查，避免升级后同一条再落一次。
      if (list.any((ChatMessage m) =>
          m.messageId == messageId ||
          (stableKey.isNotEmpty && m.messageId == "push-$stableKey"))) {
        continue;
      }
      final int tsMs = (item["ts"] as num?)?.toInt() ??
          DateTime.now().millisecondsSinceEpoch;
      // 只跟「同一时刻附近」的助手消息做正文包含去重：WS 直投的卡 / 服务端留底
      // 与这条透传是同一事件；相隔一整天的同一句提醒不能被当成重复吞掉。
      final bool alreadyThere = list.any((ChatMessage m) {
        if (m.role != "assistant") return false;
        if ((m.timestamp.millisecondsSinceEpoch - tsMs).abs() >
            15 * 60 * 1000) {
          return false;
        }
        final String lt = m.text.trim();
        if (lt.isEmpty) return false;
        if (lt.length >= 8 && rawText.contains(lt)) return true;
        if (rawText.length >= 8 && lt.contains(rawText)) return true;
        return false;
      });
      if (alreadyThere) continue;
      // 透传载荷里的动作视图同样挂到气泡上（2026-12-03）：进程被杀时点通知
      // 只回对话，按钮必须能在气泡里点，不能再依赖已删除的底部半屏页。
      // 动作视图优先取 wire 里的（WS 事件镜像）；主动管道的离线推送没有 wire，
      // 服务端把 actionIntent 直接放进透传 data（2026-12-03），这里一并接住——
      // 点通知只回对话，按钮必须在气泡里可点。
      final Object? rawPushedIntent =
          payload["actionIntent"] ?? item["actionIntent"];
      final Map<String, dynamic>? pushedIntent =
          rawPushedIntent is Map
              ? Map<String, dynamic>.from(rawPushedIntent)
              : null;
      final List<NotifyAction> pushedActions =
          NotifyAction.listFromIntent(pushedIntent);
      final int pushedOrder =
        _payloadOrder(payload) ??
        _payloadOrder(item) ??
        tsMs;
      final ChatMessage msg = ChatMessage(
        messageId: messageId,
        sessionId: _mainSessionKey,
        role: "assistant",
        text: rawText,
        timestamp: DateTime.fromMillisecondsSinceEpoch(tsMs),
        order: pushedOrder,
        mediaCards: _pushedMaps(payload["mediaCards"]),
        renderBlocks: _pushedMaps(payload["renderBlocks"]),
        envelopeBlocks: _pushedMaps(payload["envelopeBlocks"]),
        notifyActions: pushedActions.isEmpty ? null : pushedActions,
        why: (payload["why"]?.toString().trim().isEmpty ?? true)
            ? null
            : payload["why"]?.toString(),
      );
      // 按统一时间线落位：透传可能比 App 启动早（TTL 内补来），
      // 不能一律追加到末尾；服务端 order 与本地旧消息 timestamp 同一比较器。
      list.insert(chatMessageInsertIndex(list, msg), msg);
      _rememberThreadOrder(_mainSessionKey, pushedOrder);
      _persist(msg);
      changed = true;
    }
    if (changed) notifyListeners();
  }

  /// 主动性消息（agent.proactive_message）→ 一律落对话流文本气泡。
  /// 决策卡已删除（2026-11-04 定调）。2026-11-10 根修（用户定调）：分级
  /// 触达把控全部删除——后台一律系统通知，不再按 normal/high/critical
  /// 分路（normal 级被静默正是「消息发不出来」的客户端侧根源）。
  /// 播放事件内联 TTS（proactive_voice / voice.alarm / voice.speak 共用）。
  /// 未配置 TTS 时静默返回——文本已由对话流或系统通知承载。
  void _playEventTts(Map<String, dynamic> payload) {
    final String? base64 = PhoneCallController.extractTtsBase64(payload["tts"]);
    if (base64 != null) {
      unawaited(TtsPlayer.instance.playFromBase64(base64));
    }
  }

  /// 语音类主动消息（agent.proactive_voice / agent.voice.alarm）的文字正文
  /// 也作为一条普通助手消息落进主会话（2026-12-03 用户定调：所有主动推送内容
  /// 都先出现在对话界面，和正常对话一样；系统通知只做后台补充提醒）。
  void _appendVoiceProactiveBubble(Map<String, dynamic> payload) {
    final String text = (payload["text"]?.toString() ?? "").trim();
    if (text.isEmpty) return;
    final String sourceId =
        (payload["messageId"] ?? payload["deliveryId"] ?? "").toString();
    // 服务端 WAL 行用 payload.messageId 作 messageId：客户端沿用同一个 id，
    // 历史回填才能按 id 去重（否则同一句主动语音会在重启后出现两遍）。
    final String messageId = sourceId.isNotEmpty
        ? sourceId
        : "assistant-voice-proactive-${DateTime.now().microsecondsSinceEpoch}";
    if (_mainThreadMessages.any((ChatMessage m) => m.messageId == messageId)) {
      return;
    }
    final voiceStamp = _timelineStamp(
      _mainSessionKey,
      serverOrder: _payloadOrder(payload),
    );
    final ChatMessage msg = ChatMessage(
      messageId: messageId,
      sessionId: _mainSessionKey,
      role: "assistant",
      text: text,
      timestamp: voiceStamp.timestamp,
      order: voiceStamp.order,
    );
    _insertAssistantOutOfBand(_mainSessionKey, msg);
    _persist(msg);
    notifyListeners();
  }

  void _handleProactiveMessageEvent(Map<String, dynamic> payload) {
    final String serverMessageId = payload["messageId"]?.toString() ?? "";
    // 落流补投（2026-11-23）：重连补投的历史消息只落气泡——横幅在推送送达时
    // 已经弹过一次，补投再弹就是同一内容打扰两次。
    final bool isReplay = payload["replay"] == true;
    // 本地历史还没加载完就先压住补投：此刻内存是空的，按它判重必然误判成
    // 「新消息」，每次冷启动都把同一条消息（连同旧按钮）再演一遍。
    if (isReplay && !_historyReady) {
      _pendingReplays.add(payload);
      return;
    }
    // 「补投只补缺」（2026-11-24）：同一条 messageId 已在本机（历史合入或本进程
    // 已落屏）就整条忽略——不重复落泡；只把仍未过期的按钮回挂到已有气泡上
    // （历史不持久化按钮，否则待办动作会静默失效）。
    if (serverMessageId.isNotEmpty &&
        _mainThreadMessages
            .any((ChatMessage m) => m.messageId == serverMessageId)) {
      _reattachReplayActions(serverMessageId, payload);
      return;
    }
    final String title = payload["title"]?.toString() ?? "Agent 主动联系";
    final String text = payload["text"]?.toString() ?? "";
    final String deliveryId = payload["deliveryId"]?.toString() ?? "";
    // 「为什么是现在」（§3.10 可解释，2026-11-23）：服务端把引擎裁决链翻成的
    // 一句人话（explainTiming）随载荷下发，气泡长按面板与通知栏 infoText 共用。
    // 缺省不下发 = 普通消息，长按无响应（与对话回复同权）。
    final String why = payload["why"]?.toString().trim() ?? "";
    if (deliveryId.isNotEmpty) {
      AmbientFeedsController.instance
          .sendProactiveOutcome(deliveryId, "viewed");
    }
    // 「通知即界面」（2026-11-13）：服务端随消息下发 actionIntent —— 同一批动作
    // 同时挂到**通知栏**与**对话气泡**。两个渲染面，同一个 actionId + 同一枚
    // token：在哪儿拍板都一样，服务端只认一次（幂等）。
    final Map<String, dynamic>? intent =
        payload["actionIntent"] is Map<String, dynamic>
            ? payload["actionIntent"] as Map<String, dynamic>
            : null;
    final List<NotifyAction> actions = NotifyAction.listFromIntent(intent);
    final String intentId = intent?["intentId"]?.toString() ?? "";
    // 2026-12-03 用户定调：主动消息只作为一条普通对话消息落在对话流里，
    // 不再根据补投载荷弹决策半屏页；动作按钮由气泡内联渲染，点通知只回对话。
    //
    // 系统通知的时机（2026-12-09 用户定调，类微信）：必须与气泡落流在**同一个
    // 处理点**——先落泡、写完本地历史，再弹横幅。前台（任何页面）一律不弹；
    // 只有后台/锁屏/被杀才弹。通知在下方气泡落位之后统一发出（见文件末尾），
    // 不再放在这里提前弹，杜绝「对话里已有、横幅后到」。
    // §4.3 步骤 3：用户在通知栏回的那一句话，作为**一条**用户气泡落进主会话。
    // 服务端唯一写入端是 runChatTurnForActor（一次性 token 幂等 + turn 级幂等），
    // 客户端绝不替它再发一遍 chat.user_message / chat.user_action——那条转写路
    // 「必然多出一条用户气泡」，叠上本事件与历史 reconcile，就是「回一句冒出好几
    // 条」的来路。回复原文随应答事件经 payload.userText 带回（服务端未带时这里
    // 什么都不做，气泡由历史 reconcile 补上），气泡 id 直接复用服务端落库 id
    // （notification-reply-<root>-<被应答轮次>）：重复投递与补投按同一 id 归并。
    final Object? replyRaw = payload["reply"];
    final String replyUserText = (payload["userText"]?.toString() ?? "").trim();
    if (replyRaw is Map && replyUserText.isNotEmpty) {
      final String root = replyRaw["rootIntentId"]?.toString() ?? "";
      final int? answeredRound =
          int.tryParse(replyRaw["round"]?.toString() ?? "");
      // 事件里的 round 是应答的「下一轮」：被应答的那轮 = round - 1
      if (root.isNotEmpty && answeredRound != null && answeredRound > 1) {
        final String userMsgId =
            "notification-reply-$root-${answeredRound - 1}";
        if (!_mainThreadMessages
            .any((ChatMessage m) => m.messageId == userMsgId)) {
          final replyStamp = _timelineStamp(_mainSessionKey);
          final ChatMessage userMsg = ChatMessage(
            messageId: userMsgId,
            sessionId: _mainSessionKey,
            role: "user",
            text: replyUserText,
            timestamp: replyStamp.timestamp,
            order: replyStamp.order,
          );
          _mainThreadMessages.add(userMsg);
          _persist(userMsg);
        }
      }
    }
    if (text.trim().isEmpty) return;
    // 应用内顶部弹窗已删除（2026-11-04 定调）：告知类只落对话流气泡，
    // 不再叠加应用内横幅/系统通知；后台触达靠落流 + 重连补投。
    // 手机端定调（2026-10-21）：主动消息是「真实消息」——与正常对话回复
    // 同等地位落本地历史（重启后仍在），而非一次性浮层。
    // 2026-10-26 定调：气泡只放正文（与正常对话格式一致），title 留给
    // 横幅/系统通知；离开时长等缘由由服务端写进正文。
    // 服务端带 messageId 时沿用（首启引导取名卡要挂到该泡下，两端必须同 id）；
    // 其余主动性消息仍由客户端本地生成 id。
    // 主动性消息只落主会话线程（2026-11-12 用户定调）：提醒/主动触达与旁聊
    // 无关，此刻即使停在旁聊里也不允许把气泡带进旁聊线程。
    // 离线补推的到点提醒带 firedAt（原定触发时刻，epoch ms）：气泡按原时间
    // 落屏——补推不冒充"刚刚发的"；无 firedAt 的常规主动消息用到达时刻。
    final dynamic rawFiredAt = payload["firedAt"];
    final int? firedAtMs =
        rawFiredAt == null ? null : int.tryParse(rawFiredAt.toString());
    final int? firedOrder =
        _payloadOrder(payload) ??
        (firedAtMs != null && firedAtMs > 0 ? firedAtMs : null);
    final proactiveStamp = _timelineStamp(
      _mainSessionKey,
      serverOrder: firedOrder,
      displayTsMs: firedAtMs,
    );
    final ChatMessage proactive = ChatMessage(
      messageId: serverMessageId.isNotEmpty
          ? serverMessageId
          : "assistant-proactive-${DateTime.now().microsecondsSinceEpoch}",
      sessionId: _mainSessionKey,
      role: "assistant",
      text: text,
      timestamp: firedAtMs != null && firedAtMs > 0
          ? DateTime.fromMillisecondsSinceEpoch(firedAtMs)
          : proactiveStamp.timestamp,
      order: proactiveStamp.order,
      // 「通知即界面」（2026-11-13）：同一批动作同时挂到气泡与通知栏——
      // 两个渲染面，同一个 actionId + 同一枚 token。
      notifyActions: actions.isEmpty ? null : actions,
      why: why.isEmpty ? null : why,
    );
    // 首启引导两泡（kind=first_meeting_intro）：不走「收到即落屏」，进排队通道
    // 按节奏逐条揭示——服务端两条相隔不到一秒，直接 append 会两泡一起刷在
    // 界面里，看不出「一条条发过来」（2026-11-09 反馈）。
    if ((payload["kind"]?.toString() ?? "") == "first_meeting_intro") {
      _enqueueIntroBubble(proactive);
      return;
    }
    _insertAssistantOutOfBand(_mainSessionKey, proactive);
    _persist(proactive);
    notifyListeners();
    // 气泡已落流、已写本地历史，此刻再弹系统通知：通知响起时这条消息一定
    // 已在会话里（点进来看得到）。只后台弹；前台任何页面都不弹。
    // 补投（isReplay）不弹——推送送达时已经弹过一次；非横幅归属端不弹。
    if (!isReplay) {
      _notifyIfBackgrounded(
        title: title,
        body: text,
        deliveryId: deliveryId.isEmpty ? null : deliveryId,
        intentId: intentId.isEmpty ? null : intentId,
        messageId: serverMessageId.isNotEmpty ? serverMessageId : null,
        // 到点提醒若已由预告/其它通道弹过，命中同一个系统通知 id 原地刷新。
        notificationKey:
            (payload["kind"]?.toString() ?? "") == "schedule_reminder" &&
                    deliveryId.isNotEmpty
                ? deliveryId
                : null,
        actions: actions,
        why: why.isEmpty ? null : why,
        payload: payload,
      );
    }
  }

  /// 比价登录自动闭环结果卡（agent.shopping_auto_ready，2026-11-21）。
  ///
  /// 服务端后台检测到扫码登录成功、自动续跑比价后主动推来。落一条完整
  /// assistant 消息：正文 + 比价卡。卡按 [AGENT_RESULT_CARD_START] 标记块
  /// + envelopeBlocks 双写，与 card.update / done 帧同一约定——渲染层、
  /// 历史回放、复制三处一致，不把卡 JSON 漏进纯文本气泡。
  void _handleShoppingAutoReady(Map<String, dynamic> payload) {
    final String text = payload["text"]?.toString() ?? "登录搞定，价格帮你比好了——";
    final Object? card = payload["card"];
    if (card is! Map) return;
    final Map<String, dynamic> cardMap = Map<String, dynamic>.from(card);
    final String block =
        "[AGENT_RESULT_CARD_START]\n${jsonEncode(cardMap)}\n[AGENT_RESULT_CARD_END]";
    final String serverMessageId = payload["messageId"]?.toString() ??
        "shopping-auto-${DateTime.now().microsecondsSinceEpoch}";
    final shoppingStamp = _timelineStamp(
      _mainSessionKey,
      serverOrder: _payloadOrder(payload),
    );
    final ChatMessage msg = ChatMessage(
      messageId: serverMessageId,
      sessionId: _mainSessionKey,
      role: "assistant",
      text: "$text\n$block",
      timestamp: shoppingStamp.timestamp,
      order: shoppingStamp.order,
      envelopeBlocks: <Map<String, dynamic>>[
        <String, dynamic>{"type": "card", "card": cardMap},
      ],
    );
    _insertAssistantOutOfBand(_mainSessionKey, msg);
    _persist(msg);
    notifyListeners();
    // 后台触达（2026-12-06）：比价登录自动闭环是用户主动发起的长流程，
    // 结果卡到达时 App 多半在后台。此前只落对话流、不弹系统通知，用户
    // 不知道已经比完了。
    _notifyIfBackgrounded(
      title: payload["title"]?.toString() ?? "比价好了",
      body: text.trim(),
      deliveryId: "shopping-$serverMessageId",
      messageId: serverMessageId,
    );
  }

  /// 语音条落地（agent.voice.message，与桌面 main.dart:2244 同构）。
  ///
  /// 服务端推来的 payload：messageId / text / transcript / mediaUrl / durationMs /
  /// skippedReason / threadId。有 mediaUrl 落 contentType=audio + audio 附件（渲染可重播气泡）；
  /// 无 mediaUrl（TTS 失败降级）落纯文本消息，让用户至少看见内容。
  ///
  /// 线程归属（2026-12-16 根修）：语音条必须落回触发它的线程。此前固定落主线程，
  /// 在旁聊里让 Agent 发语音时表现为「工具调用成功、对话里却没有语音条」。
  void _handleVoiceMessageEvent(Map<String, dynamic> payload) {
    final String messageId = payload["messageId"]?.toString() ??
        "voice-${DateTime.now().microsecondsSinceEpoch}";
    final String text = payload["text"]?.toString() ?? "";
    final String transcript = payload["transcript"]?.toString() ?? text;
    final String? mediaUrl = payload["mediaUrl"]?.toString();
    final int durationMs = (payload["durationMs"] as num?)?.toInt() ?? 0;
    final String? skippedReason = payload["skippedReason"]?.toString();
    final String threadKey = _resolveVoiceThreadKey(payload);

    // 去重：同 messageId 已在任意线程则不重复入列（重连/补投安全）。
    if (_sessionMessages.values
        .any((list) => list.any((m) => m.messageId == messageId))) {
      return;
    }

    final List<MessageAttachment> attachments = <MessageAttachment>[];
    if (mediaUrl != null && mediaUrl.isNotEmpty) {
      attachments.add(MessageAttachment(
        type: MessageAttachmentType.audio,
        url: mediaUrl,
        durationMs: durationMs,
        transcript: transcript.isEmpty ? null : transcript,
        mimeType: "audio/mpeg",
      ));
    }
    final bool hasAudio = attachments.isNotEmpty;
    final voiceStamp = _timelineStamp(
      threadKey,
      serverOrder: _payloadOrder(payload),
    );
    final ChatMessage voiceMsg = ChatMessage(
      messageId: messageId,
      sessionId: threadKey,
      role: "assistant",
      text: hasAudio
          ? ""
          : (transcript.isNotEmpty
              ? transcript
              : (skippedReason?.isNotEmpty == true
                  ? "语音消息生成失败：$skippedReason"
                  : "语音消息生成失败")),
      timestamp: voiceStamp.timestamp,
      order: voiceStamp.order,
      contentType: hasAudio ? "audio" : "text",
      durationMs: hasAudio && durationMs > 0 ? durationMs : null,
      attachments: attachments,
    );
    // 线程没进过（无内存桶）时只落盘：进入该线程时由本地历史整段铺开，
    // 若先建一个只含语音条的空桶，反而会跳过该线程已有历史。
    if (_sessionMessages.containsKey(threadKey) ||
        threadKey == _activeSessionKey) {
      _insertAssistantOutOfBand(
        threadKey,
        voiceMsg,
        traceId: payload["traceId"]?.toString(),
      );
      notifyListeners();
    }
    _persist(voiceMsg);
    // 后台触达（2026-12-06）：语音条此前只落对话流，App 在后台时用户完全
    // 感知不到「Agent 发来一条语音」。后台补一条系统通知，正文用转写文本。
    final String notifyBody =
        transcript.trim().isNotEmpty ? transcript.trim() : text.trim();
    _notifyIfBackgrounded(
      title: "语音消息",
      body: notifyBody,
      deliveryId: "voice-$messageId",
      messageId: messageId,
    );
  }

  /// 语音事件的线程归属：显式 threadId > traceId 反查本轮登记线程 > 当前线程。
  /// 旧服务端不带 threadId 时，用 turn 事件登记的 trace→线程映射兜底，
  /// 保证旁聊里发起的语音条不会因为协议版本差异落错线程。
  String _resolveVoiceThreadKey(Map<String, dynamic> payload) {
    final String explicit = payload["threadId"]?.toString() ?? "";
    if (explicit.isNotEmpty) {
      return explicit;
    }
    final String traceId = payload["traceId"]?.toString() ?? "";
    if (traceId.isNotEmpty) {
      final String? traced = _traceThread[traceId];
      if (traced != null && traced.isNotEmpty) {
        return traced;
      }
    }
    return _activeSessionKey;
  }

  /// 执行一个「拍板」动作（2026-11-13「通知即界面」）。
  ///
  /// 对话内按钮与通知栏按钮共用同一个 actionId + 同一枚 token——两个渲染面，
  /// 一套语义：不管在哪儿点，服务端都只执行一次（幂等）。
  ///
  /// 执行后：气泡上的按钮撤掉（同一条决策拍完就不再留可点的按钮），并落一条
  /// 回执气泡，让用户看见「到底发生了什么」——不回执的话按钮点了像没点。
  Future<void> runNotifyAction(NotifyAction action, {String input = ""}) async {
    final ActionReceipt receipt =
        await executeNotifyAction(action, input: input);
    // 失败 ≠ 已经拍板：按钮必须留着让用户重试（2026-11-23 周界 401 事故——
    // 按钮被撤掉、错误文案却伪装成助手回执，用户既不能重试也不知道发生了
    // 什么）。失败走错误提示条，成功才撤按钮并落回执气泡。
    if (!receipt.ok) {
      errorMessage = receipt.message;
      _armErrorHintAutoClear();
      notifyListeners();
      return;
    }
    final List<ChatMessage> messages = _mainThreadMessages;
    for (int i = 0; i < messages.length; i++) {
      final List<NotifyAction>? acts = messages[i].notifyActions;
      if (acts == null) continue;
      if (!acts.any((NotifyAction a) => a.actionId == action.actionId))
        continue;
      messages[i] = messages[i].copyWith(notifyActions: const <NotifyAction>[]);
      break;
    }
    final ackStamp = _timelineStamp(_mainSessionKey);
    final ChatMessage ack = ChatMessage(
      messageId: "assistant-notify-${DateTime.now().microsecondsSinceEpoch}",
      sessionId: _mainSessionKey,
      role: "assistant",
      text: receipt.message,
      timestamp: ackStamp.timestamp,
      order: ackStamp.order,
    );
    messages.add(ack);
    _persist(ack);
    notifyListeners();
  }

  // ===== 首启引导两泡：依次到达（2026-11-09）=====

  /// 两泡之间的最小间隔：像真人连发两条，前一条读得完再来下一条。
  static const Duration _introRevealGap = Duration(milliseconds: 1400);

  /// 已收到但还没落屏的开场白气泡（FIFO）。
  final List<ChatMessage> _introQueue = <ChatMessage>[];
  bool _introPumping = false;
  DateTime? _lastIntroRevealAt;

  /// 早到没处挂的取名卡：messageId → 卡片载荷。
  final Map<String, Map<String, dynamic>> _pendingNameCards =
      <String, Map<String, dynamic>>{};

  bool _disposed = false;

  /// 开场白正在「输入中」（排队中还有气泡没落屏）：页面据此显示打字气泡。
  bool get isIntroTyping => _introQueue.isNotEmpty;

  void _enqueueIntroBubble(ChatMessage m) {
    _introQueue.add(m);
    notifyListeners();
    unawaited(_pumpIntroQueue());
  }

  /// 逐条揭示：第一条立即落屏，之后每条至少间隔 [_introRevealGap]。
  Future<void> _pumpIntroQueue() async {
    if (_introPumping) return;
    _introPumping = true;
    try {
      while (_introQueue.isNotEmpty) {
        final DateTime? last = _lastIntroRevealAt;
        if (last != null) {
          final Duration wait =
              _introRevealGap - DateTime.now().difference(last);
          if (wait > Duration.zero) {
            await Future<void>.delayed(wait);
          }
        }
        if (_disposed || _introQueue.isEmpty) break;
        final ChatMessage m = _introQueue.removeAt(0);
        // 开场白是首启引导（只发生在主会话）：揭示时若已不在主线程也落主线程。
        _mainThreadMessages.add(m);
        _persist(m);
        _lastIntroRevealAt = DateTime.now();
        // 卡可能比泡先到：泡落屏这一刻补挂。
        _attachPendingNameCard(m.messageId);
        notifyListeners();
      }
    } finally {
      _introPumping = false;
      if (!_disposed) notifyListeners();
    }
  }

  // ===== 接驳确认卡（agent.transfer_reminder，2026-10-18）=====

  /// 接驳提醒落卡：行程段临近到达（如高铁快到站）时服务端推送，往对话流
  /// 追加一张「接驳确认卡」（contentType="transfer_reminder"）。用户在其他
  /// tab 时控制器照常收事件落卡（MobileHomePage IndexedStack 保活），重进
  /// 会话看到同一张卡不重复弹；后台时补一条系统通知触达（同 reminder_popup
  /// 分流）。卡内存态不持久化：重启后消失，时刻窗已过的确认卡无意义。
  void _handleTransferReminderEvent(Map<String, dynamic> payload) {
    final Map<String, dynamic> segment =
        payload["segment"] is Map<String, dynamic>
            ? payload["segment"] as Map<String, dynamic>
            : const <String, dynamic>{};
    final String message = payload["message"]?.toString() ?? "";
    final String from = segment["from"]?.toString() ?? "";
    final String to = segment["to"]?.toString() ?? "";
    if (message.trim().isEmpty && from.isEmpty && to.isEmpty) return;
    final String serverMessageId = payload["messageId"]?.toString() ?? "";
    final String messageId = serverMessageId.isNotEmpty
        ? serverMessageId
        : "transfer-reminder-${DateTime.now().microsecondsSinceEpoch}";
    if (_mainThreadMessages.any((ChatMessage m) => m.messageId == messageId)) {
      return;
    }
    final transferStamp = _timelineStamp(
      _mainSessionKey,
      serverOrder: _payloadOrder(payload),
    );
    final ChatMessage transferMsg = ChatMessage(
      messageId: messageId,
      sessionId: _mainSessionKey,
      role: "assistant",
      text: message,
      timestamp: transferStamp.timestamp,
      order: transferStamp.order,
      contentType: "transfer_reminder",
      transferReminder: <String, dynamic>{
        "message": message,
        "segment": Map<String, dynamic>.of(segment),
        if (payload["minutesUntilArrival"] is int)
          "minutesUntilArrival": payload["minutesUntilArrival"] as int,
        "planId": payload["planId"]?.toString() ?? "",
        // 相位（2026-10-18）：pre_arrival 到达提醒 / pre_departure 返程出发提醒
        //（卡面带「导航去车站」）/ missing_time 求补充时刻
        "phase": payload["phase"]?.toString() ?? "",
        "state": "pending",
      },
    );
    _insertAssistantOutOfBand(_mainSessionKey, transferMsg);
    // 落本地历史（2026-12-16）：此前只进内存，重启后接驳确认卡凭空消失。
    _persist(transferMsg);
    notifyListeners();
    // 先落卡再弹横幅（唯一出口负责前台判定）。
    _notifyIfBackgrounded(
      title: "接驳提醒",
      body: message,
      payload: payload,
    );
  }

  /// 接驳确认卡按钮回调（MobileChatPage 调用）：以用户身份经现有 [send]
  /// 链路发出固定文本（接站/接机由行程段类型决定，后端 Agent 走
  /// ride_hailing 工具真实下单；不用了则回绝并收起卡片），并原地翻转终态。
  /// 已定稿的卡幂等不重复回复。
  void respondTransferReminder(String messageId, bool accept) {
    final int idx = messages.indexWhere((m) => m.messageId == messageId);
    if (idx < 0) return;
    final Map<String, dynamic>? card = messages[idx].transferReminder;
    if (card == null || card["state"]?.toString() != "pending") return;
    final Map<String, dynamic> segment = card["segment"] is Map<String, dynamic>
        ? card["segment"] as Map<String, dynamic>
        : const <String, dynamic>{};
    final String from = segment["from"]?.toString() ?? "";
    final String to = segment["to"]?.toString() ?? "";
    final bool isFlight = segment["type"]?.toString() == "flight";
    final String text =
        accept ? "帮我预约从$from到$to的${isFlight ? "接机" : "接站"}车" : "不用了,我自己安排";
    messages[idx] = messages[idx].copyWith(
      transferReminder: Map<String, dynamic>.of(card)
        ..["state"] = accept ? "accepted" : "declined",
    );
    notifyListeners();
    unawaited(send(text));
  }

  /// 「导航去车站」（接驳出发卡 pre_departure，2026-10-18）：服务端把车站名
  /// 解析成高德 Web 导航 URI（/travel-map/nav/transfer-link，优先坐标、降级
  /// 纯名称），系统浏览器打开即开始导航。不翻转卡片状态——导航与叫车互斥
  /// 但都不代表确认完成；解析/打开失败静默提示，不打断对话。
  Future<void> openTransferNav(String messageId) async {
    final int idx = messages.indexWhere((m) => m.messageId == messageId);
    if (idx < 0) return;
    final Map<String, dynamic>? card = messages[idx].transferReminder;
    if (card == null) return;
    final Map<String, dynamic> segment = card["segment"] is Map<String, dynamic>
        ? card["segment"] as Map<String, dynamic>
        : const <String, dynamic>{};
    final String station = segment["from"]?.toString() ?? "";
    if (station.trim().isEmpty) return;
    try {
      final Uri req =
          Uri.parse("${ApiConfig.httpBase}/travel-map/nav/transfer-link")
              .replace(
                  queryParameters: <String, String>{"name": station.trim()});
      final http.Response res =
          await NbHttp.get(req).timeout(const Duration(seconds: 8));
      final dynamic url = jsonDecode(utf8.decode(res.bodyBytes))["url"];
      if (res.statusCode == 200 &&
          url is String &&
          url.startsWith("https://")) {
        await launchUrl(Uri.parse(url), mode: LaunchMode.externalApplication);
        return;
      }
    } catch (_) {/* 落到底部提示 */}
    // 服务端不可达：退回「发消息让 Agent 引导」的既有链路
    unawaited(send("帮我导航去$station"));
  }

  /// 本地卡内动作：卡片按钮里写 `local.*` 的，客户端当场执行（不落消息、不走服务端）。
  ///
  /// 目前是快递卡用的三个（2026-12-13）：
  ///   local.copy     剪贴板复制（取件码 / 运单号）
  ///   local.navigate 拉起高德 App 导航（payload.lat / lng；没有坐标就按柜机名搜索），
  ///                  拉起失败回落高德网页版；OpenLogistics 时再给「打开对话」。
  ///   local.call     拨打快递员电话（走手机桥接的原生拨号确认窗）
  ///
  /// 返回是否受理（false = 参数不全，调用方据此提示而不是发消息）。
  bool _runLocalCardAction(
    String action,
    AgentResultAction cardAction,
    AgentResultData cardData,
    String? messageId,
  ) {
    // 本地动作只改本机状态、不产生消息；cardData / messageId 保留在签名里，
    // 供后续 local.* 扩展（如按卡片归属回写本地卡）使用。
    final Map<String, dynamic> payload = cardAction.payload;
    switch (action) {
      case "local.copy":
        final String value = (payload["value"] ?? "").toString().trim();
        if (value.isEmpty) return false;
        unawaited(Clipboard.setData(ClipboardData(text: value)));
        final String what = (payload["label"] ?? "").toString().trim();
        _localNotice(what.isEmpty ? "已复制 $value" : "$what 已复制：$value");
        return true;
      case "local.navigate":
        unawaited(_openParcelNavigation(payload));
        return true;
      case "local.call":
        final String phone = (payload["phone"] ?? "").toString().trim();
        if (phone.isEmpty) return false;
        unawaited(_dialCourier(phone, (payload["name"] ?? "快递员").toString()));
        return true;
      default:
        // 不认识的 local.*：如实告知，不静默吞掉
        errorMessage = "这个操作当前版本还不支持";
        notifyListeners();
        return false;
    }
  }

  /// 拉起导航：优先高德 App（geo: → androidamap://），失败回落高德网页版。
  /// 没有坐标时按柜机/驿站名做关键词搜索（计划：算不出位置就不显示地图卡，
  /// 但按钮仍然可用——按名字搜到附近）。
  Future<void> _openParcelNavigation(Map<String, dynamic> payload) async {
    final num? lat = payload["lat"] is num ? payload["lat"] as num : num.tryParse("${payload["lat"] ?? ""}");
    final num? lng = payload["lng"] is num ? payload["lng"] as num : num.tryParse("${payload["lng"] ?? ""}");
    final String name = (payload["label"] ?? "取件点").toString().trim();
    final List<Uri> candidates = <Uri>[];
    if (lat != null && lng != null) {
      candidates.add(Uri.parse(
          "androidamap://viewMap?sourceApplication=nextbot&poiname=${Uri.encodeComponent(name)}&lat=$lat&lon=$lng&dev=0"));
      candidates.add(Uri.parse("geo:$lat,$lng?q=$lat,$lng(${Uri.encodeComponent(name)})"));
      candidates.add(Uri.parse(
          "https://uri.amap.com/marker?position=$lng,$lat&name=${Uri.encodeComponent(name)}&callnative=1"));
    } else {
      candidates.add(Uri.parse(
          "androidamap://keywordNavi?sourceApplication=nextbot&keyword=${Uri.encodeComponent(name)}&style=2"));
      candidates.add(Uri.parse(
          "https://uri.amap.com/search?keyword=${Uri.encodeComponent(name)}&callnative=1"));
    }
    for (final Uri uri in candidates) {
      try {
        if (await launchUrl(uri, mode: LaunchMode.externalApplication)) return;
      } catch (_) {
        /* 试下一个 */
      }
    }
    _localNotice("没找到能打开导航的应用");
  }

  /// 拨打快递员电话：走原生拨号确认窗（与 Agent 发起的外呼同一个 [PhoneDialInvoker]），
  /// 桥接不可用（桌面 / 没有插件）时回落系统 tel: 链接。
  Future<void> _dialCourier(String phone, String name) async {
    final Map<String, dynamic> result = await PhoneDialInvoker.dial(
      number: phone,
      contactName: name,
      reason: "快递员联系",
    );
    if (result["ok"] == true) return;
    try {
      if (await launchUrl(Uri.parse("tel:$phone"), mode: LaunchMode.externalApplication)) {
        return;
      }
    } catch (_) {
      /* 落到底部提示 */
    }
    _localNotice("这台设备没法拨号，号码是 $phone");
  }

  /// 本地卡内动作的轻提示：复用对话页底部的 errorMessage 条（自动延时清空）。
  void _localNotice(String message) {
    errorMessage = message;
    notifyListeners();
    Timer(const Duration(seconds: 3), () {
      if (errorMessage == message) {
        errorMessage = null;
        notifyListeners();
      }
    });
  }

  /// 思考态或流式开始时,确保有一条等待中的助手消息（落在 [threadKey] 线程桶）。
  void _openStreamingMessage(Map<String, dynamic> payload, String threadKey) {
    final _ThreadTurnState t = _turnOf(threadKey);
    if (t.streamingMessageId != null) return;
    final String? traceId = payload["traceId"]?.toString();
    final String id = payload["messageId"]?.toString() ??
        (traceId != null && traceId.isNotEmpty
            ? "assistant-$traceId"
            : "assistant-streaming");
    final List<ChatMessage> list = _sessionMessages.putIfAbsent(
      threadKey,
      () => <ChatMessage>[],
    );
    final streamStamp = _timelineStamp(
      threadKey,
      serverOrder: _payloadOrder(payload),
    );
    final ChatMessage placeholder = ChatMessage(
      messageId: id,
      sessionId: threadKey,
      role: "assistant",
      text: "",
      timestamp: streamStamp.timestamp,
      order: streamStamp.order,
      streaming: true,
    );
    list.insert(chatMessageInsertIndex(list, placeholder), placeholder);
    t.streamingMessageId = id;
    if (threadKey == _activeSessionKey) notifyListeners();
  }

  /// 在一轮生成过程中到达的「带外」助手消息（语音条 / 主动提醒 / 接续卡等）
  /// 落位（2026-12-16 顺序根修）。
  ///
  /// 问题形态：chat.turn_started 先建了一条空占位泡当流式锚点，随后 Agent 调用
  /// voice.send_message 推来语音条，语音条 append 到占位泡后面；正文稍后流进
  /// 占位泡 → 落屏顺序变成「文字在前、语音条在最后」，与生成顺序（先语音后
  /// 文字）相反，重启后本地库按 timestamp 排序也保持这个错序。
  ///
  /// 修复：若本线程存在一条「还没可见内容」的流式占位泡，且这条消息不早于
  /// 占位泡，就插到占位泡前面，并把占位泡 timestamp 顶到消息之后（后续正文
  /// 定稿沿用该 timestamp，落盘排序也不会再翻回去）。占位泡已有内容或消息
  /// 自带更早的触发时刻（如离线补推 firedAt）时维持原来的末尾追加。
  void _insertAssistantOutOfBand(
    String threadKey,
    ChatMessage msg, {
    String? traceId,
  }) {
    final List<ChatMessage> list = _sessionMessages.putIfAbsent(
      threadKey,
      () => <ChatMessage>[],
    );
    final _ThreadTurnState t = _turnOf(threadKey);
    final String trace = (traceId ?? "").trim();
    String? placeholderId;
    if (trace.isNotEmpty) {
      final String tracePlaceholder = "assistant-$trace";
      if (list.any((ChatMessage m) => m.messageId == tracePlaceholder)) {
        placeholderId = tracePlaceholder;
      }
    }
    placeholderId ??= t.streamingMessageId;
    if (placeholderId != null) {
      final int pIdx =
          list.indexWhere((ChatMessage m) => m.messageId == placeholderId);
      if (pIdx >= 0) {
        final ChatMessage p = list[pIdx];
        final bool hasVisibleContent = p.text.trim().isNotEmpty ||
            (p.pendingMediaCards?.isNotEmpty ?? false) ||
            (p.pendingStructuredCards?.isNotEmpty ?? false);
        final bool backdated = msg.order == null &&
            msg.timestamp.isBefore(p.timestamp);
        if (p.streaming && !hasVisibleContent && !backdated) {
          // 流式占位泡还没有任何可见内容：带外消息（语音条/提醒/主动消息）
          // 一定先于正文到达，插到占位泡前面，并把占位泡 order 顶到消息之后；
          // 之后正文首块会把占位泡 order 更新成服务端 replyOrder，若实际
          // 正文先于语音（order 更小），统一比较器会把它挪回正确位置。
          list.insert(pIdx, msg);
          final int msgKey = chatMessageTimelineKey(msg);
          final int pKey = p.order ?? p.timestamp.millisecondsSinceEpoch;
          final int bumpedOrder = msg.order != null
              ? msg.order! + 1
              : (msgKey >= pKey ? msgKey + 1 : pKey);
          final DateTime bumped =
              DateTime.fromMillisecondsSinceEpoch(bumpedOrder);
          list[pIdx + 1] =
              p.copyWith(order: bumpedOrder, timestamp: bumped);
          _rememberThreadOrder(threadKey, bumpedOrder);
          return;
        }
      }
    }
    // 占位泡已有内容 / 无占位 / 补推消息带更早时刻：统一按时间线比较器落位。
    list.insert(chatMessageInsertIndex(list, msg), msg);
  }

  void _appendChunk(Map<String, dynamic> payload, String threadKey) {
    final _ThreadTurnState t = _turnOf(threadKey);
    // 2026-10-08：手机端此前是「服务端给什么就画什么」，连桌面端已有的
    // [ts:] / DSML 清洗都没接（[上一轮回复中断…[不可信内容围栏…] 事故气泡
    // 因此直透）。这里统一过一次协议帧清洗；服务端出口已净化，此层为兜底。
    final String chunk =
        stripAssistantProtocolFrames(payload["chunk"]?.toString() ?? "");
    // 流式正文里的内嵌图（行程成稿的景点实拍）一到即预热：滚动到那一段时
    // 图已在磁盘，不再是「文字先到、图后爬」。无图正文在函数内快速返回。
    warmIncomingTextMedia(chunk);
    final String? traceId = payload["traceId"]?.toString();
    _rememberTraceThread(traceId, threadKey);
    final String id = payload["messageId"]?.toString() ??
        (traceId != null && traceId.isNotEmpty
            ? "assistant-$traceId"
            : "assistant-streaming");
    // 消息 ID 统一：规范基础 id 既是首条消息 id，也是旧单流占位泡 id；
    // 兼容旧 chat.assistant_chunk 帧（带基础 id）时走单流占位泡追加，
    // 带 -bN 的才是分泡块。
    final bool isSingleStreamId =
        traceId != null && traceId.isNotEmpty && id == "assistant-$traceId";
    if (_isBubbleId(id) && !isSingleStreamId) {
      _appendBubbleChunk(
        id,
        traceId,
        chunk,
        threadKey,
        serverOrder: _payloadOrder(payload),
      );
      return;
    }
    _openStreamingMessage(payload, threadKey);
    if (chunk.isEmpty) return;
    final List<ChatMessage> list = _sessionMessages.putIfAbsent(
      threadKey,
      () => <ChatMessage>[],
    );
    final int idx = list.indexWhere(
      (m) => m.messageId == t.streamingMessageId,
    );
    if (idx < 0) return;
    final ChatMessage prev = list[idx];
    final int? serverOrder = _payloadOrder(payload);
    final int updatedOrder = serverOrder ??
        prev.order ??
        _nextThreadOrder(threadKey);
    _rememberThreadOrder(threadKey, updatedOrder);
    final ChatMessage updated = ChatMessage(
      messageId: prev.messageId,
      sessionId: prev.sessionId,
      role: prev.role,
      text: prev.text + chunk,
      timestamp: serverOrder != null
          ? DateTime.fromMillisecondsSinceEpoch(serverOrder)
          : prev.timestamp,
      order: updatedOrder,
      streaming: true,
      // 保留已挂上的「边说边出图」临时照片 / 流式推来的结构化卡，避免后续 chunk 覆盖丢失。
      pendingMediaCards: prev.pendingMediaCards,
      pendingStructuredCards: prev.pendingStructuredCards,
    );
    if (updatedOrder != (prev.order ?? prev.timestamp.millisecondsSinceEpoch)) {
      list.removeAt(idx);
      list.insert(chatMessageInsertIndex(list, updated), updated);
    } else {
      list[idx] = updated;
    }
    t.processing = true;
    if (threadKey == _activeSessionKey) {
      if (traceId != null) _visibleTraces.add(traceId);
      _notifyStreamUpdate();
    }
  }

  /// 真·分绿泡：分泡 chunk 追加（2026-11-10 改版：泡完成才整泡落屏）。
  ///
  /// chunk 只进缓冲不进 messages：泡文本在后台攒齐，泡完成（下一泡开 /
  /// done 收口）才入揭示队列按固定间隔逐条弹出。turn_started 建的空占位
  /// （assistant-$traceId，非泡 id）全程保留为本轮流式锚点——继续展示
  /// 「正在输入」，`chat.media_ready` 的照片也挂它，done 收口时才撤。
  /// 泡归属线程在首次 chunk 时登记（[threadKey]，2026-11-12 P1 并发）。
  void _appendBubbleChunk(
    String id,
    String? traceId,
    String rawChunk,
    String threadKey, {
    int? serverOrder,
  }) {
    final _ThreadTurnState t = _turnOf(threadKey);
    final String chunk = stripAssistantProtocolFrames(rawChunk);
    if (chunk.isEmpty) return;
    // 新泡开=旧泡完：旧泡正文攒齐，入揭示队列等间隔弹出
    if (t.activeBubbleId != null && t.activeBubbleId != id) {
      _enqueueBubbleReveal(t.activeBubbleId!);
    }
    t.activeBubbleId = id;
    t.activeBubbleTrace =
        (traceId != null && traceId.isNotEmpty) ? traceId : _bubbleTraceOf(id);
    _bubbleSessionOf.putIfAbsent(id, () => threadKey);
    final int bubbleOrder = serverOrder ??
        _bubbleOrder[id] ??
        _nextThreadOrder(threadKey);
    if (serverOrder != null) {
      _bubbleOrder[id] = bubbleOrder;
      _rememberThreadOrder(threadKey, bubbleOrder);
    } else {
      _bubbleOrder.putIfAbsent(id, () => bubbleOrder);
    }
    _bubbleStartedAt.putIfAbsent(
      id,
      () => DateTime.fromMillisecondsSinceEpoch(bubbleOrder),
    );
    _bubbleBuffers[id] = (_bubbleBuffers[id] ?? "") + chunk;
    // 占位消息缺失（无 turn_started 直接来 chunk）：补一个空占位当锚点
    if (t.streamingMessageId == null) {
      _openStreamingMessage(<String, dynamic>{
        if (traceId != null && traceId.isNotEmpty) "traceId": traceId,
      }, threadKey);
    }
    final bool wasProcessing = t.processing;
    t.processing = true;
    if (!wasProcessing && threadKey == _activeSessionKey) notifyListeners();
  }

  // ===== 分泡揭示泵：泡完成 → 入队 → 按 [_bubbleRevealGap] 间隔逐条落屏 =====

  /// 泡完成入队（旧泡完成 / done 对账 / 异常兜底共用）。
  void _enqueueBubbleReveal(String bubbleId, {String? sessionId}) {
    if (!_revealQueue.any((e) => e.bubbleId == bubbleId)) {
      _revealQueue.add(_PendingBubbleReveal(
        bubbleId: bubbleId,
        traceId: _bubbleTraceOf(bubbleId) ?? _activeTraceFor(bubbleId) ?? "",
        sessionId: sessionId ?? _bubbleSessionOf[bubbleId] ?? _activeSessionKey,
      ));
    }
    _scheduleNextBubbleReveal();
  }

  /// 找出正在缓冲 [bubbleId] 的线程记录的 trace（多线程并发时逐线程查）。
  String? _activeTraceFor(String bubbleId) {
    for (final _ThreadTurnState t in _turnStates.values) {
      if (t.activeBubbleId == bubbleId) return t.activeBubbleTrace;
    }
    return null;
  }

  /// 排定下一次揭示：队列非空且没有在途定时器时，距上一泡不足
  /// [_bubbleRevealGap] 就补足等待，否则立即弹。
  void _scheduleNextBubbleReveal() {
    if (_revealQueue.isEmpty) return;
    final Timer? pending = _revealTimer;
    if (pending != null && pending.isActive) return;
    final Duration since = DateTime.now().difference(_lastBubbleRevealAt);
    final Duration wait =
        since >= _bubbleRevealGap ? Duration.zero : _bubbleRevealGap - since;
    _revealTimer = Timer(wait, () {
      _revealTimer = null;
      if (_revealQueue.isEmpty) return;
      _revealOneBubble(_revealQueue.removeAt(0));
      _lastBubbleRevealAt = DateTime.now();
      _scheduleNextBubbleReveal();
    });
  }

  /// 整泡落屏一条：优先用 done 对账文本，其次用缓冲正文；只剩内部帧的
  /// 泡（清洗后为空）不落屏。
  void _revealOneBubble(_PendingBubbleReveal entry) {
    final String text = (_revealFinalText.remove(entry.bubbleId) ??
            _bubbleBuffers.remove(entry.bubbleId) ??
            "")
        .trim();
    final Map<String, dynamic>? attachments =
        _revealAttachments.remove(entry.bubbleId);
    _bubbleSessionOf.remove(entry.bubbleId);
    // 正文为空但带附件（纯卡轮）也必须落屏：此前无条件 return 会让
    // 揭示队列里的卡片一起消失。
    final bool hasAttachments = attachments != null &&
        (attachments["mediaCards"] != null ||
            attachments["summaryCard"] != null ||
            attachments["renderBlocks"] != null ||
            attachments["replyBlocks"] != null ||
            attachments["envelopeBlocks"] != null ||
            attachments["followUps"] != null ||
            attachments["notifyActions"] != null ||
            attachments["why"] != null);
    if (text.isEmpty && !hasAttachments) return;
    final List<ChatMessage> list = _sessionMessages.putIfAbsent(
      entry.sessionId,
      () => <ChatMessage>[],
    );
    // 防御：已被其他路径（done 直落）挂上的泡不重复落屏
    if (list.any((m) => m.messageId == entry.bubbleId)) {
      _bubbleStartedAt.remove(entry.bubbleId);
      _bubbleOrder.remove(entry.bubbleId);
      return;
    }
    // 气泡时间戳取「首次收到该泡内容」的时刻（不是 850ms 延迟后的揭示时刻）：
    // 同一轮里穿插的语音条用到达时刻，按时间戳排序/落盘才能还原真实先后。
    final int? bubbleOrder = _bubbleOrder.remove(entry.bubbleId);
    final int resolvedOrder =
        bubbleOrder ?? _nextThreadOrder(entry.sessionId);
    final DateTime bubbleAt =
        _bubbleStartedAt.remove(entry.bubbleId) ??
            DateTime.fromMillisecondsSinceEpoch(resolvedOrder);
    final Map<String, dynamic> att = attachments ?? const <String, dynamic>{};
    final ChatMessage bubble = ChatMessage(
      messageId: entry.bubbleId,
      sessionId: entry.sessionId,
      role: "assistant",
      text: text,
      timestamp: bubbleAt,
      order: resolvedOrder,
      mediaCards: att["mediaCards"] as List<Map<String, dynamic>>?,
      summaryCard: att["summaryCard"] as Map<String, dynamic>?,
      renderBlocks: att["renderBlocks"] as List<Map<String, dynamic>>?,
      replyBlocks: att["replyBlocks"] as List<Map<String, dynamic>>?,
      envelopeBlocks: att["envelopeBlocks"] as List<Map<String, dynamic>>?,
      followUpPrompts: att["followUps"] as List<String>?,
      notifyActions: att["notifyActions"] as List<NotifyAction>?,
      why: att["why"]?.toString(),
    );
    // 按统一时间线比较器插入而不是无脑 append：同轮里「文字先流、语音后发」
    // 时语音已先落进列表，泡揭示要排回它本该在的时间位置。
    list.insert(chatMessageInsertIndex(list, bubble), bubble);
    _persist(bubble);
    // 不动 isProcessing：done 收口后揭示队列仍在排水（末泡延迟落屏），
    // 此时不能再点亮「处理中」状态条。isProcessing 由轮次事件自己管理。
    if (entry.sessionId == _activeSessionKey) {
      notifyListeners();
      _markVisibleAfterFrame(entry.traceId);
    }
  }

  /// 异常收尾兜底（出错 / 断连）：把缓冲与队列里的泡立即整泡落屏（零间隔），
  /// 避免已流出的正文因异常收尾凭空丢失。只提前揭示，不改任何文本。
  /// 所有线程的在途活跃泡一并收口（2026-11-12 P1 多线程并发）。
  void _flushHiddenBubblesNow() {
    for (final _ThreadTurnState t in _turnStates.values) {
      final String? active = t.activeBubbleId;
      if (active != null) {
        _enqueueBubbleReveal(active);
        t.activeBubbleId = null;
      }
    }
    while (_revealQueue.isNotEmpty) {
      _revealOneBubble(_revealQueue.removeAt(0));
    }
    notifyListeners();
  }

  /// 丢弃指定 trace 的未落屏泡（卡片轮转静默）：缓冲 / 队列 / 附件一并清，
  /// 防止出卡片的轮次后来又弹出文字泡。
  void _dropHiddenBubblesForTrace(String traceId) {
    _bubbleOrder.removeWhere((id, _) => _bubbleTraceOf(id) == traceId);
    _bubbleBuffers.removeWhere((id, _) => _bubbleTraceOf(id) == traceId);
    _revealFinalText.removeWhere((id, _) => _bubbleTraceOf(id) == traceId);
    _revealAttachments.removeWhere((id, _) => _bubbleTraceOf(id) == traceId);
    _bubbleSessionOf.removeWhere((id, _) => _bubbleTraceOf(id) == traceId);
    _revealQueue.removeWhere((e) => e.traceId == traceId);
    for (final _ThreadTurnState t in _turnStates.values) {
      final String? active = t.activeBubbleId;
      if (active != null && _bubbleTraceOf(active) == traceId) {
        t.activeBubbleId = null;
      }
    }
  }

  /// 整轮撤泡（2026-11-26 根因修复）：删掉该 trace 已落屏的全部分泡行——含揭示
  /// 泵整泡落屏后 `streaming=false` 的定稿泡——并把各泡附件摘出来返回，交给
  /// 本轮的单条收口续用。
  ///
  /// 协议契约（服务端 `bubble-tracker.reset` / `retractAndSuppressStream`）：
  /// `chat.stream_reset` 的语义是「客户端删掉全部已落屏块，本轮回到单条车道，
  /// done 不再带 bubbles」。此前撤回只清 `streaming` 行的正文，而分泡一旦整泡
  /// 落屏就是 `streaming=false`，撤不掉 → 已落屏的分泡与 done 的整段单条并存，
  /// 同一段正文（含表格）在屏上读两遍。一轮只能有一条呈现通道。
  ({List<String> ids, Map<String, dynamic> attachments}) _retractTraceBubbles(
    List<ChatMessage> list,
    String traceId,
  ) {
    final List<ChatMessage> gone = <ChatMessage>[];
    for (int i = list.length - 1; i >= 0; i--) {
      final ChatMessage m = list[i];
      if (!_isBubbleId(m.messageId)) continue;
      if (_bubbleTraceOf(m.messageId) != traceId) continue;
      // 活跃流式占位泡（规范基础 id 同时是首条消息 id）：stream_reset 只清
      // 正文保留占位壳，由调用方统一清空；已定稿的泡才整条撤走。
      if (m.streaming && m.messageId == "assistant-$traceId") continue;
      gone.insert(0, m);
      list.removeAt(i);
    }
    if (gone.isEmpty) {
      return (ids: const <String>[], attachments: const <String, dynamic>{});
    }
    // 附件以末泡为准（揭示泵落屏时卡片就挂在末泡上）。
    for (final ChatMessage m in gone) {
      unawaited(_store.deleteMessage(m.messageId).catchError((Object e) {
        debugPrint("[MobileChatController] 撤泡删除本地历史失败: $e");
      }));
    }
    final ChatMessage last = gone.last;
    return (
      ids: gone.map((ChatMessage m) => m.messageId).toList(growable: false),
      attachments: <String, dynamic>{
        if (last.mediaCards != null) "mediaCards": last.mediaCards,
        if (last.summaryCard != null) "summaryCard": last.summaryCard,
        if (last.renderBlocks != null) "renderBlocks": last.renderBlocks,
        if (last.replyBlocks != null) "replyBlocks": last.replyBlocks,
        if (last.envelopeBlocks != null) "envelopeBlocks": last.envelopeBlocks,
        if (last.followUpPrompts != null) "followUps": last.followUpPrompts,
        if (last.notifyActions != null) "notifyActions": last.notifyActions,
        if (last.why != null) "why": last.why,
      },
    );
  }

  /// 会出卡片的轮次不流式（2026-10-08）：服务端确认本轮将携带结构化卡片
  /// （工具附卡/识图照片/模型自产标记）后，先撤回该 trace 已流出的正文并转
  /// 静默，最终内容由 `chat.assistant_done` 一次性结构化下发。这里清空本轮
  /// 所有流式泡的正文（保留占位泡与已挂照片），回到「生成中」观感，杜绝
  /// 「文字打一半 → done 整条重排成卡片」的跳变。
  void _handleStreamReset(Map<String, dynamic> payload, String threadKey) {
    final String? traceId = payload["traceId"]?.toString();
    final String mainId = (traceId != null && traceId.isNotEmpty)
        ? "assistant-$traceId"
        : (_turnOf(threadKey).streamingMessageId ?? "");
    if (mainId.isEmpty) return;
    // 无 traceId 的老帧：从当前流式泡 id 反推本轮 trace，保证撤的是同一轮。
    final String trace = (traceId != null && traceId.isNotEmpty)
        ? traceId
        : (_bubbleTraceOf(mainId) ?? "");
    final List<ChatMessage> list = _sessionMessages.putIfAbsent(
      threadKey,
      () => <ChatMessage>[],
    );
    // 卡片轮转静默：还在揭示缓冲/队列里的同 trace 泡一并丢弃，
    // 防止出卡片的轮次后来又弹出文字泡
    if (trace.isNotEmpty) {
      _dropHiddenBubblesForTrace(trace);
    }
    // 已整泡落屏的分泡同样属于「已流正文」，必须随撤回一起消失，否则会与
    // done 的整段单条并存；附件/照片先摘出来回落到占位泡壳。
    final ({List<String> ids, Map<String, dynamic> attachments}) retracted =
        trace.isEmpty
            ? (ids: const <String>[], attachments: const <String, dynamic>{})
            : _retractTraceBubbles(list, trace);
    final Map<String, dynamic> att = retracted.attachments;
    bool changed = retracted.ids.isNotEmpty;
    for (int i = 0; i < list.length; i++) {
      final ChatMessage m = list[i];
      if (!m.streaming) continue;
      if (m.messageId != mainId &&
          !(trace.isNotEmpty && _bubbleTraceOf(m.messageId) == trace)) {
        continue;
      }
      list[i] = ChatMessage(
        messageId: m.messageId,
        sessionId: m.sessionId,
        role: m.role,
        text: "",
        timestamp: m.timestamp,
        order: m.order,
        streaming: true,
        mediaCards:
            m.mediaCards ?? att["mediaCards"] as List<Map<String, dynamic>>?,
        summaryCard:
            m.summaryCard ?? att["summaryCard"] as Map<String, dynamic>?,
        renderBlocks: m.renderBlocks ??
            att["renderBlocks"] as List<Map<String, dynamic>>?,
        replyBlocks:
            m.replyBlocks ?? att["replyBlocks"] as List<Map<String, dynamic>>?,
        pendingMediaCards: m.pendingMediaCards,
        pendingStructuredCards: m.pendingStructuredCards,
      );
      changed = true;
    }
    if (changed && threadKey == _activeSessionKey) notifyListeners();
  }

  /// 边说边出图：`chat.media_ready` 到达时把已搜到的照片先挂到当前流式消息上，
  /// 前端插到正在打字的正文下方实时展示；`chat.assistant_done` 后以
  /// renderBlocks 的最终顺序渲染（pendingMediaCards 被清空由最终消息接管）。
  void _handleMediaReady(Map<String, dynamic> payload, String threadKey) {
    final List<dynamic>? rawCards = payload["cards"] as List<dynamic>?;
    if (rawCards == null || rawCards.isEmpty) return;
    final List<Map<String, dynamic>> all =
        rawCards.whereType<Map<String, dynamic>>().toList(growable: false);
    if (all.isEmpty) return;
    // 结构化卡（type:"card"）：工具一返回即推的结果卡（购物比价候选卡等），
    // 挂到流式消息的 pendingStructuredCards 上，由手机端「气泡外独立卡」
    // 路径实时渲染；done 信封定稿后由最终消息接管、此字段清空。
    final List<Map<String, dynamic>> structuredCards = all
        .where((Map<String, dynamic> c) => c["type"]?.toString() == "card")
        .map((Map<String, dynamic> c) => Map<String, dynamic>.from(c))
        .toList(growable: false);
    // 媒体照片（边说边出图）：卡片渲染前即预热缩略图（2026-12-13），秒出。
    final List<Map<String, dynamic>> mediaCards = all
        .where((Map<String, dynamic> c) => c["type"]?.toString() != "card")
        .toList(growable: false);
    if (mediaCards.isNotEmpty) warmIncomingMediaCards(mediaCards);
    final _ThreadTurnState t = _turnOf(threadKey);
    final List<ChatMessage> list = _sessionMessages.putIfAbsent(
      threadKey,
      () => <ChatMessage>[],
    );
    // 真·分绿泡：分泡轮次媒体照片挂到当前流式泡上（media_ready 的 messageId
    // 由服务端指向当前末泡 id；流式泡缺失时回落基础 id 开占位消息）
    int idx = -1;
    if (t.streamingMessageId != null && _isBubbleId(t.streamingMessageId!)) {
      idx = list.indexWhere((m) => m.messageId == t.streamingMessageId);
    }
    if (idx < 0) {
      _openStreamingMessage(payload, threadKey);
      idx = list.indexWhere((m) => m.messageId == t.streamingMessageId);
    }
    if (idx < 0) return;
    final ChatMessage prev = list[idx];
    list[idx] = prev.copyWith(
      pendingMediaCards: mediaCards.isEmpty
          ? prev.pendingMediaCards
          : <Map<String, dynamic>>[
              ...?prev.pendingMediaCards,
              ...mediaCards,
            ],
      pendingStructuredCards: structuredCards.isEmpty
          ? prev.pendingStructuredCards
          : _mergePendingStructuredCards(
              prev.pendingStructuredCards,
              structuredCards,
            ),
    );
    if (threadKey == _activeSessionKey) notifyListeners();
  }

  /// 合并流式推来的结构化卡（按 cardId 去重，缺 cardId 时按卡型+标题）。
  List<Map<String, dynamic>> _mergePendingStructuredCards(
    List<Map<String, dynamic>>? prev,
    List<Map<String, dynamic>> incoming,
  ) {
    final List<Map<String, dynamic>> out = <Map<String, dynamic>>[...?prev];
    String keyOf(Map<String, dynamic> c) {
      final String id = (c["cardId"] ?? "").toString();
      if (id.isNotEmpty) return id;
      return "${c["cardType"] ?? ""}|${c["title"] ?? ""}";
    }

    final Set<String> seen = out.map(keyOf).toSet();
    for (final Map<String, dynamic> c in incoming) {
      if (seen.add(keyOf(c))) out.add(c);
    }
    return out;
  }

  /// 从 `chat.assistant_done` 载荷解析结构化媒体卡片/交错渲染块。
  /// 与桌面端一致：无字段时返回 null（前端回退纯文本渲染）。
  List<Map<String, dynamic>>? _parseStructuredList(
    Map<String, dynamic> payload,
    String key,
  ) {
    final List<dynamic>? raw = payload[key] as List<dynamic>?;
    if (raw == null || raw.isEmpty) return null;
    final List<Map<String, dynamic>> out =
        raw.whereType<Map<String, dynamic>>().toList(growable: false);
    return out.isEmpty ? null : out;
  }

  /// 「接下来你可以」接续建议（done 载荷 followups，瞬态不持久化）。
  List<String>? _parseFollowUps(Map<String, dynamic> payload) {
    final Object? raw = payload["followups"];
    if (raw is! List) return null;
    final List<String> list = raw
        .map((Object? e) => e?.toString().trim() ?? "")
        .where((String e) => e.isNotEmpty)
        .toList();
    return list.isEmpty ? null : list;
  }

  /// 接续建议只对最新一轮有效：新消息发出即撤掉旧建议——它们以助手小泡
  /// 形态挂在旧消息下面，留着会诱导重复点击过期建议。
  void _clearStaleFollowUps() {
    final List<ChatMessage> list = messages;
    for (int i = 0; i < list.length; i++) {
      if (list[i].followUpPrompts == null) continue;
      list[i] = list[i].copyWith(clearFollowUps: true);
    }
  }

  void _finalizeReply(Map<String, dynamic> payload, String threadKey) {
    final _ThreadTurnState t = _turnOf(threadKey);
    final List<ChatMessage> list = _sessionMessages.putIfAbsent(
      threadKey,
      () => <ChatMessage>[],
    );
    _rememberTraceThread(payload["traceId"]?.toString(), threadKey);
    // 后台触达（2026-11-10）：用户发完消息切走，回复到达时应用内气泡不可见
    // ——系统通知弹横幅（类微信会话新消息）。卡片轮正文为空不通知；
    // 主动消息/提醒有各自通知通道，这里只管「对话轮的回复」。
    // notifyOn 归属端（2026-11-26）：主动/通知回复的 done 也可能带它，非归属端不弹。
    String notifyText =
        stripAssistantProtocolFrames(payload["finalText"]?.toString() ?? "")
            .trim();
    if (notifyText.isEmpty) {
      final List<Map<String, dynamic>> bgBubbles =
          _parseStructuredList(payload, "bubbles") ??
              const <Map<String, dynamic>>[];
      notifyText = bgBubbles
          .map((b) => b["text"]?.toString() ?? "")
          .where((t2) => t2.trim().isNotEmpty)
          .join("\n")
          .trim();
    }
    if (notifyText.isNotEmpty) {
      final String trimmed = notifyText.length > 120
          ? "${notifyText.substring(0, 120)}…"
          : notifyText;
      _notifyIfBackgrounded(
        title: payload["proactiveTitle"]?.toString() ?? "Agent",
        body: trimmed,
        deliveryId: payload["deliveryId"]?.toString(),
        messageId: payload["messageId"]?.toString(),
        actions: _proactiveActionsOf(payload) ?? const <NotifyAction>[],
        why: payload["why"]?.toString(),
        payload: payload,
      );
    }
    // 真·分绿泡：带 bubbles 对账数组的轮次按泡收口（不走单泡 finalText 替换）
    final List<Map<String, dynamic>>? bubbles =
        _parseStructuredList(payload, "bubbles");
    if (bubbles != null && bubbles.isNotEmpty) {
      _finalizeBubbles(payload, bubbles, threadKey);
      return;
    }
    // 分泡轮的 done 应走 _finalizeBubbles；服务端不带 bubbles 对账数组时，本轮
    // 由本单条路径收口。
    final String? traceId = payload["traceId"]?.toString();
    final String? messageId = payload["messageId"]?.toString();
    final String finalText =
        stripAssistantProtocolFrames(payload["finalText"]?.toString() ?? "");
    // 协议分层（2026-12-20）：本轮流式内容若走的是 chat.turn_progress 预览，
    // done 才是唯一正式正文；占位泡里的预览文字不得当作最终消息正文/内容。
    final bool progressPreview = payload["progressPreview"] == true;
    // 一轮一条呈现通道（2026-11-26 根因修复）：done 不带对账数组且 messageId 就是
    // 本轮基础 id（撤回轮 `bubbleTracker.reset()` 后 `outboundDoneMessageId` 回退
    // 到 baseMessageId），说明这一帧说的是整轮，finalText 是本轮唯一正文。同
    // trace 已落屏的分泡与它是同一份内容的两种形态，并存即「表格读两遍」→ 先整轮
    // 撤泡再单条落位。finalText 为空（纯卡轮/异常收口）不改分泡呈现，只撤空壳；
    // messageId 属于别的消息（后台任务/子代理独立回复）也不撤，那是另一条消息。
    final bool hasTrace = traceId != null && traceId.isNotEmpty;
    final bool speaksForTurn = hasTrace &&
        (messageId == null ||
            messageId == "assistant-$traceId" ||
            _bubbleTraceOf(messageId) == traceId);
    ({List<String> ids, Map<String, dynamic> attachments}) retracted = (
      ids: const <String>[],
      attachments: const <String, dynamic>{},
    );
    if (speaksForTurn && finalText.trim().isNotEmpty) {
      _dropHiddenBubblesForTrace(traceId);
      retracted = _retractTraceBubbles(list, traceId);
      if (t.streamingMessageId != null &&
          _isBubbleId(t.streamingMessageId!) &&
          _bubbleTraceOf(t.streamingMessageId!) == traceId) {
        t.streamingMessageId = null;
      }
    } else {
      // 分泡轮的 done 缺对账数组（旧版服务端）：把揭示缓冲里的泡立即整泡落屏，
      // 不留黑洞；再撤掉本 trace 遗留的空泡壳，避免「泡壳在、单条又落一条」。
      _flushHiddenBubblesNow();
      if (hasTrace) {
        list.removeWhere((ChatMessage m) =>
            m.streaming &&
            m.text.trim().isEmpty &&
            _isBubbleId(m.messageId) &&
            _bubbleTraceOf(m.messageId) == traceId);
        if (t.streamingMessageId != null &&
            _isBubbleId(t.streamingMessageId!) &&
            _bubbleTraceOf(t.streamingMessageId!) == traceId) {
          t.streamingMessageId = null;
        }
      }
    }
    final Map<String, dynamic> retractedAtt = retracted.attachments;
    // 优先用已经打开的流式消息；其次按本轮占位泡壳 / done 的 id 对齐
    int idx = -1;
    for (final String candidate in <String>[
      if (t.streamingMessageId != null) t.streamingMessageId!,
      if (hasTrace) "assistant-$traceId",
      if (messageId != null) messageId,
      if (!hasTrace) "assistant-final",
    ]) {
      idx = list.indexWhere((m) => m.messageId == candidate);
      if (idx >= 0) break;
    }
    // 结构化媒体卡片 / 交错渲染块 / 回复信封块：与桌面端一致，前端据此渲染
    // 卡片与图文交错，不再把 `[AGENT_RESULT_CARD_START]` 等标记当纯文本展示。
    // done 缺字段时回落到撤泡摘出的附件——撤回不能把用户的照片/卡片一起吞掉。
    final List<Map<String, dynamic>>? mediaCards =
        _parseStructuredList(payload, "mediaCards") ??
            retractedAtt["mediaCards"] as List<Map<String, dynamic>>?;
    // 结构化摘要卡（CONTENT_SUMMARY 通道迁移）：随 done 下发的折叠卡载荷。
    final Map<String, dynamic>? summaryCard =
        payload["summaryCard"] is Map<String, dynamic>
            ? payload["summaryCard"] as Map<String, dynamic>
            : retractedAtt["summaryCard"] as Map<String, dynamic>?;
    final List<Map<String, dynamic>>? renderBlocks =
        _parseStructuredList(payload, "renderBlocks") ??
            retractedAtt["renderBlocks"] as List<Map<String, dynamic>>?;
    final List<Map<String, dynamic>>? replyBlocks =
        _parseStructuredList(payload, "blocks") ??
            retractedAtt["replyBlocks"] as List<Map<String, dynamic>>?;
    // done 阶段 photo 卡即时预热（2026-12-13）：与 media_ready 同一口径，
    // 覆盖未走边说边出图的轮次；交错媒体块里的 cards 一并抽出预热。
    if (mediaCards != null && mediaCards.isNotEmpty) {
      warmIncomingMediaCards(mediaCards);
    }
    // 收口正文里的内嵌图同样预热（2026-12-19）：流式 chunk 可能把 markdown 图
    // 语法切断（`![名](` / `url)` 分属两帧），最终 finalText 才是完整口径；
    // 已在 chunk 阶段入队的 URL 由内部去重表跳过，不会重复下载。
    warmIncomingTextMedia(finalText);
    for (final List<Map<String, dynamic>>? blocks in <List<Map<String, dynamic>>?>[
      renderBlocks,
      replyBlocks,
    ]) {
      if (blocks == null) continue;
      for (final Map<String, dynamic> block in blocks) {
        final List<dynamic>? blockCards = block["cards"] as List<dynamic>?;
        if (blockCards == null ||
            (block["type"]?.toString() ?? "") != "media") {
          continue;
        }
        warmIncomingMediaCards(
          blockCards.whereType<Map<String, dynamic>>().toList(),
        );
      }
    }
    // v2 统一信封块（P4）：唯一权威序列，渲染层信封优先；非 v2 帧为 null，
    // 渲染回退旧字段链（零回归）。
    final List<Map<String, dynamic>>? envelopeBlocks =
        extractEnvelopeBlocks(payload) ??
            retractedAtt["envelopeBlocks"] as List<Map<String, dynamic>>?;
    // v2 信封里的媒体块同样预热（2026-12-13）。
    if (envelopeBlocks != null) {
      for (final Map<String, dynamic> block in envelopeBlocks) {
        final String type = block["type"]?.toString() ?? "";
        if (type != "media" && type != "media_segments") continue;
        final List<dynamic>? blockCards = block["cards"] as List<dynamic>?;
        if (blockCards == null) continue;
        warmIncomingMediaCards(
          blockCards.whereType<Map<String, dynamic>>().toList(),
        );
      }
    }
    final List<String>? followUps =
        _parseFollowUps(payload) ?? retractedAtt["followUps"] as List<String>?;
    final List<NotifyAction>? proactiveActions = _proactiveActionsOf(payload) ??
        retractedAtt["notifyActions"] as List<NotifyAction>?;
    final String? why =
        payload["why"]?.toString() ?? retractedAtt["why"]?.toString();
    if (idx < 0) {
      // 没有流式占位:直接落一条最终消息（整轮只剩内部帧 → 不落空白泡）
      // 2026-12-06：只有「文本 + 所有结构化产出 + 接续建议 + 通知动作 + why」
      // 全空才算真空轮。此前只看正文与媒体/块，纯 followUps / 纯按钮轮会被
      // 当空消息整条丢掉。
      final bool nothingToShow = finalText.trim().isEmpty &&
          mediaCards == null &&
          summaryCard == null &&
          renderBlocks == null &&
          replyBlocks == null &&
          envelopeBlocks == null &&
          followUps == null &&
          proactiveActions == null &&
          (why == null || why.trim().isEmpty);
      if (nothingToShow) {
        t.streamingMessageId = null;
        _resetActivityState(threadKey);
        notifyListeners();
        return;
      }
      final doneStamp = _timelineStamp(
        threadKey,
        serverOrder: _payloadOrder(payload),
      );
      final ChatMessage finalMsg = ChatMessage(
        messageId: messageId ??
            (hasTrace ? "assistant-$traceId" : "assistant-final"),
        sessionId: threadKey,
        role: "assistant",
        text: finalText,
        timestamp: doneStamp.timestamp,
        order: doneStamp.order,
        mediaCards: mediaCards,
        summaryCard: summaryCard,
        renderBlocks: renderBlocks,
        replyBlocks: replyBlocks,
        envelopeBlocks: envelopeBlocks,
        followUpPrompts: followUps,
        notifyActions: proactiveActions,
        why: why,
      );
      list.insert(chatMessageInsertIndex(list, finalMsg), finalMsg);
      _persist(finalMsg);
    } else {
      final ChatMessage prev = list[idx];
      // 预览文字只活在本轮占位泡里；协议分层轮次收口时一律以 done 为准，
      // 不把预览残文当正式回复兜底（否则会落盘成一条无意义消息）。
      final String prevFinalText = progressPreview ? "" : prev.text.trim();
      // 整轮只剩系统内部帧（服务端已判为不可见 / 本地清洗后为空）且无任何
      // 结构化产出 → 撤掉空占位泡，不留一条空白助手气泡（2026-10-08）。
      final bool nothingToShow = finalText.trim().isEmpty &&
          prevFinalText.isEmpty &&
          mediaCards == null &&
          summaryCard == null &&
          renderBlocks == null &&
          replyBlocks == null &&
          envelopeBlocks == null &&
          followUps == null &&
          proactiveActions == null &&
          prev.notifyActions == null &&
          (why == null || why.trim().isEmpty);
      if (nothingToShow) {
        list.removeAt(idx);
        t.streamingMessageId = null;
        _resetActivityState(threadKey);
        notifyListeners();
        return;
      }
      final int? doneOrder = _payloadOrder(payload);
      final int resolvedDoneOrder =
          doneOrder ?? prev.order ?? _nextThreadOrder(threadKey);
      _rememberThreadOrder(threadKey, resolvedDoneOrder);
      final ChatMessage finalized = ChatMessage(
        messageId: messageId ?? prev.messageId,
        sessionId: prev.sessionId,
        role: prev.role,
        // 摘要卡轮：卡内已是全文，done 的 finalText 为空——流式长文不再留在气泡
        text: summaryCard != null && finalText.trim().isEmpty
            ? ""
            : (finalText.isNotEmpty ? finalText : (progressPreview ? "" : prev.text)),
        timestamp: doneOrder != null
            ? DateTime.fromMillisecondsSinceEpoch(doneOrder)
            : prev.timestamp,
        order: resolvedDoneOrder,
        streaming: false,
        mediaCards: mediaCards ?? prev.mediaCards,
        summaryCard: summaryCard ?? prev.summaryCard,
        renderBlocks: renderBlocks ?? prev.renderBlocks,
        replyBlocks: replyBlocks ?? prev.replyBlocks,
        envelopeBlocks: envelopeBlocks ?? prev.envelopeBlocks,
        // pendingMediaCards 不带走：done 的媒体块/信封才是最终渲染口径
        followUpPrompts: followUps,
        notifyActions: proactiveActions ?? prev.notifyActions,
        why: why ?? prev.why,
      );
      if (resolvedDoneOrder !=
          (prev.order ?? prev.timestamp.millisecondsSinceEpoch)) {
        list.removeAt(idx);
        list.insert(chatMessageInsertIndex(list, finalized), finalized);
      } else {
        list[idx] = finalized;
      }
      _persist(finalized);
    }
    t.streamingMessageId = null;
    _resetActivityState(threadKey);
    notifyListeners();
  }

  /// 真·分绿泡 done 收口：逐泡以服务端对账数组定稿（流式块即最终呈现，
  /// 2026-11-25 车道架构：done 只做对账定稿，不再有整轮塌缩/整段替换）。
  /// 全程操作 [threadKey] 线程桶（2026-11-12 P1 并发：不碰其他线程）。
  void _finalizeBubbles(
    Map<String, dynamic> payload,
    List<Map<String, dynamic>> bubbles,
    String threadKey,
  ) {
    final _ThreadTurnState turn = _turnOf(threadKey);
    final List<ChatMessage> list = _sessionMessages.putIfAbsent(
      threadKey,
      () => <ChatMessage>[],
    );
    final String? traceId = payload["traceId"]?.toString();
    // 出口一次性分泡（2026-11-23）：本轮没有流式 chunk，turn_started 留下的
    // 空占位不让位就会在首泡上方留一条空消息——只清本轮占位，避免误删同线程
    // 其它轮次的空消息。
    final String? placeholderId =
        traceId != null && traceId.isNotEmpty ? "assistant-$traceId" : null;
    // 协议分层（2026-12-20）：占位泡里可能带着 chat.turn_progress 的预览
    // 文字，它是瞬态的、不进消息；done 带正式气泡时不管预览文字是否为空
    // 都要让位，避免「预览残影 + 正式气泡」并存。
    final bool progressPreview = payload["progressPreview"] == true;
    list.removeWhere(
      (ChatMessage m) =>
          m.streaming &&
          (m.text.trim().isEmpty || progressPreview) &&
          (placeholderId == null || m.messageId == placeholderId),
    );
    final List<Map<String, dynamic>>? mediaCards =
        _parseStructuredList(payload, "mediaCards");
    final Map<String, dynamic>? summaryCard =
        payload["summaryCard"] is Map<String, dynamic>
            ? payload["summaryCard"] as Map<String, dynamic>
            : null;
    final List<Map<String, dynamic>>? renderBlocks =
        _parseStructuredList(payload, "renderBlocks");
    final List<Map<String, dynamic>>? replyBlocks =
        _parseStructuredList(payload, "blocks");
    // v2 统一信封块（P4）：唯一权威序列。单泡轮挂完整序列（正文=finalText，
    // 渲染层按块直读不重复）；多泡轮只挂非 text 块（正文已在各气泡里）。
    final List<Map<String, dynamic>>? envelopeBlocksAll =
        extractEnvelopeBlocks(payload);
    final List<String>? followUps = _parseFollowUps(payload);
    // 正常收口：空占位/预览占位让位，逐泡定稿（服务端文本为准），卡片挂末泡。
    // 多泡时块序列只留非 text 块（text 块按全文切分，挂末泡会整段复读）。
    list.removeWhere(
      (ChatMessage m) =>
          m.streaming &&
          (m.text.trim().isEmpty ||
              (progressPreview &&
                  (placeholderId == null || m.messageId == placeholderId))),
    );
    List<Map<String, dynamic>>? replyBlocksForLast = replyBlocks;
    List<Map<String, dynamic>>? renderBlocksForLast = renderBlocks;
    // v2 信封块（P4）：多泡时正文已在各气泡里，只留非 text 块挂末泡；
    // media_segments 里夹的文字段同理剥掉（只保 media 段）。单泡轮保留完整
    // 序列（text 块与泡文本同源，渲染层按块直读不重复）。
    List<Map<String, dynamic>>? envelopeBlocksForLast = envelopeBlocksAll;
    if (bubbles.length > 1) {
      if (replyBlocks != null) {
        final List<Map<String, dynamic>> cardOnly = replyBlocks
            .where((b) => b["type"]?.toString() != "text")
            .toList(growable: false);
        replyBlocksForLast = cardOnly.isEmpty ? null : cardOnly;
      }
      if (renderBlocks != null) {
        final List<Map<String, dynamic>> mediaOnly = renderBlocks
            .where((b) => b["type"]?.toString() != "text")
            .toList(growable: false);
        renderBlocksForLast = mediaOnly.isEmpty ? null : mediaOnly;
      }
      if (envelopeBlocksAll != null) {
        final List<Map<String, dynamic>> noText = <Map<String, dynamic>>[];
        for (final Map<String, dynamic> b in envelopeBlocksAll) {
          final String type = b["type"]?.toString() ?? "text";
          if (type == "text" || type == "followups") continue;
          if (type == "media_segments") {
            final Object? segs = b["segments"];
            if (segs is! List) continue;
            final List<Map<String, dynamic>> mediaOnlySegs = segs
                .whereType<Map>()
                .map((Map m) => Map<String, dynamic>.from(m))
                .where((Map<String, dynamic> s) =>
                    s["type"]?.toString() == "media")
                .toList(growable: false);
            if (mediaOnlySegs.isEmpty) continue;
            noText.add(<String, dynamic>{
              "type": "media_segments",
              "segments": mediaOnlySegs,
            });
            continue;
          }
          noText.add(b);
        }
        envelopeBlocksForLast = noText.isEmpty ? null : noText;
      }
    }
    final int? payloadOrder = _payloadOrder(payload);
    for (int i = 0; i < bubbles.length; i++) {
      final Map<String, dynamic> b = bubbles[i];
      final String id = b["id"]?.toString() ?? "";
      if (id.isEmpty) continue;
      // 每个分泡的统一时间线排序键：优先服务端泡泡自带 order，其次 done 顶层
      // order 顺延（同毫秒不冲突），再次该泡 chunk 期间记住的 order。
      final int? bubbleOrder = _payloadOrder(b) ??
          (payloadOrder != null
              ? payloadOrder + i
              : _bubbleOrder[id] ?? _payloadOrder(payload));
      if (bubbleOrder != null) {
        _bubbleOrder[id] = bubbleOrder;
        _rememberThreadOrder(threadKey, bubbleOrder);
      }
      final bool isLast = i == bubbles.length - 1;
      final String text =
          stripAssistantProtocolFrames(b["text"]?.toString() ?? "");
      final int idx = list.indexWhere((m) => m.messageId == id);
      if (idx < 0) {
        // 泡尚未落屏（还在揭示缓冲/队列里，或漏收该泡 chunk）：不直接落屏，
        // 记下对账文本与末泡附件，进揭示队列按间隔弹出（整泡只剩内部帧时
        // 不入队，不弹空泡）
        //
        // 正文为空 ≠ 本轮没内容：纯卡轮（工具只产卡、模型没写正文）的正文
        // 天然是空的，此时卡片全挂在末泡附件上。此前无条件 continue 会把
        // 整组 envelopeBlocks/mediaCards 一起丢掉，用户看到的就是「卡被吞」。
        // 口径对齐桌面 main.dart：有卡就建泡。
        final bool hasAttachments = isLast &&
            (mediaCards != null ||
                summaryCard != null ||
                renderBlocksForLast != null ||
                replyBlocksForLast != null ||
                envelopeBlocksForLast != null ||
                followUps != null ||
                _proactiveActionsOf(payload) != null ||
                payload["why"] != null);
        if (text.trim().isEmpty && !hasAttachments) continue;
        if (isLast) {
          final List<NotifyAction>? proactiveActions =
              _proactiveActionsOf(payload);
          _revealAttachments[id] = <String, dynamic>{
            if (mediaCards != null) "mediaCards": mediaCards,
            if (summaryCard != null) "summaryCard": summaryCard,
            if (renderBlocksForLast != null)
              "renderBlocks": renderBlocksForLast,
            if (replyBlocksForLast != null) "replyBlocks": replyBlocksForLast,
            if (envelopeBlocksForLast != null)
              "envelopeBlocks": envelopeBlocksForLast,
            if (followUps != null) "followUps": followUps,
            if (proactiveActions != null) "notifyActions": proactiveActions,
            if (payload["why"] != null) "why": payload["why"],
          };
        }
        _revealFinalText[id] = text;
        _enqueueBubbleReveal(id);
      } else {
        final ChatMessage prev = list[idx];
        // 该泡只剩内部帧（清洗后为空）且此前也没流到正文 → 撤泡，不留空白。
        // 但若末泡带着卡/媒体，撤泡会把附件一起删掉，此时必须保留。
        if (text.trim().isEmpty && prev.text.trim().isEmpty) {
          final bool keepForAttachments = isLast &&
              (mediaCards != null ||
                  summaryCard != null ||
                  renderBlocksForLast != null ||
                  replyBlocksForLast != null ||
                  envelopeBlocksForLast != null ||
                  followUps != null ||
                  _proactiveActionsOf(payload) != null ||
                  payload["why"] != null);
          if (!keepForAttachments) {
            list.removeAt(idx);
            continue;
          }
        }
        final int resolvedBubbleOrder = bubbleOrder ??
            prev.order ??
            _nextThreadOrder(threadKey);
        final ChatMessage finalizedBubble = ChatMessage(
          messageId: prev.messageId,
          sessionId: prev.sessionId,
          role: prev.role,
          // 末泡挂摘要卡且服务端正文为空：卡内已是全文，不再留流式长文
          text: isLast && summaryCard != null && text.trim().isEmpty
              ? ""
              : (text.isNotEmpty ? text : prev.text),
          timestamp: bubbleOrder != null
              ? DateTime.fromMillisecondsSinceEpoch(bubbleOrder)
              : prev.timestamp,
          order: resolvedBubbleOrder,
          mediaCards:
              isLast ? (mediaCards ?? prev.mediaCards) : prev.mediaCards,
          summaryCard:
              isLast ? (summaryCard ?? prev.summaryCard) : prev.summaryCard,
          renderBlocks: isLast
              ? (renderBlocksForLast ?? prev.renderBlocks)
              : prev.renderBlocks,
          replyBlocks: isLast
              ? (replyBlocksForLast ?? prev.replyBlocks)
              : prev.replyBlocks,
          envelopeBlocks: isLast
              ? (envelopeBlocksForLast ?? prev.envelopeBlocks)
              : prev.envelopeBlocks,
          followUpPrompts: isLast ? followUps : null,
          pendingMediaCards: isLast ? null : prev.pendingMediaCards,
          pendingStructuredCards: isLast ? null : prev.pendingStructuredCards,
          notifyActions: isLast
              ? (_proactiveActionsOf(payload) ?? prev.notifyActions)
              : prev.notifyActions,
          why: isLast ? (payload["why"]?.toString() ?? prev.why) : prev.why,
          // streaming 不带 → false：定稿
        );
        if (chatMessageTimelineKey(finalizedBubble) !=
            chatMessageTimelineKey(prev)) {
          list.removeAt(idx);
          list.insert(
            chatMessageInsertIndex(list, finalizedBubble),
            finalizedBubble,
          );
        } else {
          list[idx] = finalizedBubble;
        }
        _persist(finalizedBubble);
      }
    }
    // 本轮收口：活跃缓冲泡清位；同 trace 的空文本缓冲残留一并清掉
    turn.activeBubbleId = null;
    turn.activeBubbleTrace = null;
    if (traceId != null && traceId.isNotEmpty) {
      _bubbleBuffers.removeWhere((id, _) =>
          _bubbleTraceOf(id) == traceId &&
          !_revealQueue.any((e) => e.bubbleId == id));
      _bubbleSessionOf.removeWhere((id, _) =>
          _bubbleTraceOf(id) == traceId &&
          !_revealQueue.any((e) => e.bubbleId == id));
    }
    turn.streamingMessageId = null;
    _resetActivityState(threadKey);
    notifyListeners();
  }

  /// 行程卡 autoOpen 自动展开（2026-10-12 与桌面端对齐，桌面见 main.dart
  /// done 收口的同名逻辑）：本轮产出带 autoOpen 的 travel_itinerary 卡时，
  /// 经 TravelPlanLauncher 直接打开行程规划页（handler 由 MobileHomePage
  /// 注册）。非 autoOpen 卡只展示卡面，用户点「打开行程规划」再进。
  void _maybeAutoOpenTravelCard(Map<String, dynamic> payload) {
    if (ApiConfig.isOssEdition) return;
    final String finalText =
        stripAssistantProtocolFrames(payload["finalText"]?.toString() ?? "");
    final AgentResultData? card = AgentResultParser.parse(finalText).data;
    if (card != null && card.cardType == "travel_itinerary" && card.autoOpen) {
      TravelPlanLauncher.open(card);
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _credentialsChangedRemover?.call();
    _credentialsChangedRemover = null;
    _streamNotifyTimer?.cancel();
    _introQueue.clear();
    _clockWatchTimer?.cancel();
    _errorHintClearTimer?.cancel();
    _revealTimer?.cancel();
    _browserPreviewIdleTimer?.cancel();
    for (final _ThreadTurnState t in _turnStates.values) {
      t.deliveryStallTimer?.cancel();
      t.deliveryStallTimer = null;
    }
    unawaited(_subscription?.cancel());
    unawaited(_connStateSub?.cancel());
    _connStateSub = null;
    _planFlow?.removeListener(_onPlanFlowChanged);
    _planFlow?.dispose();
    _planFlow = null;
    // 共享连接归进程所有：聊天页销毁不得把整条链路关掉，根状态还要靠它
    // 收闹钟/提醒。自建连接（测试）才自己关闭。
    if (_ownsConnection) _service.close();
    connection.dispose();
    composerPrefill.dispose();
    composerAttachments.dispose();
    super.dispose();
  }
}

/// 连接态镜像的状态迁移（纯函数，回归锁：`test/mobile_connection_state_mirror_test.dart`）。
///
/// 语义与 [MobileChatController.hasConnectedOnce] 一致：
/// - `ws_connected` → 已连上、且本进程连过；`everConnected` 记真后不再回落，
///   掉线时横幅才能说「断开」而不是「正在连接」；
/// - `ws_disconnected` / `connection_error` → 只清 `connected`；
/// - 其余事件 → 原样返回。
@visibleForTesting
({bool connected, bool everConnected}) mirroredConnectionState({
  required String type,
  required bool connected,
  required bool everConnected,
}) {
  switch (type) {
    case "ws_connected":
      return (connected: true, everConnected: true);
    case "ws_disconnected":
    case "connection_error":
      return (connected: false, everConnected: everConnected);
    default:
      return (connected: connected, everConnected: everConnected);
  }
}
