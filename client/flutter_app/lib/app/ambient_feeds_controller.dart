import "dart:async";
import "dart:convert";
import "dart:io";

import "package:flutter/foundation.dart";
import "../core/services/nb_http.dart";
import "../core/services/ws_event_router.dart"
    show WsEventRouter, WsSubscribeScope, WsEventCatalog, wsEventPayload;

import "../core/config/api_config.dart";
import "../core/services/local_notification_service.dart";
import "../core/presentation/dynamic_island.dart";

/// 环境信息流控制器 —— 主窗口「被动信息」事件域的编排层
/// （schedule.tasks_changed / reminder_fired、inbox.message 与主动性反馈
/// 回传），原 `_PrivateAiAppState` 内联事件块的收口。
/// 好友消息（agent.peer_message）已整体下线（2026-11-23）。
///
/// 职责边界：这里只做**编排**——payload 解析、触达分流、服务调用、
/// 岛条目喂点、反馈回传；任何需要 BuildContext 的呈现（SnackBar、
/// 面板刷新）经 UI 端口回调交回 main.dart，控制器不持 widget 依赖，
/// 可纯 Dart 单测。
class AmbientFeedsController {
  AmbientFeedsController._();

  static final AmbientFeedsController instance = AmbientFeedsController._();

  static bool _busWired = false;

  /// 事件总线自订阅（main.dart 装配时调用一次；幂等）。
  ///
  /// schedule.reminder_fired / schedule.tasks_changed 归本模块 owned：
  /// - 手机端原由 mobile_chat_controller 的 chat 通道 case 转发到这里；
  /// - 桌面端原由 main.dart 根监听器分支转发到这里。
  /// 两处接线都撤掉，改由 scope=auto 直投（每端至多一次）。附带修复：
  /// 手机端首帧前聊天通道「无监听即丢弃」导致到点提醒无触达的窗口期。
  static void ensureBusSubscription() {
    if (_busWired) return;
    _busWired = true;
    WsEventRouter.instance.subscribe(
      module: "ambient-feeds",
      types: WsEventCatalog.ambientFeeds,
      scope: WsSubscribeScope.auto,
      onEvent: (Map<String, dynamic> event) {
        final String type = event["type"] as String? ?? "";
        final Map<String, dynamic> payload = wsEventPayload(event);
        // Future 交给总线信箱：同模块串行保序、异常由总线统一捕获。
        if (type == "schedule.reminder_fired") {
          return instance.onScheduleReminderFired(payload);
        } else if (type == "schedule.tasks_changed") {
          return instance.onScheduleTasksChanged(payload);
        } else if (type == "inbox.message") {
          // 站内信：服务端已落盘必达，这里只做即时提醒 + 推进未读状态，两端同一处理。
          return instance.onInboxMessage(payload);
        } else if (type == "inbox.read") {
          // 多端已读广播：任一端置已读后其余在线端即时清角标。
          return instance.handleInboxReadEvent(payload);
        } else if (type == "weather.brief") {
          // 定时天气简报到点：服务端只推这一条事件，此前手机端没有消费方，
          // 用户收不到任何触达。这里并入环境信息流统一处理。
          return instance.onWeatherBrief(payload);
        }
      },
    );
  }

  // ── UI 端口（main.dart 装配时注入） ──

  /// 删除的本地日程清理（State 绑定本地 store 后注入）。
  Future<void> Function(String taskId)? removeScheduleForDeletedTask;

  /// 日程同步（联动右侧面板刷新 + 岛日程卡 + 提醒计划重建）。
  Future<void> Function()? syncSchedule;

  /// 到点提醒落对话流（2026-11-23 用户定调：提醒文字只应发送到上下文中）。
  /// 桌面端原只在灵动岛出瞬时胶囊、对话流无痕迹——与手机端「到点气泡落流」
  /// 不一致。控制器不持 BuildContext，落流动作经此端口交回 main.dart
  /// （复用 _appendAssistantText，真实消息持久化）。手机端由服务端定向的
  /// agent.proactive_message(schedule_reminder) 落流，不调用此端口。
  void Function(String text)? appendReminderToChat;

  /// 是否处于手机后台（类微信常在线分流：后台走系统通知）。
  bool Function()? isAppBackgrounded;

  /// 站内信推送：按事件推进未读态（带服务端权威 unreadCount 则直接采用）并喂岛。
  void Function(String messageId, String title, int? unreadCount)?
      onInboxPushedMessage;

  /// WS inbox.read：多端已读广播（ids 为 null 表示全部已读）。
  void Function(List<String>? ids, int? unreadCount)? onInboxRead;

  /// 站内信应用内呈现（SnackBar + 知道了按钮，含 markRead 刷新链）。
  Future<void> Function(String title, String body, String messageId)?
      showInboxSnackBar;

  /// 联系反馈 WS 桥（控制器不依赖 WS 客户端单例）。
  void Function({
    required String channel,
    required bool responded,
    String? feedback,
    int? responseTimeMs,
    bool? quietHours,
  })? sendContactFeedbackViaWs;

  bool get _backgrounded => isAppBackgrounded?.call() ?? false;

  bool get isMobile => !kIsWeb && (Platform.isAndroid || Platform.isIOS);

  // ── 事件编排 ──

  /// 服务端推送的日程变更事件（created/updated/deleted）。
  /// tool.result 路径由 upsertLocalScheduleFromToolResult 处理；
  /// occurrence 变更以 `taskId@<iso>` 格式的 id 推送，此处仅处理删除。
  Future<void> onScheduleTasksChanged(Map<String, dynamic> payload) async {
    try {
      final String action = payload["action"]?.toString() ?? "created";
      final String? taskId = payload["taskId"]?.toString();
      if (action == "deleted" && taskId != null && taskId.isNotEmpty) {
        await removeScheduleForDeletedTask?.call(taskId);
      }
      await syncSchedule?.call();
    } catch (e, st) {
      debugPrint("[schedule] schedule.tasks_changed failed: $e\n$st");
    }
  }

  /// 日程提醒触达分流（2026-10-05 定调：提醒统一归灵动岛；原到点档的
  /// 桌面原生弹窗双通道已于 2026-10-14 删除）：
  ///   - 提前量预告（preReminder == true，睡前备忘/起床闹钟/该出门了…）：
  ///     走灵动岛 attention 默认档（约 6s 收回）——「灵动岛 = 预告」；
  ///   - 到点提醒（preReminder != true）：灵动岛长驻留档（约 30s，点击胶囊
  ///     提前收口并打开日程页），提示音由 attention 档自带；
  ///   - 移动端：前台一律不弹系统通知；到点档由 chat 控制器随气泡落流同点
  ///     通知，预告档由本控制器在后台补横幅（2026-12-09 用户定调）。
  Future<void> onScheduleReminderFired(Map<String, dynamic> payload) async {
    try {
      // 2026-10-19 定调：提醒只说事本身，全通道不再带「标题 · 说明」前缀
      // （岛胶囊此前出「吃饭 · 该吃饭啦」，用户只要后半句）。文案链：
      // message → reminderMessage → title/shortTitle（泛化「提醒」跳过）→「到点了」。
      String text = payload["message"]?.toString().trim() ?? "";
      if (text.isEmpty) {
        text = payload["reminderMessage"]?.toString().trim() ?? "";
      }
      if (text.isEmpty) {
        text = _reminderTitle(payload);
        if (text == "提醒") text = "到点了";
      }
      final bool isPreReminder = payload["preReminder"] == true;

      if (isMobile) {
        // 2026-12-09 用户定调：前台一律不弹系统通知（App 在前台任何页面都不
        // 弹，消息照常落线程）；只有后台/锁屏/被杀才弹。
        //
        // 到点档（非预告）不在本控制器发通知：它与服务端随后定向手机的
        // agent.proactive_message(schedule_reminder) 是同一件事，通知必须和
        // 气泡落流在**同一个处理点**。此前两条独立异步链+本模块串行信箱
        // （可能被 syncSchedule 的 HTTP 拖住）造成「对话里先有、横幅后到」。
        // 现在由 MobileChatController._handleProactiveMessageEvent 在落泡后
        // 弹出，同一 deliveryId 只响一次。
        //
        // 预告档没有对话气泡（服务端只为到点档补流），仍由这里补横幅，且仅
        // 后台。单文案制：标题即全部内容，body 留空避免自我重复。
        if (isPreReminder && _backgrounded) {
          unawaited(LocalNotificationService.show(
            title: text,
            body: "",
            deliveryId: payload["deliveryId"]?.toString(),
          ));
        }
      } else {
        // 岛上只出提醒文案本身（2026-10-19 修订，取代 2026-10-07「标题+说明
        // 全展示」）：胶囊单句，宽度原生端自适应伸缩。
        // 全屏打断白名单（2026-10-14 定调，取代 10-13「仅到点破屏」）：
        // 允许越级显示的只有日程两档——预告 + 到点，均 urgent 破屏；
        // 普通消息等非日程档不 urgent，全屏/忙碌时原生端整体跳过。
        IslandReminderScheduler.instance.fireNow(
          title: text,
          // 到点档加长驻留（原生保持段 26s + 入出场 ≈ 30s）；
          // 提前量预告用默认短档。
          holdSeconds: isPreReminder ? 0 : 26,
          urgent: true,
        );
        // 到点提醒同时落对话流（2026-11-23 用户定调：提醒文字只应发到
        // 上下文中）。此前桌面端只有瞬时灵动岛胶囊、对话流留不下痕迹，
        // 与手机端到点气泡落流不一致；预告档不落流（与手机端口径一致——
        // 服务端只对 preReminder != true 的到点档补对话流消息）。
        if (!isPreReminder) {
          appendReminderToChat?.call(text);
        }
      }

      await syncSchedule?.call();
    } catch (e, st) {
      debugPrint("[schedule] schedule.reminder_fired failed: $e\n$st");
    }
  }

  /// 提醒标题回退链：title → shortTitle → reminderMessage → 「提醒」。
  /// shortTitle 是任务创建时给的短名（如「吃药」），比泛化的「提醒」可读。
  String _reminderTitle(Map<String, dynamic> payload) {
    for (final String key in const <String>[
      "title",
      "shortTitle",
      "reminderMessage",
    ]) {
      final String v = payload[key]?.toString().trim() ?? "";
      if (v.isNotEmpty) return v;
    }
    return "提醒";
  }

  /// 站内信：平台/运营侧推送（服务端已落盘必达，此处只做即时提醒）。
  Future<void> onInboxMessage(Map<String, dynamic> payload) async {
    final String inboxTitle = payload["title"]?.toString() ?? "新消息";
    final String inboxBody = payload["body"]?.toString() ?? "";
    final String inboxId = payload["messageId"]?.toString() ?? "";
    // 事件驱动角标：服务端随事件下发权威 unreadCount（旧服务端缺省时由
    // InboxUnreadState 按 messageId 去重后 +1），不再依赖 15s 轮询校准。
    final int? unreadCount = (payload["unreadCount"] as num?)?.toInt();
    onInboxPushedMessage?.call(inboxId, inboxTitle, unreadCount);
    // 手机后台（类微信常在线）：系统通知触达，点开回前台后到邮箱-消息 Tab 查看。
    // 2026-12-06：站内信本身就是「服务端主动发来的消息」，不再按 importance
    // 过滤——normal 级的运营/平台消息此前在后台被静默，用户完全不知道有新信。
    if (isMobile && _backgrounded) {
      unawaited(LocalNotificationService.show(
        title: inboxTitle,
        body: inboxBody,
        deliveryId: inboxId.isEmpty ? null : "inbox-$inboxId",
      ));
    } else {
      await showInboxSnackBar?.call(inboxTitle, inboxBody, inboxId);
    }
  }

  /// 站内信已读广播（inbox.read）：ids 缺省表示全部已读；带权威 unreadCount。
  Future<void> handleInboxReadEvent(Map<String, dynamic> payload) async {
    final dynamic rawIds = payload["ids"];
    final List<String>? ids = rawIds is List
        ? rawIds.map((dynamic e) => e.toString()).toList(growable: false)
        : null;
    final int? unreadCount = (payload["unreadCount"] as num?)?.toInt();
    onInboxRead?.call(ids, unreadCount);
  }

  /// 定时天气简报到点（weather.brief）。
  ///
  /// 服务端 `setWeatherBriefHandler` 只发这一条 WS 事件，没有对话气泡、也没有
  /// 厂商推送兜底。手机端补一条系统通知，保证「定时要看的天气」到点能弹出。
  Future<void> onWeatherBrief(Map<String, dynamic> payload) async {
    final String message = payload["message"]?.toString().trim() ?? "";
    if (message.isEmpty) return;
    if (isMobile && _backgrounded) {
      final String taskId = payload["taskId"]?.toString() ?? "";
      unawaited(LocalNotificationService.show(
        title: payload["title"]?.toString() ?? "天气简报",
        body: message,
        deliveryId: taskId.isEmpty ? null : "weather-$taskId",
      ));
    }
  }

  // ── 主动性反馈回传（原 State 内联 HTTP 收口，纯 API 无 UI 依赖） ──

  /// outcome 反馈回传（viewed/accepted/dismissed/ignored）。
  void sendProactiveOutcome(String deliveryId, String outcome) {
    unawaited(
      NbHttp.post(
            Uri.parse(
                "${ApiConfig.httpBase}/api/proactivity/outcome"),
            headers: const {"Content-Type": "application/json"},
            body: jsonEncode(
                <String, String>{"deliveryId": deliveryId, "outcome": outcome}),
          )
          .then(
            (_) {},
            onError: (Object e) =>
                debugPrint("[proactive] outcome post failed: $e"),
          ),
    );
  }

  /// 用户语义化反馈（"太多了"）：服务端回灌频控自适应冷却，
  /// kind 可选附加以便服务端定位投递类别。
  void sendProactiveFeedback(String deliveryId, String action,
      {String? kind}) {
    unawaited(
      NbHttp.post(
            Uri.parse(
                "${ApiConfig.httpBase}/api/proactivity/feedback"),
            headers: const {"Content-Type": "application/json"},
            body: jsonEncode(<String, String?>{
              "deliveryId": deliveryId,
              "action": action,
              if (kind != null && kind.isNotEmpty) "kind": kind,
            }),
          )
          .then(
            (_) {},
            onError: (Object e) =>
                debugPrint("[proactive] feedback post failed: $e"),
          ),
    );
  }

  void sendContactFeedback({
    required String channel,
    required bool responded,
    String? feedback,
    int? responseTimeMs,
    bool? quietHours,
  }) {
    sendContactFeedbackViaWs?.call(
      channel: channel,
      responded: responded,
      feedback: feedback,
      responseTimeMs: responseTimeMs,
      quietHours: quietHours,
    );
  }

  /// 静音时段：23 点后 / 8 点前（反馈回传带上下文供服务端学习）。
  bool isQuietHoursNow() {
    final int hour = DateTime.now().hour;
    return hour >= 23 || hour < 8;
  }
}
