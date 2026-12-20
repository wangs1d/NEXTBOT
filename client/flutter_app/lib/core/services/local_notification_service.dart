import "dart:async";
import "dart:convert";
import "dart:io" show Platform;

import "package:flutter/foundation.dart";
import "package:flutter_local_notifications/flutter_local_notifications.dart";
import "package:permission_handler/permission_handler.dart";

import "client_telemetry.dart";
import "local_notification_actions.dart";
import "notification_id.dart";
import "../config/api_config.dart";
import "ws_event_router.dart"
    show WsEventCatalog, WsEventRouter, WsSubscribeScope, wsEventPayload;
import "../models/notify_action.dart";

export "../models/notify_action.dart";

/// 通知 id 统一口径（2026-11-13）——见 notification_id.dart（与服务端逐字对齐）。
///
/// 移动端系统通知（类微信常在线提醒的最后一环）：
/// App 在后台/锁屏/进程被杀时收到 WS 主动消息与日程提醒，用系统通知触达——
/// 通知即弹窗，点开回前台并按 deliveryId 回传 outcome。App 在前台时**一律不弹**
/// 系统通知（任何页面都不弹），消息照常落对话线程即可（2026-12-09 用户定调）。
/// 仅 Android/iOS 生效（Windows 桌面通知卡见 GlassNotify 应用内玻璃卡）。
///
/// 2026-11-13「通知即界面」：通知可以**带按钮**——按钮背后是一个签了名的一次性
/// token，点下去由后台 isolate 直连服务端执行（App 被杀也能执行）。
class LocalNotificationService {
  LocalNotificationService._();

  static final FlutterLocalNotificationsPlugin _plugin =
      FlutterLocalNotificationsPlugin();
  static bool _initialized = false;
  static bool _initInFlight = false;

  /// 通知插件初始化完成（含冷启动点开载荷读取）。启动闸门等它，
  /// 确保「点本地通知冷启动」的打开请求在放行首屏前已进入消费队列。
  static final Completer<void> _initReady = Completer<void>();
  static Future<void> get initReady => _initReady.future;

  /// 冷启动点开通知的响应暂存：Android 上「进程被杀 → 点通知拉起」不会走
  /// onDidReceiveNotificationResponse，必须主动调 [getNotificationAppLaunchDetails]
  /// 取启动 intent 里的载荷（2026-12-17 补齐）。取到时 [onOpenChat] 可能还没
  /// 注入（main._bootstrap 里 init 在前、注入回调在后），先暂存，注入后补发。
  static final List<NotificationResponse> _pendingLaunchResponses =
      <NotificationResponse>[];

  /// 通知点按回调（main.dart 注入：回传 outcome 反馈）
  static void Function(String deliveryId, String outcome)? onOutcome;

  /// 通知正文被点：main.dart 注入，把用户带回对话界面看那条消息
  /// （2026-12-03 用户定调：主动内容一律先落对话流，点通知只做导航，
  /// 不再弹任何底部半屏页）。
  ///
  /// 2026-12-09：回调带上通知载荷（messageId/正文），主壳据此先本地幂等
  /// upsert 一条气泡立即渲染，再做后台增量对账——「点开即见」，不必等网络。
  static void Function(Map<String, dynamic> data)? _onOpenChat;
  static void Function(Map<String, dynamic> data)? get onOpenChat => _onOpenChat;
  static set onOpenChat(void Function(Map<String, dynamic> data)? handler) {
    _onOpenChat = handler;
    if (handler != null) _flushPendingLaunchResponses();
  }

  static void _flushPendingLaunchResponses() {
    if (_onOpenChat == null || _pendingLaunchResponses.isEmpty) return;
    final List<NotificationResponse> pending =
        List<NotificationResponse>.of(_pendingLaunchResponses);
    _pendingLaunchResponses.clear();
    for (final NotificationResponse response in pending) {
      _onTap(response);
    }
  }

  /// 测试注入口（2026-12-02）：非空时 [show] 直接委托给它，不再走插件。
  /// 单测用它记录调用（标题/正文/deliveryId）断言后台横幅行为。
  @visibleForTesting
  static Future<void> Function({
    required String title,
    required String body,
    String? deliveryId,
    String? intentId,
    List<NotifyAction> actions,
    String? why,
  })? showHook;

  /// [requestNotificationPermission] 默认 true，保持既有调用语义。
  /// 手机端冷启动传 false：通知权限改到「注册/登录成功进入主壳」时再申请
  /// （main.dart 的 _ensureMobileNotificationPermission），避免在登录门禁页
  /// 就弹系统权限框。插件初始化与通知渠道照常建好，不影响离线推送。
  static Future<void> init({bool requestNotificationPermission = true}) async {
    if (_initialized || kIsWeb || !(Platform.isAndroid || Platform.isIOS)) {
      if (!_initReady.isCompleted) _initReady.complete();
      return;
    }
    if (_initInFlight) {
      await _initReady.future;
      return;
    }
    _initInFlight = true;
    try {
      const AndroidInitializationSettings androidInit =
          AndroidInitializationSettings("@mipmap/ic_launcher");
      final DarwinInitializationSettings iosInit = DarwinInitializationSettings(
        requestAlertPermission: requestNotificationPermission,
        requestBadgePermission: requestNotificationPermission,
        requestSoundPermission: requestNotificationPermission,
      );
      await _plugin.initialize(
        settings: InitializationSettings(android: androidInit, iOS: iosInit),
        onDidReceiveNotificationResponse: _onTap,
        // 后台 isolate 回调：App 被杀时点通知栏按钮仍能执行（2026-11-13）
        onDidReceiveBackgroundNotificationResponse: localNotificationActionBackground,
      );
      // 冷启动点开通知（进程被杀时点通知正文/「打开对话」按钮）：插件不会
      // 回调 onDidReceiveNotificationResponse，只能从启动 intent 里取载荷。
      // 2026-12-17 补齐：此前这条路径完全没接，用户点通知进 App 看不到那条内容。
      try {
        final NotificationAppLaunchDetails? launchDetails =
            await _plugin.getNotificationAppLaunchDetails();
        final NotificationResponse? launchResponse =
            launchDetails?.notificationResponse;
        if (launchDetails?.didNotificationLaunchApp == true &&
            launchResponse != null) {
          _pendingLaunchResponses.add(launchResponse);
        }
      } catch (e) {
        debugPrint("[local-notification] launch details failed: $e");
      }
      if (Platform.isAndroid) {
        // Android 13+ 运行时通知权限（只在调用方要求时申请；手机端延后到进主壳）
        if (requestNotificationPermission) {
          final PermissionStatus status = await Permission.notification.request();
          debugPrint("[local-notification] permission=$status");
        }
        // 显式创建 HIGH 重要性渠道（2026-10-13 建 / 2026-11-23 修条件嵌套）：
        // 厂商推送（HMS 等）的服务端 payload 指定 channel_id="proactive"，渠道必须
        // 在首条推送到达前就存在，否则华为直接丢弃这条通知（实测：网关返回
        // 80000000 Success，手机上什么都没有）。**建渠道与申请权限是两件事**，
        // 旧写法 `Platform.isAndroid && requestNotificationPermission` 把两者绑在
        // 一个 if 里，而手机端 init 传的正是 requestNotificationPermission=false
        // （权限延后到进主壳才申请）→ 渠道从未创建 → 离线推送 100% 弹不出来。
        await _plugin
            .resolvePlatformSpecificImplementation<
                AndroidFlutterLocalNotificationsPlugin>()
            ?.createNotificationChannel(
              const AndroidNotificationChannel(
                "proactive",
                "主动提醒",
                description: "Agent 主动消息与日程提醒（横幅弹窗）",
                importance: Importance.high,
                playSound: true,
                enableVibration: true,
                showBadge: true,
              ),
            );
        // 渠道被用户关掉的埋点（2026-11-23 M1，护栏指标）：每次启动查一次。
        unawaited(_reportDisabledChannels());
      }
      // 跨端消除（2026-11-23 M1）：别的设备/对话里已经处理掉的通知，本机收起。
      _ensureResolveSubscription();
      _initialized = true;
      _flushPendingLaunchResponses();
    } finally {
      _initInFlight = false;
      if (!_initReady.isCompleted) _initReady.complete();
    }
  }

  static bool _resolveWired = false;

  static void _ensureResolveSubscription() {
    if (_resolveWired) return;
    _resolveWired = true;
    WsEventRouter.instance.subscribe(
      module: "notification-resolve-sync",
      types: WsEventCatalog.notificationResolve,
      scope: WsSubscribeScope.auto,
      onEvent: (Map<String, dynamic> event) {
        final Map<String, dynamic> p = wsEventPayload(event);
        final String intentId = p["intentId"]?.toString() ?? "";
        final String deliveryId = p["deliveryId"]?.toString() ?? "";
        return dismissIfPending(intentId.isNotEmpty ? intentId : deliveryId);
      },
    );
  }

  /// 收起一条**还带按钮**的通知（已经变成回执的不动——那是本机刚点完的结果，
  /// 要留给用户看一眼）。找不到这条通知（早被划掉/从没弹过）就什么都不做。
  static Future<void> dismissIfPending(String idKey) async {
    if (idKey.isEmpty || kIsWeb || !Platform.isAndroid) return;
    // 账号维度（2026-12-12）：与 show() / 厂商 notify_id 同一口径，
    // 只收起当前登录账号自己的那条，别的账号的同名通知不受影响。
    final int id = notificationIdFor(
      actorScopedNotificationKey(ApiConfig.effectiveActorId, idKey),
    );
    try {
      final AndroidFlutterLocalNotificationsPlugin? android = _plugin
          .resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>();
      final List<ActiveNotification> active =
          await android?.getActiveNotifications() ?? const <ActiveNotification>[];
      for (final ActiveNotification n in active) {
        if (n.id != id) continue;
        if (kReceiptTitles.contains(n.title)) return;
        await _plugin.cancel(id: id);
        return;
      }
    } catch (e) {
      debugPrint("[local-notification] dismiss failed: $e");
    }
  }

  static Future<void> _reportDisabledChannels() async {
    try {
      final AndroidFlutterLocalNotificationsPlugin? android = _plugin
          .resolvePlatformSpecificImplementation<AndroidFlutterLocalNotificationsPlugin>();
      if (android == null) return;
      if (await android.areNotificationsEnabled() == false) {
        ClientEventTelemetry.track("notif_channel_disabled",
            props: const <String, Object>{"channelId": "_app"});
        return;
      }
      final List<AndroidNotificationChannel>? channels =
          await android.getNotificationChannels();
      for (final AndroidNotificationChannel c in channels ?? const <AndroidNotificationChannel>[]) {
        if (c.importance == Importance.none) {
          ClientEventTelemetry.track("notif_channel_disabled",
              props: <String, Object>{"channelId": c.id});
        }
      }
    } catch (e) {
      debugPrint("[local-notification] channel probe failed: $e");
    }
  }

  static void _onTap(NotificationResponse response) {
    final String? payload = response.payload;
    if (payload == null || payload.isEmpty) return;
    Map<String, dynamic> data;
    try {
      data = jsonDecode(payload) as Map<String, dynamic>;
    } catch (e) {
      debugPrint("[local-notification] payload parse failed: $e");
      return;
    }
    // 账号归属校验（2026-12-12 用户隔离）：换号后残留的旧账号通知点了
    // 也不能落到本账号（不导航、不回执）。
    final String tapActor = (data["actorId"] ?? "").toString().trim();
    if (tapActor.isNotEmpty && tapActor != ApiConfig.effectiveActorId) return;
    // 点了按钮（App 在前台时插件也可能走这条回调）：执行动作。
    // 与后台 isolate 走的是同一条服务端链路，服务端幂等——两条都到也只执行一次。
    // 「打开对话」例外：它是导航按钮（见 show() 里的 showsUserInterface），
    // 按下去等同于点开通知——记一次「看到了」的正反馈，不 POST 也不回执。
    final String tappedAction = response.actionId ?? "";
    if (tappedAction.isNotEmpty && tappedAction != kOpenChatActionId) {
      unawaited(executeNotificationAction(response));
      return;
    }
    final String? deliveryId = data["deliveryId"]?.toString();
    if (deliveryId != null && deliveryId.isNotEmpty) {
      onOutcome?.call(deliveryId, "accepted");
    }
    ClientEventTelemetry.track("proactive_opened",
        deliveryId: deliveryId,
        props: const <String, Object>{"surface": "notification"});
    // 点通知只负责把用户带回对话界面（2026-12-03 用户定调）：这条内容已经在
    // 对话流里，动作按钮也挂在气泡上，不再额外弹底部半屏页。
    _onOpenChat?.call(data);
  }

  static Future<void> show({
    required String title,
    required String body,
    String? deliveryId,
    String? intentId,
    /// 对话气泡的稳定 messageId（2026-12-09）：点通知时按它在本地幂等
    /// upsert 一条气泡立即渲染，随后增量 WAL 对账补全结构化内容。
    String? messageId,
    List<NotifyAction> actions = const <NotifyAction>[],
    // 「为什么是现在」一句话（§3.10，服务端 explainTiming 产出）：进通知的
    // 副题行（subText），同一条 proactive 渠道、不新建渠道；缺省不带不动通知形态。
    String? why,
    /// 通知 id 的显式覆盖（2026-12-06）：到点提醒的横幅（schedule.reminder_fired）
    /// 与随后带按钮的对话气泡必须命中同一个系统通知 id，否则并排两条。该场景下
    /// 服务端推送口径也是 deliveryId，所以这里统一钉死 deliveryId。
    String? notificationKey,
  }) async {
    // 测试注入口（2026-12-02）：非空时全量委托（跳过平台初始化探测），
    // 生产链路零感知。放在 _initialized 之前——测试环境没有插件宿主。
    final showHook = LocalNotificationService.showHook;
    if (showHook != null) {
      return showHook(
        title: title,
        body: body,
        deliveryId: deliveryId,
        intentId: intentId,
        actions: actions,
        why: why,
      );
    }
    if (!_initialized) return;
    // Android 13+ 通知权限未授权时，插件的 show 是静默 no-op——用户侧表现
    // 即「后台触达全盲但毫无日志」。这里显式探测一次并打日志，便于诊断。
    if (Platform.isAndroid) {
      try {
        final PermissionStatus status = await Permission.notification.status;
        if (!status.isGranted) {
          debugPrint(
              "[local-notification] permission=$status 通知不会展示"
              "（系统设置里需开启 App 通知权限）");
          return;
        }
      } catch (e) {
        debugPrint("[local-notification] permission probe failed: $e");
      }
    }
    // 动作 → Android Notification Action（按钮）；input 类动作带 RemoteInput，
    // 用户可以直接在通知栏里回一句话（不必点开 App）。
    //
    // 「打开对话」（§4.3 轮次用完后的留存按钮）要的是**导航**而不是回执行：
    // showsUserInterface=true 让插件把 PendingIntent 建成 getActivity，按下去
    // 直接把 App 拉到前台（其余按钮是 false → 后台 isolate 广播，App 被杀也能执行）。
    final List<AndroidNotificationAction> androidActions =
        actions.take(3).map((NotifyAction a) {
      return AndroidNotificationAction(
        a.actionId,
        a.label,
        showsUserInterface: a.actionId == kOpenChatActionId,
        cancelNotification: true,
        inputs: a.needsInput
            ? <AndroidNotificationActionInput>[
                AndroidNotificationActionInput(
                  label: a.inputLabel,
                  allowFreeFormInput: a.allowFreeFormInput ?? true,
                  choices: a.inputChoices ?? const <String>[],
                ),
              ]
            : const <AndroidNotificationActionInput>[],
      );
    }).toList();

    // 「为什么是现在」一句话（§3.10，服务端 explainTiming 产出）：走 Android
    // subText 副题行（标题下方一行小字），同一条 proactive 渠道、不新建渠道，
    // 正文 body 一字不动；iOS 无副题槽位，忽略即可（点开回 App 长按气泡同样能看）。
    final String? whyLine = (why ?? "").trim().isEmpty ? null : why!.trim();
    final AndroidNotificationDetails androidDetails = AndroidNotificationDetails(
      "proactive",
      "主动提醒",
      channelDescription: "Agent 主动消息与日程提醒",
      importance: Importance.high,
      priority: Priority.high,
      category: AndroidNotificationCategory.reminder,
      actions: androidActions,
      subText: whyLine,
      // 同一通知 id 的后续更新（例如到点提醒先弹无按钮横幅、随后对话气泡带着
      // 按钮命中同一个 id）只原地刷新内容，不再二次响铃/震动——否则用户会
      // 听到两次提示音、看到「两条」相同提醒。
      onlyAlertOnce: true,
    );
    const DarwinNotificationDetails iosDetails = DarwinNotificationDetails(
      presentAlert: true,
      presentSound: true,
      interruptionLevel: InterruptionLevel.timeSensitive,
    );
    final NotificationDetails details = NotificationDetails(
      android: androidDetails,
      iOS: iosDetails,
    );

    // 通知 id 统一口径：显式覆盖优先；否则有 intent 用 intent，没有就用 delivery
    // （与服务端同源）
    final String idKey = notificationKey?.isNotEmpty == true
        ? notificationKey!
        : (intentId != null && intentId.isNotEmpty)
            ? intentId
            : (deliveryId ?? "nb-${DateTime.now().millisecondsSinceEpoch}");
    // 账号维度（2026-12-12）：与服务端 notify_id / dismiss 同一口径，
    // 同一台手机换号后两个账号的通知不会互相覆盖。
    final String scopedIdKey =
        actorScopedNotificationKey(ApiConfig.effectiveActorId, idKey);

    final Map<String, dynamic> payloadMap = <String, dynamic>{
      // 账号归属（2026-12-12 用户隔离）：点开/回执前校验，换号后残留的旧
      // 账号通知不会把用户带回本账号的对话。
      "actorId": ApiConfig.effectiveActorId,
      if (deliveryId != null && deliveryId.isNotEmpty) "deliveryId": deliveryId,
      if (intentId != null && intentId.isNotEmpty) "intentId": intentId,
      if (messageId != null && messageId.isNotEmpty) "messageId": messageId,
      // 标题/正文一起进载荷：NotificationResponse 只回传 payload，拿不到通知
      // 本身的 title/body；点开时按 deliveryId 回传 outcome、按该载荷回到对话。
      "title": title,
      "body": body,
      if (actions.isNotEmpty)
        "actions": actions.take(3).map((NotifyAction a) => a.toJson()).toList(),
    };

    await _plugin.show(
      id: notificationIdFor(scopedIdKey),
      title: title,
      body: body,
      notificationDetails: details,
      payload: jsonEncode(payloadMap),
    );
    ClientEventTelemetry.track(
      "proactive_displayed",
      deliveryId: deliveryId,
      props: <String, Object>{
        "surface": "notification",
        "actions": actions.length,
      },
    );
  }
}
