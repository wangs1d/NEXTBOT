import "dart:async";
import "dart:convert";
import "dart:developer" as developer;
import "dart:io";

import "package:flutter/foundation.dart";
import "package:flutter/material.dart";
import "package:http/http.dart" as http;
import "package:permission_handler/permission_handler.dart";
import "package:window_manager/window_manager.dart";

import "app/ambient_feeds_controller.dart";
import "app/inbox_unread_state.dart";
import "app/chat_turn_controller.dart";
import "app/mobile_bootstrap.dart";
import "core/navigation/app_navigator.dart";
import "app/phone_call_controller.dart";
import "core/config/api_config.dart";
import "core/theme/app_theme.dart";
import "core/presentation/location_permission_dialog.dart";
import "core/presentation/client_update_dialog.dart";
import "core/presentation/config_error_page.dart";
import "core/presentation/dynamic_island.dart";
import "core/presentation/dynamic_island_stage_e2e.dart";
import "core/presentation/dynamic_island_reminder_e2e.dart";
import "core/presentation/health_reminder_feeds.dart";
import "core/presentation/glass_notify.dart";
import "core/presentation/update_result_card.dart";
import "core/presentation/update_corner_toast.dart";
import "core/presentation/voice_call_ui_labels.dart";
import "core/presentation/boot_animation.dart";
import "core/db/isar_local_history_store.dart";
import "core/models/chat_models.dart";
import "core/models/schedule_models.dart";
import "core/models/wallet_models.dart";
import "core/models/turn_state.dart";
import "core/utils/agent_result_parser.dart";
import "core/utils/assistant_text_sanitizer.dart";
import "core/utils/chat_local_history_heal.dart";
import "core/utils/server_history_parser.dart";
import "core/utils/server_history_sync.dart";
import "core/utils/content_summary_parser.dart";
import "core/services/app_auto_start.dart";
import "core/services/agent_name_store.dart";
import "core/services/agent_avatar_sync.dart";
import "core/services/app_tray_service.dart";
import "core/services/client_update_checker.dart";
import "core/services/client_update_installer.dart";
import "core/services/desk_pet_session.dart";
import "package:package_info_plus/package_info_plus.dart";
import "core/services/local_runtime_config.dart";
import "core/services/local_runtime_manager.dart";
import "core/services/digital_human_avatar_api.dart";
import "core/services/digital_human_avatar_store.dart";
import "core/services/digital_human_local_matte.dart";
import "core/services/client_telemetry.dart";
import "core/services/analytics.dart";
import "core/services/install_identity.dart";
import "core/services/remote_config.dart";
import "core/presentation/api_key_setup_dialog.dart";
import "core/services/schedule_api_client.dart";
import "core/services/schedule_offline_delete_queue.dart";
import "core/services/schedule_reminder_sync.dart";
import "core/services/world_api_client.dart";
import "core/services/client_clock_service.dart";
import "core/services/client_location_service.dart";
import "core/services/agent_sphere_mood_bridge.dart";
import "core/services/agent_sphere_embodiment_mapper.dart";
import "core/services/sphere_embodiment_motion_bridge.dart";
import "core/services/phone_bridge_service.dart";
import "core/services/capability_restore_service.dart";
import "core/services/user_settings_store.dart";
import "core/services/agent_location_responder.dart";
import "core/services/schedule_tool_result_sync.dart";
import "core/services/sphere_entity_controller.dart";
import "core/services/user_avatar_api.dart";
import "core/services/user_preferences_api.dart";
import "core/services/image_preview_launcher.dart";
import "core/services/video_preview_launcher.dart";
import "core/services/media_session_service.dart";
import "core/services/content_summary_launcher.dart";
import "core/services/windows_webview_bootstrap.dart";
import "core/services/window_bounds_preference.dart";
import "core/services/shared_browser_host.dart";
import "core/services/ws_chat_service.dart";
import "core/services/ws_event_router.dart";
import "core/services/inbox_api.dart";
import "core/services/control_plane_account.dart";
import "core/services/account_session_store.dart";
import "core/services/app_support_migration.dart";
import "mobile_ui/mobile_login_page.dart";
import "mobile_ui/mobile_home.dart";
import "mobile_ui/mobile_theme.dart";
import "core/utils/play_url_utils.dart";
import "features/catalog/catalog_page.dart";
import "features/help/feedback_dialog.dart";
import "features/browser/browser_page.dart";
import "features/gallery/gallery_workbench_page.dart";
import "features/gallery/gallery_wall_host.dart";
import "features/mailbox/mailbox_page.dart";
import "features/mailbox/message_hub_page.dart";
import "features/onboarding/onboarding_flow.dart";
// 分享给管家（2026-11-23 PRD §8）：原生分享窗 / 快捷方式 / 磁贴 / 通知按钮
// 五种入口在原生只落一个队列，这里接唯一的一个消费者与那张半屏速记卡。
import "features/share/quick_note_sheet.dart";
import "core/services/share_intake_service.dart";
import "mobile_ui/mobile_chat_controller.dart";
import "mobile_ui/mobile_agent_home_page.dart";
import "features/chat/agent_profile_page.dart";
import "features/chat/agent_home_page.dart";
import "features/chat/chat_page.dart";
import "features/chat/ride_map_3d_view.dart" show RideMapPrewarm;
import "features/chat/ride_car_art.dart" show RideCarArtPrewarm;
// v2 统一渲染信封（P4，2026-11-10 桌面端接入）：done 载荷抽信封块序列，
// 与手机端 mobile_chat_controller 同一入口、同一挂载规则。
import "features/chat/render_envelope_dispatcher.dart"
    show extractEnvelopeBlocks;
import "features/chat/history_media_warmer.dart";
import "features/chat/local_media_store.dart";
import "features/chat/composer_skill.dart";
import "features/chat/chat_layout.dart";
import "features/chat/content_summary_detail_modal.dart";
import "features/chat/content_summary_detail_view.dart";
import "features/chat/travel_plan_launcher.dart";
import "features/chat/travel_ask_launcher.dart";
import "features/chat/travel_plan_window.dart";
import "features/chat/travel_plan_archive.dart";
import "features/chat/travel_plan_mobile_page.dart";
import "features/chat/travel_plan_models.dart";
import "features/chat/travel_plan_panel.dart";
import "features/chat/travel_web_panel_host.dart";
import "features/chat/right_side_panel.dart";
import "core/services/split_ratio_preference.dart";
import "features/chat/sidebar_user_menu.dart";
import "core/services/agent_sphere_voice_controller.dart";
import "core/services/connected_call_launcher.dart";
import "core/services/incoming_call_launcher.dart";
import "core/services/phone_call_session.dart";
import "core/services/pure_voice_mode.dart";
import "core/presentation/phone_call_page.dart";
import "core/services/local_notification_service.dart";
import "core/services/keep_alive_service.dart";
import "core/services/phone_capture_service.dart";
import "core/services/network_watch_service.dart";
import "core/services/media_playback_service.dart";
import "core/services/mobile_push_service.dart";
import "core/services/outgoing_call_launcher.dart";
import "core/services/tts_player.dart";
import "core/services/voice_playback_queue.dart";
import "core/services/windows_titlebar_theme.dart";
import "features/devices/devices_page.dart";
import "features/settings/proactivity_tier_store.dart";
import "features/settings/settings_page.dart";
import "features/approvals/approvals_panel.dart";
import "core/services/access_auth_api.dart";
import "core/services/email_login_api.dart";
import "core/services/cloud_model_binding_store.dart";
import "core/services/ongoing_status_service.dart";
import "core/services/nb_http.dart";
import "core/services/attention_api.dart";
import "core/vision/pick_gallery_vision.dart";
import "core/vision/vision_wire_frame.dart";
import "features/schedule/schedule_page.dart";
// 闹钟/即时提醒引擎（docs/mobile-agent-reminder-alarm-design.md）：
// 触发主路 = 客户端本地精确闹钟；alarm.sync/trigger/deliver 服务端事件在此收口
import "features/alarm/alarm_engine.dart";
import "features/alarm/alarm_platform.dart";
import "features/chat/image_preview_panel.dart";
import "features/chat/video_preview_panel.dart";
import "features/auth/register_page.dart";
import "app/app_helpers.dart";
import "widgets/app_sidebar.dart";
import "widgets/app_window_titlebar.dart";

void main() async {
  _installGlobalErrorHooks();
  runZonedGuarded(() async {
    WidgetsFlutterBinding.ensureInitialized();
    // 手机端系统栏配置（2026-11-10 底部白条修复）：装配单源在
    // app/mobile_bootstrap.dart。手机 UI 一律经本生产入口调试
    // （模拟器/真机 flutter run），杜绝入口分家导致的「调试正常、
    // 真机没变」。桌面平台内部 no-op，不影响桌面端。
    configureMobileSystemUI();
    // org 迁移（com.example → top.nextbot）：必须先于一切 app-support 目录
    // 消费者（AccessCredentialStore / WindowBoundsSaver / Isar 历史库 / 账号
    // 会话……），否则新目录为空、老用户表现为「重新登录 + 聊天历史消失」。
    // 幂等 + 非 Windows no-op + 静默失败，见 AppSupportMigration。
    await AppSupportMigration.migrateIfNeeded();

    final bool bootMobile = !kIsWeb && (Platform.isAndroid || Platform.isIOS);

    // 手机端冷启动（对齐主流 StartupOutcome 模式，2026-11-21 定稿）：
    // 会话读盘回到 runApp 之前 await——这段等待期间系统原生 splash（纯
    // #000000，与启动纯黑过渡同色）一直 hold 着，用户看到的不是「空白」，
    // 而是 splash 无缝衔接到目标页。读盘完成后 main() 一次性决议 outcome，
    // 首帧直接渲染目标页：已登录→主壳+纯黑过渡，未登录→登录页（不播动画）。
    // 没有「先渲染登录页→后台再 setState 切主壳」的闪帧，也没有首帧二选一赌注。
    //   · InstallIdentity.applyBootChannel → 稳定设备 id
    //   · RemoteConfig.applyCached        → _remote* 地址覆盖
    //   · AccessCredentialStore.load      → token / userId
    //   · AccountSessionStore.load        → 登录邮箱
    // 这些都是毫秒级本地读，被 splash 完全遮蔽，代价不可见。
    // 桌面端 org 迁移后的串行顺序有历史包袱，保持原样。
    if (bootMobile) {
      // 保存并 await：_loadAccountSession 之后遇到它时 Future 已完成，立即
      // 返回，不会并发撞 load() 的 _loaded 幂等位。
      _mobileBootWarmup = _warmMobileBootServices();
      await _mobileBootWarmup;
    } else {
      // 运行通道（runtime 收回开关）：上次启动读到的 channel 必须先于任何网络
      // 请求生效——platform 形态下本机 runtime 不拉起，地址要整体切到控制面。
      await InstallIdentity.instance.applyBootChannel();
      // 远程配置下发·地基（2026-11-10）：上次启动从控制面拉到的地址覆盖
      // 先于一切网络请求生效；随后后台静默刷新，只落盘不立即应用。
      await RemoteConfig.instance.applyCached();
      _writeCrashLog("[BOOT]", "stage 1: before AccessCredentialStore.load",
          StackTrace.current);
      await AccessCredentialStore.instance.load();
    }
    // 拉取失败 fail-open，行为不变。
    unawaited(RemoteConfig.instance.refreshAndPersist());
    // 设备时区预热（零权限、零网络）：session.init 必须同步发出，而 IANA 时区
    // 读取是异步平台调用——先预热，连接建立时 snapshotSync 才能给出完整快照。
    unawaited(ClientClockService.warmUp());
    // 行程规划独立窗口模式：主应用 spawn 本 exe 并经环境变量传递信箱目录，
    // 命中即只运行行程窗口，不 bootstrap 完整应用（见 travel_plan_window.dart）。
    // 窗口进程常驻：再次打开行程时主应用只写信箱指针，不再重复 spawn。
    final String? travelWindowMailbox =
        Platform.environment[kTravelPlanWindowEnv];
    _writeCrashLog("[START]", "app booting", StackTrace.current);
    if (travelWindowMailbox != null && travelWindowMailbox.isNotEmpty) {
      await runTravelPlanWindow(travelWindowMailbox);
      return;
    }
    // 注册界面独立预览模式：只渲染注册页，不 bootstrap 主应用任何服务
    // （设计还原/真机验收用，见 features/auth/register_page.dart）。
    final String? registerPreview = Platform.environment[kRegisterPreviewEnv];
    if (registerPreview == "1") {
      await runRegisterPreviewWindow();
      return;
    }
    // 预加载云端连接版「用户自有模型」配置——后台加载，不挡首帧：
    // 未配置时 load() 会走跨卸载恢复链（Android 上是 MediaStore 全 Downloads
    // 查询，首装冷库可达秒级），原实现串在 runApp 之前，未登录启动表现为
    // 「点开 app 先静默黑屏一大段才出登录页」。挪到后台后首帧不再等它；
    // session.init 在建连握手回调里显式 await 本 load（幂等）收口，
    // 「首次 session.init 带上 BYOK 三元组」的语义不变。
    // （仅云端连接版消费；byok 本地版不读此文件。）
    unawaited(CloudModelBindingStore.instance.load());
    // 未登录时的匿名身份源：两端都用本机安装标识当 actor，不再挤在
    // 编译期 sessionId（session-mvp-001）上串记忆/世界/配额。桌面端若还按
    // 旧约定回落 session-mvp-001，就会出现「init 报 A、消息报 B」的身份
    // 不一致（2026-11-11 事故形态），所以这里两端必须同一套。
    // 安装标识 provider 只是个闭包，读的是 applyBootChannel() 后台装载的
    // cachedInstallId：首帧可能还是 null（回落 guest），后台读完即自动生效，
    // 未登录首屏没有任何业务请求，不存在「首个 init 带错身份」的问题。
    ApiConfig.installIdentityProvider =
        () => InstallIdentity.instance.cachedInstallId;
    // 手机端首帧一律按「未登录」渲染登录页，身份决议推迟到后台读盘完成后，
    // 由 _loadAccountSession 统一收口。这样后台读盘是这些 store 的唯一入口，
    // 不会和首帧路径争抢 load() 的幂等位（_loaded 在 await 前置位，两处并发
    // load 会让后到的一路拿到尚未读出的空值）。
    _writeCrashLog(
        "[BOOT]",
        "stage 2: after cred load, before webview bootstrap",
        StackTrace.current);
    // WebView2 环境进程内只初始化一次：共用浏览器 CDP 调试端口（默认开启，
    // Agent 比价/下单页面直接开在内置浏览器，登录态即本人）必须在这里传入，
    // 晚于首次环境初始化则不再生效。端口仅绑 127.0.0.1，与旅游面板共用
    // 同一 WebView2 环境（调试参数对旅游面板无影响）。
    SharedBrowserHost.instance.remoteDebugPort =
        SharedBrowserHost.defaultRemoteDebugPort;
    final int? sbDebugPort = SharedBrowserHost.instance.remoteDebugPort;
    unawaited(bootstrapWindowsWebView(
      additionalArguments:
          sbDebugPort == null ? null : "--remote-debugging-port=$sbDebugPort",
    ));
    if (Platform.isWindows || Platform.isMacOS || Platform.isLinux) {
      _writeCrashLog(
          "[BOOT]",
          "stage 3: before windowManager.ensureInitialized",
          StackTrace.current);
      await windowManager.ensureInitialized();
      _writeCrashLog("[BOOT]", "stage 4: before loadRestorableWindowBounds",
          StackTrace.current);
      // 「固定打开时的大小 + 每次打开都在桌面正中间」：首次启动（无历史）
      // 在默认 1280x800 基础上向外扩展 0.1 倍（→1408x880，屏幕放不下则
      // 钳到工作区内）；之后沿用上次关闭前的窗口大小与最大化状态，但
      // 位置一律重新放到主显示器工作区正中间，上次的位置不再还原。
      // WindowOptions 没有 position 字段，位置在 readyToShow 回调里设置。
      final WindowBounds? savedBounds = await loadRestorableWindowBounds();
      final Size initialSize = savedBounds == null
          ? await firstLaunchWindowSize()
          : Size(savedBounds.width, savedBounds.height);
      final Offset? centeredPosition =
          await desktopCenteredPosition(initialSize);
      _writeCrashLog(
          "[BOOT]", "stage 5: before waitUntilReadyToShow", StackTrace.current);
      final WindowOptions options = WindowOptions(
        size: initialSize,
        // 必须是实色，不能用 Colors.transparent（2026-10-20 白屏根修）。
        //
        // 窗口在 runApp 之前就 show() 了，此时首帧还没画出来；Windows 上
        // Flutter 不支持逐像素透明，transparent 会被 DWM 填成**白色客户区**
        // —— 引擎初始化慢时（Debug 版实测：窗口 3.25s 出现、4.66s 才有首帧，
        // 中间 1.4s 纯白）用户看到的就是「启动白屏」。改成主面板实色后，
        // 首帧前即是深色底、与加载页同色，衔接无闪烁；浅色主题下也只是一次
        // 极短的深→浅过渡，远好过白屏。
        backgroundColor: AppPalette.mainPanel,
        skipTaskbar: false,
        // 隐藏原生标题栏，由自绘的 AppWindowTitleBar 接管
        // （拖拽区 + 最小化/最大化/关闭按钮）。
        titleBarStyle: TitleBarStyle.hidden,
      );
      await windowManager.waitUntilReadyToShow(options, () async {
        if (centeredPosition != null) {
          await windowManager.setPosition(centeredPosition);
        } else {
          // 主显示器信息拿不到时的兜底居中。
          await windowManager.center();
        }
        if (savedBounds?.maximized ?? false) {
          // SW_MAXIMIZE 会顺带显示窗口，随后的 show() 是无害的幂等调用。
          // 先摆好居中的还原态矩形再最大化，取消最大化后回到正中间。
          await windowManager.maximize();
        }
        await windowManager.show();
        await windowManager.focus();
        windowManager.addListener(WindowBoundsSaver.instance);
        // 点 X 后台驻留 + 系统托盘（隐藏时经托盘恢复/退出）。
        await AppTrayService.instance.init();
      });
      _writeCrashLog(
          "[BOOT]",
          "stage 6: after waitUntilReadyToShow, before runApp",
          StackTrace.current);
    }
    // 编译期烤入错误（HTTP_BASE 漏烤）在根 State 字段初始化时才抛，根 element
    // 挂不上 → Release 下只剩无字灰屏，用户看到的只是白屏。这里提前探测一次，
    // 把同一句原因换成可读界面。
    final String? configError = detectBootConfigError();
    if (configError != null) {
      _writeCrashLog("[CONFIG]", configError, StackTrace.current);
      runApp(ConfigErrorApp(message: configError));
      return;
    }
    _writeCrashLog("[BOOT]", "stage 7: calling runApp", StackTrace.current);
    // 主流模式：首帧前一次性决议 typed outcome，runApp 首帧直接渲染目标页。
    // 已登录 → authenticated → 主壳 + 启动纯黑过渡；未登录 → unauthenticated → 登录页。
    // 两种门禁首帧一次成型，没有后台 setState 重挂造成的闪帧。
    // 决议出的身份同步写进 runtimeUserId，保证首帧业务请求带对身份。
    final String? bootIdentity = bootMobile ? _resolveBootIdentity() : null;
    if (bootIdentity != null) ApiConfig.runtimeUserId = bootIdentity;
    runApp(PrivateAiApp(
      initialAccountEmail: bootIdentity,
      initialSessionLoaded: bootMobile,
      startupOutcome: bootMobile
          ? (bootIdentity != null
              ? StartupOutcome.authenticated
              : StartupOutcome.unauthenticated)
          : null,
    ));
    // 上次会话桌宠开着 → 起稳后自动恢复；从没召唤过则保持不出现。
    unawaited(Future<void>.delayed(
      const Duration(seconds: 3),
      DeskPetSession.instance.restoreIfSummonedLastSession,
    ));
  }, (error, stack) {
    // 兜底所有未捕获的异步异常，防止 Flutter engine 断连崩溃
    _writeCrashLog("[UNCAUGHT-ZONE]", error, stack);
    debugPrint('[UNCAUGHT] $error\n$stack');
  });
}

/// 手机端冷启动读盘（runApp 之前 await，2026-11-21 定稿）。
///
/// 这段本地读发生在 system splash hold 期间，被同色 splash 完全遮蔽，
/// 不产生任何可见空白；读完 main() 立即决议 StartupOutcome 并首帧成型。
/// - 本函数是这些 store 的**唯一 load 入口**，_loadAccountSession 再遇到它
///   时 Future 已完成，立即返回，不会并发撞 load() 的 _loaded 幂等位。
/// - applyBootChannel/applyCached 的「上次取到的值本次生效」语义不变，
///   生效时机在首帧前——和桌面端一致。
Future<void>? _mobileBootWarmup;

Future<void> _warmMobileBootServices() async {
  // 逐个 await 且各自吞异常：Future.wait 遇任一 future 抛错会让 _loadAccountSession
  // 提前放行、读到未落位的身份。各 store 内部已 catch，这里再兜一层双保险。
  for (final Future<void> task in <Future<void>>[
    InstallIdentity.instance.applyBootChannel(),
    RemoteConfig.instance.applyCached(),
    AccessCredentialStore.instance.load(),
    AccountSessionStore.instance.load(),
  ]) {
    try {
      await task;
    } catch (e) {
      debugPrint("[BootWarm] ignored: $e");
    }
  }

  // agent 名字缓存（2026-12-18）：首帧前把上次落盘的名字灌进活水源，顶栏胶囊
  // 从第一帧就在位；随后 _loadAgentProfile 的网络回填同名时 set() 是 no-op，
  // 胶囊不再等黑层淡出后才“现弹出来”。毫秒级本地读，仍被 splash 完全遮蔽。
  try {
    await AgentNameStore.instance.loadCached();
  } catch (e) {
    debugPrint("[BootWarm] agent name cache ignored: $e");
  }

  // 数字人静态头像抠图预热/兜底、卡片地图 WebView 预热（2026-12-16 调整）：
  // 这里只保留毫秒级本地读盘（会话/凭据/远程配置），其它全部挪到首帧
  // 渲染之后（_bootstrap 的 post-frame 回调）再跑。此前它们挂在 runApp
  // 之前，未登录冷启动也要被系统 splash 纯黑硬挡好几秒——WebView 首次
  // 初始化、抠图模型预热都会把首帧往后顶。
}

/// 全局错误兜底：把 Dart/Flutter 侧所有致命错误写入本地日志文件。
/// Windows 下 main.cpp 已把 stderr 重定向到 NUL，崩溃信息默认无处可查；
/// 落盘后可定位「应用退出」的确切前端位置与堆栈。
void _installGlobalErrorHooks() {
  // 构建/布局/绘制阶段异常（默认只弹红色错误屏，不落盘）
  FlutterError.onError = (FlutterErrorDetails details) {
    _writeCrashLog(
      "[FlutterError]",
      details.exception,
      details.stack ?? StackTrace.current,
    );
    FlutterError.presentError(details);
  };
  // 平台调度器层的未捕获致命错误（无法被 runZonedGuarded 捕获）
  PlatformDispatcher.instance.onError = (Object error, StackTrace stack) {
    _writeCrashLog("[PlatformDispatcher]", error, stack);
    return true; // 阻止默认的致命退出路径，让应用尽量继续运行
  };
}

File? _crashLogFile;

/// 崩溃日志目标文件：%TEMP%/pai_app_crash.log
File _crashLogTarget() {
  final File? cached = _crashLogFile;
  if (cached != null) return cached;
  final String dir = Platform.environment["TEMP"] ??
      (Platform.environment["TMP"] ?? Directory.systemTemp.path);
  final File file = File("$dir${Platform.pathSeparator}pai_app_crash.log");
  _crashLogFile = file;
  return file;
}

void _writeCrashLog(String tag, Object error, [StackTrace? stack]) {
  try {
    final String line = "${DateTime.now().toIso8601String()} $tag $error\n"
        "${stack == null ? "" : "$stack\n"}"
        "----------------------------------------\n";
    _crashLogTarget()
        .writeAsStringSync(line, mode: FileMode.append, flush: true);
  } catch (_) {
    // 写日志失败不影响应用运行
  }
}

/// side 模式下 NextbotChatLayout 内嵌的 [VerticalDragDivider] 宽度。
/// 与 [NextbotChatLayout] 内部 `_dividerWidth` 保持一致。
const double _kSidePanelDividerWidth = 8.0;

// ===== 消息 ID 统一（2026-12-20，与手机端 / 服务端同口径）=====
// 每条助手消息只有一个持久化 id：首条 `assistant-<用户消息id>`，
// 后续 `assistant-<用户消息id>-b2/-b3…`（旧 -b1 别名不再生成）。

final RegExp _bubbleMessageIdPattern =
    RegExp(r"^assistant-(.+?)(?:-b(\d+))?$");

/// 是否为（规范）助手消息 id。
bool _isBubbleMessageId(String messageId) {
  if (messageId == "assistant-streaming" || messageId == "assistant-final") {
    return false;
  }
  final RegExpMatch? m = _bubbleMessageIdPattern.firstMatch(messageId);
  if (m == null) return false;
  final String trace = m.group(1) ?? "";
  return trace.isNotEmpty && !trace.startsWith("interim-");
}

/// 从助手消息 id 提取轮次 traceId；非助手 id 返回 null。
String? _bubbleTraceOf(String messageId) => _isBubbleMessageId(messageId)
    ? _bubbleMessageIdPattern.firstMatch(messageId)?.group(1)
    : null;

/// 冷启动路由决议结果（typed outcome，对齐主流 StartupOutcome 模式）。
/// main() 在首帧前一次性决议，runApp 首帧直接按 outcome 渲染目标页，
/// 杜绝「先渲染登录页 → 后台读完 setState 切主壳」的闪帧。
enum StartupOutcome {
  /// 本机有留存会话 → 首帧直接进主壳并播 启动纯黑过渡。
  authenticated,

  /// 无留存会话 → 首帧直接落登录页，不播动画。
  unauthenticated,
}

/// 首帧前决议本机会话身份：账号会话邮箱优先，其次 access token 归属。
/// 与 _PrivateAiAppState._resolveLocalIdentity 同语义；store 已在 main()
/// 中 await 读完，这里同步读取即可。
String? _resolveBootIdentity() {
  final String mail =
      ApiConfig.normalizeIdentity(AccountSessionStore.instance.email);
  if (mail.isNotEmpty) return mail;
  if (AccessCredentialStore.instance.hasCredentials) {
    final String fromToken =
        ApiConfig.normalizeIdentity(AccessCredentialStore.instance.userId);
    if (fromToken.isNotEmpty) return fromToken;
  }
  return null;
}

class PrivateAiApp extends StatefulWidget {
  const PrivateAiApp({
    super.key,
    this.initialAccountEmail,
    this.initialSessionLoaded = false,
    this.startupOutcome,
  });

  /// 首帧前预读的本机会话邮箱（null = 未登录）。
  final String? initialAccountEmail;

  /// 会话是否已在首帧前读完（桌面端沿用旧路径）。
  final bool initialSessionLoaded;

  /// 冷启动 typed outcome（手机端）：非 null 时首帧一次成型，不再异步读盘/重挂。
  /// null = 桌面端或测试入口，走 initialSessionLoaded 旧路径。
  final StartupOutcome? startupOutcome;

  @override
  State<PrivateAiApp> createState() => _PrivateAiAppState();
}

class _PrivateAiAppState extends State<PrivateAiApp>
    with WidgetsBindingObserver {
  final GlobalKey<NavigatorState> _rootNavigatorKey =
      GlobalKey<NavigatorState>();
  // 注册门禁专用：见 _buildRegisterGate 内注释（禁止与主应用共享）
  final GlobalKey<NavigatorState> _gateNavigatorKey =
      GlobalKey<NavigatorState>();
  // 手机主壳专用：登录门禁 → 主壳互斥切换同属跨 MaterialApp 换挂，
  // 共享 GlobalKey 会触发 Navigator 收养重挂（见 _buildRegisterGate 注释）
  final GlobalKey<NavigatorState> _mobileMainNavigatorKey =
      GlobalKey<NavigatorState>();

  /// 手机主壳句柄：桌面小组件各区域的落点要靠它切 tab（PRD §5.3）。
  /// 只用现成的 `goToTab`，不 push 新路由——所以重复点按不会叠出第二份同页。
  final GlobalKey<MobileHomePageState> _mobileHomeKey =
      GlobalKey<MobileHomePageState>();

  /// 小组件落点去重闸：已在目标页就不再补一次切页（切页会顺带 refresh 那一屏）。
  final WidgetNavGate _widgetNavGate = WidgetNavGate();

  /// 手机主壳的对话控制器（2026-11-23 §8）：由根状态建好后注入主壳，
  /// 为的是「分享给管家」这类外部内容有一个不依赖页面层级的落点——
  /// 分享进来时用户可能停在任何 tab、甚至 App 刚被系统拉起，找不到也
  /// 不该去找那张卡片的 State。主壳退出时会替它 dispose，故登出即置空。
  MobileChatController? _mobileChatController;

  final IsarLocalHistoryStore _store =
      IsarLocalHistoryStore(userPin: ApiConfig.localPin);
  // 进程内唯一连接：根状态与手机聊天控制器共用，事件经 WsEventRouter 分拣。
  final WsChatService _ws = WsChatService.shared;

  final WorldApiClient _worldApi = WorldApiClient(baseUrl: ApiConfig.httpBase);
  // 站内信：拉取/已读（快捷查看 UI 在用户菜单「站内信」消息框，列表 UI
  // 也在邮箱页；这里负责收到 inbox.message 的提醒与已读回执）
  final InboxApi _inboxApi = InboxApi();
  final ScheduleApiClient _scheduleApi =
      ScheduleApiClient(baseUrl: ApiConfig.httpBase);
  final CatalogApiClient _catalogApi =
      CatalogApiClient(baseUrl: ApiConfig.httpBase);
  final UserPreferencesApi _preferencesApi =
      UserPreferencesApi(baseUrl: ApiConfig.httpBase);
  final ValueNotifier<int> _scheduleReloadSignal = ValueNotifier<int>(0);

  /// 缓存日程 Future，避免每次 build 重建导致 FutureBuilder 反复重置为 waiting（卡片闪烁/震动）
  Future<List<ScheduleEvent>>? _cachedScheduleFuture;
  final TextEditingController _inputController = TextEditingController();
  final FocusNode _inputFocusNode = FocusNode();

  /// 挂在输入框上的技能（引导 chip 选中后落到输入框，等用户补参数）。
  ComposerSkill? _composerSkill;

  /// 把技能挂到输入框并聚焦，让用户接着补充参数（不直接发送）。
  void _useComposerSkill(ComposerSkill skill) {
    setState(() => _composerSkill = skill);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _inputFocusNode.requestFocus();
    });
  }

  /// `null` 尚未询问；`true` 随消息静默抓拍；`false` 仅文字模式
  // ignore: unused_field
  bool? _visionCameraConsent;

  /// 用户从相册/文件选取、待发的图（可多张，优先于摄像头帧）)
  final List<VisionWireFrame> _pendingGalleryFrames = <VisionWireFrame>[];

  /// 本会话已发送用户消息的配图字节（按 messageId），供气泡渲染缩略图，
  /// 让用户确认「图发出去了、发的是这几张」。仅内存态不持久化，
  /// 超出上限丢最旧；历史加载的消息在气泡上回退为「配图 ×N」文案。
  final Map<String, List<Uint8List>> _sentGalleryImageBytes =
      <String, List<Uint8List>>{};

  /// 发送失败（WS 未就绪 sendEvent 被拒）的用户消息 id，气泡头部显示「未发出」。
  final Set<String> _failedUserMessageIds = <String>{};

  final List<ChatMessage> _messages = <ChatMessage>[];
  final Map<String, int> _assistantMessageIndexById = <String, int>{};

  /// 上滑加载更早（2026-12-21，与手机端同一套两向同步模型）：
  /// 首屏只取最近 [historyFirstPageLimit] 条，更早的历史按键值游标逐页翻。
  HistoryOlderCursor? _historyOlderCursor;
  bool _historyHasMoreOlder = false;
  bool _historyLoadingOlder = false;
  final Map<String, String> _pendingPlayUrlByTraceId = <String, String>{};
  final List<WalletLedgerItem> _ledger = <WalletLedgerItem>[];
  double _balance = 1000;
  double _frozen = 0;
  int _tabIndex = 0;

  /// 用户给agent起的名字
  String? _agentName;
  // 出厂不预设名字：加载到真实档案前保持空态，界面显示「未命名」，
  // 不得塞自拟名字/handle/签名。
  AgentProfileData _agentProfile = const AgentProfileData(
    displayName: "",
    handle: "",
    signature: "",
    avatarUrl: null,
    moodStyle: UserPreferencesApi.moodGentle,
    statusText: "",
    avatarPreset: "dawn",
    lastProfileEvent: "",
    updatedAt: null,
  );

  /// 当前用户在「主题」菜单里选中的模式
  /// (light → warm, dark → dark, system → 跟随 MediaQuery.platformBrightness)
  ///
  /// 初始值从 [AppThemeController] 反推:
  /// warm → light, dark → dark。系统跟随模式不会被反推出来,
  /// 因为 AppThemeController 只记实际渲染的两个 variant。
  ThemeChoice _themeChoice =
      AppThemeController.instance.value == AppThemeVariant.warm
          ? ThemeChoice.light
          : ThemeChoice.dark;

  /// 当前右侧面板要展示的内容
  /// - null: 未打开
  /// - RightPanelKind.messages:   消息聚合（MessageHubPage）——入口已撤
  ///   （2026-10-14，消息统一后台扫描按价值主动推送），枚举分支保留，
  ///   无 UI 触发点。
  /// 好友面板已删除（好友功能 2026-11-23 整体下线）；槽位改为站内信。
  RightPanelKind? _rightPanel;

  /// 图片预览面板当前要展示的图片快照（来自媒体卡点击）。
  ImagePreviewSnapshot? _imagePreview;

  /// 视频播放面板当前要播放的视频快照（来自视频卡点击）。
  VideoPreviewSnapshot? _videoPreview;

  /// 内容详情面板当前要展示的摘要数据（来自详情卡点击）。
  ContentSummaryDataV2? _contentSummary;

  /// 左聊天区 / 右分栏面板 的宽度比例（0.1~0.9），持久化到本地。
  double _splitRatio = SplitRatioPreference.defaultRatio;

  /// 保存打开面板前的 splitRatio，用于关闭时恢复
  double _previousSplitRatio = SplitRatioPreference.defaultRatio;

  /// 保存打开面板前的 side 模式右面板总占位（含 8px 拖拽条），
  /// 关闭时恢复——避免工具面板打开期间被 split 模式改写后回不去。
  double _previousRightPanelWidth =
      kRightSidePanelWidth + _kSidePanelDividerWidth;

  /// split 模式下右面板的实际宽度，由 [NextbotChatLayout] 通过
  /// [NextbotChatLayout.onRightPanelWidthChanged] 同步过来，
  /// 用于给 AppBar / Sidebar 等加右边距，避免右面板覆盖顶部栏。
  ///
  /// 语义为"总右占位"：side 模式下包含 8px 拖拽条 + [kRightSidePanelWidth] 的
  /// 面板内容(220+8=228)，split 模式即 chat_layout 报告的 rightWidth。
  double _rightPanelWidth = kRightSidePanelWidth + _kSidePanelDividerWidth;

  /// 站内信未读状态（2026-12-19：事件驱动为主——WS inbox.message / inbox.read
  /// 即时更新角标；HTTP 快照只在启动、WS 重连、回前台、WS 断开期间做全量校准，
  /// 替代原 15s 纯轮询）。
  final InboxUnreadState _inboxState = InboxUnreadState();

  /// WS 断开期间的兜底轮询定时器（60s 一次）——WS 一恢复立即停。
  Timer? _inboxFallbackTimer;

  /// 本地探活定时器（60s）：存活信标写盘 + 保活自愈，纯本地不发网络请求。
  Timer? _livenessTimer;

  /// 进程存活心跳 + 启动信标（2026-11-12 手机端「断开重连」远程诊断）。
  ///
  /// 轮询 tick 每 4 次（60s）把「最后存活时刻」落盘一次；下次引擎启动读出
  /// 差值随 `ws.client_boot` 上报服务端：差值几十秒内 ≈ 上个进程崩溃/被杀，
  /// 几分钟以上 ≈ 冻结后解冻或正常冷启动。免 USB 即可远程判定断连根因分布。
  static const String _kLastAlivePrefKey = "client.lastAliveAtMs";

  /// 构建标记：随 `ws.client_boot` 上报，用来确认手机上跑的到底是不是
  /// 本次修复后的包（服务端日志直接可见，不再靠时间戳猜）。
  static const String _kClientDiagBuild = "2026-11-23-pushfix1";
  int _bootLastAliveAgeMs = -1;
  bool _bootBeaconSent = false;

  /// 上次信标用的身份（2026-11-23 修「明明是登录态却被记成游客」）。
  ///
  /// 冷启动时凭据是异步恢复的，WS 往往先以安装标识 `inst_xxx` 建连并发信标，
  /// 服务端于是把「已登录用户」记成游客（实测 00:37 平板、00:15 手机都被记错，
  /// 远程诊断据此误判「未登录」）。登录后 WS 重连时身份变成账号，此时补发一次，
  /// 让服务端能看到真实身份；同一身份不重复发。
  String _bootBeaconActor = "";

  /// 「上次存活时刻」是否已读完（2026-11-18 修复信标恒 -1）。
  ///
  /// WS 往往在 [_bootstrap] 读盘完成之前就连上了：旧实现此时把
  /// `_bootBeaconSent` 置真并发出 `lastAliveAgeMs = -1`，真值读出来后也不会
  /// 再发——服务端看到的永远是「无历史」。现在把发送挂到「读盘完成」之后，
  /// 连上得晚就等读盘，读盘早就在连上时发。
  bool _bootBeaconReady = false;

  /// 站内信（平台→用户收件箱）未读数：随消息轮询刷新 + WS 推送即时 +1，
  /// 进侧栏「站内信」红点角标。
  int _inboxUnread = 0;

  /// 关闭右侧面板
  void _closeRightPanel() {
    if (_rightPanel == null) return;
    // 浏览器面板：Agent 留痕页按约定回主页，用户自己的页面保留
    if (_rightPanel == RightPanelKind.browser) {
      unawaited(SharedBrowserHost.instance.notifyPanelClosed());
    }
    setState(() {
      _rightPanel = null;
      // 恢复打开面板前的 splitRatio
      _splitRatio = _previousSplitRatio;
      // 恢复打开面板前的 side 模式右面板总占位（含 8px 拖拽条），
      // 避免工具面板打开期间被 split 模式把宽度改写后回不去。
      _rightPanelWidth = _previousRightPanelWidth;
    });
  }

  /// 「创建日程」等面板内的创建入口收敛到对话：
  /// 关闭面板回到聊天页，并聚焦输入框让用户直接自然语言输入。
  void _focusChatInput() {
    _closeRightPanel();
    if (_tabIndex != 0) {
      setState(() => _tabIndex = 0);
    }
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _inputFocusNode.requestFocus();
    });
  }

  /// 加载持久化的分栏比例。
  void _loadSplitRatio() {
    SplitRatioPreference.load().then((double r) {
      if (mounted && (r - _splitRatio).abs() > 0.001) {
        setState(() => _splitRatio = r);
      }
    });
  }

  /// 拖动分割条时更新比例（节流写盘）。
  void _setSplitRatio(double r) {
    final double clamped = r.clamp(0.1, 0.9);
    if ((clamped - _splitRatio).abs() < 0.001) return;
    setState(() => _splitRatio = clamped);
    SplitRatioPreference.save(clamped);
  }

  /// 同步右面板实际宽度（来自 [NextbotChatLayout] 的 onRightPanelWidthChanged）。
  void _setRightPanelWidth(double width) {
    if ((width - _rightPanelWidth).abs() < 0.5) return;
    setState(() => _rightPanelWidth = width);
  }

  /// 日历面板重新加载信号
  final ValueNotifier<int> _calendarReloadSignal = ValueNotifier<int>(0);

  /// 是否已初始化完成
  bool _isInitialized = false;

  /// 账号身份决议的 in-flight future（桌面端冷启动竞态根修）。
  ///
  /// 桌面端 main() 的 bootIdentity 恒为 null（只有手机端在首帧前决议身份），
  /// 身份是在 initState 里由 [_loadAccountSession] 异步读凭据/会话文件后写入
  /// ApiConfig.runtimeUserId 的。而 [_bootstrap] 读本地历史用的
  /// ApiConfig.effectiveActorId——若它抢在身份决议前执行，会回落到设备匿名
  /// 身份（inst_…）去读别的桶，表现为「登录后历史空/串到匿名桶」。
  /// 两者共享同一个 future，_bootstrap 读历史前显式 await，消除竞态。
  late Future<void> _accountIdentityReady;

  /// 本机账号会话：null = 未注册/已退出登录 → 启动与退出后停在注册页。
  /// 重量级初始化不依赖它，读盘独立先行，注册页能赶在 init 完成前亮出。
  String? _accountEmail;
  bool _sessionLoaded = false;

  /// 用户头像相对路径（服务端 /agent/avatars/...；null = 未设置/拉取失败）。
  /// 启动登录态就绪后拉一次，设置/更换成功后本地即时更新。
  String? _userAvatarPath;

  /// 启动纯黑过渡武装位（2026-12-16）：所有冷启动（含未登录进登录/注册页）、
  /// 登录/注册成功进主壳、桌面端首次登录走完首启向导都播；它同时是对话历史/
  /// 头像/素材等预加载的遮罩时间。
  bool _playBootAnimation = false;
  bool _bootAnimDone = false; // 黑层是否已淡出收层（每次武装前重置）

  /// 本轮启动黑层等待的预加载是否已落地；与 [_isInitialized] 一起决定黑层
  /// 何时开始淡出，超时兜底见 [_kBootPreloadMaxWait]。
  bool _bootPreloadDone = false;

  /// 预加载兜底超时已触发：异常时强制放行黑层，绝不让用户长时间黑屏。
  bool _bootPreloadTimedOut = false;

  /// 黑层预加载等待上限：要等的东西多了（服务端历史回填/头像对账），放宽到 8s；
  /// 到点强制放行，绝不把用户一直挡在黑屏里。
  static const Duration _kBootPreloadMaxWait = Duration(seconds: 8);
  int _bootEpoch = 0;
  Timer? _bootPreloadCapTimer;

  /// 本轮启动黑层要等的预加载完成器（[_armBootTransition］的 waitFor 由它们组成）：
  ///   · [_bootAvatarGate]      当前账号头像拉取 [_loadUserAvatar]
  ///   · [_bootHistoryGate]     对话历史（本地恢复 + 服务端回填）
  ///   · [_bootAvatarSyncGate]  数字人头像/素材账号对账 [_syncAccountAvatar]
  ///   · [_bootMobileHistoryGate] 手机主壳控制器历史预加载（本地 + 服务端回填）
  Completer<void>? _bootAvatarGate;
  Completer<void>? _bootHistoryGate;
  Completer<void>? _bootAvatarSyncGate;
  Completer<void>? _bootMobileHistoryGate;

  // ===== 点通知进入的统一待处理请求（2026-12-17）=====
  //
  // 本地通知点开（onOpenChat 载荷）与厂商推送深链（intentId/deliveryId）都只
  // 往这里排队，等手机主壳/控制器就绪后由 [_consumePendingNotificationOpen]
  // 统一消费；冷启动时消费完成（目标消息落流 + 切到对话页 + 绘制帧落地）之前
  // 启动黑层不放行。此前两条回调都是「立即执行」的旁路：回调早于控制器创建
  // 时载荷直接丢、切页 postFrame 找不到主壳被吞，表现为点通知进来看不到内容。
  /// 本次登录是否为新注册账号（服务端无历史）：新主壳的首次服务端回填不必
  /// 纳入启动闸门等待（本来就没有内容可等，直接显示空态）。
  bool _freshAccountLogin = false;

  Map<String, dynamic>? _pendingNotificationPayload;
  String _pendingPushIntentId = "";
  String _pendingPushDeliveryId = "";
  Future<void>? _notificationOpenWork;

  bool get _hasPendingNotificationOpen =>
      _pendingNotificationPayload != null ||
      _pendingPushIntentId.isNotEmpty ||
      _pendingPushDeliveryId.isNotEmpty;

  void _completeBootGate(Completer<void>? gate) {
    if (gate != null && !gate.isCompleted) gate.complete();
  }

  /// 本轮已创建的全部预加载闸门 Future。
  List<Future<void>> _bootGateFutures() => <Future<void>>[
        if (_bootAvatarGate != null) _bootAvatarGate!.future,
        if (_bootHistoryGate != null) _bootHistoryGate!.future,
        if (_bootAvatarSyncGate != null) _bootAvatarSyncGate!.future,
        if (_bootMobileHistoryGate != null) _bootMobileHistoryGate!.future,
      ];

  /// 冷启动统一入口：置好本轮预加载闸门并武装纯黑过渡（含未登录进登录/注册页）。
  ///
  /// 首屏原则（2026-12-16 对齐主流，2026-12-17 补齐渲染与通知进入）：
  ///   · 手机端：本地历史恢复 + 点通知进入的打开请求（目标消息落流/切对话页）
  ///     + 数据写入后的真实绘制帧（统一见 [_attachMobileBootGate]）；
  ///   · 未登录冷启动：没有账号数据要等，直接放行；
  ///   · 桌面端：维持原闸门（头像/历史/素材对账）。
  /// 网络类预加载（服务端历史回填、账号头像拉取、头像素材对账）不进手机端
  /// 闸门，一律进主壳后后台跑完再静默刷新。
  void _startColdBootTransition({required bool hasAccount}) {
    final Completer<void> avatar = Completer<void>();
    final Completer<void> history = Completer<void>();
    final Completer<void> avatarSync = Completer<void>();
    final Completer<void> mobileHistory = Completer<void>();
    _bootAvatarGate = avatar;
    _bootHistoryGate = history;
    _bootAvatarSyncGate = avatarSync;
    _bootMobileHistoryGate = mobileHistory;
    if (!hasAccount) {
      avatar.complete();
      history.complete();
      avatarSync.complete();
      mobileHistory.complete();
      if (_isMobile) {
        // 手机端未登录冷启动：系统 splash（#000000）直接无缝落到登录页，
        // 不再额外叠一段 0.8s 停留 + 0.3s 淡出的纯黑过渡——那段没有任何
        // 首屏元素要等，纯粹是白等。（桌面端未登录仍保留原过渡。）
        _bootPreloadCapTimer?.cancel();
        _playBootAnimation = false;
        _bootAnimDone = true;
        _bootPreloadDone = true;
        return;
      }
    } else if (_isMobile) {
      // 手机端首屏等主壳本地历史 + 通知进入的打开请求 + 真实绘制帧；
      // 其余是网络预加载，黑层不等。
      avatar.complete();
      history.complete();
      avatarSync.complete();
    } else {
      mobileHistory.complete();
    }
    _armBootTransition(waitFor: _bootGateFutures());
  }

  /// 首启配置向导：仅当本次登录真正新建了账号（网页回连 fresh=1）时顶在
  /// 主界面之前（进度条开机动画 + 称呼/agent 名同屏 + 模型两步）。
  /// 已注册邮箱在任意机器登录都直达主界面
  /// （2026-10-16），不走本向导。
  bool _needsOnboarding = false;
  bool _onboardingDone = false;
  // 向导专用（与注册门禁同款隔离理由：禁止与主应用共享 GlobalKey）
  final GlobalKey<NavigatorState> _onboardingNavigatorKey =
      GlobalKey<NavigatorState>();

  /// 手机端主壳主题模式（亮/暗/跟随系统）。与桌面端 AppThemeVariant 体系
  /// 解耦——手机主壳（MobileHomePage）用 MobileTheme，主题档互不串扰。
  final ValueNotifier<ThemeMode> _mobileThemeMode =
      ValueNotifier<ThemeMode>(ThemeMode.system);

  /// Agent是否正在处理中（用于显示响应状态指示器)
  bool _isAgentProcessing = false;

  /// 已上报服务端的「处理中 UI」状态，避免重复 WS 事件
  bool? _reportedAgentProcessingUiActive;

  /// 服务端`chat.agent_status` 推送的口语化进度（替换固定「思考中」）
  String? _agentStatusLine;

  /// 当前正在调用的工具名（`tool.call` 置位、`tool.result`/收尾清空）。
  /// 输入框左上角据此展示「球形图标 + 正在调用:xxx」。
  String? _currentToolName;

  /// `chat.agent_status` 携带的可选进度百分比（0-90，长工具心跳推进）。
  /// null = 无进度条（仅文本状态）；非 null = 渲染进度条。
  int? _agentStatusPercent;

  /// 服务端`chat.assistant_interim` 推送的即时确认应答（仅在首条 chunk 之前展示）。
  /// 与 `_agentStatusLine` 并存但生命周期更短：real chunk 一到立即让位。
  String? _interimAckText;

  /// 「分阶段异步对话交互 v2」结构化状态机。
  /// 取代 v1 的 `_interimAckText` 自由短句 + `_agentStatusLine` 自由文本。
  /// 当前为骨架：先在内存里把事件跑通，UI 改造下一轮再做（_ChatPage 接 TurnState）。
  TurnState? _turnState;

  /// 用户消息已发出、服务端 turn_started 抵达前的"本地占位"句柄。
  /// 用于在用户点发送的同一帧立即显示「正在思考…」（不等服务端）。
  TurnState? _pendingLocalTurn;

  /// 跨轮常驻的任务步骤（2026-10-19 handoff）：TurnState 在 done 时被清空，但
  /// 「等用户操作」往往发生在一轮结束之后，所以步骤条独立持有、不随轮次销毁。
  /// 全部完成后由卡片自己隐藏；这里只在收到 plan_step 时合并。
  final List<TurnPlanStep> _planSteps = <TurnPlanStep>[];

  /// 与 Agent 同步委派进行中：屏蔽内部工具对进度条的覆盖
  bool _subAgentDelegationActive = false;

  /// 任务面回执（chat.task_update，2026-09-08 前后台分工对话改造）：
  /// taskId → 对话流内回执消息 id 的注册表；回执消息本身存在 _messages 里
  /// （contentType="task_receipt"，内存态不持久化）。状态迁移原地替换同一
  /// messageId 的消息对象，不在对话流里追加新条目。
  final Map<String, String> _taskReceiptMessageIdByTaskId = <String, String>{};

  /// 当前非终态（进行中/等待输入）的任务面任务 id，供状态带聚合展示。
  final TaskPlaneState _taskPlaneState = TaskPlaneState();

  Timer? _assistantChunkFlushTimer;
  String? _pendingAssistantChunkMessageId;

  /// 排队中的用户消息 id（FIFO，豆包式列队发送）。
  /// Agent 处理中收到的新输入不再打断当前轮，而是入队原样发给服务端
  /// （服务端 MessageBatchProcessor 同样按序排队），每条都会得到独立回复；
  /// 服务端开始处理某条时以 chat.turn_started(traceId=消息id) 通知，
  /// 客户端据此把该条从队列晋级为活动轮次（见 _handleTurnStartedV2）。
  final Set<String> _queuedUserMessageIds = <String>{};

  final StringBuffer _pendingAssistantChunkText = StringBuffer();
  final AssistantTextSanitizer _assistantTextSanitizer =
      AssistantTextSanitizer();

  // Phase 2：429 回压指数退避重试状态
  String? _pendingRetryText;
  int _pendingRetryCount = 0;

  /// 网络电话悬浮按钮状态 null=无通话, ringing=正在呼叫, connected=已接通 ended=通话结束
  // ignore: unused_field
  String? _phoneCallStatus;
  String? _phoneCallToActorId;

  /// 当前活跃通话的 callId（phone.call_hangup 等需携带；对话走 realtime 语音通路）
  String? _activeCallId;

  /// 已弹窗处理的「其与 Agent 来电」callId，避免重复弹)
  String? _peerIncomingDialogCallId;

  /// 通话中是否静音（与 ConnectedCallWindow 同步）
  // ignore: unused_field
  bool _phoneMuted = false;

  /// 通话中是否免提（与 ConnectedCallWindow 同步）
  // ignore: unused_field
  bool _phoneSpeakerOn = true;

  /// 手机端权限询问只发起一次的守卫：_completeWebAuth（登录/注册）与
  /// _loadAccountSession（冷启动恢复会话）会在相邻帧内都触发 bootstrap，
  /// 若两次都真去 request，Android 在系统框尚未销毁时会静默吞掉后一个请求
  /// （表现：首启只弹通知框，定位框要重启应用才弹）。置位于入口处同时拦并发。
  bool _mobilePermissionBootstrapDone = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    // agent 名字缓存已在 runApp 首帧前 loadCached 灌入活水源：同步镜像一份到
    // 本字段，让主壳/侧栏/通话等所有消费位首帧也是缓存名字。这样档案回填时
    // 值相同 → didUpdateWidget 不再判变清 chat tab 缓存，少一次无谓重建。
    _agentName = AgentNameStore.instance.name.value;
    // 手机桥接等无 BuildContext 的服务靠它打开应用内页面（引导拍照等）。
    AppNavigator.key = _mobileMainNavigatorKey;
    // 账号门禁读盘（毫秒级文件读）：未注册先亮注册页，重量级初始化照常并行。
    // 手机端已在 main() 首帧前预读：这里直接把状态摆好，让 启动黑层从第一帧
    // 就开播，不再有「系统启动画面 → 等读盘的静止帧 → 启动黑层」这段延迟
    // （用户 2026-11-08 定稿：前一层连图标带停留时间整体不要）。
    if (widget.startupOutcome != null) {
      // 手机端主流模式：outcome 首帧前决议完成，这里一次成型摆好门禁与动画。
      // 已登录 → 主壳 + 启动纯黑过渡；未登录 → 登录页、不播。无后台二次重挂。
      _sessionLoaded = true;
      _accountEmail = widget.startupOutcome == StartupOutcome.authenticated
          ? widget.initialAccountEmail
          : null;
      // 冷启动武装启动闸门：手机端只有已登录（进主壳）才压纯黑过渡，未登录
      // 进登录页不播（见 _startColdBootTransition 的 !hasAccount && _isMobile 分支）。
      _startColdBootTransition(hasAccount: _accountEmail != null);
      ApiConfig.runtimeUserId = _accountEmail;
      WsChatService.shared.ensureIdentityAnnounced();
    } else if (widget.initialSessionLoaded) {
      // 桌面端旧路径：会话已在 main() 首帧前读完，有账号即武装启动纯黑过渡。
      _accountEmail = widget.initialAccountEmail;
      _sessionLoaded = true;
      // 桌面端冷启动全量走纯黑过渡（含未登录进注册页）；手机端未登录不播。
      _startColdBootTransition(hasAccount: _accountEmail != null);
      ApiConfig.runtimeUserId = _accountEmail;
      // 读盘/回连晚于建连时，补发一次 session.init 改绑真实账号。
      WsChatService.shared.ensureIdentityAnnounced();
    }
    _accountIdentityReady = _loadAccountSession();
    // 本地正在播放的曲目（Windows SMTC）→ 换歌时拉歌词，供灵动岛展示
    unawaited(MediaSessionService.instance.start());
    // debug 构建的 VM service 直调通道：注册页表单有 ext.pai.debug.registerFill
    // （register_page.dart）；退出登录同理——全屏遮挡时注入点击不可靠，
    // 「确认框」UI 用截图验收，这里直调跳过确认的退出本体。
    if (kDebugMode) {
      developer.registerExtension("ext.pai.debug.logout", (
        String method,
        Map<String, String> parameters,
      ) async {
        unawaited(Future<void>.sync(() => _performLogout()));
        return developer.ServiceExtensionResponse.result(
            jsonEncode(<String, dynamic>{
          "ok": true,
        }));
      });
      // 检查更新直调：force=1 跳过会话缓存强查一次。响应带 status 与
      // elapsedMs——缓存命中路径应稳定在个位毫秒（零网络往返）。
      developer.registerExtension("ext.pai.debug.checkUpdate", (
        String method,
        Map<String, String> parameters,
      ) async {
        final Stopwatch sw = Stopwatch()..start();
        final ClientUpdateCheckResult? result =
            await checkClientUpdate(forceRefresh: parameters["force"] == "1");
        sw.stop();
        return developer.ServiceExtensionResponse.result(
            jsonEncode(<String, dynamic>{
          "status": result?.status.name,
          "localVersion": result?.localVersion,
          "elapsedMs": sw.elapsedMilliseconds,
        }));
      });
      // 分绿泡真机取证直调：走真实 _sendMessage 链路（真实 WS → 服务端分段 →
      // 真实气泡渲染），脚本侧再 PrintWindow 截图取证。
      developer.registerExtension("ext.pai.debug.sendChat", (
        String method,
        Map<String, String> parameters,
      ) async {
        final String text = parameters["text"] ?? "在吗";
        unawaited(_sendMessage(text: text));
        return developer.ServiceExtensionResponse.result(
            jsonEncode(<String, dynamic>{
          "ok": true,
          "sent": text,
        }));
      });
    }
    // 共用浏览器桥：浏览器宿主经本 ws 回传 browser.bridge.result（jobId 配对）
    SharedBrowserHost.instance.bindSend(_ws.sendEvent);
    // 桌面端独立来电悬浮窗事件绑定
    // 所有来电（无论来源）统一走同一套回调
    // accept  : 用户点了接听 → 拉起主窗 + 等待 call_connecting
    // decline : 用户点了挂断 → 停 TTS + 关窗 + 清状态
    // timeout : 振铃超时（默认 30s）
    // 版本闸（开源版剔除虚拟电话）：以下通话窗口绑定与通话会话钩子全部跳过
    if (!ApiConfig.isOssEdition) {
      IncomingCallLauncher.bindHandlers(
        onAccept: _handleNativeCallAccept,
        onDecline: _handleNativeCallDecline,
        onTimeout: _handleNativeCallTimeout,
      );
      // 手机端全屏通话页：会话动作钩子（语义与桌面原生悬浮窗回调一致）
      PhoneCallSession.instance
        ..transport = _ws.sendEvent
        ..onAccept = _handleNativeCallAccept
        ..onDecline = _handleNativeCallDecline
        ..onHangup = _handlePhonePageHangup
        ..onTimeout = _handleNativeCallTimeout;
    }
    // 加载持久化的分栏比例
    _loadSplitRatio();
    // 桌面端独立"通话中"窗口事件绑定
    // hangup       : 用户点了挂断
    // muteToggle   : 用户点了静音，参数 newMuted
    // speakerToggle: 用户点了免提，参数 newOn
    if (!ApiConfig.isOssEdition) {
      ConnectedCallLauncher.bindHandlers(
        onHangUp: _handleConnectedHangup,
        onMuteToggle: _handleMuteToggle,
        onSpeakerToggle: _handleSpeakerToggle,
      );
    }
    // 移动端推送通道：上报 push token（原生侧未接入厂商推送时静默跳过）
    unawaited(MobilePushRegistrar.registerIfNeeded());
    // 注册自愈定时器（2026-10-14）：HMS token 就绪后 60s 内自动完成上报，
    // 无需用户保持前台——就绪事件另有 PushTokenService.onNewToken 系统回调兜底；
    // 已注册时空转（一次字符串比较），成本可忽略。
    if (!kIsWeb && (Platform.isAndroid || Platform.isIOS)) {
      Timer.periodic(const Duration(seconds: 60), (_) {
        unawaited(MobilePushRegistrar.registerIfNeeded());
      });
    }
    if (!ApiConfig.isOssEdition) {
      OutgoingCallLauncher.bindHandlers(onHangUp: _handleOutgoingCallHangup);
    }
    // 右侧双栏「图片预览」面板：媒体卡点击 → 打开右栏大图
    ImagePreviewLauncher.setHandler(_openImagePreview);
    // 右侧双栏「视频播放」面板：视频卡点击 → WebView2 内联播放
    VideoPreviewLauncher.setHandler(_openVideoPreview);
    // 预览面板「在照片墙中查看」：全屏打开图库 + 3D 墙飞到该照片
    ImagePreviewLauncher.onOpenInWall = (String photoId) {
      _openGalleryPanel();
      unawaited(GalleryWallHost.instance.flyToPhoto(photoId));
    };
    // 右侧双栏「内容详情」面板：详情卡（长内容折叠卡）点击 → 右栏继续展示
    ContentSummaryLauncher.setHandler(_openContentSummaryPanel);
    // 「行程规划」：行程卡点击 / autoOpen → 桌面走独立窗口（行迹桌面页
    // 1:1），手机走原生行程页（2026-10-12 起不再用应用内浏览器）；
    // 常用工具「行程」入口 → 应用内行程归档页（_openTravelArchive）。
    // 版本闸：开源版剔除旅游家族，入口不注册
    if (!ApiConfig.isOssEdition) {
      TravelPlanLauncher.setHandler(_openTravelPlanPanel);
    }
    // 「问 Agent」：行程页/归档页 → 回到聊天并预填问题（预填不自动发送，
    // 用户可补充修改）。版本闸随旅游家族一起。
    if (!ApiConfig.isOssEdition) {
      TravelAskLauncher.setHandler((String message) {
        final BuildContext? navCtx = _rootNavigatorKey.currentContext;
        if (navCtx != null && navCtx.mounted) {
          Navigator.of(navCtx).popUntil((Route<dynamic> r) => r.isFirst);
        }
        if (!mounted) return;
        setState(() => _tabIndex = 0);
        _inputController.text = message;
        _inputFocusNode.requestFocus();
      });
    }
    // 行程面板共享 WebView 进程级预加载（2026-10-15 恢复）：WebView2 冷启动
    // （初始化 + 页面加载 + 就绪轮询）是旅游面板首开慢的最大头，提前到启动时
    // 后台跑完，打开卡片/面板零等待。曾因幽灵窗问题禁用——WebView2 内部顶层
    // 窗口滞留会透明拦截其他应用点击；现 runner 常驻 WebViewGhostGuard 看门狗
    // （windows/runner/webview_ghost_window_guardian.cpp，main.cpp Start()）
    // 会自动给任何滞留窗口打点击穿透样式，预加载恢复安全。
    TravelWebPanelHost.preload();
    // 今日安排面板数据刷新：设置（创建/删除）提醒日程后，通过信号刷新右侧面板
    _scheduleReloadSignal.addListener(_onScheduleReloadSignal);
    _configureAmbientFeeds();
    // WS 路由必须先接线、先绑定平台，再允许任何连接发起（2026-11-25
    // 「一直正在连接服务器」根修）：手机端首帧就会建 MobileChatController 并
    // `connect()`，而接线原先埋在 _bootstrap 十几个 await 之后——窗口期发出的
    // `ws_connected` 既没有监听者、平台标志也还是桌面，chat 通道整条丢失，
    // 聊天页永久停在未连接（离线补发/启动定位等副作用也一并跳过）。
    WsEventRouter.instance.bindPlatform(isMobile: _isMobile);
    WsEventRouter.instance.attach(_ws.events);
    _bootstrap();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    super.didChangeAppLifecycleState(state);
    // 在场跟踪：手机后台时主动消息走系统通知（类微信），前台走应用内弹窗
    _lifecycleState = state;
    // 统一埋点会话：回前台开新会话，切后台结算时长（fail-open，不影响在场判定）。
    if (state == AppLifecycleState.resumed) {
      Analytics.instance.resume();
    } else if (state == AppLifecycleState.paused ||
        state == AppLifecycleState.detached) {
      Analytics.instance.pause();
    }
    // 记录生命周期切换：若随后进程退出，可据此区分「用户关了窗口/系统杀进程」与「崩溃」。
    // 只写单行状态、不带堆栈——生命周期事件高频触发，带堆栈曾把日志刷到 189MB。
    _writeCrashLog("[LIFECYCLE]", "state=$state");
    // 进程存活时刻在切后台/退出瞬间补写一次：每 60s 的周期写盘可能刚好没赶上
    // 系统回收，补这一笔后下次启动的 lastAliveAgeMs 才能准确指到「被杀」时刻。
    if (state == AppLifecycleState.paused ||
        state == AppLifecycleState.detached) {
      unawaited(_writeAliveBeaconNow());
    }
    // 推送 token 注册自愈（2026-10-14）：回到前台时补一次注册——首装后 HMS
    // token 就绪可能晚于启动重试窗口，用户打开 App 的每个时机都补一次
    // （内部按 actorId 去重，已注册则空转）。
    if (state == AppLifecycleState.resumed) {
      // 回前台补连（2026-10-20）：聊天 WS 重连次数耗尽后不再自愈，服务端
      // 主动消息挂起等重连——回前台先确保在线（已连接空转）；手机桥接同款。
      _ws.ensureConnected();
      // 回前台校准站内信未读（2026-12-19）：后台期间 WS 可能被冻结漏推，
      // 回前台拉一次快照对齐角标（事件驱动为主，这次只是校准）。
      unawaited(_refreshInboxSnapshot());
      PhoneBridgeService.instance.pokeReconnect();
      // 保活自愈（2026-11-10）：前台服务若被系统回收（低版本 dataSync 限额、
      // 厂商强杀），回前台的前台时机补拉一次——start 幂等，运行中空转。
      if (!kIsWeb && (Platform.isAndroid || Platform.isIOS)) {
        unawaited(KeepAliveService.start());
      }
      // 定位自愈（2026-11-19）：用户可能刚在弹窗里选了「始终允许」，或刚去系统
      // 设置把定位改成「始终允许」——回前台重新检查并拉起后台上报（幂等）。
      unawaited(_resumeLocationTracking());
      // 推送 token 注册自愈（2026-10-14）：回到前台时补一次注册——首装后 HMS
      // token 就绪可能晚于启动重试窗口，用户打开 App 的每个时机都补一次
      // （内部按 actorId 去重，已注册则空转）。
      if (!kIsWeb &&
          (defaultTargetPlatform == TargetPlatform.android ||
              defaultTargetPlatform == TargetPlatform.iOS)) {
        unawaited(MobilePushRegistrar.registerIfNeeded());
      }
      // 透传写穿 + 强制历史对账（2026-12-09 统一「推送 → 历史」入口）：
      // 原生队列负责数据型透传，WAL 负责通知型推送/丢帧/队列已被取走的情况，
      // 两条来源都并进同一条主线程，任何推送都不会只弹通知不进对话。
      unawaited(() async {
        await _drainPushedInbox();
        final MobileChatController? chat = _mobileChatController;
        if (chat != null) await chat.syncPushedHistory();
      }());
    }
    if (state == AppLifecycleState.detached) {
      _writeCrashLog("[EXIT]", "app detached (window closed)");
      unawaited(Analytics.instance.stop());
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    unawaited(AgentSphereVoiceController.instance.dispose());
    unawaited(TtsPlayer.instance.dispose());
    IncomingCallLauncher.unbind();
    ConnectedCallLauncher.unbind();
    OutgoingCallLauncher.unbind();
    _inputFocusNode.dispose();
    _inputController.dispose();
    _scheduleReloadSignal.removeListener(_onScheduleReloadSignal);
    _scheduleReloadSignal.dispose();
    _calendarReloadSignal.dispose();
    _stopInboxAndLiveness();
    _surfaceAutoHideTimer?.cancel();
    _islandScheduleTicker?.cancel();
    _bootPreloadCapTimer?.cancel();
    _stopContinuousLocationTracking();
    super.dispose();
  }

  /// 账号级数字人头像对账，完成后把本地头像推给数字人服务。
  ///
  /// 数字人服务端头像只存内存：本地文件才是事实源。每次启动都把本地已保存
  /// 的头像同步过去（服务空载时才真正上传），避免冷启动后只剩静态图。
  /// 手机端（2026-12-05）：服务重启后如果只有手机在线，之前没人触发同步，
  /// 服务永远空载 → 手机既拿不到实时画面，也拉不到服务端抠好的 cutout，
  /// 静态层只能显示未抠原图。手机同样要补这一步。
  ///
  /// 账号级云同步（2026-12-07）：本地文件只在这台设备上活着——重装/换设备
  /// 就没了。先做账号对账（云端有就收进本地=预加载；云端还没有就把本地推
  /// 上去自愈），再把本地头像推给数字人服务。对账不受 digitalHumanEnabled
  /// 门控：那只是 GPU 推流服务的可用性开关，账号头像持久化走主 API。
  ///
  /// 本地素材严格按 User ID 隔离（2026-12-08）：对账前先等身份读盘完成、
  /// 再让 [DigitalHumanAvatarStore] 切到当前 actor 的目录，绝不拿上一个账号
  /// 的本地文件去推云端（桌面端身份读盘晚于 initState，尤其需要这个 await）。
  ///
  /// 触发点有两个（2026-12-08）：启动 [_bootstrap] 与登录成功 [_completeWebAuth]。
  /// 后者缺一不可——重装后首启是登录门禁，启动那次对账跑的是登录前的 guest
  /// 身份（[AgentAvatarSync] 直接跳过），不补这一次本次会话就一直是内置形象。
  Future<void> _syncAccountAvatar() async {
    if (kIsWeb || !(Platform.isWindows || Platform.isAndroid)) return;
    // 身份读盘是异步的（桌面端晚于 initState）：先等它就绪，否则会拿 guest
    // 身份去对账，当前账号的头像永远拉不回来。
    await _accountIdentityReady;
    await DigitalHumanAvatarStore.instance.switchActor();
    try {
      await AgentAvatarSync.pullAndAdopt();
    } catch (_) {
      // 对账失败不阻塞界面：本地头像保持现状，下次触发重试
    }
    // 对账可能刚把云端头像落进本地：给新头像补一次端上抠图。
    unawaited(DigitalHumanLocalMatte.ensure());
    if (ApiConfig.digitalHumanEnabled) {
      unawaited(DigitalHumanAvatarSync.ensure());
    }
  }

  Future<void> _bootstrap() async {
    // 重预热统一挪到首帧之后（2026-12-16）：抠图模型预热/兜底、卡片地图
    // WebView 预热都是重活（WebView 首次初始化可到秒级），首帧前跑会把系统
    // splash 纯黑拖长；等第一帧真正画出来再在后台开跑。未登录不预热抠图
    // ——登录页没有头像要显示。
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      if (!kIsWeb && (!_isMobile || _accountEmail != null)) {
        unawaited(DigitalHumanLocalMatte.preload());
        unawaited(DigitalHumanLocalMatte.ensure());
      }
      RideMapPrewarm.warm();
      // 车型矢量图录制缓存预热（叫车卡滑车时零构建开销）。
      RideCarArtPrewarm.warmDefaultThemes();
    });
    // 后台保活（2026-11-10 根修）：App 切后台成为 cached 进程后会被系统冻结
    // （进程在、Dart 引擎全线程挂起），WS 心跳停摆 → 主动消息/提醒全部静默
    // 丢失。前台服务进程不参与冻结，主 WS 后台持续在线；必须在启动（前台）
    // 时机拉起，Android 12+ 禁止后台启动前台服务。
    if (!kIsWeb && (Platform.isAndroid || Platform.isIOS)) {
      unawaited(KeepAliveService.start());
      // 分享给管家（§8）：装上原生中转队列的推送回调。此刻主壳多半还没建
      // （登录门禁在前），所以 start 只是接上通道，真正取件在 attachChat——
      // 内容在原生队列里等着，不会因此丢掉。
      unawaited(ShareIntakeService.instance.start());
      // 网络路径监听（2026-11-18）：Wi‑Fi ⇄ 蜂窝切换/飞行模式恢复后旧 TCP
      // 会静默失效，原生回调一变化就让连接层立即探活，不再等 75s 心跳。
      NetworkWatchService.instance.start();
    }
    // 移动端系统通知初始化（后台收 WS 消息时用系统通知提醒，类微信）
    // 手机端冷启动不在登录门禁页弹系统通知权限：插件/渠道照常初始化，权限
    // 申请延后到「注册/登录成功进入主壳」时（见 _promptPermissionsAfterEnteringMainShell）。
    // 回调必须先于 init 注入（2026-12-17）：init 里会读取「点通知冷启动」的
    // 启动载荷并在完成前补发；若回调后注入，启动闸门等 initReady 时看不到
    // 这次打开请求，黑层会在内容落流前放行。
    LocalNotificationService.onOutcome = (String deliveryId, String outcome) {
      AmbientFeedsController.instance.sendProactiveOutcome(deliveryId, outcome);
    };
    // 通知正文被点（不是按钮）= 回到对话界面看这条消息（2026-12-03 用户定调：
    // 主动内容一律先落在对话流里，点通知只负责把用户带回那条消息，不再弹任何
    // 底部半屏页；进程被杀时原生透传队列也会在进主壳时写回对话）。
    // 2026-12-17：统一排队，控制器未建时不丢载荷；冷启动时由启动闸门等它
    // 消费并渲染完成才放行首屏（热启动直接消费）。
    LocalNotificationService.onOpenChat = (Map<String, dynamic> data) {
      _queueNotificationOpen(payload: data);
    };
    await LocalNotificationService.init(
        requestNotificationPermission: !_isMobile);
    try {
      await _store.init();
    } catch (e) {
      debugPrint("[Bootstrap] _store.init() failed: $e");
      // 尝试继续运行，使用空存储
      try {
        await _store.init(); // 重试一次
      } catch (e2) {
        debugPrint("[Bootstrap] _store.init() retry also failed: $e2");
        // 不再抛出，让应用继续运行
      }
    }
    // 未读语音连播：桌面端注入本地 history store（手机端由 MobileChatController
    // 构造时注入）；已读状态随 PIN 加密落盘，重启后红点/连播起点不丢。
    unawaited(VoicePlaybackQueue.instance.attach(_store));

    // 启动信标（2026-11-12）：读出「上次进程存活时刻」距今的差值，随
    // ws.client_boot 上报（见 _onWsConnected）。差值小 = 崩溃/被杀重启，
    // 差值大 = 冻结解冻或正常冷启动。
    try {
      // getPreference 是异步的（Isar 平台通道）：旧实现不 await，拿到的永远是
      // Future，`is num` 恒 false → lastAliveAgeMs 每次都上报 -1，诊断信标
      // 等于没数据，无法区分「进程被杀」与「冻结后解冻」。
      final dynamic lastAlive = await _store.getPreference(_kLastAlivePrefKey);
      if (lastAlive is num && lastAlive > 0) {
        _bootLastAliveAgeMs =
            DateTime.now().millisecondsSinceEpoch - lastAlive.toInt();
      }
    } catch (_) {
      // 诊断辅助，失败按无历史处理
    } finally {
      _bootBeaconReady = true;
      _maybeSendBootBeacon();
    }

    // 一次性清理历史上「裸 taskId」格式的孤儿日程事项（详见 store 注释）。
    // 修复 WS 块后此函数是幂等的：没有孤儿时返回 0。
    try {
      final int removed = await _store.cleanOrphanScheduleEvents();
      if (removed > 0) {
        debugPrint(
            "[schedule] cleaned $removed orphan schedule event(s) on boot");
      }
    } catch (e) {
      debugPrint("[schedule] cleanOrphanScheduleEvents failed: $e");
    }

    // 手机桥接（phone.dial 等）：存储就绪后恢复开关并按需连接桥接 WS。
    // 仅 Android 真机有意义；默认开启，可在设置页关闭。开源版剔除该能力。
    if (!ApiConfig.isOssEdition &&
        !kIsWeb &&
        defaultTargetPlatform == TargetPlatform.android) {
      PhoneBridgeService.instance.bindPreferences(
        read: _store.getPreference,
        write: _store.savePreference,
      );
      unawaited(PhoneBridgeService.instance.restoreAndStart());
    }

    try {
      final int migrated = await _store.migrateAssistantTimestampFrames();
      if (migrated > 0) {
        debugPrint(
            "[chat] sanitized $migrated assistant message(s) with legacy timestamp frames");
      }
    } catch (e) {
      debugPrint("[chat] migrateAssistantTimestampFrames failed: $e");
    }

    // 身份决议护栏（桌面端冷启动竞态根修）：读历史之前必须等账号身份写入
    // ApiConfig.runtimeUserId。_loadAccountSession 由 initState 启动、与本函数
    // 并发；它未完成就取 effectiveActorId 会回落到设备匿名身份 inst_…，
    // saveSession / listMessages 会读错桶 → 「登录后历史空或串台」。
    // 手机端身份已在首帧前决议，这个 await 立即返回，零成本。
    try {
      await _accountIdentityReady;
    } catch (e) {
      debugPrint("[Bootstrap] account identity resolution failed: $e");
    }

    // 统一设置入口的云侧恢复（2026-12-07）：身份落定后拉回服务端按 key
    // 备份的端侧设置（动态页布局等），只补本地缺失的 key。Android 卸载
    // 重装清空私有存储，这一步是「重装登录同账号设置自动恢复」的入口。
    // 随后按能力连接意图自动重放运行时授权弹窗（短信/通话，72h 防打扰窗）。
    if (_isMobile) {
      unawaited(() async {
        await UserSettingsStore.instance.pullFromServer();
        await CapabilityRestoreService.instance.restoreIfNeeded();
      }());
    }

    try {
      await _store.saveSession(
        ChatSession(
          sessionId: ApiConfig.effectiveActorId,
          title: "默认会话",
          createdAt: DateTime.now(),
        ),
      );
    } catch (e) {
      debugPrint("[Bootstrap] saveSession failed: $e");
      // 继续运行
    }

    final List<ChatMessage> cachedMessages =
        (await _store.listMessages(ApiConfig.effectiveActorId))
            .map(_sanitizeLoadedChatMessage)
            .toList();

    // 修复历史遗留的重复消息：旧版本 saveMessage 按 messageId 直接 append，
    // 同一 messageId 可能在本地 store 里被存成多条（流式入列表 + done 兜底 +
    // 缓存恢复后事件重放等路径叠加），导致「同一条回复渲染两次」。
    // 这里按 messageId 去重保序：同 id 保留内容更完整的一条（文本更长优先，
    // 相同长度则保留时间更晚的一条），并收集被剔除的重复 id 供 store 清理。
    final List<ChatMessage> dedupedMessages = <ChatMessage>[];
    final Map<String, int> messageIndexById = <String, int>{};
    final Set<String> duplicateMessageIds = <String>{};
    for (final ChatMessage m in cachedMessages) {
      final int? existingIdx = messageIndexById[m.messageId];
      if (existingIdx == null) {
        messageIndexById[m.messageId] = dedupedMessages.length;
        dedupedMessages.add(m);
        continue;
      }
      final ChatMessage existing = dedupedMessages[existingIdx];
      // 带媒体卡片（mediaCards/renderBlocks）的一条优先：文本长短不代表完整性，
      // 避免用「文本更长但丢图」的版本覆盖「带图」的版本。
      final bool mHasMedia = _hasRenderableMedia(m);
      final bool existingHasMedia = _hasRenderableMedia(existing);
      if (mHasMedia != existingHasMedia) {
        if (mHasMedia) {
          dedupedMessages[existingIdx] = m;
        }
      } else if (m.text.length > existing.text.length ||
          (m.text.length == existing.text.length &&
              m.timestamp.isAfter(existing.timestamp))) {
        dedupedMessages[existingIdx] = m;
      }
      duplicateMessageIds.add(m.messageId);
    }

    // 内容级去重：修复「同一段正文被渲染成两条消息」的历史遗留。
    // 旧版本服务端把主回复正文既按段推成 interim 消息（interim-$trace-$seq），
    // 又推成 stream 主回复（assistant-$trace），前端会得到内容完全相同的相邻
    // 两条 assistant 消息。仅对相邻 assistant 消息做比较：trim 后文本一致即视为
    // 同一回复的重复渲染，保留先出现的一条（stream 主回复通常更完整），删除
    // 靠后的那条。非相邻消息不做比较，避免误删正常对话中恰好相同的回复。
    final List<ChatMessage> contentDedupedMessages = <ChatMessage>[];
    final Set<String> contentDuplicateMessageIds = <String>{};
    for (final ChatMessage m in dedupedMessages) {
      final ChatMessage? last = contentDedupedMessages.isNotEmpty
          ? contentDedupedMessages.last
          : null;
      final bool isAssistant = m.role == "assistant";
      final String mText = m.text.trim();

      // 历史遗留：旧版本把主回复首个短句作为独立"垫词"气泡(interim-$trace-$seq)
      // 推送，随后又推完整正文(assistant-$trace)。两者相邻且正文以垫词开头 →
      // 内容前缀重叠。此时保留更完整的正文，剔除垫词气泡，避免"垫词 + 全文"双份。
      final bool isInterimPrefixDup = isAssistant &&
          last != null &&
          last.role == "assistant" &&
          last.messageId.startsWith("interim-") &&
          mText.length > last.text.trim().length &&
          mText.startsWith(last.text.trim());
      if (isInterimPrefixDup) {
        contentDuplicateMessageIds.add(last.messageId);
        contentDedupedMessages.removeLast();
        contentDedupedMessages.add(m);
        continue;
      }

      final bool isContentDup = last != null &&
          last.role == "assistant" &&
          isAssistant &&
          // 真·分绿泡：同轮两个分泡恰好同文（如「好。」「好。」连发）是刻意
          // 形态，不视为历史重复渲染，跳过去重（重载后双泡必须都保留）。
          !(_bubbleTraceOf(last.messageId) != null &&
              _bubbleTraceOf(last.messageId) == _bubbleTraceOf(m.messageId)) &&
          last.text.trim() == mText;
      if (isContentDup) {
        contentDuplicateMessageIds.add(m.messageId);
        continue;
      }
      contentDedupedMessages.add(m);
    }
    // 同步清理 store 中内容重复的消息（避免刷新后再次加载出来）
    for (final String messageId in contentDuplicateMessageIds) {
      try {
        await _store.deleteMessage(messageId);
        debugPrint(
            "[chat] dedupe: cleaned content-duplicate messageId=$messageId");
      } catch (e) {
        debugPrint("[chat] content dedupe cleanup failed for $messageId: $e");
      }
    }

    // 历史 ID 统一与自愈（2026-12-20）：旧基础 id / -b1 / -bf / -hist-N 归并，
  // 并按时间线重排为规范 id（首泡=基础 id，后续=-b2…），旧行删库。
  final ({
    List<ChatMessage> kept,
    List<String> removedIds,
    List<ChatMessage> rewrites,
  }) healed = healDuplicateAssistantVariants(contentDedupedMessages);
  final List<ChatMessage> healedMessages = healed.kept;
  for (final String messageId in healed.removedIds) {
    try {
      await _store.deleteMessage(messageId);
      debugPrint("[chat] heal: removed legacy/duplicate messageId=$messageId");
    } catch (e) {
      debugPrint("[chat] heal cleanup failed for $messageId: $e");
    }
  }
  for (final ChatMessage rewritten in healed.rewrites) {
    try {
      await _store.saveMessage(rewritten);
    } catch (e) {
      debugPrint("[chat] heal rewrite save failed for ${rewritten.messageId}: $e");
    }
  }

    // 旧 `assistant-briefing-*` / `morning-briefing-*` 残留不再清理，
    // 作为历史按普通文本气泡还原（晨报链路 2026-12-02 整体下线）。

    final bool? visionConsent = await _store.getVisionCameraConsent();

    // 隐私方案（2026-11-22）：把本机图库里用户发过的图预读进内存，
    // 供桌面端重启后 resolveUserGalleryImages 命中（服务端 7 天 GC 后不再可拉）。
    // 手机端有 MobileChatController 自己的媒体链路，这里跳过——否则冷启动
    // 要把历史里每张图全读进内存，拖慢首屏。
    if (!_isMobile) {
      for (final ChatMessage m in healedMessages) {
        if (m.localMediaPaths.isEmpty) continue;
        final List<Uint8List> imgs = <Uint8List>[];
        for (final String path in m.localMediaPaths) {
          final File? f = await LocalMediaStore.instance.fileFor(path);
          if (f == null) continue;
          try {
            imgs.add(await f.readAsBytes());
          } catch (_) {}
        }
        if (imgs.isNotEmpty) {
          _sentGalleryImageBytes[m.messageId] = imgs;
          // 与发送路径同一护栏：内存里只留最近 40 条带图消息。
          while (_sentGalleryImageBytes.length >= 40) {
            _sentGalleryImageBytes.remove(_sentGalleryImageBytes.keys.first);
          }
        }
      }
    }

    setState(() {
      _messages.addAll(healedMessages);
      // 关键：从缓存恢复后必须重建 assistant 消息索引，
      // 否则后续 chat.assistant_chunk / chat.assistant_done 事件按 messageId
      // 去重时找不到记录，会把同一条 agent 消息重复入列表，造成「同一条回复渲染两次」。
      _rebuildAssistantIndex();
      _visionCameraConsent = visionConsent;
      // agent 名字占位：未设定前留空，界面统一显示「未命名」（不预设名字）
      _agentName = "";
      _isInitialized = true;
    });

    // 冷启动媒体预热（2026-11-12）：桌面端此前完全没接预热，历史照片全靠
    // 滚到才现下——第一屏的图会一张张浮出来。与手机端共用同一份采集口径，
    // 后台通道预热，不抢占屏上正在渲染的图片下载通道。
    warmChatHistoryMedia(healedMessages);
    // 语音条归档预热（2026-12-21，与手机端同口径）：语音要落本地永久归档。
    warmHistoryVoiceMedia(healedMessages);

    // 异步清理本地 store 里已剔除的重复消息（不阻塞首帧渲染）
    if (duplicateMessageIds.isNotEmpty) {
      unawaited(_cleanupDuplicateMessages(
          dedupedMessages, messageIndexById, duplicateMessageIds));
    }

    // 跨端历史回填（2026-10-16）：同一账号在别的设备聊过的轮次，登录后从
    // 服务端 turn WAL 拉回合并（与手机端同一套锚定去重），换机不再丢聊天记录。
    // 不阻塞首帧：本地缓存先上屏，服务端增量随后补插；纯黑过渡会等它落地
    // （[_bootHistoryGate]）再放行，避免进主界面时历史还没渲染出来。
    final Future<void> bootServerHistoryPull = _pullServerHistoryIntoStream();
    unawaited(bootServerHistoryPull
        .whenComplete(() => _completeBootGate(_bootHistoryGate)));

    // 桌面顶部灵动岛：原生窗口 + 控制器绑定（数据全部来自真实事件源）。
    setDynamicIslandActionHandler((String label) {
      if (label == '打开日程') {
        // 到点提醒点击胶囊提前收口的确认出口：唤起主窗口 + 打开日程双栏面板。
        unawaited(windowManager.show());
        unawaited(windowManager.focus());
        if (mounted) _openSchedulePanel();
        return;
      }
      unawaited(windowManager.show());
      unawaited(windowManager.focus());
    });
    // 登录门禁：注册/登录/首启向导阶段整岛隐藏，进主壳后才建窗上屏。
    _syncIslandGate();
    // 久坐提醒：复用既有灵动岛（无自建 UI、岛上无按钮），只产出功能文案
    // + 真实分钟数，自动收回。护眼、喝水均已删除（定时弹窗打扰价值低）；
    // 久坐节奏按用户身份从服务端档位拉取（/api/health/rhythm，认不出身份
    // 给保守默认），不再用统一的上班族参数。
    // 仅电脑端启用（用户 2026-10-23 拍板）：手机端没有「连续在座」语义，
    // 组件内部也按平台 no-op 双重防护。
    if (!_isMobile) HealthReminderFeeds.start();
    // E2E 专用（--dart-define=PAI_ISLAND_E2E=true 才生效）：三级渐进展开
    // 真机截图回归的数据注入引导，见 dynamic_island_stage_e2e.dart。
    if (const bool.fromEnvironment('PAI_ISLAND_E2E')) {
      unawaited(runIslandStageE2EBootstrap());
    }
    // E2E 专用（--dart-define=PAI_ISLAND_REMINDER_E2E=true）：提醒全屏豁免
    // 真机截图回归的数据注入引导，见 dynamic_island_reminder_e2e.dart。
    if (const bool.fromEnvironment('PAI_ISLAND_REMINDER_E2E')) {
      unawaited(runIslandReminderE2EBootstrap());
    }
    // 日程倒计时每 30s 刷新一次（「25 分钟后」随时间推进），并立即初同步。
    unawaited(_syncIslandSchedule());
    _islandScheduleTicker = Timer.periodic(
      const Duration(seconds: 30),
      (_) => unawaited(_syncIslandSchedule()),
    );

    unawaited(_loadAgentProfile());
    _onScheduleReloadSignal();
    unawaited(_flushScheduleOfflineDeletes());

    // 连上后的副作用（session.init 已下沉到连接层统一发送，见 WsChatService.shared）
    _ws.onConnected = _onWsConnected;
    ClientLocationService.bindPreferences(
      read: _store.getPreference,
      write: _store.savePreference,
    );
    // byok 捆绑形态：先确保本地 runtime 就绪再连 WS（非捆绑/开发形态此调用
    // 立即返回）。WS 自带退避重连，runtime 稍慢也无碍。
    if (!kIsWeb && Platform.isWindows) {
      final RuntimeBootResult boot = await LocalRuntimeManager.ensureRunning();
      unawaited(ClientTelemetry.reportBoot(boot));
    }
    // 账号头像对账 + 推给数字人服务（见 [_syncAccountAvatar]）。黑层等它完成
    // （[_bootAvatarSyncGate]）再放行，保证头像素材进主界面前已就位。
    unawaited(_syncAccountAvatar()
        .whenComplete(() => _completeBootGate(_bootAvatarSyncGate)));
    // 端上抠图兜底（2026-12-04 更换历史定调）：手机/桌面只要本地没有当前
    // 头像的抠图素材，就用打包进 APK 的 Selfie Segmenter 现抠一份落历史
    // ——服务开不开，静态头像都是抠好图的那张，只是不动。
    // 已在 _bootstrap 开头预加载/检查（见函数首行），这里不再重复。
    // 统一使用习惯埋点：开启会话 + 定时心跳/批量上报（幂等，fail-open）。
    unawaited(Analytics.instance.start());
    // 闹钟引擎引导：装载本地闹钟库并全量重排本地精确闹钟（杀进程/重启恢复主路）
    if (!kIsWeb && (Platform.isAndroid || Platform.isIOS)) {
      unawaited(() async {
        await AlarmPlatform.configure(httpBase: ApiConfig.httpBase);
        await AlarmEngine.instance.init(
          actorId: () => ApiConfig.effectiveActorId,
          httpBase: ApiConfig.httpBase,
        );
      }());
    }
    // 唯一连接的事件源已在 initState 接进路由器并绑定平台（必须先于任何
    // 连接发起，见 initState 处注释）——归属表（ws_event_router.dart）是
    // 唯一事实源，本文件不再逐 type 判断。
    // 模块级总线订阅（单连接 + 事件总线）：各业务模块自行声明 owned 的
    // 事件类型（见各文件 ensureBusSubscription），main 根监听器只保留
    // 强绑定本 State 的 UI 分支。晚到的订阅者由状态型事件补投兜底。
    SharedBrowserHost.ensureBusSubscription();
    MediaPlaybackService.ensureBusSubscription();
    AlarmEngine.ensureBusSubscription();
    AmbientFeedsController.ensureBusSubscription();
    PureVoiceModeController.ensureBusSubscription();
    AgentLocationResponder.ensureBusSubscription();
    ScheduleToolResultSync.ensureBusSubscription(
      store: _store,
      onViewsChanged: _notifyScheduleViewsChanged,
    );
    _ws.connect();
    // 共享连接可能已被手机聊天控制器先行拉起（两端共用同一条 WS）：那种情况
    // onConnected 不会再触发，这里回放一次"连上就该做"的补挂动作（各动作幂等：
    // 闹钟按服务端全量收敛、CDP 端点补报、推送登记按 actorId 去重）。
    if (_ws.isConnected) _onWsConnected();
    _startInboxAndLiveness();
    // 控制面账号自注册：把当前登录身份（登录邮箱优先）补进管理后台的
    // 收件人列表，否则后台「全体用户」群发站内信时不会包含本机
    // （fire-and-forget；未登录时内部跳过，登录后由 _completeWebAuth 补注册）。
    unawaited(ControlPlaneAccount.ensureRegistered());
    // 通知权限申请已挪到 _completeWebAuth 进主壳后：手机端冷启动还在登录门禁页，
    // 此时弹系统框既突兀又常被系统丢弃（原 bootstrap 处无脑申请已移除）。

    AgentSphereMoodBridge.instance.addFocusListener(() {
      if (_tabIndex != 0) {
        setState(() => _tabIndex = 0);
      }
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _inputFocusNode.requestFocus();
      });
    });

    final AgentSphereVoiceController voiceCtrl =
        AgentSphereVoiceController.instance;
    voiceCtrl.onRecognizedText = (String text) {
      final String t = text.trim();
      if (t.isEmpty) return;
      _inputController.text = t;
      unawaited(_sendMessage());
    };
    // 纯语音模式（岛=唯一视觉，voice-orb 胶囊已退役）：注入 WS 发送器，
    // mode.changed 上报服务端切投递节奏。识别文本经 voiceCtrl.onRecognizedText
    // 既有回调提交。
    PureVoiceModeController.instance.sendEvent =
        (String type, Map<String, dynamic> payload) {
      _ws.sendEvent(type, payload);
    };

    WidgetsBinding.instance.addPostFrameCallback((_) async {
      if (!mounted) return;
      // 版本检查先于定位询问：强制升级锁（minVersion 之下的旧客户端）必须
      // 先于一切启动弹窗生效，锁死时后续询问不再执行。
      await _checkClientUpdateAtStartup();
      // 运行中的更新感知不再轮询：服务端清单变化时沿 wss 推 update.available
      // （见 _handleUpdateAvailablePush），发布即达、离线上线补推。
      // byok 首启：config.env 无模型 key 时引导填写（不可跳过），保存后重启
      // runtime 使 key 生效。
      if (!kIsWeb && Platform.isWindows && LocalRuntimeManager.isBundled) {
        if (!LocalRuntimeConfig.hasApiKey) {
          final BuildContext? keyCtx = _rootNavigatorKey.currentContext;
          if (keyCtx != null && keyCtx.mounted) {
            final bool? saved = await showApiKeySetupDialog(context: keyCtx);
            if (saved == true) {
              await LocalRuntimeManager.restart();
            }
          }
        }
      }
      // 定位权限弹窗：
      // - 桌面端沿用启动询问（根 Navigator 可用）。
      // - 手机端冷启动可能仍在登录门禁页，主壳 Navigator 尚未挂载，弹窗取不到
      //   context 会静默跳过；改到 _completeWebAuth 进主壳后再弹。这里只处理
      //   已有同意记录的跟随（warms up GPS/恢复常驻），不打新用户的弹窗。
      if (_isMobile) {
        await _followExistingLocationConsent();
      } else {
        await _promptLocationConsentIfNeeded();
      }
      // 启动时静默拉一次定位并上报（无 jobId 纯上报，填充服务端位置缓存供 Agent 复用）。
      // 原由右侧面板天气 Header 触发，组件移除后改由应用启动兜底；
      // Agent 运行中仍可走 agent.location_request 按需再拉。
      unawaited(_reportStartupLocation());
      // 自启重认领：已启用则把 Run 键重写为当前 exe 路径（详见 AppAutoStart.reassert）。
      unawaited(AppAutoStart.reassert());
    });
    // 根通道：只收 rootOnly / both，手机端业务动作（聊天流、主动消息、
    // 提醒、定位）由聊天控制器的 chat 通道独占。
    WsEventRouter.instance.rootEvents
        .listen((Map<String, dynamic> event) async {
      final String type = event["type"] as String? ?? "";
      final Map<String, dynamic> payload =
          (event["payload"] as Map?)?.cast<String, dynamic>() ??
              <String, dynamic>{};
      try {
        _syncAgentSphereFromWs(type, payload);
        // 服务端 CDP 直连共用浏览器干活（比价/下单页面任务）：面板若没开直接
        // 打开，让用户看到真实页面操作，而不是只在主界面看状态卡片。
        if (type == "shared.browser.busy" &&
            payload["busy"] == true &&
            mounted) {
          _openBrowserPanel();
        }
        // 共用浏览器桥（shared.browser.* / browser.bridge.*）与媒体播放闭环
        // （agent.media.*）已迁往各自模块的总线自订阅：见 SharedBrowserHost /
        // MediaPlaybackService.ensureBusSubscription，main 不再逐条接线。
        // 服务端按需请求实时位置（agent.location_request）同理：
        // AgentLocationResponder.ensureBusSubscription（手机端归聊天控制器）。
        // 持续定位配置（服务端 LOCATION_TRACKING_MODE 缺省 continuous，随 session 绑定下发）：
        // 客户端按 intervalSec 定时上报位置（source:"continuous"），供位置历史/
        // 地理围栏/常去地点挖掘使用。隐私：显式 LOCATION_TRACKING_MODE=ondemand
        // 可不下发本事件；即使下发，用户未同意定位时定时器会自行停止。
        if (type == "agent.location_tracking_config") {
          _configureContinuousLocationTracking(payload);
        }
        // 版本更新推送（2026-10-21 替代 4h 轮询）：发布方改清单文件即推送，
        // 在线用户秒级收到；离线用户由服务端在 session.init 时补推。
        if (type == "update.available") {
          final Map<String, dynamic> mf =
              (payload["manifest"] as Map?)?.cast<String, dynamic>() ??
                  <String, dynamic>{};
          unawaited(_handleUpdateAvailablePush(mf));
        }
        // 推送 token 重注册指令（2026-11-24 闭环自愈）：服务端收到厂商回执
        // 确认本机 token 已死亡并清出注册表——立刻清本地注册状态、重新向
        // 厂商 SDK 申请 token 并上报，否则离线推送从此静默瘫痪。
        if (type == "push.re_register") {
          debugPrint("[mobile-push] 收到 push.re_register，强制刷新并重报 token");
          // 服务端已把本机旧 token 判死清出注册表：必须清原生缓存 + 强制向 HMS
          // 取新 token，否则又命中旧缓存把同一死 token 报回去（2026-12-31 根修）。
          // 短时间重复到达的指令在 handleServerReRegister 内去重，只刷新一次。
          unawaited(MobilePushRegistrar.handleServerReRegister());
        }
        if (type == "connection_error") {
          SphereEmbodimentMotionBridge.instance.setMainAgentLinked(false);
          final bool hadPendingTurn = _isAgentProcessing &&
              ChatTurnController.instance.activeTraceId != null;
          _disarmAgentReplyWatchdog();
          // 连接异常时排队消息可能已随服务端队列丢失：清空排队集合，
          // 重连后若服务端仍在处理，chat.turn_started 会走采纳规则自我修正。
          if (_queuedUserMessageIds.isNotEmpty) {
            _queuedUserMessageIds.clear();
            if (mounted) setState(() {});
          }
          if (hadPendingTurn) {
            _handleAgentReplyTimeout();
          } else {
            ChatTurnController.instance.activeTraceId = null;
            if (_isAgentProcessing || _agentStatusLine != null) {
              _clearAgentProcessingState();
            }
          }
          final String message = payload["message"]?.toString() ?? "无法连接到服务器";
          if (mounted) {
            ScaffoldMessenger.maybeOf(context)?.showSnackBar(
              SnackBar(
                content: Text(message),
                action: SnackBarAction(
                  label: "重试",
                  onPressed: _ws.retryConnect,
                ),
              ),
            );
          }
        }
        if (type == "ws_disconnected") {
          SphereEmbodimentMotionBridge.instance.setMainAgentLinked(false);
          // 断线时停掉持续定位定时器，避免离线期间的上报在重连后排队补发；
          // 重连后服务端会随 session.init 重新下发 tracking_config 再启动。
          _stopContinuousLocationTracking();
          // 事件驱动断流：WS 断开期间启动 60s 兜底轮询校准站内信角标，
          // 重连成功（ws_connected）立即停并做一次全量校准。
          _startInboxFallbackPolling();
          if (_isAgentProcessing &&
              ChatTurnController.instance.activeTraceId != null) {
            _disarmAgentReplyWatchdog();
            _handleAgentReplyTimeout();
          }
          if (_queuedUserMessageIds.isNotEmpty) {
            _queuedUserMessageIds.clear();
            if (mounted) setState(() {});
          }
          final String message = payload["message"]?.toString() ?? "与服务器的连接已断开";
          if (mounted) {
            ScaffoldMessenger.maybeOf(context)?.showSnackBar(
              SnackBar(
                content: Text(message),
                action: SnackBarAction(
                  label: "重试",
                  onPressed: _ws.retryConnect,
                ),
              ),
            );
          }
        }
        if (type == "ws_connected") {
          // 重连成功：WS 服务层刚把断线期间积压的出站事件（含标记过
          // 「未发出」的消息）补发出去，红标随之撤销，不再误导用户。
          if (_failedUserMessageIds.isNotEmpty) {
            setState(_failedUserMessageIds.clear);
          }
          // 事件通道恢复：停掉断线兜底轮询，并拉一次站内信快照，补齐断线
          // 期间错过且服务端未补投的未读变化（校准，非轮询）。
          _stopInboxFallbackPolling();
          unawaited(_refreshInboxSnapshot());
        }
        if (type == "ws_auth_expired") {
          // 本机 access token 被服务端判废（换机登录顶号 / 记录被清）。
          // 凭据已被连接层清掉，这里把会话与界面一并收起回登录门禁——
          // 否则界面还挂着主壳，用户发出的每条消息都会被服务端拒收。
          final String message =
              payload["message"]?.toString() ?? "登录状态已失效，请重新登录";
          if (_accountEmail != null) {
            unawaited(_performLogout());
          }
          if (mounted) {
            ScaffoldMessenger.maybeOf(context)?.showSnackBar(
              SnackBar(content: Text(message)),
            );
          }
        }
        if (type == "error.event") {
          // 内部协议噪声（BAD_LOCATION_REPORT / UNKNOWN_EVENT 等）不弹、也不解除「思考中」。
          final String errCode = payload["code"]?.toString() ?? "";
          if (!isUserVisibleWsError(errCode)) {
            debugPrint("[root] ignore internal error.event: $errCode");
            return;
          }
          // 与当前chat 轮次无关的错误需立即解除「思考中」；CHAT_HANDLER_ERROR 仍会→ assistant_done←
          final String? traceId = payload["traceId"]?.toString();
          final bool chatTurnError = traceId != null &&
              traceId.isNotEmpty &&
              traceId == ChatTurnController.instance.activeTraceId;
          if (_isAgentProcessing && !chatTurnError) {
            _disarmAgentReplyWatchdog();
            ChatTurnController.instance.activeTraceId = null;
            _clearAgentProcessingState();
          }
          final String message = payload["message"]?.toString() ?? "服务器处理失败";
          // 身份绑定类拒收由客户端身份自愈接管（手机端还会把提示换成用户能读懂的
          // 「正在重新同步账号身份」并等重投结果），两端都不再弹技术细节。
          final bool identityReject =
              errCode == "FORBIDDEN" || errCode == "SESSION_REQUIRED";
          if (mounted && !identityReject) {
            ScaffoldMessenger.maybeOf(context)?.showSnackBar(
              SnackBar(content: Text(message)),
            );
          }
        }
        if (type == "tool.call") {
          if (_isAgentProcessing) {
            final String toolName = payload["toolName"]?.toString() ?? "";
            // 统一埋点：工具内部名记入功能偏好（fail-open，不影响渲染分支）。
            if (toolName.isNotEmpty)
              unawaited(Analytics.instance.trackFeature(toolName));
            // 浏览器承载的工具（比价/下单/共用浏览器操作等）：主界面不再渲染
            // 「我找找这件东西」这类进行时卡片，直接打开内置浏览器面板看真实
            // 操作（2026-10-28 用户要求）。工具徽标也不置位——输入框状态条
            // 退回普通处理中文案，不再复述工具族话术。
            if (_isBrowserRenderedTool(toolName)) {
              if (mounted) _openBrowserPanel();
              return;
            }
            // 输入框左上角「当前工具」徽标：记录正在调用的工具名
            if (toolName.isNotEmpty && _currentToolName != toolName) {
              setState(() => _currentToolName = toolName);
            } else if (toolName.isNotEmpty) {
              _currentToolName = toolName;
            }
            if (_subAgentDelegationActive &&
                !isMasterInvokeSubAgentTool(toolName)) {
              return;
            }
            final String? userStatusLine =
                payload["userStatusLine"]?.toString().trim();
            final String? preamble =
                payload["assistantPreamble"]?.toString().trim();
            // 行动宣告由 chat.assistant_interim 确定性下发（服务端路由后立即发），
            // 这里 preamble 仅作 userStatusLine 的备选来源走输入框状态行。
            final String line =
                (userStatusLine != null && userStatusLine.isNotEmpty)
                    ? userStatusLine
                    : (preamble != null && preamble.isNotEmpty)
                        ? preamble
                        : "";
            if (isMasterInvokeSubAgentTool(toolName)) {
              _subAgentDelegationActive = true;
            }
            if (line.isNotEmpty) {
              _updateAgentStatusLine(line);
            } else if (_agentStatusLine != null) {
              // 新工具没带进度句：清掉上一把的遗留，让状态条退回工具族文案，
              // 否则会把上一把的「我在查 XX」挂到这把工具头上。
              setState(() {
                _agentStatusLine = null;
                _agentStatusPercent = null;
              });
            }
          }
        }
        if (type == "tool.result") {
          // 当前工具结束，让位给下一把（若链式调用，紧随的 tool.call 会重新置位）
          if (_currentToolName != null) {
            setState(() => _currentToolName = null);
          }
          final Map<String, dynamic>? result =
              (payload["result"] as Map?)?.cast<String, dynamic>();
          final String? playUrl = PlayUrlUtils.fromToolResult(result);
          if (playUrl != null) {
            final String? traceId = payload["traceId"]?.toString();
            if (traceId != null && traceId.isNotEmpty) {
              _pendingPlayUrlByTraceId[traceId] = playUrl;
              _attachPlayUrlToAssistantMessage("assistant-$traceId", playUrl);
            }
          }
          final String toolName = payload["toolName"]?.toString() ?? "";
          final bool toolOk = payload["ok"] == true;
          if (isMasterInvokeSubAgentTool(toolName) && result != null) {
            final bool delegateOk = result["ok"] != false;
            if (!toolOk || !delegateOk) {
              _subAgentDelegationActive = false;
              final String err =
                  result["error"]?.toString().trim() ?? "与 Agent 委派失败，请稍后重试";
              if (err.isNotEmpty) {
                _updateAgentStatusLine(err);
              }
            } else {
              final String? uiDoneLine =
                  result["uiDoneLine"]?.toString().trim();
              if (uiDoneLine != null && uiDoneLine.isNotEmpty) {
                _subAgentDelegationActive = false;
                _updateAgentStatusLine(uiDoneLine);
              } else if (result["background"] == true) {
                _subAgentDelegationActive = false;
                final String bgLine =
                    result["message"]?.toString().trim() ?? "助手已在后台处理，稍后会汇总结果";
                _updateAgentStatusLine(bgLine);
              }
            }
          }
          // 日程类工具结果 → 本地日程镜像同步已迁往 ScheduleToolResultSync
          // 总线自订阅（ensureBusSubscription，store/刷新信号经端口注入）。
        }
        // schedule.tasks_changed / schedule.reminder_fired 归 AmbientFeeds、
        // alarm.sync / alarm.trigger / reminder.deliver 归 AlarmEngine：
        // 均已迁往各自模块的总线自订阅（ensureBusSubscription），main 不再接线。
        // hub.message_arrived 即时上岛已撤（2026-10-14）：消息类内容统一由
        // agent 后台扫描、判定有价值后走主动提案链路推送，不再每条直展。
        if (type == "surface.show") {
          // Surface-on-Demand：服务端 surface.show 工具召唤桌面悬浮卡。
          // 语音模式下主窗口已隐藏，悬浮窗由本进程独立 HWND 承载，不受影响。
          unawaited(_handleSurfaceShow(payload));
        }
        if (type == "chat.agent_status") {
          final String line = payload["line"]?.toString().trim() ?? "";
          if (line.isEmpty) return;
          final String phase = payload["phase"]?.toString() ?? "";
          // 丢弃「已结束轮次」的迟到状态事件：避免在 chat.assistant_done 之后
          // 子 Agent 收尾或网络排队把 _isAgentProcessing 重新点亮，导致底部
          // 「思考中」气泡和真实回复同框出现。
          final String? statusTraceId = payload["traceId"]?.toString();
          final String? activeTraceId =
              ChatTurnController.instance.activeTraceId;
          if (statusTraceId == null ||
              statusTraceId.isEmpty ||
              activeTraceId == null ||
              statusTraceId != activeTraceId) {
            return;
          }
          if (phase == "delegate_start") {
            _subAgentDelegationActive = true;
          } else if (phase == "delegate_done") {
            _subAgentDelegationActive = false;
          }
          // 进度百分比（可选）：长工具心跳推进进度条
          final dynamic rawPercent = payload["percent"];
          final int? percent = rawPercent is num ? rawPercent.toInt() : null;
          _updateAgentStatusLine(line,
              ensureProcessing: true, percent: percent);
        }
        if (type == "chat.assistant_interim") {
          // 已废弃：被动聊天路径已改为通过 chat.assistant_chunk + phase="interim"
          // 推送首段文本，与主回复共用同一 messageId，不再作为独立消息入列表。
          // 此分支仅保留兼容旧服务端（主动通知路径仍可能发此事件），直接忽略。
        }
        // ===== 「分阶段异步对话交互 v2」三件套 =====
        if (type == "chat.turn_started") {
          // 阶段 0：服务端确认收到，路由开始。客户端用服务端 t0 替换本地占位，
          // 让首字延迟测量更准。
          _handleTurnStartedV2(payload);
        }
        if (type == "chat.intent_detected") {
          // 阶段 1：意图已识别。结构化 mode / plan / subAgents 落到 TurnState。
          _handleIntentDetectedV2(payload);
        }
        if (type == "chat.execution_event") {
          // 阶段 2：执行事件（工具 / 子 Agent / thought / log）。
          _handleExecutionEventV2(payload);
        }
        // ===== 任务面回执（chat.task_update，前后台分工对话改造）=====
        // 派发 → 对话流内落轻量回执；进度/终态 → 原地更新同一回执。
        // 开关关闭（服务端不发事件）时本分支天然不触发，行为同旧版。
        if (type == "chat.task_update") {
          _handleTaskPlaneUpdate(payload);
        }
        // ===== /v2 =====
        // 单条车道轮（2026-11-25 车道架构）：首块文字外发前才判出带卡/结构化
        // 产出（工具附卡/识图照片/模型自产标记）时，服务端先撤回该 trace 已
        // 流出的正文并清空气泡账本，最终内容由 chat.assistant_done 一次性
        // 结构化下发（文字随 done 单条落屏，不留空文本泡壳）。
        if (type == "chat.stream_reset") {
          final String? resetTraceId = payload["traceId"]?.toString();
          final String? activeTraceId =
              ChatTurnController.instance.activeTraceId;
          if (resetTraceId == null ||
              resetTraceId.isEmpty ||
              (activeTraceId != null && resetTraceId != activeTraceId)) {
            return;
          }
          // 已整泡落屏的分泡（揭示后 streaming=false）同属「已流正文」：先整轮
          // 撤走，再清空轮占位——否则 done 的单条正文会与它们并存成双份。
          final List<String> retracted = _retractTraceBubbles(resetTraceId);
          final List<int> resetIdx = <int>[];
          for (int i = 0; i < _messages.length; i++) {
            final ChatMessage m = _messages[i];
            if (!m.streaming || m.text.isEmpty) continue;
            if (m.messageId != "assistant-$resetTraceId" &&
                _bubbleTraceOf(m.messageId) != resetTraceId) {
              continue;
            }
            resetIdx.add(i);
          }
          if (resetIdx.isEmpty && retracted.isEmpty) return;
          setState(() {
            for (final int i in resetIdx) {
              final ChatMessage previous = _messages[i];
              _messages[i] = ChatMessage(
                messageId: previous.messageId,
                sessionId: previous.sessionId,
                role: previous.role,
                text: "",
                timestamp: previous.timestamp,
                attachmentImageCount: previous.attachmentImageCount,
                playUrl: previous.playUrl,
                attachments: previous.attachments,
                contentType: previous.contentType,
                durationMs: previous.durationMs,
                waveform: previous.waveform,
                streaming: true,
                mediaCards: previous.mediaCards,
                renderBlocks: previous.renderBlocks,
                replyBlocks: previous.replyBlocks,
                pendingMediaCards: previous.pendingMediaCards,
              );
            }
          });
          return;
        }
        // ====== 卡片原位更新（2026-11-06 Grok bot 式连续选择）======
        // card.action 的回包：只把 messageId 那条消息里的卡换成新卡，
        // 不新增消息、不动轮次状态。错误时不伪造卡片，走 SnackBar 提示。
        if (type == "card.update") {
          _applyCardUpdate(payload);
          return;
        }
        // ====== 语音流式数据帧（2026-11-05 分层定稿）======
        // chat.assistant_speech 已迁往 PureVoiceModeController 总线自订阅
        // （ensureBusSubscription）：帧只进语音通道，绝不落消息列表；
        // 迟到帧按 activeTraceId 过滤。main 不再接线。
        // 生成中过程预览（2026-12-20 协议分层）：只更新本轮临时占位泡的展示，
// 不进打字机缓冲、不写本地库；stream_reset 清空，done 用正式内容替换。
        if (type == "chat.turn_progress") {
          _resetAgentReplyWatchdog();
          final String? progressTraceId = payload["traceId"]?.toString();
          final String? activeTraceId =
              ChatTurnController.instance.activeTraceId;
          if (progressTraceId == null ||
              progressTraceId.isEmpty ||
              activeTraceId == null ||
              progressTraceId != activeTraceId) {
            return;
          }
          final String chunk = _sanitizeAssistantVisibleText(
              payload["chunk"]?.toString() ?? "");
          if (chunk.isEmpty) return;
          _clearInterimAck();
          if (!_isAgentProcessing) {
            setState(() => _isAgentProcessing = true);
            _notifyAgentProcessingUi(true);
          }
          _appendChunkToMessageList(
            "assistant-$progressTraceId",
            chunk,
            persist: false,
          );
          warmIncomingTextMedia(chunk);
        }
        if (type == "chat.assistant_chunk") {
          _resetAgentReplyWatchdog();
          // 丢弃「已结束轮次」的迟到 chunk：避免在 chat.assistant_done 之后
          // 网络重排 / 子 Agent 回调把 _isAgentProcessing 重新点亮。
          final String? chunkAssistantMessageId =
              payload["messageId"]?.toString();
          final String? chunkTraceId = payload["traceId"]?.toString();
          final String? activeTraceId =
              ChatTurnController.instance.activeTraceId;
          if (activeTraceId == null ||
              ((chunkTraceId == null || chunkTraceId.isEmpty) &&
                  (chunkAssistantMessageId == null ||
                      !chunkAssistantMessageId.endsWith(activeTraceId))) ||
              (chunkTraceId != null &&
                  chunkTraceId.isNotEmpty &&
                  chunkTraceId != activeTraceId)) {
            return;
          }
          // 统一流式渲染：分段器产出的所有块相别都是 stream（垫词旁路已拆除），
          // 同一 messageId 续写，形成「先应一句 → 停顿 → 逐段递进」的节奏。
          _clearInterimAck();
          if (!_isAgentProcessing) {
            setState(() => _isAgentProcessing = true);
            _notifyAgentProcessingUi(true);
          }
          final String messageId = chunkAssistantMessageId ??
              (activeTraceId.isNotEmpty
                  ? "assistant-$activeTraceId"
                  : "assistant-streaming");
          final String chunk = payload["chunk"]?.toString() ?? "";
          // 关键：chunk 文字直接入列表（新建或续写），让用户实时看到回复内容。
          // 同时进缓冲，供 done 时做兜底比对。
          final String visibleChunk = _enqueueAssistantChunk(messageId, chunk);
          if (visibleChunk.isEmpty) return;
          _appendChunkToMessageList(messageId, visibleChunk);
          // 流式正文里的内嵌图一到即预热（2026-12-19）：行程成稿的景点实拍
          // 是嵌在文字里的 markdown 图，提前落盘避免"文字到了图还在爬"。
          warmIncomingTextMedia(visibleChunk);
          // v2：把 chunk 同步累加进 TurnState.streamBuffer（UI 改造后用作流式正文源）
          _turnState?.appendChunk(visibleChunk);
        }
        // 边说边出图：媒体工具执行完即推送 `chat.media_ready`，把该批照片
        // 先挂到当前流式回复的 pendingMediaCards 上，前端实时展示；
        // done 到达后由 renderBlocks 的最终顺序接管，此字段随之清空。
        if (type == "chat.media_ready") {
          final String? mediaMessageId = payload["messageId"]?.toString();
          final String? mediaTraceId = payload["traceId"]?.toString();
          final String? activeTraceId =
              ChatTurnController.instance.activeTraceId;
          // 非当前轮次的迟到照片直接丢弃
          if (mediaTraceId != null &&
              mediaTraceId.isNotEmpty &&
              activeTraceId != null &&
              mediaTraceId != activeTraceId) {
            return;
          }
          final List<Map<String, dynamic>>? newCards = payload["cards"] is List
              ? (payload["cards"] as List)
                  .whereType<Map<String, dynamic>>()
                  .toList()
              : null;
          if (newCards == null || newCards.isEmpty) return;
          // 边说边出图：卡片渲染前即预热缩略图（2026-12-13，与手机端同口径）。
          warmIncomingMediaCards(newCards);
          final int? existingIdx = _messageIndexById(mediaMessageId ?? "");
          if (existingIdx == null || existingIdx >= _messages.length) return;
          setState(() {
            final ChatMessage previous = _messages[existingIdx];
            final List<Map<String, dynamic>> updatedPending =
                (previous.pendingMediaCards ?? <Map<String, dynamic>>[]) +
                    newCards;
            _messages[existingIdx] = ChatMessage(
              messageId: previous.messageId,
              sessionId: previous.sessionId,
              role: previous.role,
              text: previous.text,
              timestamp: previous.timestamp,
              attachmentImageCount: previous.attachmentImageCount,
              playUrl: previous.playUrl,
              attachments: previous.attachments,
              contentType: previous.contentType,
              durationMs: previous.durationMs,
              waveform: previous.waveform,
              streaming: previous.streaming,
              mediaCards: previous.mediaCards,
              renderBlocks: previous.renderBlocks,
              replyBlocks: previous.replyBlocks,
              pendingMediaCards: updatedPending,
            );
          });
          return;
        }
        if (type == "chat.assistant_done") {
          // 任务面结果（source=task_plane，2026-09-08）：与前台轮次完成语义分离。
          // 前后台分工下任务完成时前台可能正在流式回复——绝不能走下方前台收尾
          // （清 _pendingAgentUserMessageId/处理中状态/打字机缓冲会腰斩前台轮次）。
          // 只把结果消息独立落进对话流，并移除对应过程回执。
          if (payload["source"]?.toString() == "task_plane") {
            // 2026-09-08 任务面异步收尾：服务端派发后台任务后本轮以空正文立即结束，
            // done 带 traceId 指向当前轮——先结清前台处理状态（发送按钮恢复普通态、
            // 停 watchdog），再走任务面落位（空文本只做回执清理，不落正文气泡）。
            // 后台任务结果的 done 不带 traceId，不进此分支，前台状态不受影响。
            final String? dispatchedTraceId = payload["traceId"]?.toString();
            if (dispatchedTraceId != null &&
                dispatchedTraceId.isNotEmpty &&
                dispatchedTraceId ==
                    ChatTurnController.instance.activeTraceId) {
              _takePendingAssistantChunkText();
              ChatTurnController.instance.activeTraceId = null;
              _disarmAgentReplyWatchdog();
              _flushAssistantChunks();
              _clearAgentProcessingState(done: true);
            }
            await _handleTaskPlaneResultDone(payload);
            return;
          }
          final String? doneTraceId = payload["traceId"]?.toString();
          final String? activeTraceId =
              ChatTurnController.instance.activeTraceId;
          if (doneTraceId != null &&
              doneTraceId.isNotEmpty &&
              activeTraceId != null &&
              doneTraceId != activeTraceId) {
            // 非活动轮次的 done：若属于排队消息（并发槽位超时 BUSY 兜底等
            // 未走 turn_started 的终态），结清排队徽标后丢弃
            if (_queuedUserMessageIds.remove(doneTraceId)) {
              if (mounted) setState(() {});
            }
            return;
          }
          if (doneTraceId != null &&
              doneTraceId.isNotEmpty &&
              activeTraceId == null) {
            // 无活动轮次时收到排队消息的 done（服务端未发 turn_started 的
            // 兜底终态）：结清排队徽标，正文照常落列
            if (_queuedUserMessageIds.remove(doneTraceId)) {
              if (mounted) setState(() {});
            }
          }
          final String bufferedText = _takePendingAssistantChunkText();
          // 关键：先在 traceId 上打「本轮已结束」标记，再做后续副作用。
          // 否则清状态与清 traceId 之间存在竞态：迟到的 chunk/agent_status
          // 会看到 _pendingAgentUserMessageId 还有值，重新点亮思考气泡。
          ChatTurnController.instance.activeTraceId = null;
          _disarmAgentReplyWatchdog();
          _flushAssistantChunks();
          // v2：done=true 让 _clearAgentProcessingState 内部调 markDone（而非 markCanceled）
          _clearAgentProcessingState(done: true);

          // Phase 2：检测 429 回压（"服务繁忙"），自动指数退避重试
          final String finalTextRaw = payload["finalText"]?.toString() ?? "";
          if (finalTextRaw.contains("服务繁忙") &&
              _pendingRetryText != null &&
              _pendingRetryCount < 3) {
            _pendingRetryCount++;
            final int delaySec = 1 << (_pendingRetryCount - 1); // 1s, 2s, 4s
            debugPrint(
                "[429-retry] 检测到回压，${delaySec}s 后重试 (第 $_pendingRetryCount 次)");
            // 不显示"服务繁忙"消息，保持思考状态
            _isAgentProcessing = true;
            _notifyAgentProcessingUi(true);
            Future.delayed(Duration(seconds: delaySec), () {
              if (mounted && _pendingRetryText != null) {
                final String retryText = _pendingRetryText!;
                _pendingRetryText = null;
                _sendMessage(text: retryText, isRetry: true);
              }
            });
            return;
          }
          // 正常完成或重试次数用尽，清空重试状态
          _pendingRetryText = null;
          _pendingRetryCount = 0;
          final String messageId = payload["messageId"]?.toString() ??
              ((doneTraceId != null && doneTraceId.isNotEmpty)
                  ? "assistant-$doneTraceId"
                  : "assistant-final");
          final String finalText = _sanitizeAssistantVisibleText(
              payload["finalText"]?.toString() ?? "");
          // 协议分层（2026-12-20）：本轮流式内容若是 chat.turn_progress 预览，
          // done 才是唯一正式正文，预览文字（bufferedText/占位泡）不得兜底成消息。
          final bool progressPreview = payload["progressPreview"] == true;
          // 整段缓冲再净化一次：逐 chunk 正则抓不住跨 chunk 切开的协议标记。
          final String sanitizedBuffered =
              _sanitizeAssistantVisibleText(bufferedText);
          // 服务端没有正文就是没有正文：不编一句「抱歉，暂时无法生成」塞进气泡。
          // 卡片轮（summaryCard / mediaCards / blocks）正文本就为空，由结构产出承载。
          final String resolvedText = progressPreview
              ? finalText
              : (finalText.trim().isNotEmpty ? finalText : sanitizedBuffered);
          // 收口正文的内嵌图（行程成稿的景点实拍）即预热（2026-12-19，
          // 与手机端同口径）：正文一到就把图交给磁盘缓存后台通道，滚动到
          // 那一段时直接命中；chunk 阶段已入队的 URL 内部去重跳过。
          warmIncomingTextMedia(resolvedText);
          // 后台触达（2026-11-10）：用户发完消息切走，回复到达时应用内气泡
          // 不可见——系统通知弹横幅（类微信会话新消息）。正文为空的卡片轮
          // 不通知（无内容可弹）；回到前台即恢复应用内呈现，无重复打扰。
          if (_isMobile && _appBackgrounded && resolvedText.trim().isNotEmpty) {
            final String trimmed = resolvedText.trim();
            unawaited(LocalNotificationService.show(
              title: (_agentName?.trim().isNotEmpty ?? false)
                  ? _agentName!.trim()
                  : "Agent",
              body: trimmed.length > 120
                  ? "${trimmed.substring(0, 120)}…"
                  : trimmed,
            ));
          }
          final String traceKey = (doneTraceId?.isNotEmpty == true)
              ? doneTraceId!
              : (messageId.startsWith("assistant-")
                  ? messageId.substring("assistant-".length)
                  : "");
          // 垫词旁路已拆除：不再有独立 interim 气泡，done 文本直接就作为正文兜底。
          final String? playUrl = (traceKey.isNotEmpty
                  ? _pendingPlayUrlByTraceId.remove(traceKey)
                  : null) ??
              _playUrlForAssistantMessageId(messageId) ??
              PlayUrlUtils.fromAssistantText(resolvedText);
          // 从 WS 载荷解析结构化媒体卡片与交错渲染块（两分支共用，提取一次）
          final List<Map<String, dynamic>>? mediaCardsFromPayload =
              payload["mediaCards"] is List
                  ? (payload["mediaCards"] as List)
                      .whereType<Map<String, dynamic>>()
                      .toList()
                  : null;
          // 结构化摘要卡（CONTENT_SUMMARY 通道迁移）：随 done 下发的折叠卡载荷，
          // 文本通道已不携带 JSON；历史消息回退正文标记解析。
          final Map<String, dynamic>? summaryCardFromPayload =
              payload["summaryCard"] is Map<String, dynamic>
                  ? payload["summaryCard"] as Map<String, dynamic>
                  : null;
          final List<Map<String, dynamic>>? renderBlocksFromPayload =
              payload["renderBlocks"] is List
                  ? (payload["renderBlocks"] as List)
                      .whereType<Map<String, dynamic>>()
                      .toList()
                  : null;
          // 回复信封块（A 阶段）：服务端把卡片标记确定性拆成的 text/card 序列。
          // 仅实时渲染用（不持久化，历史消息走正文标记解析，两者渲染等价）。
          final List<Map<String, dynamic>>? replyBlocksFromPayload =
              payload["blocks"] is List
                  ? (payload["blocks"] as List)
                      .whereType<Map<String, dynamic>>()
                      .toList()
                  : null;
          // v2 统一信封块（P4，2026-11-10 桌面端接入，对齐手机端）：唯一权威
          // 序列，渲染层信封优先直读；非 v2 帧为 null，回退旧字段链（零回归）。
          final List<Map<String, dynamic>>? envelopeBlocksFromPayload =
              extractEnvelopeBlocks(payload);
          // 「接下来你可以」接续建议（NEXT_UP 协议）：模型生成的下一步任务句，
          // 服务端已从正文剥离标记块。时机性内容不持久化，仅实时渲染。
          final List<String>? followUpsFromPayload =
              payload["followups"] is List
                  ? (payload["followups"] as List)
                      .map((e) => e.toString().trim())
                      .where((e) => e.isNotEmpty)
                      .toList()
                  : null;
          // 真·分绿泡对账数组（2026-09-28）：服务端各气泡的 id+定稿文本。
          // 带该字段的轮次按泡收口（不走单泡 finalText 替换逻辑）。
          final List<Map<String, dynamic>>? bubblesFromPayload =
              payload["bubbles"] is List
                  ? (payload["bubbles"] as List)
                      .whereType<Map<String, dynamic>>()
                      .toList()
                  : null;
          // 结构化产出本身就是一轮的有效回复：正文可以为空，不必也不该补文案。
          final bool hasStructuredReply = mediaCardsFromPayload != null ||
              summaryCardFromPayload != null ||
              renderBlocksFromPayload != null ||
              replyBlocksFromPayload != null ||
              envelopeBlocksFromPayload != null ||
              followUpsFromPayload != null;

          // 真·分绿泡收口（2026-11-25 车道架构）：流式块即最终呈现，done 只按
          // 服务端账本快照定稿——逐泡以服务端定稿文本为准（含漏收 chunk 的补建），
          // 卡片/建议/playUrl/信封块挂末泡（服务端收口链的附着目标）。
          if (bubblesFromPayload != null && bubblesFromPayload.isNotEmpty) {
            await _reconcileBubblesOnDone(
              bubbles: bubblesFromPayload,
              mediaCards: mediaCardsFromPayload,
              renderBlocks: renderBlocksFromPayload,
              replyBlocks: replyBlocksFromPayload,
              envelopeBlocks: envelopeBlocksFromPayload,
              followUps: followUpsFromPayload,
              playUrl: playUrl,
              summaryCard: summaryCardFromPayload,
              progressPreview: progressPreview,
            );
          } else {
            // 撤回轮（chat.stream_reset，2026-11-25 车道架构）：服务端已撤回流式
            // 块并清空气泡账本，done 不带 bubbles → 走本单条路径。
            // 一轮一条呈现通道（2026-11-26 根因修复）：本帧 messageId 就是本轮基础
            // id（撤回后 `outboundDoneMessageId` 回退 baseMessageId）且带整段正文时，
            // 已落屏的分泡与它是同一份内容 → 整轮撤泡后单条落位；finalText 为空（纯
            // 卡轮/异常收口）只撤空壳，保留已呈现的分泡。messageId 属于别的消息（后台
            // 任务/子代理独立回复）不动本 trace 的泡——那是另一条消息。
            String singleLaneId = messageId;
            if (doneTraceId != null && doneTraceId.isNotEmpty) {
              final bool speaksForTurn =
                  messageId == "assistant-$doneTraceId" ||
                      _bubbleTraceOf(messageId) == doneTraceId;
              if (speaksForTurn && resolvedText.trim().isNotEmpty) {
                _retractTraceBubbles(doneTraceId);
                // done 的 id 指向已撤走的末泡时按本轮基础 id 落位，别把撤掉的
                // 泡 id 再挂一条回屏。
                singleLaneId = "assistant-$doneTraceId";
              } else {
                final List<String> shellIds = <String>[];
                setState(() {
                  _messages.removeWhere((m) {
                    final bool hit = m.streaming &&
                        m.text.trim().isEmpty &&
                        _isBubbleMessageId(m.messageId) &&
                        _bubbleTraceOf(m.messageId) == doneTraceId;
                    if (hit) {
                      _assistantMessageIndexById.remove(m.messageId);
                      shellIds.add(m.messageId);
                    }
                    return hit;
                  });
                });
                for (final String id in shellIds) {
                  try {
                    await _store.deleteMessage(id);
                  } catch (e) {
                    debugPrint(
                        "[chat] retracted bubble shell delete failed: $e");
                  }
                }
              }
            }
            final int? idx = _messageIndexById(singleLaneId);
            if (idx != null) {
              final ChatMessage previous = _messages[idx];
              // 整轮既无正文也无结构产出 → 撤掉流式阶段留下的空泡。
              // 失败由 error.event 表达；这里既不落空白气泡，也不填假文案。
              final bool nothingToShow = resolvedText.trim().isEmpty &&
                  (progressPreview || previous.text.trim().isEmpty) &&
                  !hasStructuredReply;
              if (nothingToShow) {
                setState(() {
                  _messages.removeAt(idx);
                  _rebuildAssistantIndex();
                });
                try {
                  await _store.deleteMessage(previous.messageId);
                } catch (e) {
                  debugPrint("[chat] empty bubble deleteMessage failed: $e");
                }
              } else {
                // 默认保留流式阶段已经显示出来的正文，避免 done 到来时整段闪烁替换；
                // 但如果 finalText 明显更“最终态”（例如带结构化卡片标记，或当前文本是原始 JSON），
                // 则应覆盖中间态文本，否则会把工具原始返回错误地留在聊天气泡里。
                setState(() {
                  final String currentText = previous.text;
                  // 摘要卡轮：卡内已是全文，done 的 finalText 为空——此时流式阶段
                  // 显示过的长文若留在气泡里，就成了卡内卡外同一段话读两遍。
                  final bool cardReplacesStream =
                      summaryCardFromPayload != null &&
                          resolvedText.trim().isEmpty;
                  final String nextText = (progressPreview ||
                          cardReplacesStream ||
                          _shouldReplaceAssistantTextOnDone(
                              currentText, resolvedText))
                      ? resolvedText
                      : currentText;
                  final String? existingPlayUrl = previous.playUrl;
                  final List<Map<String, dynamic>>? existingMediaCards =
                      previous.mediaCards;
                  // 优先使用 WS 下发的 mediaCards，若没有则保留已有（流式阶段已注入的）
                  final List<Map<String, dynamic>>? resolvedMediaCards =
                      mediaCardsFromPayload ?? existingMediaCards;
                  _messages[idx] = ChatMessage(
                    messageId: previous.messageId,
                    sessionId: previous.sessionId,
                    role: previous.role,
                    text: nextText,
                    timestamp: previous.timestamp,
                    attachmentImageCount: previous.attachmentImageCount,
                    playUrl: playUrl ?? existingPlayUrl,
                    attachments: previous.attachments,
                    contentType: previous.contentType,
                    durationMs: previous.durationMs,
                    waveform: previous.waveform,
                    mediaCards: resolvedMediaCards,
                    summaryCard: summaryCardFromPayload ?? previous.summaryCard,
                    renderBlocks: renderBlocksFromPayload,
                    replyBlocks: replyBlocksFromPayload,
                    envelopeBlocks:
                        envelopeBlocksFromPayload ?? previous.envelopeBlocks,
                    followUpPrompts: followUpsFromPayload,
                  );
                });
                await _store.saveMessage(_messages[idx]);
              }
            } else if (resolvedText.trim().isEmpty && !hasStructuredReply) {
              // 只收到 done、正文与结构产出都为空：不落气泡（服务端经 error.event 告知）
              debugPrint(
                  "[chat] done with no text and no cards: nothing to render");
            } else {
              // 极端边界：完全没收到任何 chunk（只收到 done），按 done 载荷落消息
              final ChatMessage finalMessage = ChatMessage(
                messageId: singleLaneId,
                sessionId: ApiConfig.effectiveActorId,
                role: "assistant",
                text: resolvedText,
                timestamp: DateTime.now(),
                playUrl: playUrl,
                mediaCards: mediaCardsFromPayload,
                summaryCard: summaryCardFromPayload,
                renderBlocks: renderBlocksFromPayload,
                replyBlocks: replyBlocksFromPayload,
                envelopeBlocks: envelopeBlocksFromPayload,
                followUpPrompts: followUpsFromPayload,
              );
              setState(() {
                _messages.add(finalMessage);
                _assistantMessageIndexById[singleLaneId] = _messages.length - 1;
              });
              await _store.saveMessage(finalMessage);
            }
          } // 真·分绿泡：单泡兜底 else 分支收口
          // 行程卡预热/自动展开（2026-09-25）：本轮产出 travel_itinerary 卡即把
          // 载荷预注入规划窗口（常驻进程换载或隐藏拉起），用户点「打开行程规划」
          // 时窗口与地图已就绪零等待；带 autoOpen 的卡照旧直接弹出独立界面。
          // 版本闸：开源版剔除旅游家族
          if (!ApiConfig.isOssEdition) {
            final AgentResultParseResult doneParsed =
                AgentResultParser.parse(resolvedText);
            final AgentResultData? doneCard = doneParsed.data;
            if (doneCard != null && doneCard.cardType == "travel_itinerary") {
              if (doneCard.autoOpen) {
                _openTravelPlanPanel(doneCard);
              } else {
                unawaited(TravelPlanWindowLauncher.warm(doneCard));
              }
            }
          }
          unawaited(_loadAgentProfile());
          // 纯语音模式（岛=唯一视觉）：回复已落聊天流 → 简洁弹窗 + TTS 播报
          // + 追问窗口。弹窗/播报失败静默降级，岛条目始终反映当前阶段。
          if (PureVoiceModeController.instance.isActive.value) {
            unawaited(
                PureVoiceModeController.instance.notifyReply(resolvedText));
          }
        }
        // ====== 站内信 / Agent 间消息：均归 AmbientFeedsController 总线自订阅 ======
        // ====== Agent 语音消息（voice.send_message 工具触发）======
        // 服务端推送 `agent.voice.message` 事件，客户端落为一条 assistant
        // 语音消息（contentType=audio + attachments=[audio]），渲染为微信式
        // 可重播语音气泡。mediaUrl 为 null（TTS 失败降级）时退化为纯文本。
        if (type == "agent.voice.message") {
          final String messageId = payload["messageId"]?.toString() ??
              "voice-${DateTime.now().microsecondsSinceEpoch}";
          final String text = payload["text"]?.toString() ?? "";
          final String transcript = payload["transcript"]?.toString() ?? text;
          final String? mediaUrl = payload["mediaUrl"]?.toString();
          final int durationMs = (payload["durationMs"] as num?)?.toInt() ?? 0;
          final String? skippedReason = payload["skippedReason"]?.toString();
          // 去重：同 messageId 已存在则不重复入列表
          final bool exists = _messages.any((m) => m.messageId == messageId);
          if (!exists) {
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
            final ChatMessage voiceMsg = ChatMessage(
              messageId: messageId,
              sessionId: ApiConfig.effectiveActorId,
              role: "assistant",
              // 有 mediaUrl 时正文留空（避免文字气泡重复展示 transcript）；
              // 无 mediaUrl 时正文回退为 transcript 或失败原因，让用户能看见文字内容
              text: (mediaUrl == null || mediaUrl.isEmpty)
                  ? (transcript.isNotEmpty
                      ? transcript
                      : (skippedReason?.isNotEmpty == true
                          ? "语音消息生成失败：$skippedReason"
                          : "语音消息生成失败"))
                  : "",
              timestamp: DateTime.now(),
              contentType: "audio",
              durationMs: durationMs > 0 ? durationMs : null,
              attachments: attachments,
            );
            setState(() {
              _messages.add(voiceMsg);
              _assistantMessageIndexById[messageId] = _messages.length - 1;
            });
            unawaited(_store.saveMessage(voiceMsg).catchError((Object e) {
              debugPrint("[chat] voice message saveMessage failed: $e");
            }));
          }
        }
        // ====== 振铃前摇阶段（ringing_start） ======
        // Agent 呼叫用户时，先推振铃事件，客户端进入"来电中"动画+倒计时
        if (type == "agent.proactive_message") {
          final String title = payload["title"]?.toString() ?? "Agent 主动联系";
          final String text = payload["text"]?.toString() ?? "";
          // 决策卡已删除（2026-11-04 定调）：所有主动消息一律落对话流文本
          // 气泡（真实消息持久化）。2026-11-10 根修（用户定调）：分级触达
          // 把控全部删除——后台一律系统通知，不再按 normal/high/critical
          // 分路（normal 被静默就是「消息发不出来」的客户端侧根源）。
          final String deliveryId = payload["deliveryId"]?.toString() ?? "";
          // 本分支只在桌面端执行（手机端由路由器投给 MobileChatController，
          // 见 ws_event_router.dart 归属表），系统通知出口在两端各只有一个。
          if (mounted) {
            // 应用内展示即 impression：上报 viewed（服务端记为"已展示"，不算忽略，
            // 也不进接受率分母——决策卡删除后应用内无独立确认动作）
            if (deliveryId.isNotEmpty) {
              AmbientFeedsController.instance
                  .sendProactiveOutcome(deliveryId, "viewed");
            }
            // §4.3 步骤 3（与手机端 MobileChatController 同构）：通知栏里回的
            // 一句话作为**一条**用户气泡落进对话流。写入端只有服务端那一条
            // ingest 链路，这里只渲染应答事件带回的 userText；气泡 id 复用服务
            // 端落库 id（notification-reply-<root>-<被应答轮次>），重复事件按
            // id 归并——绝不为它另发 chat.user_message（那条转写路必然多出一泡）。
            final Object? replyRaw = payload["reply"];
            final String replyUserText =
                (payload["userText"]?.toString() ?? "").trim();
            if (replyRaw is Map && replyUserText.isNotEmpty) {
              final String root = replyRaw["rootIntentId"]?.toString() ?? "";
              final int? answeredRound =
                  int.tryParse(replyRaw["round"]?.toString() ?? "");
              if (root.isNotEmpty &&
                  answeredRound != null &&
                  answeredRound > 1) {
                final String userMsgId =
                    "notification-reply-$root-${answeredRound - 1}";
                if (!_messages
                    .any((ChatMessage m) => m.messageId == userMsgId)) {
                  final ChatMessage userMsg = ChatMessage(
                    messageId: userMsgId,
                    sessionId: ApiConfig.effectiveActorId,
                    role: "user",
                    text: replyUserText,
                    timestamp: DateTime.now(),
                  );
                  setState(() => _messages.add(userMsg));
                  unawaited(_store.saveMessage(userMsg).catchError((Object e) {
                    debugPrint("[chat] 通知回复用户气泡落库失败: $e");
                  }));
                }
              }
            }
            // 告知类同为 agent 主动消息（2026-10-25 用户定调：都要保存）：落
            // 对话流一条文本气泡（手机端同款），SnackBar 即时触达照旧
            if (text.trim().isNotEmpty) {
              _appendAssistantText("assistant-proactive", text.trim(),
                  persist: true);
            }
            final controller = ScaffoldMessenger.maybeOf(context)?.showSnackBar(
              SnackBar(
                content: Text("$title\n$text"),
                duration: const Duration(seconds: 8),
                // 有 deliveryId 时把唯一动作位让给"太多了"——一键负反馈直通
                // 频控自适应（该类消息冷却×1.5），比"知道了"更有调教价值
                action: deliveryId.isEmpty
                    ? SnackBarAction(
                        label: "知道了",
                        onPressed: () {
                          AmbientFeedsController.instance.sendContactFeedback(
                            channel: "websocket",
                            responded: true,
                            feedback: "positive",
                            quietHours: AmbientFeedsController.instance
                                .isQuietHoursNow(),
                          );
                        },
                      )
                    : SnackBarAction(
                        label: "太多了",
                        onPressed: () {
                          AmbientFeedsController.instance.sendProactiveFeedback(
                            deliveryId,
                            "too_many",
                            kind: payload["kind"]?.toString(),
                          );
                          ScaffoldMessenger.maybeOf(context)?.showSnackBar(
                            const SnackBar(
                              content: Text("好的，这类消息会少推一些（设置里可恢复）"),
                              duration: Duration(seconds: 3),
                            ),
                          );
                        },
                      ),
              ),
            );
            controller?.closed.then((dynamic reason) {
              if (reason != SnackBarClosedReason.action) {
                AmbientFeedsController.instance.sendContactFeedback(
                  channel: "websocket",
                  responded: false,
                  feedback: "neutral",
                  quietHours: AmbientFeedsController.instance.isQuietHoursNow(),
                );
              }
            });
          }
        }
        // ====== 比价登录自动闭环结果卡（agent.shopping_auto_ready）======
        // 服务端后台检测到扫码登录成功、自动续跑比价后主动推来。桌面端与
        // 手机端同构落一条完整 assistant 消息：正文 + 比价卡。卡按
        // [AGENT_RESULT_CARD_START] 标记块 + envelopeBlocks 双写，与
        // card.update / done 帧同一约定——渲染、历史回放、复制三处一致。
        if (type == "agent.shopping_auto_ready") {
          final Object? card = payload["card"];
          if (card is Map) {
            final Map<String, dynamic> cardMap =
                Map<String, dynamic>.from(card);
            final String text = payload["text"]?.toString() ?? "登录搞定，价格帮你比好了——";
            final String messageId = payload["messageId"]?.toString() ??
                "shopping-auto-${DateTime.now().microsecondsSinceEpoch}";
            // 去重：重连 / 补投不得重复落卡
            if (!_messages.any((ChatMessage m) => m.messageId == messageId)) {
              final String block =
                  "[AGENT_RESULT_CARD_START]\n${jsonEncode(cardMap)}\n[AGENT_RESULT_CARD_END]";
              final ChatMessage msg = ChatMessage(
                messageId: messageId,
                sessionId: ApiConfig.effectiveActorId,
                role: "assistant",
                text: "$text\n$block",
                timestamp: DateTime.now(),
                envelopeBlocks: <Map<String, dynamic>>[
                  <String, dynamic>{"type": "card", "card": cardMap},
                ],
              );
              setState(() {
                _messages.add(msg);
                _assistantMessageIndexById[messageId] = _messages.length - 1;
              });
              unawaited(_store.saveMessage(msg).catchError((Object e) {
                debugPrint("[chat] shopping auto-ready saveMessage failed: $e");
              }));
            }
          }
        }
        if (type == "agent.proactive_voice") {
          final String title = payload["title"]?.toString() ?? "Agent 语音联系";
          final String text = payload["text"]?.toString() ?? "";
          // 取 TTS 音频并播放（修复：原实现仅显示 SnackBar 未播放音频）
          final String? ttsBase64 =
              PhoneCallController.extractTtsBase64(payload["tts"]);
          if (ttsBase64 != null) {
            unawaited(TtsPlayer.instance.playFromBase64(ttsBase64));
          }
          // 后台触达由 MobileChatController 统一发系统通知（2026-11-10），
          // 这里只负责 TTS 播放，避免共用连接后弹两条横幅。
          if (mounted) {
            final controller = ScaffoldMessenger.maybeOf(context)?.showSnackBar(
              SnackBar(
                content: Text("$title\n$text"),
                duration: const Duration(seconds: 10),
                action: SnackBarAction(
                  label: "收到了",
                  onPressed: () {
                    AmbientFeedsController.instance.sendContactFeedback(
                      channel: "voice",
                      responded: true,
                      feedback: "positive",
                      quietHours:
                          AmbientFeedsController.instance.isQuietHoursNow(),
                    );
                  },
                ),
              ),
            );
            controller?.closed.then((dynamic reason) {
              if (reason != SnackBarClosedReason.action) {
                AmbientFeedsController.instance.sendContactFeedback(
                  channel: "voice",
                  responded: false,
                  feedback: "neutral",
                  quietHours: AmbientFeedsController.instance.isQuietHoursNow(),
                );
              }
            });
          }
        }
        // ====== Agent 底层语音能力：voice.speak 工具触发的即时播报 ======
        // 轻量事件：客户端后台播放 TTS 音频，无强制 UI（可选显示简短提示）。
        if (type == "agent.voice.speak") {
          final String text = payload["text"]?.toString() ?? "";
          final String? ttsBase64 =
              PhoneCallController.extractTtsBase64(payload["tts"]);
          if (ttsBase64 != null) {
            unawaited(TtsPlayer.instance.playFromBase64(ttsBase64));
          } else if (text.isNotEmpty && mounted) {
            // TTS 未启用兜底：用 SnackBar 显示文本
            ScaffoldMessenger.maybeOf(context)?.showSnackBar(
              SnackBar(
                content: Text(text),
                duration: const Duration(seconds: 6),
              ),
            );
          }
        }
        // ====== Agent 底层语音能力：voice.speak 工具触发的提醒式播报 ======
        // 带标题/优先级，客户端显示卡片 + 播放音频。
        if (type == "agent.voice.alarm") {
          final String title = payload["title"]?.toString() ?? "语音提醒";
          final String text = payload["text"]?.toString() ?? "";
          final String priority = payload["priority"]?.toString() ?? "medium";
          final String? ttsBase64 =
              PhoneCallController.extractTtsBase64(payload["tts"]);
          if (ttsBase64 != null) {
            unawaited(TtsPlayer.instance.playFromBase64(ttsBase64));
          }
          // 后台触达由 MobileChatController 统一发系统通知（2026-11-10），
          // 这里只负责 TTS 播放，避免共用连接后弹两条横幅。
          if (mounted) {
            ScaffoldMessenger.maybeOf(context)?.showSnackBar(
              SnackBar(
                content: Text("[$priority] $title\n$text"),
                duration: const Duration(seconds: 8),
              ),
            );
          }
        }
        if (!ApiConfig.isOssEdition && type == "agent.phone.ringing_start") {
          if (!mounted) return;
          final String ringStyle =
              payload["ringStyle"]?.toString() ?? "reminder";
          final String callerLabel =
              PhoneCallController.resolveCallerLabel(payload);
          final int ringMs = PhoneCallController.resolveRingMs(payload);

          setState(() {
            _phoneCallStatus = "ringing";
            _phoneCallToActorId = callerLabel;
            _activeCallId = payload["callId"]?.toString();
          });

          unawaited(OutgoingCallLauncher.hide());
          unawaited(ConnectedCallLauncher.hide());
          if (_isMobile) {
            // 手机端：应用内全屏来电页（无 Win32 原生悬浮窗）
            PhoneCallSession.instance.showIncoming(
              callId: _activeCallId ?? "",
              callerLabel: callerLabel,
              subtitle: ringStyle == "reminder" ? "语音提醒" : "来电中",
              initial:
                  callerLabel.isNotEmpty ? callerLabel.characters.first : "A",
              ringTimeoutMs: ringMs,
            );
            final BuildContext? pageCtx = _rootNavigatorKey.currentContext;
            if (pageCtx != null && pageCtx.mounted) {
              unawaited(showPhoneCallPage(pageCtx));
            }
          } else {
            // 唤起独立悬浮来电窗（脱离主窗口存在，主窗最小化也能看到 + 听到铃声）。
            // Windows 桌面端走原生 Win32 窗；其他平台由 IncomingCallLauncher
            // 内部 MissingPluginException 兜底，silently return false。
            unawaited(
              IncomingCallLauncher.show(
                callerName: callerLabel,
                subtitle: (_agentName?.trim().isNotEmpty ?? false)
                    ? _agentName!.trim()
                    : "Agent",
                callerInitial:
                    callerLabel.isNotEmpty ? callerLabel.characters.first : "A",
                ringTimeoutMs: ringMs,
              ),
            );
          }
        }

        // ====== 电话接通事件（call_connecting）—— 前摇结束后推送 ======
        // 包含 TTS 音频（base64 mp3）。
        // 设计：接通后不弹任何嵌入式 UI，改用独立的 Win32 "通话中"窗口
        // （仿电脑微信电话：头像 + 名称 + 计时 + 静音/免提/挂断）。
        // TTS 音频在后台播；头像呼吸光晕随 TTS 播放节奏。
        if (!ApiConfig.isOssEdition && type == "agent.phone.call_connecting") {
          final String callerLabel =
              PhoneCallController.resolveCallerLabel(payload);
          final String connectingCallId = payload["callId"]?.toString() ?? "";

          if (!mounted) return;
          setState(() {
            _phoneCallStatus = "connected";
            _phoneCallToActorId = callerLabel;
            _activeCallId = connectingCallId;
            _phoneMuted = false;
            _phoneSpeakerOn = true;
          });

          if (_isMobile) {
            // 手机端：应用内全屏通话页随会话切到"通话中"（不弹窗清栈，
            // 否则会把已打开的来电页一起弹掉）
            PhoneCallSession.instance.markInCall(
              callId: connectingCallId,
              transcriptText: payload["transcript"]?.toString() ?? "",
            );
            if (PhoneCallSession.instance.consumeOpenedFromIdle()) {
              final BuildContext? pageCtx = _rootNavigatorKey.currentContext;
              if (pageCtx != null && pageCtx.mounted) {
                unawaited(showPhoneCallPage(pageCtx));
              }
            }
          } else {
            // 桌面端：关掉来电/拨号时可能残留的过渡弹窗
            final BuildContext? navCtx = _rootNavigatorKey.currentContext;
            if (navCtx != null && navCtx.mounted) {
              final nav = Navigator.of(navCtx, rootNavigator: true);
              int maxPops = 10;
              while (nav.canPop() && maxPops-- > 0 && navCtx.mounted) {
                nav.pop();
              }
            }

            // 弹独立"通话中"窗口
            unawaited(IncomingCallLauncher.hide());
            unawaited(OutgoingCallLauncher.hide());
            unawaited(
              ConnectedCallLauncher.show(
                callerName: callerLabel,
                callerInitial:
                    callerLabel.isNotEmpty ? callerLabel.characters.first : "A",
              ),
            );
          }

          // 取 TTS 音频（mp3 base64），后台播放；同时开启头像呼吸光
          final String? ttsBase64 =
              PhoneCallController.extractTtsBase64(payload["tts"]);

          if (ttsBase64 != null) {
            unawaited(TtsPlayer.instance.playFromBase64(ttsBase64));
            unawaited(ConnectedCallLauncher.setTalking(true));
            PhoneCallSession.instance.setTalking(true);
            // TTS 播完自动关掉呼吸光（TtsPlayer 完成后回调）
            TtsPlayer.instance.addOnCompleted(_onTtsCompleted);
          }
        }

        // ====== 提醒弹窗事件（reminder_popup）—— 服务端 popup 级别提醒 ======
        if (type == "reminder_popup") {
          final String title = payload["title"]?.toString() ?? "提醒";
          final String message = payload["message"]?.toString() ?? "";
          final String attentionId = payload["attentionId"]?.toString() ?? "";

          // 后台触达由 MobileChatController 发系统通知（手机端唯一 owner，
          // 见 ws_event_router.dart 归属表），本分支（桌面）只负责落对话流
          // 与 attention ack。

          // 决策卡已删除（2026-11-04 定调）：提醒落对话流文本气泡（真实消息
          // 持久化）。落流即已触达，自动回传 attention ack 让服务端升级链
          // 收敛——升级链此后只在投递失败（离线/杀进程）时逐级升级。
          if (attentionId.isNotEmpty) {
            unawaited(() async {
              try {
                await AttentionApi().ack(attentionId, via: "chat_stream");
              } catch (e) {
                debugPrint("[reminder-popup] attention ack failed: $e");
              }
            }());
          }
          final String reminderBody =
              message.trim().isNotEmpty ? message.trim() : title.trim();
          if (mounted && reminderBody.isNotEmpty) {
            _appendAssistantText("assistant-reminder", reminderBody,
                persist: true);
          }
          // 桌面灵动岛提醒（2026-11-23 用户定调）：此前 reminder_popup 只落
          // 对话流文本、桌面端没有瞬时悬浮提醒——智能提醒级 popup 也应像日程
          // 到点一样上岛。用与日程提醒同一生产级入口 IslandReminderScheduler，
          // 默认短档（非到点档，不占全屏打断白名单），文案与落流正文一致。
          if (reminderBody.isNotEmpty) {
            IslandReminderScheduler.instance.fireNow(title: reminderBody);
          }
        }

        // ====== Legacy 来电事件（agent.phone.incoming）—— 无前摇直接来电 ======
        // 与 ringing_start 统一走原生悬浮窗，不再使用嵌入式 Flutter dialog
        if (!ApiConfig.isOssEdition && type == "agent.phone.incoming") {
          final String direction = payload["direction"]?.toString() ?? "";
          final String ringStyle = payload["ringStyle"]?.toString() ?? "peer";
          final bool userActionRequired = payload["userActionRequired"] == true;
          final bool isPeerIncoming = userActionRequired ||
              (direction == "agent_to_agent" && ringStyle == "peer");
          if (isPeerIncoming && direction != "agent_to_user") {
            _presentPeerAgentIncoming(payload);
            return;
          }
          final String callerLabel = PhoneCallController.resolveCallerLabel(
            payload,
            defaultDirection: "",
          );
          final int ringMs = PhoneCallController.resolveRingMs(payload);

          if (!mounted) return;
          setState(() {
            _phoneCallStatus = "ringing";
            _phoneCallToActorId = callerLabel;
            _activeCallId = payload["callId"]?.toString();
          });

          if (_isMobile) {
            // 手机端：应用内全屏来电页
            PhoneCallSession.instance.showIncoming(
              callId: _activeCallId ?? "",
              callerLabel: callerLabel,
              subtitle: ringStyle == "reminder" ? "语音提醒" : "来电中",
              initial:
                  callerLabel.isNotEmpty ? callerLabel.characters.first : "A",
              ringTimeoutMs: ringMs,
            );
            final BuildContext? pageCtx = _rootNavigatorKey.currentContext;
            if (pageCtx != null && pageCtx.mounted) {
              unawaited(showPhoneCallPage(pageCtx));
            }
          } else {
            // 统一走原生独立悬浮窗
            unawaited(
              IncomingCallLauncher.show(
                callerName: callerLabel,
                subtitle: (_agentName?.trim().isNotEmpty ?? false)
                    ? _agentName!.trim()
                    : "Agent",
                callerInitial:
                    callerLabel.isNotEmpty ? callerLabel.characters.first : "A",
                ringTimeoutMs: ringMs,
              ),
            );
          }
        }

        // ====== 通话中 Agent 语音回应（voice_reply）—— 双向交互的多轮播报 ======
        if (!ApiConfig.isOssEdition && type == "agent.phone.voice_reply") {
          final String vrTranscript = payload["transcript"]?.toString() ?? "";
          if (!mounted) return;
          PhoneCallSession.instance
              .appendAgentVoice(transcriptText: vrTranscript);
          final Object? vrTts = payload["tts"];
          String? vrBase64;
          if (vrTts is Map) {
            final Object? fmt = vrTts["format"];
            final Object? b64 = vrTts["base64"];
            if (fmt?.toString() == "mp3" && b64 is String && b64.isNotEmpty) {
              vrBase64 = b64;
            }
          }
          if (vrBase64 != null) {
            unawaited(TtsPlayer.instance.playFromBase64(vrBase64));
            unawaited(ConnectedCallLauncher.setTalking(true));
            TtsPlayer.instance.addOnCompleted(_onTtsCompleted);
          } else {
            // 无音频（TTS 未配置）：直接结束"播报中"状态
            PhoneCallSession.instance.setTalking(false);
          }
        }
        if (type == "evening.digest") {
          await _handleEveningDigestEvent(payload);
        }
        if (!ApiConfig.isOssEdition && type == "agent.phone.call_status") {
          final String status = payload["status"]?.toString() ?? "unknown";
          final String toActorId = payload["toActorId"]?.toString() ?? "";
          final String? fromPhone = payload["fromPhone"]?.toString();
          final String statusCallId = payload["callId"]?.toString() ?? "";
          if (!mounted) return;
          final bool shouldClearPhoneState =
              status == "ended" || status == "agent_handled";
          setState(() {
            if (fromPhone != null && fromPhone.isNotEmpty) {
              _phoneCallToActorId = VoiceCallUiLabels.incomingCallerLabel(
                direction: payload["direction"]?.toString() ?? "agent_to_agent",
                fromPhone: fromPhone,
              );
            } else {
              _phoneCallToActorId =
                  toActorId.isNotEmpty ? toActorId : _phoneCallToActorId;
            }
            if (statusCallId.isNotEmpty) {
              _activeCallId = statusCallId;
            }
            if (shouldClearPhoneState) {
              // 通话结束：立刻清状态
              _phoneCallStatus = null;
              _phoneCallToActorId = null;
              _activeCallId = null;
              _peerIncomingDialogCallId = null;
              _phoneMuted = false;
              _phoneSpeakerOn = true;
            } else if (status == "answered_by_user") {
              _phoneCallStatus = "connected";
            } else {
              _phoneCallStatus = status;
            }
          });
          if (status == "connected" &&
              payload["direction"]?.toString() == "user_to_agent") {
            // 用户呼出 Agent 的接通事件：connected 携带 Agent 回应（transcript + TTS），
            // 手机端切应用内通话页，两端统一播报接通语音
            PhoneCallSession.instance.markInCall(
              callId: statusCallId,
              transcriptText: payload["transcript"]?.toString() ?? "",
            );
            if (_isMobile) {
              if (PhoneCallSession.instance.consumeOpenedFromIdle()) {
                final BuildContext? pageCtx = _rootNavigatorKey.currentContext;
                if (pageCtx != null && pageCtx.mounted) {
                  unawaited(showPhoneCallPage(pageCtx));
                }
              }
            } else {
              // 桌面端：关掉「正在呼叫/正在接通」外呼过渡窗，弹独立「通话中」窗
              // （与 agent→user 的 call_connecting 分支对称；此前缺失导致外呼窗
              // 永远停在「正在接通」，用户既看不到接通也无法挂断）
              unawaited(OutgoingCallLauncher.hide());
              unawaited(IncomingCallLauncher.hide());
              unawaited(
                ConnectedCallLauncher.show(
                  callerName: (_agentName?.trim().isNotEmpty ?? false)
                      ? _agentName!.trim()
                      : "Agent",
                  callerInitial: (_agentName?.trim().isNotEmpty ?? false)
                      ? _agentName!.trim().characters.first
                      : "A",
                ),
              );
            }
            final Object? csTts = payload["tts"];
            if (csTts is Map) {
              final Object? fmt = csTts["format"];
              final Object? b64 = csTts["base64"];
              if (fmt?.toString() == "mp3" && b64 is String && b64.isNotEmpty) {
                unawaited(TtsPlayer.instance.playFromBase64(b64));
                unawaited(ConnectedCallLauncher.setTalking(true));
                PhoneCallSession.instance.setTalking(true);
                TtsPlayer.instance.addOnCompleted(_onTtsCompleted);
              }
            }
          }
          if (status == "answered_by_user") {
            AmbientFeedsController.instance.sendContactFeedback(
              channel: "phone_call",
              responded: true,
              feedback: "positive",
              quietHours: AmbientFeedsController.instance.isQuietHoursNow(),
            );
          }
          if (shouldClearPhoneState) {
            // 通话结束/转交：摘掉 TTS 完成回调 + 停 TTS + 关独立"通话中"窗口
            // （手机端通话页随 session.end() 自动关闭）
            PhoneCallSession.instance.end();
            TtsPlayer.instance.removeOnCompleted(_onTtsCompleted);
            unawaited(TtsPlayer.instance.stop());
            unawaited(IncomingCallLauncher.hide());
            unawaited(OutgoingCallLauncher.hide());
            unawaited(ConnectedCallLauncher.hide());
          }
        }
        // 呼叫失败必须可见：服务端对呼出拒绝统一回 error.event（号码申领失败/
        // 忙线等），客户端职责=关掉外呼窗清状态 + toast 提示原因；语音电话的
        // 内容不以文字气泡进聊天流。
        // 注意须同时看外呼窗可见性：点呼叫后 _phoneCallStatus 要等服务端
        // ringing 事件才置位，即时拒绝发生时它还是 null。
        if (type == "error.event" &&
            (_phoneCallStatus != null ||
                OutgoingCallLauncher.isVisible.value)) {
          final String callErrCode = payload["code"]?.toString() ?? "";
          if (callErrCode == "PHONE_CALL_FAILED") {
            if (!mounted) return;
            setState(() {
              _phoneCallStatus = null;
              _phoneCallToActorId = null;
              _activeCallId = null;
            });
            PhoneCallSession.instance.end();
            unawaited(OutgoingCallLauncher.hide());
            unawaited(IncomingCallLauncher.hide());
            _showToast(
              payload["message"]?.toString() ?? "呼叫失败，请稍后重试",
            );
          }
        }
        if (type == "wallet.simulate.result") {
          final double nextBalance =
              (payload["ledger"]?["balance"] as num?)?.toDouble() ?? _balance;
          final double nextFrozen =
              (payload["ledger"]?["frozen"] as num?)?.toDouble() ?? _frozen;
          setState(() {
            _balance = nextBalance;
            _frozen = nextFrozen;
            _ledger.insert(
              0,
              WalletLedgerItem(
                id: payload["auditId"]?.toString() ?? DateTime.now().toString(),
                action: payload["action"]?.toString() ?? "wallet_action",
                amount: (payload["amount"] as num?)?.toDouble() ?? 0,
                success: payload["ok"] as bool? ?? false,
                createdAt: DateTime.now(),
                reason: payload["reason"]?.toString(),
              ),
            );
          });
        }
      } catch (e, st) {
        debugPrint("[ws] event handler failed for $type: $e\n$st");
      }
    });
  }

  /// 主服务恢复后补删离线队列中的服务端日程删除/同步
  Future<void> _flushScheduleOfflineDeletes() async {
    final ScheduleOfflineDeleteFlushResult result =
        await flushScheduleOfflineDeleteQueue(_store, _scheduleApi);
    if (result.flushed > 0) {
      _notifyScheduleViewsChanged();
    }
  }

  void _notifyScheduleViewsChanged() {
    _scheduleReloadSignal.value += 1;
    _calendarReloadSignal.value += 1;
  }

  /// 今日安排面板数据刷新：把「已设置的安排」（本地日程中的今日事项）
  /// 接进右侧面板的 FutureBuilder，数据变化时重新构建 future 并 setState。
  void _onScheduleReloadSignal() {
    if (!mounted) return;
    setState(() {
      _cachedScheduleFuture = _loadTodayScheduleFuture();
    });
  }

  Future<List<ScheduleEvent>> _loadTodayScheduleFuture() {
    final DateTime now = DateTime.now();
    return _store
        .listScheduleEventsForDay(DateTime(now.year, now.month, now.day))
        .then(
          (List<ScheduleEvent> events) => events
              // 琐事提醒（喝水/睡觉等 trivia 分类）只做后台到点推送，不进「今日安排」（日程页仍展示）
              .where((ScheduleEvent e) => !e.isTrivia)
              .toList(growable: false),
        );
  }

  Future<void> _syncScheduleFromServer() async {
    final String sessionId = ApiConfig.effectiveActorId.trim();
    if (sessionId.isEmpty) {
      _notifyScheduleViewsChanged();
      return;
    }
    try {
      await syncServerRemindersToLocal(_store, _scheduleApi, sessionId);
    } catch (e, st) {
      debugPrint("[schedule] syncServerRemindersToLocal failed: $e\n$st");
    } finally {
      _notifyScheduleViewsChanged();
      unawaited(_syncIslandSchedule());
    }
  }

  /// 把今日日程喂给灵动岛：展开卡内容 + 下一事项倒计时条目 + 提醒计划。
  /// 由日程同步 / 30s 倒计时刷新 / surface.show 共用。
  Future<void> _syncIslandSchedule() async {
    try {
      final List<ScheduleEvent> events = await _loadTodayScheduleFuture();
      final DateTime now = DateTime.now();
      final List<ScheduleEvent> sorted = List<ScheduleEvent>.from(events)
        ..sort((a, b) => a.startAt.compareTo(b.startAt));
      ScheduleEvent? next;
      final List<Map<String, Object?>> agenda = <Map<String, Object?>>[];
      for (final ScheduleEvent e in sorted) {
        final bool done = !e.startAt.isAfter(now);
        if (next == null && !done) next = e;
        agenda.add(<String, Object?>{
          "time":
              "${e.startAt.hour.toString().padLeft(2, '0')}:${e.startAt.minute.toString().padLeft(2, '0')}",
          "title": e.shortTitle ?? simplifyScheduleTitle(e.title),
          "hint": done ? "已完成" : "",
          "completed": done,
        });
      }
      Map<String, Object?>? nextMap;
      final ScheduleEvent? focus = next;
      if (focus != null) {
        final int minutesAhead =
            focus.startAt.difference(now).inMinutes.clamp(0, 24 * 60);
        nextMap = <String, Object?>{
          "title": focus.shortTitle ?? simplifyScheduleTitle(focus.title),
          "minutesAhead": minutesAhead,
          "trailing": IslandReminderPolicy.trailingFor(minutesAhead, 0, 1),
          // 预告窗口提前量（服务端任务计划推导，null=不预告）：
          // 胶囊倒计时只在窗口内出场，2026-10-13 定调见 previewLeadMinutesFromTask。
          "previewLeadMinutes": focus.previewLeadMinutes,
        };
      }
      IslandRealFeeds.setSchedule(agenda: agenda, next: nextMap);
    } catch (e, st) {
      debugPrint("[island] sync schedule failed: $e\n$st");
    }
  }

  String? _playUrlForAssistantMessageId(String messageId) {
    final String? traceKey = messageId.startsWith("assistant-")
        ? messageId.substring("assistant-".length)
        : null;
    if (traceKey != null) {
      final String? pending = _pendingPlayUrlByTraceId[traceKey];
      if (pending != null) return pending;
    }
    final int? idx = _messageIndexById(messageId);
    if (idx == null) return null;
    return _messages[idx].playUrl;
  }

  String _enqueueAssistantChunk(String messageId, String chunk) {
    if (chunk.isEmpty) return "";
    if (_pendingAssistantChunkMessageId != null &&
        _pendingAssistantChunkMessageId != messageId) {
      _flushAssistantChunks();
      _pendingAssistantChunkText.clear();
      _assistantTextSanitizer.reset();
    }
    _pendingAssistantChunkMessageId = messageId;
    final String visibleChunk = _assistantTextSanitizer.ingest(chunk);
    if (visibleChunk.isEmpty) return "";
    _pendingAssistantChunkText.write(visibleChunk);
    _assistantChunkFlushTimer ??= Timer(const Duration(milliseconds: 32), () {
      _assistantChunkFlushTimer = null;
      _flushAssistantChunks();
    });
    return visibleChunk;
  }

  /// 把 chunk 文字直接追加到消息列表（新建或续写），实现"边说边看"效果。
  /// 与 _enqueueAssistantChunk 配合：前者管缓冲（供 done 兜底），后者管显示。
  /// [streaming] 控制该消息是否进入打字机逐字展示；垫词气泡传 false 即时显示。
  void _appendChunkToMessageList(
    String messageId,
    String chunk, {
    bool streaming = true,
    bool persist = true,
  }) {
    if (chunk.isEmpty) return;
    // 用带兜底的索引查询：即使索引失真也能命中已存在的消息，避免重复插入
    final int? existingIdx = _messageIndexById(messageId);
    if (existingIdx != null && existingIdx < _messages.length) {
      // 续写已存在的消息
      setState(() {
        final ChatMessage previous = _messages[existingIdx];
        _messages[existingIdx] = ChatMessage(
          messageId: previous.messageId,
          sessionId: previous.sessionId,
          role: previous.role,
          text: previous.text + chunk,
          timestamp: previous.timestamp,
          attachmentImageCount: previous.attachmentImageCount,
          playUrl: previous.playUrl,
          // 流式追加中，保持 streaming 标志，渲染层打字机持续逐字展示
          streaming: previous.streaming,
          // 边说边出图：保留已挂载的临时媒体卡片（不随 chunk 重置）
          pendingMediaCards: previous.pendingMediaCards,
          mediaCards: previous.mediaCards,
          renderBlocks: previous.renderBlocks,
        );
      });
    } else {
      // 真·分绿泡：新泡开=旧泡完。同一轮的上一个分泡此刻定稿（打字机收尾、
      // 光标消失），新泡从头逐字展示——模拟真人连发几条消息的观感。
      // 普通单泡消息无 bN 后缀，不触发此逻辑。
      final String? bubbleTrace = _bubbleTraceOf(messageId);
      if (bubbleTrace != null) {
        _finalizeStreamingBubblesOfTrace(bubbleTrace, exceptId: messageId);
      }
      // 新建一条 assistant 消息入列表（streaming=true：渲染层从头做打字机效果，
      // 等 chat.assistant_done 重建消息时该标志自动回落为 false）
      final ChatMessage newMsg = ChatMessage(
        messageId: messageId,
        sessionId: ApiConfig.effectiveActorId,
        role: "assistant",
        text: chunk,
        timestamp: DateTime.now(),
        streaming: streaming,
      );
      setState(() {
        _messages.add(newMsg);
        _assistantMessageIndexById[messageId] = _messages.length - 1;
      });
      // 过程预览（chat.turn_progress）是瞬态内容：只在内存里显示，绝不落库。
      if (persist) {
        unawaited(_store.saveMessage(newMsg).catchError((Object e) {
          debugPrint("[chat] chunk saveMessage failed: $e");
        }));
      }
    }
  }

  /// 把同一轮（同 traceId）的所有流式中的分泡消息定稿（streaming=false）。
  /// 用于：新泡开启时收尾上一泡；done/超时收口时收尾全部泡。
  /// 保留除 streaming 外的全部字段，不动文本内容。
  void _finalizeStreamingBubblesOfTrace(String trace, {String? exceptId}) {
    final List<ChatMessage> finalizedToSave = <ChatMessage>[];
    setState(() {
      for (int i = 0; i < _messages.length; i++) {
        final ChatMessage m = _messages[i];
        if (!m.streaming) continue;
        if (exceptId != null && m.messageId == exceptId) continue;
        if (_bubbleTraceOf(m.messageId) != trace) continue;
        final ChatMessage settled = ChatMessage(
          messageId: m.messageId,
          sessionId: m.sessionId,
          role: m.role,
          text: m.text,
          timestamp: m.timestamp,
          attachmentImageCount: m.attachmentImageCount,
          playUrl: m.playUrl,
          attachments: m.attachments,
          contentType: m.contentType,
          durationMs: m.durationMs,
          waveform: m.waveform,
          mediaCards: m.mediaCards,
          renderBlocks: m.renderBlocks,
          replyBlocks: m.replyBlocks,
          envelopeBlocks: m.envelopeBlocks,
          followUpPrompts: m.followUpPrompts,
          // streaming 不带 → false：打字机定稿、光标消失
        );
        _messages[i] = settled;
        finalizedToSave.add(settled);
      }
    });
    for (final ChatMessage m in finalizedToSave) {
      unawaited(_store.saveMessage(m).catchError((Object e) {
        debugPrint("[chat] bubble finalize saveMessage failed: $e");
      }));
    }
  }

  /// 整轮撤泡（2026-11-26 根因修复，与手机端 `_retractTraceBubbles` 同构）：
  /// 删掉该 trace 已落屏的全部分泡行（含定稿后的 streaming=false 泡），本地历史
  /// 同步删除，返回被撤的 id。
  ///
  /// 协议契约：服务端 `chat.stream_reset` 的语义是「客户端删掉全部已落屏块，本轮回
  /// 到单条车道，done 不再带 bubbles」。此前只动 streaming 行与空壳，整泡落屏的泡
  /// 撤不掉 → 分泡正文与 done 的整段单条并存，同一段正文/表格在屏上读两遍。
  List<String> _retractTraceBubbles(String traceId) {
    final List<String> gone = <String>[];
    setState(() {
      _messages.removeWhere((ChatMessage m) {
        if (!_isBubbleMessageId(m.messageId)) return false;
        if (_bubbleTraceOf(m.messageId) != traceId) return false;
        gone.add(m.messageId);
        _assistantMessageIndexById.remove(m.messageId);
        return true;
      });
      if (gone.isNotEmpty) _rebuildAssistantIndex();
    });
    for (final String id in gone) {
      unawaited(_store.deleteMessage(id).catchError((Object e) {
        debugPrint("[chat] 撤泡删除本地历史失败: $e");
      }));
    }
    return gone;
  }

  /// 真·分绿泡 done 收口：逐泡以服务端对账数组（id+定稿文本）为准定稿。
  ///
  /// - 每泡 streaming=false 定稿；服务端文本非空时以其为准（与 chunk 流同源，
  ///   兜住客户端漏收/少收的增量）。
  /// - 客户端没收到某泡的 chunk（WS 抖动）时按对账补建。
  /// - 卡片类附着全部挂末泡（服务端确定性收口链的附着目标）：
  ///   mediaCards/replyBlocks/followups/playUrl/信封块 → 末泡；多泡时
  ///   renderBlocks / replyBlocks / envelopeBlocks 只保留非 text 块
  ///   （text 块按全文切分，挂末泡会整段复读）。
  Future<void> _reconcileBubblesOnDone({
    required List<Map<String, dynamic>> bubbles,
    required List<Map<String, dynamic>>? mediaCards,
    required Map<String, dynamic>? summaryCard,
    required List<Map<String, dynamic>>? renderBlocks,
    required List<Map<String, dynamic>>? replyBlocks,
    required List<Map<String, dynamic>>? envelopeBlocks,
    required List<String>? followUps,
    required String? playUrl,
    bool progressPreview = false,
  }) async {
    final bool multiBubble = bubbles.length > 1;
    // 出口一次性分泡（2026-11-23）：本轮没有流式 chunk，turn_started 留下的
    // 空占位不让位就会在首泡上方留一条空消息——只清本轮占位（首泡 id 去掉
    // -bN），避免误删其它会话/并发轮次的空占位。
    final String firstBubbleId = bubbles.first["id"]?.toString() ?? "";
    final String? placeholderId = firstBubbleId.isEmpty
        ? null
        : firstBubbleId.replaceFirst(RegExp(r"-b\d+$"), "");
    setState(() {
      _messages.removeWhere(
        (ChatMessage m) =>
            m.streaming &&
            (m.text.trim().isEmpty || progressPreview) &&
            (placeholderId == null || m.messageId == placeholderId),
      );
    });
    // 多泡时块序列只留卡片/媒体块；单泡（整轮一泡）块即全文视图，原样挂。
    List<Map<String, dynamic>>? lastReplyBlocks = replyBlocks;
    if (multiBubble && replyBlocks != null) {
      final List<Map<String, dynamic>> cardOnly =
          replyBlocks.where((b) => b["type"]?.toString() != "text").toList();
      lastReplyBlocks = cardOnly.isEmpty ? null : cardOnly;
    }
    List<Map<String, dynamic>>? lastRenderBlocks = renderBlocks;
    if (multiBubble && renderBlocks != null) {
      final List<Map<String, dynamic>> mediaOnly =
          renderBlocks.where((b) => b["type"]?.toString() != "text").toList();
      lastRenderBlocks = mediaOnly.isEmpty ? null : mediaOnly;
    }
    // v2 信封块（P4，2026-11-10 桌面端接入，与手机端 _finalizeBubbles 同规则）：
    // 多泡时正文已在各气泡里，只留非 text/followups 块挂末泡；media_segments
    // 里夹的文字段同理剥掉（只保 media 段）。单泡轮保留完整序列。
    List<Map<String, dynamic>>? lastEnvelopeBlocks = envelopeBlocks;
    if (multiBubble && envelopeBlocks != null) {
      final List<Map<String, dynamic>> noText = <Map<String, dynamic>>[];
      for (final Map<String, dynamic> b in envelopeBlocks) {
        final String type = b["type"]?.toString() ?? "text";
        if (type == "text" || type == "followups") continue;
        if (type == "media_segments") {
          final Object? segs = b["segments"];
          if (segs is! List) continue;
          final List<Map<String, dynamic>> mediaOnlySegs = segs
              .whereType<Map>()
              .map((Map m) => Map<String, dynamic>.from(m))
              .where(
                  (Map<String, dynamic> s) => s["type"]?.toString() == "media")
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
      lastEnvelopeBlocks = noText.isEmpty ? null : noText;
    }
    final List<ChatMessage> toSave = <ChatMessage>[];
    for (int i = 0; i < bubbles.length; i++) {
      final Map<String, dynamic> b = bubbles[i];
      final String id = b["id"]?.toString() ?? "";
      if (id.isEmpty) continue;
      final bool isLast = i == bubbles.length - 1;
      final String serverText =
          _sanitizeAssistantVisibleText(b["text"]?.toString() ?? "");
      final int? idx = _messageIndexById(id);
      if (idx != null && idx < _messages.length) {
        setState(() {
          final ChatMessage previous = _messages[idx];
          _messages[idx] = ChatMessage(
            messageId: previous.messageId,
            sessionId: previous.sessionId,
            role: previous.role,
            // 末泡挂摘要卡且服务端正文为空：卡内已是全文，气泡不再留流式长文
            text: isLast && summaryCard != null && serverText.isEmpty
                ? ""
                : (serverText.isNotEmpty ? serverText : previous.text),
            timestamp: previous.timestamp,
            attachmentImageCount: previous.attachmentImageCount,
            playUrl: isLast ? (playUrl ?? previous.playUrl) : previous.playUrl,
            attachments: previous.attachments,
            contentType: previous.contentType,
            durationMs: previous.durationMs,
            waveform: previous.waveform,
            mediaCards: isLast
                ? (mediaCards ?? previous.mediaCards)
                : previous.mediaCards,
            summaryCard: isLast
                ? (summaryCard ?? previous.summaryCard)
                : previous.summaryCard,
            renderBlocks: isLast ? lastRenderBlocks : previous.renderBlocks,
            replyBlocks: isLast ? lastReplyBlocks : previous.replyBlocks,
            envelopeBlocks: isLast
                ? (lastEnvelopeBlocks ?? previous.envelopeBlocks)
                : previous.envelopeBlocks,
            followUpPrompts: isLast ? followUps : previous.followUpPrompts,
            // streaming 不带 → false：定稿
          );
        });
        toSave.add(_messages[idx]);
      } else if (serverText.isEmpty &&
          !(isLast &&
              (mediaCards != null ||
                  summaryCard != null ||
                  lastRenderBlocks != null ||
                  lastReplyBlocks != null ||
                  lastEnvelopeBlocks != null ||
                  followUps != null))) {
        // 空泡既无正文也无卡片：不补建（服务端对账数组里的占位泡）
        continue;
      } else {
        // 客户端漏收该泡 chunk：按服务端对账补建（含卡片附着）
        final ChatMessage rebuilt = ChatMessage(
          messageId: id,
          sessionId: ApiConfig.effectiveActorId,
          role: "assistant",
          text: serverText,
          timestamp: DateTime.now(),
          playUrl: isLast ? playUrl : null,
          mediaCards: isLast ? mediaCards : null,
          summaryCard: isLast ? summaryCard : null,
          renderBlocks: isLast ? lastRenderBlocks : null,
          replyBlocks: isLast ? lastReplyBlocks : null,
          envelopeBlocks: isLast ? lastEnvelopeBlocks : null,
          followUpPrompts: isLast ? followUps : null,
        );
        setState(() {
          _messages.add(rebuilt);
          _assistantMessageIndexById[id] = _messages.length - 1;
        });
        toSave.add(rebuilt);
      }
    }
    for (final ChatMessage m in toSave) {
      await _store.saveMessage(m);
    }
  }

  void _flushAssistantChunks() {
    // 关键设计变更：流式阶段（agent 还在干活、思考气泡还在）期间，
    // **不要把 chunk 拼到消息列表**——避免用户看到「思考中」和「回复正文」同框。
    // 只清空缓冲，文本留到 chat.assistant_done 拿到 finalText 后再一次性入列表。
    _assistantChunkFlushTimer?.cancel();
    _assistantChunkFlushTimer = null;
    _pendingAssistantChunkMessageId = null;
  }

  String _takePendingAssistantChunkText() {
    final String buffered = _pendingAssistantChunkText.toString().trim();
    final String pending = _assistantTextSanitizer.drainPending().trim();
    _pendingAssistantChunkText.clear();
    _assistantTextSanitizer.reset();
    if (buffered.isEmpty) return pending;
    if (pending.isEmpty) return buffered;
    return buffered + pending;
  }

  String _sanitizeAssistantVisibleText(String text) {
    return stripAssistantProtocolFrames(text);
  }

  bool _shouldReplaceAssistantTextOnDone(
    String streamedText,
    String finalText,
  ) {
    final String current = streamedText.trim();
    final String resolved = finalText.trim();
    if (resolved.isEmpty) return false;
    if (current.isEmpty) return true;
    if (current == resolved) return false;
    if (current.startsWith(resolved)) {
      // 服务端权威剥除兜底：流式文本比 finalText 多出尾部内容，说明服务端在
      // done 前剥掉了流式阶段漏出的内容（NEXT_UP 建议块、残留标记等）——以
      // finalText 为准，不让泄漏文本留在气泡里（2026-09-22 睡前提醒泄漏）。
      return true;
    }
    if (_containsStructuredAssistantMarkers(resolved)) return true;
    if (_looksLikeRawToolJson(current) && !_looksLikeRawToolJson(resolved)) {
      return true;
    }
    return false;
  }

  bool _containsStructuredAssistantMarkers(String text) {
    return text.contains("[CONTENT_SUMMARY_V2_START]") ||
        text.contains("[AGENT_RESULT_CARD_START]") ||
        text.contains("[VIDEO_MEDIA_START]");
  }

  bool _looksLikeRawToolJson(String text) {
    final String trimmed = text.trimLeft();
    if (!trimmed.startsWith("{")) return false;
    return trimmed.contains('"items"') &&
        (trimmed.contains('"snippet"') ||
            trimmed.contains('"publishedAt"') ||
            trimmed.contains('"searchDateLocal"'));
  }

  ChatMessage _sanitizeLoadedChatMessage(ChatMessage message) {
    if (message.role != "assistant") return message;
    final String sanitizedText = _sanitizeAssistantVisibleText(message.text);
    if (sanitizedText == message.text) return message;
    // copyWith 全字段保留：手抄重建清单曾漏 mediaCards（「重启后图片全部
    // 消失」），2026-10-25 又漏 eveningDigest（明日速览卡重启退化成纯文本
    // 气泡）——新增消息字段一律靠 copyWith 兜住，别再手抄。
    return message.copyWith(text: sanitizedText);
  }

  /// 消息是否带有可渲染的媒体内容（图片/视频卡片或交错渲染块）。
  bool _hasRenderableMedia(ChatMessage message) {
    final List<Map<String, dynamic>>? cards = message.mediaCards;
    final List<Map<String, dynamic>>? blocks = message.renderBlocks;
    return (cards != null && cards.isNotEmpty) ||
        (blocks != null && blocks.isNotEmpty);
  }

  void _clearAgentProcessingState({bool done = false}) {
    if (!_isAgentProcessing &&
        _agentStatusLine == null &&
        _agentStatusPercent == null &&
        _currentToolName == null &&
        _interimAckText == null &&
        !_subAgentDelegationActive &&
        _turnState == null &&
        _pendingLocalTurn == null) {
      return;
    }
    setState(() {
      _isAgentProcessing = false;
      _agentStatusLine = null;
      _agentStatusPercent = null;
      _currentToolName = null;
      _interimAckText = null;
      _subAgentDelegationActive = false;
      // v2：按调用方语义收尾 TurnState。
      // - done=true（chat.assistant_done）：markDone，UI 顶栏切「已收尾」后消失
      // - done=false（timeout/error/中断）：markCanceled，UI 顶栏切「已停止」后消失
      if (done) {
        _turnState?.markDone();
      } else {
        _turnState?.markCanceled();
      }
      _turnState = null;
      _pendingLocalTurn = null;
    });
    _notifyAgentProcessingUi(false);
  }

  /// v2：用户点 TurnPanel 顶栏「停止」按钮时的软取消。
  /// 不发 WS 事件——只本地清状态，让后续 chunk/agent_status 因 traceId 不匹配被过滤。
  /// 服务端 LLM 调用仍在后台跑（无法硬中断），但客户端不再接收/渲染。
  /// 排队语义：只停止「当前活动轮次」；排队中的消息仍会按序被服务端处理，
  /// 其 chat.turn_started 到达时经排队晋级分支重新点亮处理状态。
  void _cancelCurrentTurn() {
    if (!_isAgentProcessing) return;
    _disarmAgentReplyWatchdog();
    ChatTurnController.instance.activeTraceId = null;
    _flushAssistantChunks();
    _takePendingAssistantChunkText();
    _clearAgentProcessingState(done: false);
  }

  /// 任务步骤条上的「终止」（2026-11-22）：用户不要这个计划了。
  ///
  /// 三件事一次做完：
  ///  1. 本地立刻熄灭步骤条；若这轮还在跑，先软取消（清 activeTraceId）——
  ///     服务端在途的 plan_step 因 traceId 不匹配被丢弃，步骤条不会复活；
  ///  2. 服务端硬中断进行中的 turn（chat.turn.stop），别让工具链继续空转；
  ///  3. 用 chat.user_action 带 planCancel 标记：服务端在点击原点 clear 会话
  ///     计划，不转写 user_message、不跑模型——终止是控制动作，不该再问模型。
  void _cancelPlan() {
    if (_planSteps.isEmpty && !_isAgentProcessing) return;
    final bool wasProcessing = _isAgentProcessing;
    if (wasProcessing) _cancelCurrentTurn();
    setState(_planSteps.clear);
    if (_ws.isConnected) {
      if (wasProcessing) {
        _ws.sendEvent("chat.turn.stop", <String, dynamic>{
          "sessionId": ApiConfig.effectiveActorId,
        });
      }
      final bool sent = _ws.sendCardAction(
        sessionId: ApiConfig.effectiveActorId,
        messageId: "plan-cancel-${DateTime.now().microsecondsSinceEpoch}",
        actionId: "plan.cancel",
        label: "终止任务",
        variant: "secondary",
        actionPayload: <String, dynamic>{"planCancel": true},
        userId: ApiConfig.effectiveActorId,
      );
      if (!sent) {
        if (mounted) {
          ScaffoldMessenger.maybeOf(context)?.showSnackBar(
            const SnackBar(
              content: Text("已在本机收掉，但服务器没收到（重连后计划可能再出现）"),
            ),
          );
        }
        return;
      }
    }
    if (mounted) {
      final ScaffoldMessengerState? messenger =
          ScaffoldMessenger.maybeOf(context);
      messenger?.hideCurrentSnackBar();
      messenger?.showSnackBar(const SnackBar(content: Text("已终止这个任务")));
    }
  }

  /// interim 已改为作为独立 assistant 消息入列表（见 chat.assistant_interim
  /// handler），_interimAckText 字段不再被设置；_clearInterimAck 保留为 no-op
  /// 兼容旧调用点（chunk handler）。
  void _clearInterimAck() {
    if (_interimAckText == null) return;
    setState(() {
      _interimAckText = null;
    });
  }

  // ============================================================
  // 「分阶段异步对话交互 v2」事件 handlers
  // 骨架：仅在内存里把事件流跑通并维护 _turnState。
  // UI 改造（chat_page 接 TurnState 渲染顶栏 / 折叠面板 / 流式正文）下一轮再做。
  // ============================================================

  /// 阶段 0：服务端确认收到，路由开始。
  /// 用服务端 t0 替换本地占位（让首字延迟测量更准）；
  /// 若 traceId 与本轮不匹配或已无活动轮次，丢弃。
  ///
  /// 排队语义（2026-09-14）：服务端队列开始处理某条排队消息时，本事件是
  /// 客户端唯一的「该轮已激活」信号，承担三种分支：
  ///   - traceId == 活动轮次：常规路径；
  ///   - traceId ∈ 排队集合：晋级——服务端开始处理这条排队消息了；
  ///   - 无活动轮次且不在排队集合：采纳（429 退避重发乱序/重连等场景下
  ///     服务端真实轮序与客户端推断不一致时，以服务端为准自我修正）。
  void _handleTurnStartedV2(Map<String, dynamic> payload) {
    final String? traceId = payload["traceId"]?.toString();
    if (traceId == null || traceId.isEmpty) {
      return;
    }
    final String? activeTraceId = ChatTurnController.instance.activeTraceId;
    if (traceId != activeTraceId) {
      if (_queuedUserMessageIds.contains(traceId)) {
        // 晋级：排队消息成为活动轮次（重置看门狗与轮内状态徽标）
        _queuedUserMessageIds.remove(traceId);
        _armAgentReplyWatchdog(traceId);
        setState(() {
          _isAgentProcessing = true;
          _agentStatusLine = null;
          _agentStatusPercent = null;
          _currentToolName = null;
        });
        _notifyAgentProcessingUi(true);
      } else if (activeTraceId != null) {
        // 既有活动轮次且非本条：迟到事件，丢弃
        return;
      } else {
        // 无活动轮次：采纳服务端开启的轮次（自我修正）
        _armAgentReplyWatchdog(traceId);
        setState(() => _isAgentProcessing = true);
        _notifyAgentProcessingUi(true);
      }
    }
    final dynamic t0Raw = payload["t0"];
    final DateTime t0 = t0Raw is num
        ? DateTime.fromMillisecondsSinceEpoch(t0Raw.toInt())
        : DateTime.now();
    // 替换本地占位为服务端权威 t0
    _turnState = TurnState(
      traceId: traceId,
      sessionId: payload["sessionId"]?.toString() ?? "",
      t0: t0,
      phase: TurnPhase.routing,
    );
    _pendingLocalTurn = null;
    if (mounted) setState(() {});
  }

  /// 阶段 1：意图已识别。mode / plan / subAgents 落到 TurnState。
  void _handleIntentDetectedV2(Map<String, dynamic> payload) {
    final String? traceId = payload["traceId"]?.toString();
    final String? activeTraceId = ChatTurnController.instance.activeTraceId;
    if (traceId == null ||
        traceId.isEmpty ||
        activeTraceId == null ||
        traceId != activeTraceId) {
      return;
    }
    final TurnState? ts = _turnState;
    if (ts == null || ts.traceId != traceId) return;

    final List<dynamic> reasonsRaw =
        (payload["reasons"] as List<dynamic>?) ?? const <dynamic>[];
    final List<dynamic> planRaw =
        (payload["plan"] as List<dynamic>?) ?? const <dynamic>[];
    final List<dynamic> subAgentsRaw =
        (payload["subAgents"] as List<dynamic>?) ?? const <dynamic>[];

    setState(() {
      ts.applyIntentDetected(
        mode: TurnIntentMode.fromWire(payload["mode"]?.toString()),
        reasons: reasonsRaw.map((e) => e.toString()).toList(),
        plan: planRaw
            .whereType<Map<String, dynamic>>()
            .map(TurnPlanStep.fromWire)
            .toList(),
        subAgents: subAgentsRaw
            .whereType<Map<String, dynamic>>()
            .map(TurnSubAgent.fromWire)
            .toList(),
      );
    });
  }

  /// 阶段 2：执行事件（工具调用 / 子 Agent / thought / log 兜底）。
  void _handleExecutionEventV2(Map<String, dynamic> payload) {
    final String? traceId = payload["traceId"]?.toString();
    final String? activeTraceId = ChatTurnController.instance.activeTraceId;
    if (traceId == null ||
        traceId.isEmpty ||
        activeTraceId == null ||
        traceId != activeTraceId) {
      return;
    }
    final TurnState? ts = _turnState;
    if (ts == null || ts.traceId != traceId) return;

    final String kind = payload["kind"]?.toString() ?? "log";
    final String? eventId = payload["eventId"]?.toString();
    if (eventId == null) return;

    setState(() {
      ts.applyExecutionEvent(
        eventId: eventId,
        kind: kind,
        toolCall: payload["toolCall"] is Map<String, dynamic>
            ? payload["toolCall"] as Map<String, dynamic>
            : null,
        toolResult: payload["toolResult"] is Map<String, dynamic>
            ? payload["toolResult"] as Map<String, dynamic>
            : null,
        agentStart: payload["agentStart"] is Map<String, dynamic>
            ? payload["agentStart"] as Map<String, dynamic>
            : null,
        agentDone: payload["agentDone"] is Map<String, dynamic>
            ? payload["agentDone"] as Map<String, dynamic>
            : null,
        planStep: payload["planStep"] is Map<String, dynamic>
            ? payload["planStep"] as Map<String, dynamic>
            : null,
        thought: payload["thought"]?.toString(),
        log: payload["log"]?.toString(),
      );
      // 跨轮步骤条（2026-10-19 handoff）：同一份合并语义再喂给常驻列表——
      // TurnState 本轮的 plan 会随 done 一起消失，步骤条不能跟着消失。
      if (kind == "plan_step" && payload["planStep"] is Map<String, dynamic>) {
        applyPlanStepWire(
          _planSteps,
          payload["planStep"] as Map<String, dynamic>,
        );
      }
    });
  }

  /// 与聊天页「处理中」气泡同步；active=false 时服务端锁定本轮不再合并消息）
  void _notifyAgentProcessingUi(bool active) {
    if (_reportedAgentProcessingUiActive == active) return;
    _reportedAgentProcessingUiActive = active;
    if (!_ws.isConnected) return;
    final Map<String, dynamic> payload = <String, dynamic>{
      "sessionId": ApiConfig.effectiveActorId,
      "active": active,
      "userId": ApiConfig.effectiveActorId,
    };
    _ws.sendEvent("chat.agent_processing_ui", payload);
  }

  void _armAgentReplyWatchdog(String userMessageId) {
    ChatTurnController.instance.armTrace(userMessageId);
  }

  void _resetAgentReplyWatchdog() {
    ChatTurnController.instance.resetTimer();
  }

  void _disarmAgentReplyWatchdog() {
    ChatTurnController.instance.cancelTimer();
  }

  /// 前台轮次异常收尾（连接异常/断线时由调用方直接触发；2026-10-28 起
  /// **不再有超时触发**——操作不设时间上限，watchdog 已移除）。
  /// 只做确定性收尾：挂着的流式泡定稿、清「处理中」；已收到的真实内容
  /// 保留，绝不插入任何「超时」兜底文案。
  void _handleAgentReplyTimeout() {
    if (!mounted) return;
    // 真·分绿泡：本轮已推出过分泡时，把挂着的 streaming 泡定稿，防打字机光标常亮。
    final String? userMessageId = ChatTurnController.instance.activeTraceId;
    if (userMessageId != null) {
      for (final ChatMessage m in _messages.reversed) {
        if (_bubbleTraceOf(m.messageId) == userMessageId) {
          _finalizeStreamingBubblesOfTrace(userMessageId);
          break;
        }
      }
    }
    ChatTurnController.instance.activeTraceId = null;
    _flushAssistantChunks();
    _takePendingAssistantChunkText();
    _clearAgentProcessingState();
  }

  void _updateAgentStatusLine(
    String line, {
    bool ensureProcessing = false,
    int? percent,
  }) {
    final String trimmed = line.trim();
    if (trimmed.isEmpty) return;
    _resetAgentReplyWatchdog();
    setState(() {
      if (ensureProcessing) {
        _isAgentProcessing = true;
      }
      _agentStatusLine = trimmed;
      // 进度百分比：null 表示该事件不带进度（保持上次值或清为 null）
      _agentStatusPercent = percent;
    });
    if (ensureProcessing) {
      _notifyAgentProcessingUi(true);
    }
  }

  void _attachPlayUrlToAssistantMessage(String messageId, String playUrl) {
    final int? idx = _messageIndexById(messageId);
    if (idx == null) return;
    final ChatMessage previous = _messages[idx];
    if (previous.playUrl == playUrl) return;
    setState(() {
      _messages[idx] = ChatMessage(
        messageId: previous.messageId,
        sessionId: previous.sessionId,
        role: previous.role,
        text: previous.text,
        timestamp: previous.timestamp,
        attachmentImageCount: previous.attachmentImageCount,
        playUrl: playUrl,
        mediaCards: previous.mediaCards,
        renderBlocks: previous.renderBlocks,
        pendingMediaCards: previous.pendingMediaCards,
      );
    });
  }

  /// 首次在「无相册附件」的发送路径上询问一次；结果写入本地，之后不再弹窗询问
  Future<void> _pickGalleryImage() async {
    final List<VisionWireFrame> frames = await pickGalleryVisionWireFrames();
    if (!mounted || frames.isEmpty) {
      return;
    }
    setState(() {
      _pendingGalleryFrames
        ..clear()
        ..addAll(frames);
    });
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(
      SnackBar(content: Text("已选择 ${frames.length} 张图片，发送时将一并传与 Agent")),
    );
  }

  /// 移除一张待发相册图（输入框缩略图右上角 ×）。
  void _removePendingGalleryImage(int index) {
    if (index < 0 || index >= _pendingGalleryFrames.length) {
      return;
    }
    setState(() {
      _pendingGalleryFrames.removeAt(index);
    });
  }

  static Uint8List _asUint8List(List<int> bytes) =>
      bytes is Uint8List ? bytes : Uint8List.fromList(bytes);

  void _rememberSentGalleryImages(String messageId, List<Uint8List> images) {
    if (images.isEmpty) {
      return;
    }
    // 长会话内存护栏：只保留最近 40 条带图消息的缩略字节。
    while (_sentGalleryImageBytes.length >= 40) {
      _sentGalleryImageBytes.remove(_sentGalleryImageBytes.keys.first);
    }
    _sentGalleryImageBytes[messageId] = images;
  }

  /// 隐私方案（2026-11-22）：用户发图原图落本机持久图库。
  /// 必须在消息已加入 [_messages] 之后调用，异步落盘后回填路径并重新持久化。
  void _persistSentMediaLocally(String messageId, List<Uint8List> images) {
    if (images.isEmpty) return;
    unawaited(
      LocalMediaStore.instance.saveAll(images).then((List<String> paths) {
        if (paths.isEmpty || !mounted) return;
        final int idx = _messages.indexWhere((m) => m.messageId == messageId);
        if (idx < 0) return;
        setState(() {
          _messages[idx] = _messages[idx].copyWith(localMediaPaths: paths);
        });
        unawaited(_store.saveMessage(_messages[idx]).catchError((Object e) {
          debugPrint("[main] 本地图路径落盘失败: $e");
        }));
      }).catchError((Object e) {
        debugPrint("[main] 本地图落盘失败: $e");
      }),
    );
  }

  Future<void> _reportEmbodimentState() async {
    if (!_ws.isConnected || !mounted) return;
    final BuildContext? ctx = _rootNavigatorKey.currentContext;
    final double dpr = ctx != null ? MediaQuery.devicePixelRatioOf(ctx) : 1.0;
    final Map<String, dynamic>? report =
        await SphereEntityController.instance.collectStateReport(dpr);
    if (report == null) return;
    _ws.sendEvent("agent.embodiment.state", report);
  }

  void _syncAgentSphereFromWs(String type, Map<String, dynamic> payload) {
    if (type == "agent.embodiment.command") {
      final String? action = payload["action"]?.toString();
      if (action == "query_state") {
        unawaited(_reportEmbodimentState());
        return;
      }
      AgentSphereMoodBridge.instance.forwardMessage(<String, dynamic>{
        "type": "agent-sphere:command",
        "action": payload["action"],
        if (payload["x"] != null) "x": payload["x"],
        if (payload["y"] != null) "y": payload["y"],
        if (payload["z"] != null) "z": payload["z"],
        if (payload["strength"] != null) "strength": payload["strength"],
        if (payload["screenX"] != null) "screenX": payload["screenX"],
        if (payload["screenY"] != null) "screenY": payload["screenY"],
      });
      return;
    }
    final AgentSpherePatch? patch =
        AgentSphereEmbodimentMapper.mapWsEvent(type, payload);
    if (patch != null) {
      AgentSphereMoodBridge.instance.applyEmbodimentPatch(patch);
    }
  }

  /// WS 连上后的根状态副作用。握手与 `session.init` 已下沉到连接层（见
  /// `WsChatService.shared`），这里只做"重连之后必须重来一遍"的补挂动作。
  void _onWsConnected() {
    SphereEmbodimentMotionBridge.instance.setMainAgentLinked(true);
    // 进程启动信标（2026-11-12）：每次进程的首条连接上报一次启动诊断，
    // 服务端日志可远程判定「断开重连」是崩溃重启还是冻结解冻（免 USB）。
    _maybeSendBootBeacon();
    // 档案自愈（2026-11-12）：每次连上（含断线重连）都补拉一次 agent 档案。
    // 改名广播 identity_renamed 是一次性 trySend，不落 WAL 不重放——登录改绑
    // / 断线窗口里错过的改名，靠这里的幂等 GET 收敛，顶栏名牌不再依赖
    // 「恰好在线的那一下推送」。
    unawaited(_loadAgentProfile());
    // 断线重连后服务端已清 CDP 端点（unbindIfSocket），这里补报，
    // 让共用浏览器桥（比价/下单页面开在内置浏览器）不掉线。
    SharedBrowserHost.instance.announceCdpEndpoint();
    // 共用开启时提前拉起浏览器宿主（否则首次开面板前驱动不存在、
    // 端点永远报不上去）；_start 完成后会自行 announce。
    if (SharedBrowserHost.instance.remoteDebugPort != null) {
      unawaited(SharedBrowserHost.instance.ensureStarted());
    }
    unawaited(_flushScheduleOfflineDeletes());
    // 闹钟服务端对账（2026-10-13）：每次 WS 连上（含断线重连）都拉一次服务端
    // 活跃闹钟补挂本地——建钟那一刻不在线的闹钟由此收敛进本地库。
    if (!kIsWeb &&
        (defaultTargetPlatform == TargetPlatform.android ||
            defaultTargetPlatform == TargetPlatform.iOS)) {
      unawaited(AlarmEngine.instance.syncFromServer());
      // 推送 token 重注册：登录后 effectiveActorId 才是真实身份，连接成功
      // 时补一次（内部按 actorId 去重，同身份不重复上报）。
      unawaited(MobilePushRegistrar.registerIfNeeded());
      // 推送 token 在册自检（2026-11-24 闭环自愈第二条线）：服务端可能已把
      // 死亡 token 清出注册表（厂商回执 result=5），而本进程还活着、内存
      // 去重挡住了重报——每次连接都查一次服务端注册表，自己不在册就强制
      // 重报。离线推送瘫痪（所有弹窗静默消失）由此自我收敛。
      unawaited(_selfHealPushRegistration());
    }
  }

  /// 推送 token 在册自检（2026-11-24）：GET 服务端注册表概览，确认自己的
  /// actorId 还有可用 token 条目；不在册（被回执 prune / 从未成功上报）时
  /// 清掉本地注册状态并立即重新申请上报。与 `push.re_register` 事件互补：
  /// 事件覆盖「token 死时恰好在线」，本自检覆盖「死的时候不在、之后每次
  /// 上线」。
  Future<void> _selfHealPushRegistration() async {
    if (kIsWeb || !Platform.isAndroid && !Platform.isIOS) return;
    final String actorId = ApiConfig.effectiveActorId;
    // 只对注册账号自检（产品规则：所有用户都必须注册，不存在游客推送通道）。
    if (!actorId.contains("@")) return;
    try {
      final Uri uri =
          Uri.parse("${ApiConfig.httpBase}/api/proactivity/push/status");
      final http.Response res =
          await NbHttp.get(uri).timeout(const Duration(seconds: 12));
      if (res.statusCode != 200) return;
      final Map<String, dynamic> body =
          jsonDecode(res.body) as Map<String, dynamic>;
      final List<dynamic> tokens = body["tokens"] as List<dynamic>? ?? const [];
      final bool registered = tokens.any(
        (dynamic e) => e is Map && e["actorId"]?.toString() == actorId,
      );
      if (registered) return;
      debugPrint("[mobile-push] 服务端注册表无本机 token，强制刷新并重报 actorId=$actorId");
      // 服务端已无本机条目（被回执 prune / 从未成功）：清原生缓存并强制向 HMS
      // 重新申请，避免命中旧缓存 token 反复上报（2026-12-31 根修）。
      MobilePushRegistrar.reset(forceRefreshToken: true);
      await MobilePushRegistrar.registerIfNeeded();
    } catch (e) {
      debugPrint("[mobile-push] 在册自检失败（下轮连接再试）: $e");
    }
  }

  /// 上报一次进程启动信标（读盘完成 + WS 已连才算就绪，幂等）。
  ///
  /// 两个触发点：WS 连上、`_bootstrap` 读完「上次存活时刻」。谁后到谁负责发，
  /// 保证 `lastAliveAgeMs` 一定是真实差值而不是 -1。
  void _maybeSendBootBeacon() {
    if (!_bootBeaconReady || !_ws.isConnected) return;
    // 身份变了（安装标识 → 登录账号）就补发一次；同身份不重复发。
    final String actor = ApiConfig.effectiveActorId;
    if (_bootBeaconSent && actor == _bootBeaconActor) return;
    _bootBeaconSent = true;
    _bootBeaconActor = actor;
    unawaited(() async {
      try {
        final bool fgsRunning = await KeepAliveService.isRunning();
        final bool batteryExempt = await KeepAliveService.isBatteryExempt();
        // 通知使用权（2026-11-22 断连诊断补强）：授权后系统会持续绑定本应用
        // 的 NotificationListenerService，进程重要性提升、更不容易被回收。
        // 之前这个状态只在手机桥 session.init 里上报，而手机桥被服务端拒时
        // 字段从未上过线——用户「明明授权了」却无法远程核实。
        bool listenerEnabled = false;
        try {
          listenerEnabled =
              await PhoneCaptureService.instance.isListenerEnabled();
        } catch (_) {
          // 非 Android / 通道未就绪：按未授权处理
        }
        _ws.sendEvent("ws.client_boot", <String, dynamic>{
          "actorId": actor,
          "lastAliveAgeMs": _bootLastAliveAgeMs,
          "fgsRunning": fgsRunning,
          "batteryExempt": batteryExempt,
          "notificationListenerEnabled": listenerEnabled,
          "diagBuild": _kClientDiagBuild,
          "platform": defaultTargetPlatform.name,
          "bootAt": DateTime.now().toIso8601String(),
        });
      } catch (_) {
        // 诊断信标，失败不影响业务
      }
    }());
  }

  Future<void> _sendMessage({String? text, bool isRetry = false}) async {
    if (!_ws.isConnected) {
      _ws.retryConnect();
      if (mounted) {
        ScaffoldMessenger.maybeOf(context)?.showSnackBar(
          const SnackBar(content: Text("正在连接服务器，请稍后再发消息")),
        );
      }
      return;
    }
    // 挂了技能时：输入框内容作为技能参数，拼上技能指令一起发；
    // 需要补参数的技能空着就不发，焦点留在输入框。
    final ComposerSkill? skill =
        (text == null && !isRetry) ? _composerSkill : null;
    if (skill != null &&
        skill.detailRequired &&
        _inputController.text.trim().isEmpty) {
      _inputFocusNode.requestFocus();
      return;
    }
    final String effectiveText = skill == null
        ? (text ?? _inputController.text.trim())
        : skill.compose(_inputController.text);
    if (skill != null) setState(() => _composerSkill = null);

    List<VisionWireFrame>? attachmentFrames;
    if (_pendingGalleryFrames.isNotEmpty) {
      attachmentFrames = List<VisionWireFrame>.from(_pendingGalleryFrames);
      setState(_pendingGalleryFrames.clear);
    }

    if (effectiveText.isEmpty && attachmentFrames == null) {
      return;
    }

    // 豆包式列队发送（2026-09-14）：Agent 处理中收到的新输入不再打断当前轮，
    // 而是排队等待依次处理（服务端 MessageBatchProcessor 同语义，每条独立回复）。
    // 429 退避重发同样走排队：服务端按到达顺序排在已排队消息之后，两端顺序一致。
    final bool isQueued = isRetry || _isAgentProcessing;

    // 新消息一发出就撤掉旧轮次的接续建议（挂旧消息下的助手小泡，过期会诱导误点）。
    if (!isRetry) {
      for (int i = 0; i < _messages.length; i++) {
        if (_messages[i].followUpPrompts == null) continue;
        _messages[i] = _messages[i].copyWith(clearFollowUps: true);
      }
    }

    final int attachCount = attachmentFrames?.length ?? 0;
    final ChatMessage userMessage = ChatMessage(
      messageId: "msg-${DateTime.now().microsecondsSinceEpoch}",
      sessionId: ApiConfig.effectiveActorId,
      role: "user",
      text: effectiveText.isEmpty ? "（见图）" : effectiveText,
      timestamp: DateTime.now(),
      attachmentImageCount: attachCount,
    );

    // 气泡缩略图字节：发送前先记下，气泡一出现就能看到发了哪几张图；
    // sendEvent 失败时配合 _failedUserMessageIds 显示「未发出」。
    if (attachmentFrames != null && attachmentFrames.isNotEmpty) {
      _rememberSentGalleryImages(
        userMessage.messageId,
        <Uint8List>[
          for (final VisionWireFrame f in attachmentFrames)
            _asUint8List(f.bytes),
        ],
      );
    }

    // Phase 2：保存重试文本，供 429 回压时指数退避重发
    _pendingRetryText = effectiveText;
    if (isRetry) {
      // 重试时不重复添加用户消息（首次已添加）
    } else if (isQueued) {
      // 排队入列：活动轮次仍在进行并持有状态行，不重置
      setState(() {
        _messages.add(userMessage);
        _inputController.clear();
        _isAgentProcessing = true;
      });
    } else {
      setState(() {
        _messages.add(userMessage);
        _inputController.clear();
        _isAgentProcessing = true;
        _agentStatusLine = null;
      });
    }
    _notifyAgentProcessingUi(true);
    AgentSphereMoodBridge.instance.listening();
    if (!isRetry) {
      await _store.saveMessage(userMessage);
    }
    // 隐私方案（2026-11-22）：消息已入列后异步落盘用户原图到本机图库。
    if (!isRetry && attachmentFrames != null && attachmentFrames.isNotEmpty) {
      _persistSentMediaLocally(
        userMessage.messageId,
        <Uint8List>[
          for (final VisionWireFrame f in attachmentFrames)
            _asUint8List(f.bytes),
        ],
      );
    }
    final Map<String, dynamic> userMsg = <String, dynamic>{
      "sessionId": ApiConfig.effectiveActorId,
      "messageId": userMessage.messageId,
      "text": effectiveText.isEmpty && attachmentFrames != null
          ? ""
          : effectiveText,
      // 绝对时刻（带 Z）：裸本地时间会被服务端按服务器时区解析
      "timestamp": DateTime.now().toUtc().toIso8601String(),
      // 每条消息随行上报设备时区（零权限成本），跨时区落地立即生效
      "clientClock": await ClientClockService.snapshot(),
    };
    if (attachmentFrames != null && attachmentFrames.isNotEmpty) {
      userMsg["visionFrames"] =
          attachmentFrames.map((VisionWireFrame f) => f.toJson()).toList();
    }
    // 与 session.init 同源：登录邮箱优先，消息落在本账号车道
    userMsg["userId"] = ApiConfig.effectiveActorId;

    // 位置不再随每条消息实时拉取（避免每次发消息都走 GPS + 逆地理）。
    // 改为按需：Agent 需要位置（如 weather.get_local 工具）时服务端下发
    // agent.location_request，客户端响应后实时回传；天气面板也会主动上报缓存。
    userMsg["agentAccessMode"] = "full";

    if (isQueued) {
      // 入队等待：不抢当前活动轮次的 traceId/看门狗/流式缓冲；
      // 服务端开始处理本条时 chat.turn_started 会把它晋级为活动轮次。
      _queuedUserMessageIds.add(userMessage.messageId);
    } else {
      _armAgentReplyWatchdog(userMessage.messageId);

      // v2 阶段 0：本地立即建占位 TurnState，让用户感知到「已发送 / 正在思考」，
      // 不等服务端 chat.turn_started 回来（豆包式即时反馈的关键）。
      _pendingLocalTurn = TurnState(
        traceId: userMessage.messageId,
        sessionId: ApiConfig.effectiveActorId,
        t0: DateTime.now(),
      );
      if (mounted) setState(() {});
    }

    final bool sent = _ws.sendEvent("chat.user_message", userMsg);
    if (!sent) {
      _queuedUserMessageIds.remove(userMessage.messageId);
      _disarmAgentReplyWatchdog();
      ChatTurnController.instance.activeTraceId = null;
      _clearAgentProcessingState();
      if (mounted) {
        setState(() {
          _failedUserMessageIds.add(userMessage.messageId);
        });
        ScaffoldMessenger.maybeOf(context)?.showSnackBar(
          const SnackBar(content: Text("消息未发出：与服务器的连接尚未就绪")),
        );
      }
    }
  }

  /// 「选择型卡片」底部按钮点击处理:
  /// 用户点击选择型卡片上的按钮后的处理流程。
  ///
  /// 设计意图:点击是一个**静默决策**,不应该把按钮 label 当作用户发言
  /// 插到聊天流里(那样会让对话历史显得啰嗦、割裂)。正确的体验是:
  ///   1. 用户点按钮 → 按钮进入「已选」态(视觉反馈由卡片自身完成)
  ///   2. **不在聊天流里追加用户消息气泡**
  ///   3. 直接通过 WS 发送 `chat.user_action` 事件,携带卡片标题/条目摘要
  ///   4. 后端把摘要注入到 user_message 的 text 中,让 Agent 理解
  ///      「用户在 X 卡片上选择了 Y」并**主动产生一条衔接回复**
  ///   5. Agent 的回复作为 assistant 消息正常显示在聊天流
  ///
  /// 与 [_sendMessage] 的区别:
  ///   - 不在 _messages 里追加用户消息
  ///   - 不走输入框(controller)
  ///   - 不发 chat.user_message,改发 chat.user_action(携带 actionId/cardId/variant/payload)
  ///   - 复用「打断当前回复」「置 processing」等通用逻辑,保证按钮与键盘输入在 Agent 端一致
  ///   - [cardData] 由 chat_page 在渲染时绑定,包含 cardId/title/items,
  ///     用于后端审计/埋点精准定位到具体卡片,并让 Agent 理解上下文主动衔接
  /// card.update 落地（与手机端 mobile_chat_controller._applyCardUpdate 同逻辑）：
  /// 按 messageId 找到那条消息，把 text 里的 [AGENT_RESULT_CARD_START] 块和
  /// renderBlocks/replyBlocks 里的 card 块换成新卡。text 是唯一真相源，
  /// 持久化随 saveMessage 自动跟随。
  void _applyCardUpdate(Map<String, dynamic> payload) {
    final String messageId = (payload["messageId"] ?? "").toString();
    if (messageId.isEmpty) return;
    final int idx =
        _messages.indexWhere((ChatMessage m) => m.messageId == messageId);
    if (idx < 0) return;
    final ChatMessage msg = _messages[idx];
    final Object? card = payload["card"];
    if (card is! Map) {
      // 服务端明确报错：卡片停在原态，只提示，不伪造新卡
      final String err = (payload["error"] ?? "").toString().trim();
      if (err.isNotEmpty && mounted) {
        ScaffoldMessenger.maybeOf(context)?.showSnackBar(
          SnackBar(content: Text(err)),
        );
      }
      return;
    }
    final Map<String, dynamic> cardMap = Map<String, dynamic>.from(card);
    final String block =
        "[AGENT_RESULT_CARD_START]\n${jsonEncode(cardMap)}\n[AGENT_RESULT_CARD_END]";
    final RegExp marker =
        RegExp(r"\[AGENT_RESULT_CARD_START\][\s\S]*?\[AGENT_RESULT_CARD_END\]");
    // 与手机端同口径：卡只活在结构化块里，text 是气泡正文。无标记块时不得
    // 把卡 JSON 追加进 text（分泡轮信封只剩卡块、正文回退直读 text，追加即泄漏）。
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
      // v2 信封块优先于旧字段渲染：不一起换新，卡会停在旧态（与手机端
      // _applyCardUpdate 同口径）。
      envelopeBlocks: msg.envelopeBlocks == null
          ? null
          : _swapCardBlock(msg.envelopeBlocks!, cardMap),
    );
    _messages[idx] = replaced;
    _store.saveMessage(replaced).catchError((Object e) {
      debugPrint("[card-update] persist failed: $e");
    });
    if (mounted) setState(() {});
  }

  /// 把块序列里的第一张卡换成新卡；没有卡块就补在末尾（保序，不动文字/媒体）。
  List<Map<String, dynamic>> _swapCardBlock(
    List<Map<String, dynamic>> blocks,
    Map<String, dynamic> cardMap,
  ) {
    final List<Map<String, dynamic>> out = <Map<String, dynamic>>[
      for (final Map<String, dynamic> b in blocks)
        b["type"] == "card" ? <String, dynamic>{...b, "card": cardMap} : b,
    ];
    if (!out.any((Map<String, dynamic> b) => b["type"] == "card")) {
      out.add(<String, dynamic>{"type": "card", "card": cardMap});
    }
    return out;
  }

  Future<void> _handleCardAction(
    AgentResultAction action, {
    required AgentResultData cardData,
    String? messageId,
  }) async {
    // 卡内动作分流（2026-11-06 定稿，与手机端 sendCardAction 同判据）：
    // payload.cardAction 存在 = 走 card.action 通道——服务端只把这张卡原地
    // 换掉，不转写用户消息、不跑模型、消息列表不动（Grok bot 式连续选择）。
    final String cardAction =
        (action.payload["cardAction"] ?? "").toString().trim();
    if (cardAction.isNotEmpty) {
      final String boundId = (messageId ?? "").trim();
      if (!_ws.isConnected) {
        _ws.retryConnect();
        if (mounted) {
          ScaffoldMessenger.maybeOf(context)?.showSnackBar(
            const SnackBar(content: Text("正在连接服务器，请稍后再试")),
          );
        }
        return;
      }
      if (boundId.isEmpty) {
        // 没有消息锚点就无法回写这张卡：宁可不做，也不要错改别的卡
        if (mounted) {
          ScaffoldMessenger.maybeOf(context)?.showSnackBar(
            const SnackBar(content: Text("这张卡已经不在对话里了")),
          );
        }
        return;
      }
      final Map<String, dynamic> data = <String, dynamic>{
        for (final MapEntry<String, dynamic> e in action.payload.entries)
          if (e.key != "cardAction") e.key: e.value,
      };
      final bool sent = _ws.sendCardActionEvent(
        sessionId: ApiConfig.effectiveActorId,
        messageId: boundId,
        actionId: cardAction,
        cardId: cardData.cardId,
        stage: (cardData.extra?["shopping"] is Map)
            ? ((cardData.extra!["shopping"] as Map)["stage"] ?? "").toString()
            : "",
        payload: data,
      );
      if (!sent && mounted) {
        ScaffoldMessenger.maybeOf(context)?.showSnackBar(
          const SnackBar(content: Text("按钮点击未发出：与服务器的连接尚未就绪")),
        );
      }
      return;
    }

    if (!_ws.isConnected) {
      _ws.retryConnect();
      if (mounted) {
        ScaffoldMessenger.maybeOf(context)?.showSnackBar(
          const SnackBar(content: Text("正在连接服务器，请稍后再试")),
        );
      }
      return;
    }
    final String label = action.label.trim();
    if (label.isEmpty) return;

    // 与 _sendMessage 同语义：处理中点击卡片按钮 → 排队，不打断当前轮
    final bool isQueued = _isAgentProcessing;

    // 用一个内部 traceId 关联本轮 Agent 回复(不添加用户消息气泡到 _messages)
    final String actionMessageId =
        "action-${DateTime.now().microsecondsSinceEpoch}";

    if (isQueued) {
      _queuedUserMessageIds.add(actionMessageId);
    } else {
      setState(() {
        _isAgentProcessing = true;
        _agentStatusLine = null;
      });
      _notifyAgentProcessingUi(true);
      AgentSphereMoodBridge.instance.listening();

      _armAgentReplyWatchdog(actionMessageId);

      // 本地占位 TurnState:让用户立即看到「Agent 正在思考衔接回复」反馈
      _pendingLocalTurn = TurnState(
        traceId: actionMessageId,
        sessionId: ApiConfig.effectiveActorId,
        t0: DateTime.now(),
      );
      if (mounted) setState(() {});
    }

    final bool sent = _ws.sendCardAction(
      sessionId: ApiConfig.effectiveActorId,
      messageId: actionMessageId,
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
    if (!sent) {
      _queuedUserMessageIds.remove(actionMessageId);
      _disarmAgentReplyWatchdog();
      ChatTurnController.instance.activeTraceId = null;
      _clearAgentProcessingState();
      if (mounted) {
        ScaffoldMessenger.maybeOf(context)?.showSnackBar(
          const SnackBar(content: Text("按钮点击未发出：与服务器的连接尚未就绪")),
        );
      }
    }
  }

  void _selectTab(int index) {
    setState(() => _tabIndex = index);
  }

  /// 消息面板（站内信）：从右侧滑出收件箱（原好友入口槽位，好友下线后改用）。
  void _openInboxPanel() {
    setState(() {
      _tabIndex = 0;
      _rightPanel = RightPanelKind.inbox;
      _previousSplitRatio = _splitRatio;
      _previousRightPanelWidth = _rightPanelWidth;
      _splitRatio = RightPanelKind.inbox.defaultSplitRatio;
    });
  }

  /// 消息聚合面板入口已删除（2026-10-14）：消息类内容统一后台扫描，agent
  /// 判定有价值后才主动推送，不再提供前端陈列入口。RightPanelKind.messages
  /// 面板分支保留（代码路径仍可达性由服务端事件决定），仅撤 UI 触发点。

  /// 站内信未读：全量快照校准（2026-12-19 改为事件驱动后的兜底/校准入口）。
  ///
  /// 只在以下时机调用：启动一次、WS 重连（补断线期间漏的事件）、回前台、
  /// 点「知道了」置已读后、以及 WS 断开期间的 60s 兜底轮询。
  /// list 一次带回未读数 + 未读标题摘要（灵动岛/角标用），替代原 15s 纯轮询。
  Future<void> _refreshInboxSnapshot() async {
    final inboxResult = await _inboxApi.list(limit: 50);
    if (inboxResult.ok) {
      // 网络恢复的旁路信号：HTTP 能通说明链路已恢复，此时 WS 若还断着就
      // 立即补连（否则要等指数退避/心跳判死，用户会长时间看到「正在重连」）。
      // ensureConnected 内部幂等：连接中空转；已连但入站陈旧时才会重建。
      _ws.ensureConnected();
    }
    if (inboxResult.ok && mounted) {
      final InboxSnapshot? snapshot = inboxResult.value;
      _inboxState.applySnapshot(
        snapshot?.messages ?? const <InboxMessageItem>[],
        unreadCount: snapshot?.unreadCount ?? 0,
      );
      _publishInboxState();
    }
  }

  /// 把 [_inboxState] 镜像到侧栏角标 + 灵动岛。
  void _publishInboxState() {
    if (!mounted) return;
    setState(() => _inboxUnread = _inboxState.unreadCount);
    IslandRealFeeds.setInboxUnread(
      _inboxState.unreadCount,
      unreadTitles: _inboxState.unreadTitles,
    );
  }

  void _startInboxAndLiveness() {
    _stopInboxAndLiveness();
    _refreshInboxSnapshot();
    unawaited(_touchAliveBeacon());
    _ensureKeepAliveHealthy();
    // 60s 本地探活：只写存活信标 + 保活自检，不发任何网络请求。
    _livenessTimer = Timer.periodic(const Duration(seconds: 60), (_) {
      unawaited(_touchAliveBeacon());
      _ensureKeepAliveHealthy();
    });
    // 事件驱动为主：WS 在线时完全靠推送更新角标；只有 WS 断开期间才轮询兜底。
    if (!_ws.isConnected) _startInboxFallbackPolling();
  }

  /// WS 断开期间兜底轮询（60s）：覆盖「推送断了但 HTTP 还能通」的窗口；
  /// WS 一恢复（或轮询发现自己已连上）立即停。
  void _startInboxFallbackPolling() {
    if (_inboxFallbackTimer != null) return;
    _inboxFallbackTimer = Timer.periodic(const Duration(seconds: 60), (_) {
      if (_ws.isConnected) {
        _stopInboxFallbackPolling();
        return;
      }
      unawaited(_refreshInboxSnapshot());
    });
  }

  void _stopInboxFallbackPolling() {
    _inboxFallbackTimer?.cancel();
    _inboxFallbackTimer = null;
  }

  /// 保活自愈（约 60s 一次）：前台服务被厂商 ROM 回收后，进程很快会再次被
  /// 冻结——Dart 心跳停摆、服务端按心跳超时踢链，用户看到的就是「用着用着
  /// 就断了/重连」。回前台 resumed 只会补一次，这里在应用存活期间也周期兜底；
  /// start 幂等（服务在跑就是空转），判断依据来自原生真实运行态。
  void _ensureKeepAliveHealthy() {
    if (kIsWeb || !(Platform.isAndroid || Platform.isIOS)) return;
    unawaited(() async {
      try {
        if (await KeepAliveService.isRunning()) return;
        await KeepAliveService.start();
      } catch (_) {
        // 保活修补失败不影响业务；回前台还会再试一次。
      }
    }());
  }

  /// 存活心跳落盘（60s 一次，由本地探活定时器驱动）：进程被冻结/杀死后，
  /// 这个时间戳就停在最后一刻，下次启动读差值即可远程区分「崩溃」与「冻结」。
  Future<void> _touchAliveBeacon() async {
    await _writeAliveBeaconNow();
  }

  /// 无视节流立即写一次存活时刻（切后台/退出路径用）。
  Future<void> _writeAliveBeaconNow() async {
    try {
      await _store.savePreference(
          _kLastAlivePrefKey, DateTime.now().millisecondsSinceEpoch);
    } catch (_) {
      // 诊断辅助写入，失败不影响业务
    }
  }

  void _stopInboxAndLiveness() {
    _inboxFallbackTimer?.cancel();
    _inboxFallbackTimer = null;
    _livenessTimer?.cancel();
    _livenessTimer = null;
  }

  /// 日程入口：不再弹出居中弹窗，而是与好友/消息/设备一致，从右侧滑出 split 双栏面板
  void _openSchedulePanel() {
    setState(() {
      _tabIndex = 0;
      _rightPanel = RightPanelKind.schedule;
      // 保存当前 splitRatio，关闭时恢复
      _previousSplitRatio = _splitRatio;
      // 保存 side 模式下的原右面板宽度，关闭时恢复
      _previousRightPanelWidth = _rightPanelWidth;
      _splitRatio = RightPanelKind.schedule.defaultSplitRatio;
    });
  }

  /// 图片预览入口：媒体卡点击 → 在右侧双栏中打开大图预览。
  ///
  /// 手机端（窄屏）没有右侧双栏，直接推全屏查看页。注意手机端根壳不在
  /// 嵌套 MaterialApp 的导航器内，必须用 [_mobileMainNavigatorKey] 的
  /// context 推路由（正常情况下 MobileHomePage initState 会覆盖本 handler）。
  void _openImagePreview(ImagePreviewSnapshot item) {
    if (MediaQuery.sizeOf(context).width < kWideLayoutBreakpoint) {
      final BuildContext? navCtx = _mobileMainNavigatorKey.currentContext;
      if (navCtx != null) {
        final List<String> urls =
            (item.gallery != null && item.gallery!.isNotEmpty)
                ? item.gallery!
                : <String>[item.url];
        unawaited(showImagePreviewFullScreenFromUrls(
          navCtx,
          urls: urls,
          index: item.index < urls.length ? item.index : 0,
          source: item.source,
        ));
      }
      return;
    }
    setState(() {
      _tabIndex = 0;
      _imagePreview = item;
      _rightPanel = RightPanelKind.imagePreview;
      _previousSplitRatio = _splitRatio;
      _previousRightPanelWidth = _rightPanelWidth;
      _splitRatio = RightPanelKind.imagePreview.defaultSplitRatio;
    });
  }

  /// 视频播放入口：视频卡点击 → 右侧双栏 WebView2 内联播放。
  void _openVideoPreview(VideoPreviewSnapshot item) {
    setState(() {
      _tabIndex = 0;
      _videoPreview = item;
      _rightPanel = RightPanelKind.videoPreview;
      _previousSplitRatio = _splitRatio;
      _previousRightPanelWidth = _rightPanelWidth;
      _splitRatio = RightPanelKind.videoPreview.defaultSplitRatio;
    });
  }

  /// 内容详情入口：详情卡（科技新闻等长内容折叠卡）点击 →
  /// 复用右侧双面板继续展示完整内容（书签导航 + markdown 正文）。
  /// 窗口过窄无法分栏时回退为居中弹窗，保证功能可达。
  void _openContentSummaryPanel(ContentSummaryDataV2 summary) {
    if (MediaQuery.sizeOf(context).width < kWideLayoutBreakpoint) {
      unawaited(ContentSummaryDetailModal.show(context, summary));
      return;
    }
    setState(() {
      _tabIndex = 0;
      _contentSummary = summary;
      _rightPanel = RightPanelKind.contentSummary;
      _previousSplitRatio = _splitRatio;
      _previousRightPanelWidth = _rightPanelWidth;
      _splitRatio = RightPanelKind.contentSummary.defaultSplitRatio;
    });
  }

  /// 行程规划入口：行程卡(travel_itinerary)点击 / autoOpen → 打开行程规划。
  ///
  /// 打开方式按平台分流（2026-10-12 收敛）：
  ///   - Android / iOS：**原生行程页**（TravelPlanMobilePage，纯 Flutter
  ///     实现）。应用内浏览器路径已退役——行程界面直接做在 App 里。
  ///   - Windows 桌面：**只走独立系统窗口**（spawn 子进程，页面 = 服务端
  ///     /travel-map/desktop 的「行迹」桌面版，与设计稿 1:1）。此前桌面首选
  ///     「本机 server 页面 + 系统浏览器」，于是同一张卡会先弹独立窗口、
  ///     又开一个浏览器标签页——两条路并存是用户报的「两种打开方式」。
  ///     常用工具「行程」入口则打开**应用内**行程归档页（见 _openTravelArchive），
  ///     独立窗口链路保持不变。
  void _openTravelPlanPanel(AgentResultData data) {
    unawaited(_openTravelPlanWindow(data));
  }

  Future<void> _openTravelPlanWindow(AgentResultData data) async {
    if (!kIsWeb && (Platform.isAndroid || Platform.isIOS)) {
      // 手机端：原生行程页（2026-10-12 起替代应用内浏览器）
      final BuildContext? navCtx = _rootNavigatorKey.currentContext;
      if (navCtx != null && navCtx.mounted) {
        await TravelPlanMobilePage.show(
          navCtx,
          plan: TravelPlanData.from(data),
        );
        return;
      }
      // navCtx 不可用（极罕见）：落回桌面分支——Windows 窗口启动在
      // 移动端会失败，最终退到下方应用内全屏页兜底。
    }
    // 桌面（以及手机端浏览器不可用）：独立子进程窗口
    final bool opened = await TravelPlanWindowLauncher.open(data);
    if (opened) {
      if (!mounted) return;
      setState(() => _tabIndex = 0); // 主窗口聚焦时，行程卡就在聊天页眼前
      return;
    }
    // 独立窗口不可用（非 Windows / spawn 失败）：退回窗口内全屏页
    final BuildContext? navCtx = _rootNavigatorKey.currentContext;
    if (navCtx == null || !navCtx.mounted) return;
    Navigator.of(navCtx).push<void>(
      MaterialPageRoute<void>(
        builder: (BuildContext context) => TravelPlanFullscreenPage(data: data),
      ),
    );
  }

  /// 常用工具「图库」入口：全屏路由打开图库工作台（3D 照片墙 + 2D 管理视图）。
  /// 2026-09-29 起图库退出一级 tab（侧栏只留「对话」）：右面板窄栏放不下
  /// 照片墙，改走全屏路由，页内返回按钮退出。
  void _openGalleryPanel() {
    final BuildContext? navCtx = _rootNavigatorKey.currentContext;
    if (navCtx == null || !navCtx.mounted) return;
    unawaited(GalleryWorkbenchPage.show(navCtx));
  }

  /// 常用工具「行程」入口：全屏路由打开应用内行程归档页。
  /// 对话中创建过的行程（服务端 data/travel-plans 落盘）都在这里沉淀，
  /// 点条目回看详情：桌面 = 应用内 WebView 面板，手机 = 原生行程页。
  ///
  /// [seedMessage]：主对话识别到规划意图时把原话交接过来，进页即自动发起会话。
  void _openTravelArchive({String? seedMessage}) {
    final BuildContext? navCtx = _rootNavigatorKey.currentContext;
    if (navCtx == null || !navCtx.mounted) return;
    unawaited(TravelPlanArchivePage.show(
      navCtx,
      seedMessage: seedMessage,
      agentName: _agentName,
    ));
  }

  /// 常用工具「浏览器」入口：打开用户与 Agent 共用的内嵌浏览器面板。
  /// 幂等：面板已开时直接返回（避免重复保存 _previousSplitRatio，
  /// 关面板时会恢复到错误的原始比例）。
  void _openBrowserPanel() {
    if (_tabIndex == 0 && _rightPanel == RightPanelKind.browser) return;
    setState(() {
      _tabIndex = 0;
      _rightPanel = RightPanelKind.browser;
      // 保存当前 splitRatio，关闭时恢复
      _previousSplitRatio = _splitRatio;
      // 保存 side 模式下的原右面板宽度，关闭时恢复
      _previousRightPanelWidth = _rightPanelWidth;
      _splitRatio = RightPanelKind.browser.defaultSplitRatio;
    });
  }

  /// 浏览器承载的工具族：真实操作直接发生在共用内置浏览器里。
  /// 2026-10-28 用户明确：这些工具调用**不在主界面渲染「进行时」卡片**，
  /// 直接打开内置浏览器面板展示真实操作。
  bool _isBrowserRenderedTool(String tool) {
    const List<String> prefixes = <String>[
      "shared_browser",
      "agent_browser",
      "browser.",
      "browser_",
      "shopping.compare",
      "shopping.order",
      "shopping.pay",
    ];
    for (final String p in prefixes) {
      if (tool.startsWith(p)) return true;
    }
    return false;
  }

  /// Agent 主页入口：光球头像单击 / 右侧面板动态区 → 与日程/消息一致，
  /// 从右侧滑出主页 split 双栏面板（聊天在左、主页在右，可拖拽调宽）。
  /// 窄窗口（< kWideLayoutBreakpoint）无双栏布局，退化为全屏路由页保证可达。
  void _openAgentHomePanel() {
    if (MediaQuery.sizeOf(context).width < kWideLayoutBreakpoint) {
      final BuildContext? navCtx = _rootNavigatorKey.currentContext;
      if (navCtx != null && navCtx.mounted) {
        unawaited(AgentHomePage.show(navCtx));
      }
      return;
    }
    setState(() {
      _tabIndex = 0;
      _rightPanel = RightPanelKind.agentHome;
      // 保存当前 splitRatio，关闭时恢复
      _previousSplitRatio = _splitRatio;
      // 保存 side 模式下的原右面板宽度，关闭时恢复
      _previousRightPanelWidth = _rightPanelWidth;
      _splitRatio = RightPanelKind.agentHome.defaultSplitRatio;
    });
  }

  /// 桌面数字人头像入口：从右侧滑出 Agent 专属 split 面板（聊天在左）。
  /// 2026-12-04 用户改口：面板内容从「一大个数字人」换成与手机端同构的
  /// Agent 页（头像+铅笔换头像 / 名字 / 人设·记忆·画像卡）。
  /// 头像/面板只在桌面端上线；窄窗口下不提供入口（头部组件也不渲染）。
  void _openDigitalHumanPanel() {
    if (MediaQuery.sizeOf(context).width < kWideLayoutBreakpoint) return;
    setState(() {
      _tabIndex = 0;
      _rightPanel = RightPanelKind.digitalHuman;
      _previousSplitRatio = _splitRatio;
      _previousRightPanelWidth = _rightPanelWidth;
      _splitRatio = RightPanelKind.digitalHuman.defaultSplitRatio;
    });
  }

  // ═══════════════════════════════════════════════════════════
  // 任务面回执（chat.task_update / chat.task_cancel）
  // ═══════════════════════════════════════════════════════════

  /// 处理任务面生命周期广播（2026-09-09 仿扣子形态改造）。
  ///
  /// 回执气泡已整体移除：任务过程反馈收进输入框上方状态条
  /// （`TaskPlaneState` 计数驱动「N 个任务后台进行中」），任务结果由
  /// chat.assistant_done(source=task_plane) 以普通 assistant 消息直接落进对话流，
  /// 落位即终态——对话流里不再出现「已在后台办理/已完成」等过程回执。
  void _handleTaskPlaneUpdate(Map<String, dynamic> payload) {
    final String taskId = payload["taskId"]?.toString() ?? "";
    final String state = payload["state"]?.toString() ?? "";
    if (taskId.isEmpty || state.isEmpty) return;

    final bool changed = _taskPlaneState.applyLifecycle(
      taskId: taskId,
      state: state,
    );
    if (changed && mounted) {
      setState(() {});
    }
  }

  /// 取消后台任务（回执 hover 取消入口）：与「发送新消息打断前台回复」
  /// 语义分离——本事件只作用于任务面的这条任务，不影响当前对话轮次。
  void _cancelBackgroundTask(String taskId) {
    if (taskId.isEmpty) return;
    _ws.sendEvent("chat.task_cancel", <String, dynamic>{
      "sessionId": ApiConfig.effectiveActorId,
      "taskId": taskId,
    });
  }

  /// 任务面结果落位（chat.assistant_done + source=task_plane，含离线 outbox 重放）。
  ///
  /// 结果以独立 assistant 消息入列（只含结果本体，归属由任务回执与
  /// thread 任务记录承接），
  /// 不触碰前台轮次的任何状态；落位后移除该任务的过程回执——回执只为
  /// 「进行中」提供状态屏，真正的结果消息接管后回执即完成使命。
  Future<void> _handleTaskPlaneResultDone(Map<String, dynamic> payload) async {
    final String messageId = payload["messageId"]?.toString() ??
        "assistant-task-${DateTime.now().microsecondsSinceEpoch}";
    final String finalText =
        _sanitizeAssistantVisibleText(payload["finalText"]?.toString() ?? "");
    // 后台任务结果里的正文内嵌图同样即预热（2026-12-19）：任务面产出的
    // 行程/图文结果与前台轮次共用同一套媒体缓存链路。
    warmIncomingTextMedia(finalText);
    _dismissTaskReceiptForMessage(messageId);
    // 媒体卡片（2026-09-09）：照片/视频任务的后台执行结果随 done 携带结构化卡片，
    // 与前台轮次的 mediaCards 同构——没有它照片任务只剩文字描述。
    final List<Map<String, dynamic>>? mediaCardsFromPayload =
        payload["mediaCards"] is List
            ? (payload["mediaCards"] as List)
                .whereType<Map<String, dynamic>>()
                .toList()
            : null;
    // 结构化摘要卡（CONTENT_SUMMARY 通道迁移）：任务面 done 与前台轮次同构。
    final Map<String, dynamic>? summaryCardFromPayload =
        payload["summaryCard"] is Map<String, dynamic>
            ? payload["summaryCard"] as Map<String, dynamic>
            : null;
    // 回复信封块：任务面 done 与前台轮次同构，服务端已把卡片标记确定性拆成
    // text/card 序列（行程卡收尾独立成块）——优先按 blocks 渲染，
    // 消除文本解析漂移导致的漏卡。
    final List<Map<String, dynamic>>? replyBlocksFromPayload = payload["blocks"]
            is List
        ? (payload["blocks"] as List).whereType<Map<String, dynamic>>().toList()
        : null;
    // v2 统一信封块（P4，2026-11-10 桌面端接入，对齐前台轮次）：非 v2 帧为 null。
    final List<Map<String, dynamic>>? envelopeBlocksFromPayload =
        extractEnvelopeBlocks(payload);
    // 任务面回复同样不能按「正文为空」判空：图片任务常只有 mediaCards、
    // 卡片任务只有 replyBlocks —— 都是有效回复（2026-12-06）。
    if (finalText.trim().isEmpty &&
        (mediaCardsFromPayload == null || mediaCardsFromPayload.isEmpty) &&
        summaryCardFromPayload == null &&
        replyBlocksFromPayload == null &&
        envelopeBlocksFromPayload == null) {
      return;
    }
    final int? idx = _messageIndexById(messageId);
    final ChatMessage message = ChatMessage(
      messageId: messageId,
      sessionId: ApiConfig.effectiveActorId,
      role: "assistant",
      text: finalText,
      timestamp: (idx != null && idx < _messages.length)
          ? _messages[idx].timestamp
          : DateTime.now(),
      mediaCards: mediaCardsFromPayload,
      summaryCard: summaryCardFromPayload,
      replyBlocks: replyBlocksFromPayload,
      envelopeBlocks: envelopeBlocksFromPayload,
    );
    void apply() {
      if (idx != null && idx < _messages.length) {
        _messages[idx] = message;
        _assistantMessageIndexById[messageId] = idx;
      } else {
        _messages.add(message);
        _assistantMessageIndexById[messageId] = _messages.length - 1;
      }
    }

    if (mounted) {
      setState(apply);
    } else {
      apply();
    }
    await _store.saveMessage(message).catchError((Object e) {
      debugPrint("[chat] task plane result saveMessage failed: $e");
    });
    // 行程卡预热（2026-09-25）：任务面是旅游规划的主车道——结果落位后把
    // 行程载荷预注入规划窗口（常驻换载或隐藏拉起），点「打开行程规划」零等待。
    // 与前台轮次 done 分支的预热同款；只认 blocks 里的行程卡（text 已被
    // 服务端收口，标记仍在，双路解析等价，这里走 blocks 与渲染同源）。
    final Map<String, dynamic>? travelCardJson =
        (replyBlocksFromPayload ?? const <Map<String, dynamic>>[])
            .where((b) => b["type"]?.toString() == "card")
            .map((b) => b["card"] as Map<String, dynamic>?)
            .firstWhere(
              (c) => c?["cardType"]?.toString() == "travel_itinerary",
              orElse: () => null,
            );
    if (travelCardJson != null) {
      unawaited(TravelPlanWindowLauncher.warm(
          AgentResultData.fromJson(travelCardJson)));
    }
  }

  /// 按结果 messageId（`assistant-task-<taskId>`）定位并移除对话流内的过程回执。
  void _dismissTaskReceiptForMessage(String resultMessageId) {
    if (!resultMessageId.startsWith("assistant-task-")) return;
    final String taskId = resultMessageId.substring("assistant-task-".length);
    final String? receiptId = _taskReceiptMessageIdByTaskId.remove(taskId);
    _taskPlaneState.remove(taskId);
    if (receiptId == null || !mounted) return;
    final int? idx = _messageIndexById(receiptId);
    if (idx == null || idx >= _messages.length) return;
    setState(() {
      _messages.removeAt(idx);
      _rebuildAssistantIndex();
    });
  }

  /// 删除「一整轮对话」：本轮 user 提问 + 归属于本轮的回复气泡（正文、工具/
  /// 思考过程、分泡、卡片回执、后台任务回执……）。
  ///
  /// 归属按消息 id 里的轮次锚点判定（[turnAnchorOfMessage]），不再按「user 到
  /// 下一条 user」的位置窗口切：主动推送 / 睡前备忘 / 决策卡夹在这一轮里时不带
  /// 锚点、不属于任何一轮，之前会被整段扫掉，连带删掉用户没点的消息。
  /// 点在没有归属的消息（主动推送本身）上时只摘这一条，服务端线程本就没有它。
  ///
  /// 服务端：旧实现发 `chat.clear_history`（= clearAllMemoryForActor，删一条
  /// 等于清空整个会话线程 + 全部 Agent 记忆）；现在改调
  /// `/api/chat-data/delete-turn` 精准摘除这一轮，其余历史与记忆原样保留。
  Future<void> _deleteTurn(String messageId) async {
    final int clickedIdx =
        _messages.indexWhere((ChatMessage m) => m.messageId == messageId);
    if (clickedIdx < 0) return;

    // 轮次锚点：user 消息自身即锚；assistant 气泡从 id 内嵌的 trace 取锚。
    final String? anchorId = turnAnchorOfMessage(_messages[clickedIdx]);
    final List<String> turnIds =
        turnMessageIdsFor(_messages[clickedIdx], _messages);

    // 删的是正在进行的这一轮 → 先掐断，否则迟到的 chunk / done 会把刚删掉的
    // 气泡重新插回列表（按 messageId 找不到就当新消息重建）。
    final String? activeTraceId = ChatTurnController.instance.activeTraceId;
    if (anchorId != null && activeTraceId == anchorId) {
      _cancelCurrentTurn();
    }

    for (final String id in turnIds) {
      await _store.deleteMessage(id);
    }

    // 服务端精准删除这一轮（不清空整个会话上下文 / Agent 记忆）。
    // 主动消息（明日预览 / 提醒 / 主动触达）不属于任何一轮，但它的气泡 id 就是
    // 服务端对话历史（WAL）里的 messageId（2026-12-13 统一消息身份）：按 id 删，
    // 其他设备同步时按同一个 id 移除；不带正文，避免误删同文的其他消息。
    if (anchorId != null) {
      final int anchorIdx =
          _messages.indexWhere((ChatMessage m) => m.messageId == anchorId);
      unawaited(_notifyServerDeleteTurn(
        anchorId,
        anchorIdx >= 0 ? _messages[anchorIdx].text : null,
        messageIds: turnIds,
      ));
    } else {
      unawaited(_notifyServerDeleteTurn(messageId, null, messageIds: turnIds));
    }

    if (!mounted) return;
    final Set<String> removedIds = turnIds.toSet();
    setState(() {
      _messages
          .removeWhere((ChatMessage m) => removedIds.contains(m.messageId));
      // 本轮可能挂着后台任务回执 / 排队中的追问，一并清索引，避免删完后
      // 回执按 messageId 找不到宿主消息、排队集合里残留已消失的 id。
      _taskReceiptMessageIdByTaskId
          .removeWhere((String _, String mid) => removedIds.contains(mid));
      _queuedUserMessageIds.removeAll(removedIds);
      _failedUserMessageIds.removeAll(removedIds);
      // 重建索引：被删除位置之后的索引全部前移
      _rebuildAssistantIndex();
    });
  }

  /// 通知服务端摘除这一轮对话（失败不打断本地删除：本地已删，服务侧未命中不影响 UI）。
  ///
  /// 带上 [userText] 是为了服务端能兜底定位「本功能上线前落盘的旧轮次」——那些消息当年
  /// 没有把 messageId 落盘，服务端重启后按 id 找不到，只能按原文唯一命中来定位。
  ///
  /// 服务端未命中会打日志：`message_not_found` 意味着服务端线程里已经没有这一轮
  /// （已被上下文窗口裁掉，或该轮早于落盘窗口）——语义上仍是「已删掉」；
  /// 而 `session_not_found` 才是异常，说明这次删除没落到服务端，需要查路由/会话 id。
  Future<void> _notifyServerDeleteTurn(
    String userMessageId,
    String? userText, {
    List<String>? messageIds,
  }) async {
    try {
      final http.Response res = await NbHttp.post(
        Uri.parse("${ApiConfig.httpBase}/api/chat-data/delete-turn"),
        headers: <String, String>{
          "Content-Type": "application/json",
          ...AccessCredentialStore.instance.authHeaders,
        },
        body: jsonEncode(<String, dynamic>{
          "sessionId": ApiConfig.effectiveActorId,
          "messageId": userMessageId,
          if (messageIds != null && messageIds.isNotEmpty)
            "messageIds": messageIds,
          if (userText != null && userText.trim().isNotEmpty)
            "text": userText.trim(),
        }),
      ).timeout(const Duration(seconds: 10));
      if (res.statusCode != 200) {
        debugPrint("[chat] delete-turn HTTP ${res.statusCode}: ${res.body}");
        return;
      }
      final Object? decoded = jsonDecode(res.body);
      if (decoded is Map && decoded["ok"] != true) {
        debugPrint("[chat] delete-turn 服务端未命中: reason=${decoded["reason"]}");
      }
    } catch (e) {
      // 服务端不可达：本地删除已生效，忽略（下次对话由线程自然重建）
      debugPrint("[chat] delete-turn 请求失败: $e");
    }
  }

  /// 删除从某条消息起之后的所有消息（含该条）—— 本地 + 服务端同步
  Future<void> _deleteMessagesFrom(String fromMessageId) async {
    final int fromIdx =
        _messages.indexWhere((ChatMessage m) => m.messageId == fromMessageId);
    if (fromIdx < 0) return;

    // 批量删除 store 中对应的消息
    for (int i = fromIdx; i < _messages.length; i++) {
      await _store.deleteMessage(_messages[i].messageId);
    }
    // 通知服务端同步清除 ChatThreadStore
    _ws.sendEvent("chat.clear_history", <String, dynamic>{
      "sessionId": ApiConfig.effectiveActorId,
    });
    setState(() {
      _messages.removeRange(fromIdx, _messages.length);
      _rebuildAssistantIndex();
    });
  }

  /// 跨端历史回填：GET /api/chat-data/history?full=1&afterSeq=N 从服务端 turn WAL
  /// （聊天记录权威源）反解完整转史，按轮合并进当前聊天流并逐条落本地
  /// Isar（下次启动直接命中）。
  ///
  /// 序号增量同步（2026-12-13，对齐主流 IM，与手机端 mobile_chat_controller 同一份
  /// 游标实现，见 server_history_sync.dart）：本地持久化上次同步到的服务端序号，
  /// 之后只拉序号更大的整轮，hasMore 时连续追平；无游标才全量。服务端下发的
  /// 删除 / 清空标记一并应用到本机。
  ///
  /// 与手机端的 _pullServerHistory/_mergeServerTurns 同一套锚定去重语义：
  /// - 锚 = 用户消息：clientMessageId 命中 / 用户原文精确命中 / 纯图占位
  ///   （服务端「（用户发送了…」↔ 本地「（见图）」）→ 整轮跳过，
  ///   分泡/塌缩形态差异不再制造双份；
  /// - 无锚孤儿助手消息按正文包含关系去重后按时间戳落位插入。
  Future<void> _pullServerHistoryIntoStream() async {
    // 手机端不走桌面通道（2026-12-14 根修：「重装后首次登录历史全空」根因）：
    // 手机可见的对话流由 MobileChatController 的同步状态机负责，这条通道只把
    // 消息合并进手机上看不到的 _messages 桶，却与手机端共用同一份 afterSeq
    // 游标（chat_wal_after_seq:<actor>）。登录时两条通道并发全量拉取：本通道
    // 先到、把游标推到最新并落盘，手机控制器随后读到已推进的游标只做增量，
    // 服务端无新序号 → 拿到空 → 整场会话对话历史都是空的；重启后本地盘（已由
    // 本通道写满 Isar）才把它补上，表现为「第一次没有、第二次才有」。
    if (_isMobile) return;
    // 凭据就绪门（2026-12-13 根修）：账号级同步必须等本机凭据加载完成。
    // 冷启动凭据未就绪时请求会以 guest 身份被服务端裁决（数据与账号隔离），
    // 拿到「200 + 空」——桌面端虽无一次性闸门、下次触发会补拉，但仍会
    // 白拉且可能把 guest 空态渲染进对话流。身份相关的 actorId 必须在
    // 凭据就绪后再取值。
    await AccessCredentialStore.instance.ensureLoaded();
    final String actorId = ApiConfig.effectiveActorId;
    if (actorId.isEmpty) return;
    try {
      final String cursorKey = historySeqCursorPrefKey(actorId);
      int? afterSeq =
          readHistorySeqCursor(await _store.getPreference(cursorKey));
      // 两向同步（2026-12-21，对齐主流 IM）：首屏只取最近一页，更早的历史由
      // 用户上滑逐页翻（[_loadOlderHistoryIntoStream]）。本地已有数据 + 键值
      // 游标时直接以本地为准、只补前进增量；本地空（换设备/重装）或还没游标
      // （从单向下拉的旧版本升级）才补一次首屏。
      final String olderKey = historyOldestCursorPrefKey(actorId);
      final HistoryOlderCursor? storedOlder =
          HistoryOlderCursor.decode(await _store.getPreference(olderKey));
      final bool needFirstPage = _messages.isEmpty || storedOlder == null;
      _historyOlderCursor = storedOlder;
      final Object? storedHasMore =
          await _store.getPreference(_historyOlderHasMoreKey(actorId));
      _historyHasMoreOlder = storedOlder != null &&
          (storedHasMore is int
              ? storedHasMore != 0
              : storedHasMore == true || storedHasMore == "1");
      final List<dynamic> raw = <dynamic>[];
      final Set<String> deletedTurnIds = <String>{};
      int clearedAt = 0;
      bool resynced = false;
      bool firstPageDone = !needFirstPage;
      // 首屏 1 页 + 前进增量最多 historySyncMaxPages 页。
      for (int page = 0; page < historySyncMaxPages + 1; page++) {
        final bool tailPage = !firstPageDone;
        final Uri uri = Uri.parse("${ApiConfig.httpBase}/api/chat-data/history")
            .replace(queryParameters: <String, String>{
          "userId": actorId,
          "limit":
              "${tailPage ? historyFirstPageLimit : historyForwardPageLimit}",
          "full": "1",
          if (!tailPage && afterSeq != null) "afterSeq": "$afterSeq",
        });
        final http.Response res =
            await NbHttp.get(uri).timeout(const Duration(seconds: 15));
        if (res.statusCode != 200) return;
        final Map<String, dynamic> body =
            jsonDecode(res.body) as Map<String, dynamic>;
        // 身份回执校验（2026-12-13 根修，与手机端同口径）：服务端按凭据
        // 裁决身份并在响应里回显 actorId。与本机期望身份不一致（典型：
        // 凭据未就绪被裁决成 guest）说明拉到的不是当前身份的历史——
        // 跳过本次回填，等凭据/触发面恢复后再补。桌面端无闸门，return
        // 即重试；旧服务端不下发 actorId 时空串跳过校验（兼容）。
        final String expectedActor = (AccessCredentialStore
                    .instance.hasCredentials &&
                (AccessCredentialStore.instance.userId?.isNotEmpty ?? false))
            ? AccessCredentialStore.instance.userId!
            : ApiConfig.effectiveActorId;
        final String echoedActor = body["actorId"]?.toString() ?? "";
        if (echoedActor.isNotEmpty && echoedActor != expectedActor) {
          debugPrint(
            "[chat] 历史响应身份回执不一致，跳过本次回填: "
            "expected=$expectedActor actual=$echoedActor",
          );
          // 遥测（2026-12-13 P1）：与手机端同一事件名，面板按端聚合。
          ClientEventTelemetry.track(
            "history_identity_mismatch",
            props: <String, Object>{"kind": "desktop_main"},
          );
          return;
        }
        final HistorySyncEnvelope env = parseHistorySyncEnvelope(body);
        // 服务端历史被重置（本机游标越过服务端最新序号）：作废游标，重新取首屏。
        if (env.resync && !resynced) {
          resynced = true;
          afterSeq = null;
          raw.clear();
          firstPageDone = false;
          await _store.savePreference(cursorKey, 0);
          continue;
        }
        raw.addAll(body["messages"] as List<dynamic>? ?? const <dynamic>[]);
        deletedTurnIds.addAll(env.deletedTurnIds);
        if (env.clearedAt > clearedAt) clearedAt = env.clearedAt;
        final int? nextAfterSeq = env.nextAfterSeq;
        if (tailPage) {
          // 旧服务端兼容（灰度期，2026-12-21，与手机端同口径）：响应里没有
          // hasMoreOlder 说明服务端还没上分页能力，只回最近一页会让换设备/
          // 清数据后「只剩最近 30 条」。用一次「从头窗口」兜底补齐；新服务端
          // 不会走这里。
          if (!body.containsKey("hasMoreOlder")) {
            // 尾部页与「从头窗口」必然重叠；按行身份键去重，既保住尾部页
            // （存量超过兜底窗口上限时窗口覆盖不到最新的尾部）又不重复。
            final Set<String> legacySeen = <String>{
              for (final dynamic row in raw)
                if (row is Map<String, dynamic>) historyRowDedupeKey(row),
            };
            int legacyAfterSeq = 0;
            for (int i = 0; i < historySyncMaxPages; i++) {
              final Uri legacyUri =
                  Uri.parse("${ApiConfig.httpBase}/api/chat-data/history")
                      .replace(queryParameters: <String, String>{
                "userId": actorId,
                "limit": "$historyForwardPageLimit",
                "full": "1",
                "afterSeq": "$legacyAfterSeq",
              });
              final http.Response legacyRes = await NbHttp.get(legacyUri)
                  .timeout(const Duration(seconds: 15));
              if (legacyRes.statusCode != 200) break;
              final Map<String, dynamic> legacyBody =
                  jsonDecode(legacyRes.body) as Map<String, dynamic>;
              // 与主循环同口径：兜底请求也要过身份回执校验，避免把别的
              // 身份的窗口写进当前对话流。
              final String legacyActor =
                  legacyBody["actorId"]?.toString() ?? "";
              if (legacyActor.isNotEmpty && legacyActor != expectedActor) {
                break;
              }
              final List<dynamic> legacyRows =
                  legacyBody["messages"] as List<dynamic>? ?? const <dynamic>[];
              for (final dynamic legacyRow in legacyRows) {
                if (legacyRow is! Map<String, dynamic>) continue;
                if (!legacySeen.add(historyRowDedupeKey(legacyRow))) continue;
                raw.add(legacyRow);
              }
              final HistorySyncEnvelope legacyEnv =
                  parseHistorySyncEnvelope(legacyBody);
              deletedTurnIds.addAll(legacyEnv.deletedTurnIds);
              if (legacyEnv.clearedAt > clearedAt) {
                clearedAt = legacyEnv.clearedAt;
              }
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
          // 用户上滑逐页翻；窗口尾序号仅作为前进增量的起点，不用它宣称
          // 「窗口之前都已同步」（更早的历史由键值游标负责）。
          await _persistHistoryOlderCursor(actorId, env);
          firstPageDone = true;
          if (nextAfterSeq != null && nextAfterSeq > (afterSeq ?? 0)) {
            afterSeq = nextAfterSeq;
            await _store.savePreference(cursorKey, nextAfterSeq);
          }
          if (afterSeq == null) break;
          continue;
        }
        if (nextAfterSeq != null && nextAfterSeq > (afterSeq ?? 0)) {
          afterSeq = nextAfterSeq;
          await _store.savePreference(cursorKey, nextAfterSeq);
        }
        // 还有未同步的轮次：用新的游标接着拉，连续追平（中间不漏轮次）。
        if (!env.hasMore || nextAfterSeq == null) break;
      }

      // 删除 / 清空标记（2026-12-13）：别的设备删掉的轮次、清空掉的历史，
      // 本机一并移除。清空只应用比本机已应用过更新的那一次。
      bool removedAny = false;
      final int appliedClearedAt = readHistorySeqCursor(
              await _store.getPreference(historyClearedAtPrefKey(actorId))) ??
          0;
      final int clearBefore = clearedAt > appliedClearedAt ? clearedAt : 0;
      if (deletedTurnIds.isNotEmpty || clearBefore > 0) {
        final List<String> doomed = <String>[];
        for (final ChatMessage m in _messages) {
          final String? anchor = turnAnchorOfMessage(m);
          if (deletedTurnIds.contains(m.messageId) ||
              (anchor != null && deletedTurnIds.contains(anchor)) ||
              (clearBefore > 0 && chatMessageTimelineKey(m) <= clearBefore)) {
            doomed.add(m.messageId);
          }
        }
        for (final String id in doomed) {
          _messages.removeWhere((ChatMessage m) => m.messageId == id);
          try {
            await _store.deleteMessage(id);
          } catch (e) {
            debugPrint("[chat] server-history delete failed: $e");
          }
          removedAny = true;
        }
        if (clearBefore > appliedClearedAt) {
          await _store.savePreference(
              historyClearedAtPrefKey(actorId), clearBefore);
        }
        if (removedAny && mounted) {
          setState(_rebuildAssistantIndex);
        }
      }
      if (raw.isEmpty && !removedAny) return;

      // 载荷解析走共享纯函数（2026-11-13）：与手机端 mobile_chat_controller
      // 同一份实现，真·分绿泡轮逐泡建消息（重装后历史形态与当轮实时一致），
      // 旧行/塌缩/单泡轮缺省 → 单泡路径（升级前行为）。fromBubbles 与
      // incoming 等长平行，供锚定 id 重写后收集分泡消息最终 id 集合。
      final ParsedServerHistory parsed = parseServerHistoryMessages(
        raw: raw,
        sessionKey: actorId,
      );
      final List<ChatMessage> incoming = parsed.messages;
      final List<bool> incomingFromBubbles = parsed.fromBubbles;

      // 切轮（2026-12-07 根修，与手机端同口径）：轮边界以服务端原始 turn
      // 序号为准。旧实现「user 起新轮、其余 appends 到上一轮」会把无用户锚的
      // 主动消息（明日预览 / 语音条 / 主动提醒）粘到前一轮上——前一轮本地
      // 已存在就整轮跳过，卡片被一起吞掉：通知弹了、点进对话看不到内容。
      // turnIndexOf 缺失（旧调用方）时回退按 role 切轮。
      final List<int> turnIndexOf = parsed.turnIndexOf;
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

      // 轮次归属（2026-12-20 ID 统一）：回填解析器已直接给出规范消息 id
      // （首条 `assistant-<本轮锚id>`，后续 `-b2/-b3…`），不再重写成旧
      // `-hist-N` 别名；轮次归属由 turnAnchorOfMessage 按规范后缀精确判定。

      // 分泡回填消息的最终 id 集合（2026-11-13）：锚定 id 重写完成后收集，
      // 传给 assistantKnown 调整去重口径（同文分泡是刻意形态，不互相吞并）。
      // incoming → turns 是顺序保持的平铺/分组，按同一顺序走一遍即可对上。
      final Set<String> bubbleBackfillIds = <String>{};
      int flattenCursor = 0;
      for (final List<ChatMessage> turn in turns) {
        for (final ChatMessage m in turn) {
          if (flattenCursor < incomingFromBubbles.length &&
              incomingFromBubbles[flattenCursor] &&
              m.role == "assistant") {
            bubbleBackfillIds.add(m.messageId);
          }
          flattenCursor++;
        }
      }

      final List<ChatMessage> merged = List<ChatMessage>.from(_messages);
      final Set<String> localUserIds = <String>{};
      final Set<String> localUserTexts = <String>{};
      final Set<String> localAssistantIds = <String>{};
      final List<ChatMessage> localAssistants = <ChatMessage>[];
      for (final ChatMessage m in merged) {
        if (m.role == "user") {
          localUserIds.add(m.messageId);
          localUserTexts.add(m.text.trim());
        } else {
          // 纯媒体卡轮（正文为空）不进文本去重池：空正文参与文本比对会
          // 把所有图片消息看成同一条，重连对账时只留第一条；但按 id 仍要
          // 认账——历史下发同一稳定 id（assistant-<用户消息 id>）时据此去重。
          if (m.messageId.isNotEmpty) localAssistantIds.add(m.messageId);
          if (m.text.trim().isNotEmpty) localAssistants.add(m);
        }
      }
      final Set<String> backfilledAssistantTexts = <String>{};
      // 回填批次开始前已存在的本地助手消息条数：分泡回填消息的包含去重只
      // 对这个前缀范围做（批次内新插入的分泡不算——同文/互为片段是刻意形态）。
      final int preexistingAssistantCount = localAssistants.length;

      // 权威锚 id（非 hist- 兜底 id）只按 id 对齐：同一句话发过多次是不同轮，
      // 按文本兜底会把新轮误判成已存在，它的回复永远不回填（2026-12-19 根修）。
      bool isAuthoritativeAnchorId(String id) =>
          id.isNotEmpty && !id.startsWith("hist-");

      bool turnExistsLocally(List<ChatMessage> turn) {
        final ChatMessage anchor = turn.first;
        if (anchor.role != "user") return false;
        final String anchorId = anchor.messageId.trim();
        final String anchorText = anchor.text.trim();
        if (anchorId.isNotEmpty && localUserIds.contains(anchorId)) return true;
        if (isAuthoritativeAnchorId(anchorId)) return false;
        if (anchorText.isNotEmpty && localUserTexts.contains(anchorText)) {
          return true;
        }
        // 纯图轮：本地气泡文案与服务端视觉占位文案不同，视为同一轮
        if (anchorText == "（见图）" && localUserTexts.contains("（见图）")) {
          return true;
        }
        return false;
      }

      // 同一轮内已存在的本地助手消息（用于把包含关系去重限制在本轮）。
      List<ChatMessage> localAssistantsOfTurn(ChatMessage anchor) {
        int start = -1;
        final String anchorId = anchor.messageId.trim();
        if (anchorId.isNotEmpty) {
          start = merged.indexWhere(
            (m) => m.role == "user" && m.messageId == anchorId,
          );
        }
        if (start < 0 && !isAuthoritativeAnchorId(anchorId)) {
          start = merged.indexWhere(
            (m) => m.role == "user" && m.text.trim() == anchor.text.trim(),
          );
        }
        if (start < 0) return const <ChatMessage>[];
        int end = merged.indexWhere((m) => m.role == "user", start + 1);
        if (end < 0) end = merged.length;
        return merged
            .sublist(start, end)
            .where((m) => m.role == "assistant" && m.text.trim().isNotEmpty)
            .toList();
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

      // 助手消息 id → 所属轮的用户锚 id：`assistant-<uid>` / `assistant-<uid>-bN`。
      String userAnchorIdOfAssistant(String assistantId) {
        if (!assistantId.startsWith("assistant-")) return "";
        return assistantId
            .substring("assistant-".length)
            .replaceFirst(RegExp(r"(?:-b(f|\d+)|-hist-\d+)$"), "");
      }

      bool assistantKnown(ChatMessage m, {ChatMessage? anchor}) {
        final String text = m.text.trim();
        // 稳定 id 命中 = 同一条消息（2026-12-14 统一消息日志，主流口径）：
        // 历史下发的 `assistant-<用户消息 id>` 与直播流助手泡同 id，
        // 文本包含关系降级为旧服务端/旧数据的兜底。
        if (m.messageId.isNotEmpty && assistantIdMatchesLocal(m.messageId)) {
          return true;
        }
        // 纯媒体卡轮正文为空：空正文不能参与文本去重（会把所有图片消息
        // 当成同一条），重复与否交给轮锚判定。
        if (text.isEmpty) {
          return false;
        }
        final bool fromBubbles = bubbleBackfillIds.contains(m.messageId);
        // 分泡回填消息跳过批量内精确文本去重：同文分泡是刻意形态，逐泡都要落。
        if (!fromBubbles && backfilledAssistantTexts.contains(text))
          return true;
        Iterable<ChatMessage> dedupeScope = fromBubbles
            ? localAssistants.take(preexistingAssistantCount)
            : localAssistants;
        // 包含关系去重只认同一轮：跨轮会把「同一句问两遍→同样的短回复」
        // 第二条误判为重复吞掉（2026-12-19 根修）。
        if (anchor != null) {
          final List<ChatMessage> sameTurn = localAssistantsOfTurn(anchor);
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

      // 同 id 定稿升级（2026-12-14 统一消息日志）：稳定 id 命中后，服务端
      // 正文比本地长（流式半截 / 旧帧截断）就原地替换为定稿——按 id 去重的
      // 主路径，不再依赖文本包含关系。
      bool upgradeSameIdAssistant(ChatMessage incoming) {
        if (incoming.role != "assistant" || incoming.messageId.isEmpty) {
          return false;
        }
        final int idx = merged.indexWhere(
          (local) => local.messageId == incoming.messageId,
        );
        if (idx < 0) return false;
        final ChatMessage local = merged[idx];
        if (incoming.text.trim().length <= local.text.trim().length) {
          return false;
        }
        final ChatMessage upgraded = local.copyWith(text: incoming.text);
        merged[idx] = upgraded;
        unawaited(_store.saveMessage(upgraded).catchError((Object e) {
          debugPrint("[chat] same-id reply upgrade persist failed: $e");
        }));
        return true;
      }

      // 半截回复升级（2026-12-14 统一消息日志，与手机端同口径）：「本地流式
      // 中途被杀留下半截、服务端定稿包含这半截」会被包含关系判成重复跳过，
      // 纯文本没有升级路径——最简单的一句回复会永远停在半截（被吞一句）。
      bool upgradePartialAssistant(ChatMessage incoming) {
        final String text = incoming.text.trim();
        if (incoming.role != "assistant" || text.length < 8) return false;
        int best = -1;
        int candidates = 0;
        for (int i = 0; i < merged.length; i++) {
          final ChatMessage local = merged[i];
          if (local.role != "assistant") continue;
          final String lt = local.text.trim();
          if (lt.length < 4 || lt.length >= text.length) continue;
          if (!text.contains(lt)) continue;
          if (local.timestamp.isAfter(incoming.timestamp)) continue;
          if (incoming.timestamp.difference(local.timestamp) >
              const Duration(minutes: 10)) {
            continue;
          }
          candidates += 1;
          best = i;
        }
        // 同窗多条被包含的本地泡 = 刻意分泡，整段覆盖会抹掉分泡形态
        if (best < 0 || candidates > 1) return false;
        final ChatMessage upgraded = merged[best].copyWith(text: incoming.text);
        merged[best] = upgraded;
        unawaited(_store.saveMessage(upgraded).catchError((Object e) {
          debugPrint("[chat] partial reply upgrade persist failed: $e");
        }));
        return true;
      }

      bool mutated = removedAny;
      // 服务端已撤回的泡不在本地留残影（2026-12-20，与手机端同口径）：本批
      // 历史带了用户锚 uid 的权威记录、但该锚下没有任何助手成品 → 该轮服务端
      // 只有语音条等无正文回复（语音投递轮 done 前已 stream_reset 撤回垫话），
      // 本地当时直播落盘的 `assistant-<uid>-bN` 垫话泡一并清掉。
      if (!merged.any((m) => m.streaming)) {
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
        for (final ChatMessage m in merged) {
          if (m.role != "assistant" || m.text.trim().isEmpty) continue;
          final String uid = userAnchorIdOfAssistant(m.messageId);
          if (uid.isEmpty) continue;
          if (!authoritativeUserAnchors.contains(uid)) continue;
          if (anchorsWithServerAssistant.contains(uid)) continue;
          staleRetracted.add(m);
        }
        for (final ChatMessage m in staleRetracted) {
          merged.removeWhere((x) => x.messageId == m.messageId);
          localAssistantIds.remove(m.messageId);
          localAssistants.removeWhere((x) => x.messageId == m.messageId);
          unawaited(_store.deleteMessage(m.messageId).catchError((Object e) {
            debugPrint("[chat] retracted bubble cleanup failed: $e");
          }));
        }
        if (staleRetracted.isNotEmpty) mutated = true;
      }
      for (final List<ChatMessage> turn in turns) {
        if (turnExistsLocally(turn)) continue;
        final ChatMessage? turnAnchor =
            turn.first.role == "user" ? turn.first : null;
        for (final ChatMessage m in turn) {
          // 助手独立成组时 turn 里没有 user 锚：从消息 id 反推用户锚再定位
          // 同轮本地助手消息（把助手自己当锚会让去重范围变空集 → 重启后
          // 同一句话多渲染一遍，2026-12-20 根修）。
          ChatMessage? anchor = turnAnchor;
          if (anchor == null && m.role == "assistant") {
            final String uid = userAnchorIdOfAssistant(m.messageId);
            if (uid.isNotEmpty && localUserIds.contains(uid)) {
              anchor = ChatMessage(
                messageId: uid,
                sessionId: m.sessionId,
                role: "user",
                text: "",
                timestamp: m.timestamp,
              );
            }
          }
          if (m.role == "assistant" && assistantKnown(m, anchor: anchor)) {
            if (upgradeSameIdAssistant(m)) mutated = true;
            if (upgradePartialAssistant(m)) mutated = true;
            continue;
          }
          if (m.role == "assistant" && m.text.trim().isNotEmpty) {
            backfilledAssistantTexts.add(m.text.trim());
          }
          int idx = merged
              .indexWhere((local) => local.timestamp.isAfter(m.timestamp));
          if (idx < 0) idx = merged.length;
          merged.insert(idx, m);
          if (m.role == "user") {
            localUserIds.add(m.messageId);
            localUserTexts.add(m.text.trim());
          } else {
            if (m.messageId.isNotEmpty) localAssistantIds.add(m.messageId);
            localAssistants.add(m);
          }
          try {
            await _store.saveMessage(m);
          } catch (e) {
            debugPrint("[chat] server-history persist failed: $e");
          }
          mutated = true;
        }
      }
      if (!mutated || !mounted) return;
      setState(() {
        _messages
          ..clear()
          ..addAll(merged);
        // 插入改变了下标，assistant 消息索引必须重建（chunk 去重依赖它）
        _rebuildAssistantIndex();
      });
    } catch (e) {
      debugPrint("[chat] 服务端历史拉取失败(跳过跨端回填): $e");
    }
  }

  /// 「更早一页」的游标与「还有更早」在本地 store 的键（按 actor 隔离）。
  String _historyOlderHasMoreKey(String actorId) =>
      "chat_older_has_more:$actorId";

  /// 落盘「更早一页」的游标：重启后上滑沿用同一位置继续翻，不重下已翻过的页。
  Future<void> _persistHistoryOlderCursor(
      String actorId, HistorySyncEnvelope env) async {
    final HistoryOlderCursor? cursor = env.oldestCursor;
    if (cursor != null) {
      _historyOlderCursor = cursor;
      await _store.savePreference(
          historyOldestCursorPrefKey(actorId), cursor.encode());
    }
    _historyHasMoreOlder = env.hasMoreOlder;
    await _store.savePreference(
        _historyOlderHasMoreKey(actorId), env.hasMoreOlder ? 1 : 0);
  }

  /// 上滑加载更早一页（2026-12-21，对齐主流 IM 的历史分页，与手机端同口径）。
  ///
  /// 每次固定 [historyOlderPageLimit] 条；游标是键值（order/seq/index），
  /// 翻页期间新消息不断落库也不会错位；服务端说没有了就置位不再请求。
  /// 旧轮次按 messageId + 用户原文锚幂等去重，只补缺、不产生双份。
  Future<int> _loadOlderHistoryIntoStream() async {
    if (_isMobile) return 0;
    if (_historyLoadingOlder) return 0;
    if (!_historyHasMoreOlder) return 0;
    final HistoryOlderCursor? cursor = _historyOlderCursor;
    if (cursor == null) return 0;
    await AccessCredentialStore.instance.ensureLoaded();
    final String actorId = ApiConfig.effectiveActorId;
    if (actorId.isEmpty) return 0;
    _historyLoadingOlder = true;
    int insertedTotal = 0;
    try {
      // 整页都已在本地时继续往前翻（升级前已缓存全量历史）：否则用户滑到
      // 本地缓存尽头会「看不到任何变化」，以为历史断在这里。
      for (int guard = 0; guard < _historyOlderSkipCachedMaxPages; guard++) {
        final HistoryOlderCursor? cursor = _historyOlderCursor;
        if (cursor == null || !_historyHasMoreOlder) break;
        final Uri uri = Uri.parse("${ApiConfig.httpBase}/api/chat-data/history")
            .replace(queryParameters: <String, String>{
          "userId": actorId,
          "limit": "$historyOlderPageLimit",
          "full": "1",
          ...cursor.toQuery(),
        });
        final http.Response res =
            await NbHttp.get(uri).timeout(const Duration(seconds: 15));
        if (res.statusCode != 200) break;
        final Map<String, dynamic> body =
            jsonDecode(res.body) as Map<String, dynamic>;
        // 身份回执校验（与首屏同一套）：不是当前身份的历史绝不写进本地库。
        final String expectedActor =
            (AccessCredentialStore.instance.hasCredentials &&
                    (AccessCredentialStore.instance.userId?.isNotEmpty ?? false))
                ? AccessCredentialStore.instance.userId!
                : ApiConfig.effectiveActorId;
        final String echoedActor = body["actorId"]?.toString() ?? "";
        if (echoedActor.isNotEmpty && echoedActor != expectedActor) break;
        final List<dynamic> raw =
            body["messages"] as List<dynamic>? ?? const <dynamic>[];
        final HistorySyncEnvelope env = parseHistorySyncEnvelope(body);
        final ParsedServerHistory parsed =
            parseServerHistoryMessages(raw: raw, sessionKey: actorId);
        final bool hadMore = _historyHasMoreOlder;
        final int inserted = await _insertOlderHistoryMessages(parsed.messages);
        await _persistHistoryOlderCursor(actorId, env);
        insertedTotal += inserted;
        if (inserted > 0 || hadMore != _historyHasMoreOlder) {
          if (mounted) setState(_rebuildAssistantIndex);
        }
        if (inserted > 0) {
          // 「优先本地为主」（2026-12-21）：翻出来的更早历史要就地归档其
          // 图片/语音 —— 服务端窗口只有 30 天，翻到过却没落本地的媒体，
          // 窗口一过就永久没有副本了。预热幂等，已归档的直接跳过。
          warmChatHistoryMedia(parsed.messages);
          warmHistoryVoiceMedia(parsed.messages);
          break;
        }
      }
      return insertedTotal;
    } catch (e) {
      debugPrint("[chat] 加载更早历史失败: $e");
      return insertedTotal;
    } finally {
      _historyLoadingOlder = false;
    }
  }

  /// 「整页都已在本地」时一次调用最多往前跳过几页（防止循环拉爆）。
  static const int _historyOlderSkipCachedMaxPages = 8;

  /// 把一页更早的历史按时间线插进本地流（幂等：已存在的消息跳过）。
  ///
  /// 只做「缺就补」：更早的页不涉及正文升级/补卡（那是同步窗口内的事），
  /// 所以不需要首屏那套重量级合并，插完重建索引即可。
  Future<int> _insertOlderHistoryMessages(List<ChatMessage> incoming) async {
    if (incoming.isEmpty) return 0;
    // 分泡 id 与单泡基础 id 等价：`assistant-<mid>-bN` ↔ `assistant-<mid>`。
    final RegExp bubbleSuffixRe = RegExp(r"(?:-b\d+|-bf|-hist-\d+)$");
    final Set<String> knownIds = <String>{
      for (final ChatMessage m in _messages)
        if (m.messageId.isNotEmpty) m.messageId,
    };
    final Set<String> knownBases = <String>{
      for (final String id in knownIds) id.replaceFirst(bubbleSuffixRe, ""),
    };
    final Set<String> knownUserTexts = <String>{
      for (final ChatMessage m in _messages)
        if (m.role == "user" && m.text.trim().isNotEmpty) m.text.trim(),
    };
    int inserted = 0;
    for (final ChatMessage m in incoming) {
      if (m.messageId.isNotEmpty && knownIds.contains(m.messageId)) continue;
      final String base = m.messageId.replaceFirst(bubbleSuffixRe, "");
      if (base.isNotEmpty && m.messageId != base && knownBases.contains(base)) {
        continue;
      }
      // 旧 hist- 兜底 id 才允许按原文认账（权威 id 没命中就是另一轮）。
      if (m.role == "user" &&
          (m.messageId.isEmpty || m.messageId.startsWith("hist-")) &&
          knownUserTexts.contains(m.text.trim())) {
        continue;
      }
      final int index = chatMessageInsertIndex(_messages, m);
      _messages.insert(index, m);
      _assistantMessageIndexById[m.messageId] = index;
      try {
        await _store.saveMessage(m);
      } catch (e) {
        debugPrint("[chat] older-history persist failed: $e");
      }
      knownIds.add(m.messageId);
      knownBases.add(base);
      if (m.role == "user" && m.text.trim().isNotEmpty) {
        knownUserTexts.add(m.text.trim());
      }
      inserted++;
    }
    return inserted;
  }

  /// 重建 assistant 消息索引（删除后索引失效需重建）
  void _rebuildAssistantIndex() {
    _assistantMessageIndexById.clear();
    for (int i = 0; i < _messages.length; i++) {
      if (_messages[i].role != "user") {
        _assistantMessageIndexById[_messages[i].messageId] = i;
      }
    }
  }

  /// 按 messageId 定位消息在 [_messages] 中的下标（根源防线）。
  ///
  /// 优先查 [_assistantMessageIndexById] 索引；索引未命中或指向错误时
  /// 回退全列表扫描并回写索引。所有「add 前先判断是否已存在」的入口
  /// 都必须走这里，保证索引与列表永远一致——任何索引失真（历史脏数据、
  /// 删除/重建遗漏、缓存恢复后未重建等）都不会再导致同一条消息被重复插入。
  int? _messageIndexById(String messageId) {
    final int? fromIndex = _assistantMessageIndexById[messageId];
    if (fromIndex != null &&
        fromIndex >= 0 &&
        fromIndex < _messages.length &&
        _messages[fromIndex].messageId == messageId) {
      return fromIndex;
    }
    // 索引缺失或指向了别的消息 → 回退全列表扫描，并顺手修复索引
    _assistantMessageIndexById.remove(messageId);
    for (int i = 0; i < _messages.length; i++) {
      if (_messages[i].messageId == messageId) {
        if (_messages[i].role != "user") {
          _assistantMessageIndexById[messageId] = i;
        }
        return i;
      }
    }
    return null;
  }

  /// 清理本地 store 中同 messageId 的重复记录：
  /// deleteMessage 按 messageId 全删（无法只删一条），所以先删光，
  /// 再把去重后保留的那条重新落盘。
  Future<void> _cleanupDuplicateMessages(
    List<ChatMessage> dedupedMessages,
    Map<String, int> messageIndexById,
    Set<String> duplicateMessageIds,
  ) async {
    for (final String messageId in duplicateMessageIds) {
      try {
        final int? keptIdx = messageIndexById[messageId];
        if (keptIdx == null || keptIdx >= dedupedMessages.length) continue;
        await _store.deleteMessage(messageId);
        await _store.saveMessage(dedupedMessages[keptIdx]);
        debugPrint("[chat] dedupe: cleaned duplicate messageId=$messageId");
      } catch (e) {
        debugPrint("[chat] dedupe cleanup failed for $messageId: $e");
      }
    }
  }

  void _sendPeerIncomingResponse(String callId, String action) {
    if (!_ws.isConnected) {
      _ws.retryConnect();
      return;
    }
    _ws.sendEvent("voice.incoming_response", <String, dynamic>{
      "callId": callId,
      "action": action,
    });
  }

  /// 联系反馈 WS 桥：AmbientFeedsController 经此端口回传，不直依赖 WS 单例。
  void sendContactFeedbackViaWsBridge({
    required String channel,
    required bool responded,
    String? feedback,
    int? responseTimeMs,
    bool? quietHours,
  }) {
    _ws.sendContactFeedback(
      sessionId: ApiConfig.effectiveActorId,
      channel: channel,
      responded: responded,
      feedback: feedback,
      responseTimeMs: responseTimeMs,
      quietHours: quietHours,
    );
  }

  /// AmbientFeedsController 端口装配：编排层在控制器，呈现层留这里。
  void _configureAmbientFeeds() {
    final AmbientFeedsController c = AmbientFeedsController.instance;
    c.removeScheduleForDeletedTask =
        (String taskId) => removeLocalScheduleForDeletedTask(_store, taskId);
    c.syncSchedule = _syncScheduleFromServer;
    // 到点提醒落对话流（2026-11-23）：桌面端提醒文字进上下文的唯一出口，
    // 与手机端 agent.proactive_message(schedule_reminder) 落流同形态。
    c.appendReminderToChat = (String text) {
      if (text.trim().isNotEmpty) {
        _appendAssistantText("assistant-reminder", text.trim(), persist: true);
      }
    };
    c.isAppBackgrounded = () => _appBackgrounded;
    c.onInboxPushedMessage =
        (String messageId, String title, int? unreadCount) {
      if (!mounted) return;
      _inboxState.applyPushedMessage(
        messageId: messageId,
        title: title,
        unreadCount: unreadCount,
      );
      _publishInboxState();
    };
    c.onInboxRead = (List<String>? ids, int? unreadCount) {
      if (!mounted) return;
      _inboxState.applyRead(ids: ids, unreadCount: unreadCount);
      _publishInboxState();
    };
    c.showInboxSnackBar = (String title, String body, String messageId) async {
      if (!mounted) return;
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(
        SnackBar(
          content: Text("$title\n$body"),
          duration: const Duration(seconds: 6),
          action: messageId.isEmpty
              ? null
              : SnackBarAction(
                  label: "知道了",
                  onPressed: () {
                    // 本地先行扣减，快照校准防丢；服务端也会广播 inbox.read 给其余端。
                    _inboxState.applyRead(ids: [messageId]);
                    _publishInboxState();
                    unawaited(
                      _inboxApi.markRead(ids: [messageId]).then(
                          (_) => _refreshInboxSnapshot()),
                    );
                  },
                ),
        ),
      );
    };
    c.sendContactFeedbackViaWs = sendContactFeedbackViaWsBridge;
    // 前台轮次 watchdog 已移除（2026-10-28 用户明确：操作不设时间上限），
    // 轮次收尾由 chat.assistant_done / error.event / 断线确定性驱动。
  }

  /// App 生命周期（手机后台时主动消息走系统通知，类微信常在线提醒）
  AppLifecycleState _lifecycleState = AppLifecycleState.resumed;
  bool get _isMobile => !kIsWeb && (Platform.isAndroid || Platform.isIOS);
  // ⚠️ 铁律（用户 2026-10-13 明令）：_isMobile 必须永远只按平台判定
  // （Android/iOS）。桌面 exe（Windows/macOS/Linux）绝不允许为了调试手机 UI
  // 而伪造这个值（加调试开关、环境变量、写死 true 等一律禁止）。
  // 调试手机端 UI 走本入口生产路径（模拟器/真机 flutter run），不要动桌面路由。
  bool get _appBackgrounded => _lifecycleState != AppLifecycleState.resumed;

  // ====== 统一主动性管道：outcome 反馈回传（2026-10-14 定稿；决策卡已删除）======

  /// 往对话流追加一条 assistant 纯文字气泡。[persist] 为 true 时落本地历史
  /// （agent 主动消息落流，2026-10-25 用户定调「主动消息都要保存」）；缺省
  /// 内存态（临时气泡，重启即消失）。[title] 非空且异于正文时拼在正文前。
  void _appendAssistantText(
    String messageIdPrefix,
    String text, {
    bool persist = false,
  }) {
    // 2026-10-26 定调：气泡只放正文，与正常对话格式一致——不再把主动消息
    // title 硬拼成 "title\ntext"（title 留给 SnackBar/系统通知触达）。
    final ChatMessage message = ChatMessage(
      messageId: "$messageIdPrefix-${DateTime.now().microsecondsSinceEpoch}",
      sessionId: ApiConfig.effectiveActorId,
      role: "assistant",
      text: text,
      timestamp: DateTime.now(),
    );
    void apply() {
      _messages.add(message);
      _assistantMessageIndexById[message.messageId] = _messages.length - 1;
    }

    if (mounted) {
      setState(apply);
    } else {
      apply();
    }
    if (persist) _persistMessage(message, "proactive");
  }

  /// 异步落库统一出口（失败不阻塞 UI）。saveMessage 按 (sessionId, messageId)
  /// upsert：流式补存/终态翻转重复调用安全。[tag] 用于失败日志定位。
  void _persistMessage(ChatMessage message, String tag) {
    unawaited(_store.saveMessage(message).catchError((Object e) {
      debugPrint("[$tag] saveMessage failed: $e");
    }));
  }

  /// 睡前提醒（evening.digest，2026-10-16 接线）：以消息形式落对话聊天流，
  /// 不走应用内玻璃胶囊弹窗（2026-10-19 用户定调）。2026-10-22 定调升级：
  /// 结构化块（明日行程/天气/超支/今日回顾）由 EveningDigestCard 专属渲染，
  /// narrationText 保留为卡顶部的 agent 文案段；旧服务端无 digest 结构时
  /// 回退纯文本气泡。后台补本地系统横幅（2026-12-02）：切后台但进程存活时
  /// WS 仍在线，服务端 offline-event-pusher 判 mobileDelivered=true 不会走
  /// 厂商推送兜底——后台静默曾经一条通知都没有；ts 新鲜度（120s）挡旧帧。
  Future<void> _handleEveningDigestEvent(Map<String, dynamic> payload) async {
    final Object? rawDigest = payload["digest"];
    final Map<String, dynamic>? digest =
        rawDigest is Map ? rawDigest.cast<String, dynamic>() : null;
    String text = payload["narrationText"]?.toString() ?? "";
    if (text.trim().isEmpty) {
      text = digest?["narrationText"]?.toString() ?? "";
    }
    text = text.trim();
    if (text.isEmpty) return;
    // 后台横幅共用判定（结构化/回退两条路都吃）：ts 缺失按当下算（新鲜）
    final Object? tsRaw = payload["ts"];
    final int tsMs =
        tsRaw is num ? tsRaw.toInt() : DateTime.now().millisecondsSinceEpoch;
    final bool backgroundNotify = _appBackgrounded &&
        DateTime.now().millisecondsSinceEpoch - tsMs < 120000;
    if (digest != null && digest.isNotEmpty) {
      // 结构化主路：专属卡片。同为「真实消息」（2026-10-21 口径，与手机端
      // mobile_chat_controller 同源）：落本地历史，重启后仍以卡片形态渲染
      // （store 落盘链路保真 contentType/eveningDigest，见 saveMessage）。
      final ChatMessage message = ChatMessage(
        messageId:
            "assistant-evening-digest-${DateTime.now().microsecondsSinceEpoch}",
        sessionId: ApiConfig.effectiveActorId,
        role: "assistant",
        text: text,
        timestamp: DateTime.now(),
        contentType: "evening_digest",
        eveningDigest: digest,
      );
      void apply() {
        _messages.add(message);
        _assistantMessageIndexById[message.messageId] = _messages.length - 1;
      }

      if (mounted) {
        setState(apply);
      } else {
        apply();
      }
      _persistMessage(message, "evening_digest");
      if (backgroundNotify) {
        unawaited(LocalNotificationService.show(
          title: "明日速览",
          body: text,
          deliveryId: message.messageId,
        ));
      }
      return;
    }
    _appendAssistantText("assistant-evening-digest", text);
    if (backgroundNotify) {
      unawaited(LocalNotificationService.show(
        title: "明日速览",
        body: text,
      ));
    }
  }

  // ====== 桌面端独立来电悬浮窗回调 ======

  /// 原生悬浮窗点接听：
  /// - agent_to_agent：发 voice.incoming_response("accept") 通知服务器
  /// - agent_to_user：服务器自动推进 ringing→connecting，客户端只需切换 UI
  void _handleNativeCallAccept() {
    final String? peerCallId = _peerIncomingDialogCallId;
    if (peerCallId != null && peerCallId.isNotEmpty) {
      _sendPeerIncomingResponse(peerCallId, "accept");
    }
    if (!mounted) return;
    setState(() {
      _phoneCallStatus = "connecting";
      _peerIncomingDialogCallId = null;
    });
    unawaited(IncomingCallLauncher.bringMainWindowToFront());
    unawaited(ConnectedCallLauncher.resetDuration());
  }

  /// 原生悬浮窗点挂断：
  /// - agent_to_agent：发 voice.incoming_response("decline")
  /// - agent_to_user：本地停止 TTS + 关窗 + contact feedback
  void _handleNativeCallDecline() {
    final String? peerCallId = _peerIncomingDialogCallId;
    if (peerCallId != null && peerCallId.isNotEmpty) {
      _sendPeerIncomingResponse(peerCallId, "decline");
    } else {
      // 拒接 agent 来电：同超时路径，须通知服务端收尾会话（防忙线残留）
      if (_activeCallId?.isNotEmpty ?? false) {
        _ws.sendEvent("phone.call_hangup", <String, dynamic>{
          "callId": _activeCallId,
        });
      }
      AmbientFeedsController.instance.sendContactFeedback(
        channel: "phone_call",
        responded: false,
        feedback: "negative",
        quietHours: AmbientFeedsController.instance.isQuietHoursNow(),
      );
    }
    unawaited(TtsPlayer.instance.stop());
    unawaited(IncomingCallLauncher.hide());
    unawaited(OutgoingCallLauncher.hide());
    unawaited(ConnectedCallLauncher.hide());
    if (mounted) {
      setState(() {
        _phoneCallStatus = null;
        _phoneCallToActorId = null;
        _activeCallId = null;
        _peerIncomingDialogCallId = null;
      });
    }
  }

  /// 原生悬浮窗振铃超时：
  /// - agent_to_agent：发 voice.incoming_response("decline")（服务器也有自己的超时兜底）
  /// - agent_to_user：contact feedback negative
  void _handleNativeCallTimeout() {
    final String? peerCallId = _peerIncomingDialogCallId;
    if (peerCallId != null && peerCallId.isNotEmpty) {
      _sendPeerIncomingResponse(peerCallId, "decline");
    } else {
      // 振铃超时无人接：与服务端会话对齐（agent_to_user 会话靠本事件收尾，
      // 漏发会让残留会话把用户后续呼叫挡成忙线），peer 通话走上面的回执
      if (_activeCallId?.isNotEmpty ?? false) {
        _ws.sendEvent("phone.call_hangup", <String, dynamic>{
          "callId": _activeCallId,
        });
      }
      AmbientFeedsController.instance.sendContactFeedback(
        channel: "phone_call",
        responded: false,
        feedback: "negative",
        quietHours: AmbientFeedsController.instance.isQuietHoursNow(),
      );
    }
    unawaited(TtsPlayer.instance.stop());
    unawaited(IncomingCallLauncher.hide());
    unawaited(OutgoingCallLauncher.hide());
    unawaited(ConnectedCallLauncher.hide());
    if (mounted) {
      setState(() {
        _phoneCallStatus = null;
        _phoneCallToActorId = null;
        _activeCallId = null;
        _peerIncomingDialogCallId = null;
      });
    }
  }

  /// 用户在聊天页底部"📞 通话中"按钮上点挂断的入口
  // ignore: unused_element
  void _hangupFromPhoneButton() {
    unawaited(TtsPlayer.instance.stop());
    unawaited(IncomingCallLauncher.hide());
    unawaited(OutgoingCallLauncher.hide());
    unawaited(ConnectedCallLauncher.hide());
    if (mounted) {
      setState(() {
        _phoneCallStatus = null;
        _phoneCallToActorId = null;
        _peerIncomingDialogCallId = null;
        _phoneMuted = false;
        _phoneSpeakerOn = true;
      });
    }
  }

  /// "通话中"窗口里点了挂断：关窗 + 停 TTS + 清状态
  void _handleConnectedHangup() {
    // 服务端会话清理依赖此事件：漏发会把 user_to_agent 会话残留成忙线，
    // 挡死用户后续一切呼叫（2026-10-04 实证）。_activeCallId 在下方清空前发送。
    if (_activeCallId?.isNotEmpty ?? false) {
      _ws.sendEvent("phone.call_hangup", <String, dynamic>{
        "callId": _activeCallId,
      });
    }
    unawaited(TtsPlayer.instance.stop());
    unawaited(IncomingCallLauncher.hide());
    unawaited(OutgoingCallLauncher.hide());
    unawaited(ConnectedCallLauncher.hide());
    if (mounted) {
      setState(() {
        _phoneCallStatus = null;
        _phoneCallToActorId = null;
        _activeCallId = null;
        _peerIncomingDialogCallId = null;
        _phoneMuted = false;
        _phoneSpeakerOn = true;
      });
    }
    PhoneCallSession.instance.end();
  }

  /// 手机端全屏通话页点挂断：WS 事件已由 PhoneCallSession.hangup() 先行发出
  /// （phone.call_hangup，服务端清理会话并回推 ended），这里做本地收尾。
  void _handlePhonePageHangup() {
    unawaited(TtsPlayer.instance.stop());
    unawaited(IncomingCallLauncher.hide());
    unawaited(OutgoingCallLauncher.hide());
    unawaited(ConnectedCallLauncher.hide());
    if (mounted) {
      setState(() {
        _phoneCallStatus = null;
        _phoneCallToActorId = null;
        _activeCallId = null;
        _peerIncomingDialogCallId = null;
        _phoneMuted = false;
        _phoneSpeakerOn = true;
      });
    }
    PhoneCallSession.instance.end();
  }

  /// TTS 播完回调：关头像呼吸光
  void _onTtsCompleted() {
    unawaited(ConnectedCallLauncher.setTalking(false));
    // 手机端通话页同步结束"正在播报"呼吸动画
    PhoneCallSession.instance.setTalking(false);
  }

  /// "通话中"窗口里点了静音：本地状态同步 + 通知 server
  void _handleMuteToggle(bool newMuted) {
    if (!mounted) return;
    setState(() => _phoneMuted = newMuted);
    _ws.sendEvent("phone.mute", {"muted": newMuted});
  }

  /// "通话中"窗口里点了免提：本地状态同步 + 通知 server
  void _handleSpeakerToggle(bool newOn) {
    if (!mounted) return;
    setState(() => _phoneSpeakerOn = newOn);
    _ws.sendEvent("phone.speaker", {"on": newOn});
  }

  void _handleOutgoingCallHangup() {
    // 修复：此前发的是 phone.hang_up（服务端无此事件，挂断从未生效）；
    // 正确事件为 phone.call_hangup，并携带当前通话 callId
    _ws.sendEvent("phone.call_hangup", <String, dynamic>{
      if (_activeCallId?.isNotEmpty ?? false) "callId": _activeCallId,
    });
    unawaited(OutgoingCallLauncher.hide());
    if (!mounted) return;
    setState(() {
      _phoneCallStatus = null;
      _phoneCallToActorId = null;
      _activeCallId = null;
    });
  }

  void _presentPeerAgentIncoming(Map<String, dynamic> payload) {
    final String callId = payload["callId"]?.toString() ?? "";
    if (callId.isEmpty) return;
    if (_peerIncomingDialogCallId == callId) return;

    final String fromPhone = payload["fromPhone"]?.toString() ?? "";
    final String callerLabel = VoiceCallUiLabels.incomingCallerLabel(
      direction: "agent_to_agent",
      fromPhone: fromPhone,
    );
    if (!mounted) return;
    setState(() {
      _peerIncomingDialogCallId = callId;
      _phoneCallStatus = "ringing";
      _phoneCallToActorId = callerLabel;
    });

    // 统一走原生独立悬浮窗（不再使用嵌入式 Flutter dialog）
    unawaited(
      IncomingCallLauncher.show(
        callerName: callerLabel,
        subtitle: "其他 Agent 来电",
        callerInitial:
            callerLabel.isNotEmpty ? callerLabel.characters.first : "A",
        ringTimeoutMs: 30000,
      ),
    );
  }

  void _callMyAgentViaPhone(String? message) {
    // 不再用 isConnected 做前置拦截：WsChatService.sendEvent 已内置离线排队
    // （断线时入 _pendingOutbound，自动触发重连，连上后 flush 补发）。此前在这里
    // 直接 return，等于把排队机制旁路掉——重连窗口内点击呼叫请求被静默丢弃，
    // 用户看到的就是「点了没反应」，而服务端通话记录里连一条记录都没有。
    if (!_ws.isConnected && _ws.hasPendingEvent("phone.call_my_agent")) {
      // 已在等待补发的队列里：别再排队了，重连后连拨好几通，除第一通外全撞忙线
      if (mounted) {
        ScaffoldMessenger.maybeOf(context)?.showSnackBar(
          const SnackBar(content: Text("呼叫已在排队，连接恢复后自动拨出")),
        );
      }
      return;
    }

    final Map<String, dynamic> callPayload = <String, dynamic>{};
    if (message != null && message.isNotEmpty) {
      callPayload["userMessage"] = message;
    }
    final bool sent = _ws.sendEvent("phone.call_my_agent", callPayload);
    if (!sent && mounted) {
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(
        const SnackBar(content: Text("正在重连服务器，恢复后自动呼叫")),
      );
    }
    unawaited(
      OutgoingCallLauncher.show(
        callerName: _phoneCallToActorId ?? "Agent",
        subtitle: sent
            ? (message?.trim().isNotEmpty == true ? message!.trim() : "正在接通")
            : "等待重连…",
        callerInitial: (_phoneCallToActorId?.isNotEmpty ?? false)
            ? _phoneCallToActorId!.characters.first
            : "A",
      ),
    );
    return;
  }

  /// 启动版本检查（Windows 桌面安装形态）：拉服务端 client manifest 与本地版本
  /// 比对。强制锁/软提醒均只在明确拿到清单时触发，接口失败静默放行（fail-open，
  /// 服务器不可达不能把用户锁在门外）。清单里的 channel 同时落盘，下次启动据此
  /// 决定是否拉起本机 runtime（byok → platform 即收回 runtime）。
  ///
  /// 2026-10-28 起对齐主流（VS Code/Chrome）：可选升级启动时不再弹模态，
  /// 显示即后台静默预下载 + 左下角胶囊（下完一键「重启更新」）；仅低于
  /// minVersion 的强锁仍走不可关闭弹窗截停。
  Future<void> _checkClientUpdateAtStartup() async {
    if (kIsWeb || !(Platform.isWindows || Platform.isAndroid)) return;
    // 安卓：上次升级拉起系统安装器并完成（本进程已是新版）→ 弹「安装完成」
    // 打勾动画；未装成（取消安装）标记保留但不满足版本条件，不打扰。
    if (Platform.isAndroid) {
      final String? justInstalled = await consumePendingInstallCompletion();
      if (justInstalled != null && mounted) {
        final BuildContext? doneCtx =
            _mobileMainNavigatorKey.currentContext ??
                _rootNavigatorKey.currentContext;
        if (doneCtx != null && doneCtx.mounted) {
          await showUpdateCompletedDialog(
            context: doneCtx,
            version: justInstalled,
          );
        }
      }
    }
    final ClientUpdateCheckResult? result = await checkClientUpdate();
    if (result == null || !mounted) return;
    unawaited(InstallIdentity.instance.saveChannel(result.manifest.channel));
    if (result.status == ClientUpdateStatus.upToDate) return;
    // 手机端（2026-12-08 自分发 APK）：主界面直接弹更新弹窗（主流式），
    // 可选升级可「暂不更新」，低于 minVersion 的强锁不可关闭。
    if (Platform.isAndroid) {
      await _showAndroidUpdateDialog(
        manifest: result.manifest,
        localVersion: result.localVersion,
        forced: result.status == ClientUpdateStatus.forcedUpdate,
      );
      return;
    }
    if (result.status == ClientUpdateStatus.optionalUpdate) {
      // 主流式：后台预下载 + 左下角胶囊，不打断启动流程
      _islandNotifiedVersions.add(result.manifest.latest);
      UpdateCornerToast.showUpdate(
        latestVersion: result.manifest.latest,
        downloadUrl: result.manifest.url,
        manifest: result.manifest,
      );
      return;
    }
    final BuildContext? ctx = _rootNavigatorKey.currentContext;
    if (ctx == null || !ctx.mounted) return;
    await showClientUpdateDialog(
      context: ctx,
      manifest: result.manifest,
      localVersion: result.localVersion,
      forced: true,
    );
  }

  /// 运行中更新感知（2026-10-21 起改为服务端推送，不再轮询）：服务端清单变化或
  /// 用户上线补推时沿 wss 下发 update.available，这里按启动检查同款语义分流——
  /// 可选升级上灵动岛简短提示 + 左下角更新胶囊（VS Code 式，含「立即更新/
  /// 重启更新」应用内升级入口；不抢焦点不打断对话，同版本进程内只提示一次）；
  /// 强制升级（minVersion 之下）走启动同款弹窗；已最新则撤下岛上的可升级提示
  /// 与左下角胶囊（用户在别处完成升级后，下次任何推送都会把过期提示撤掉）。
  final Set<String> _islandNotifiedVersions = <String>{};

  /// 手机端已弹过更新弹窗的版本（同一进程同一版本只弹一次：启动检查与
  /// wss 补推不重复打扰；下次启动重新判断）
  final Set<String> _androidUpdatePromptedVersions = <String>{};

  /// 手机端更新弹窗。手机主壳在独立 MaterialApp 里，必须用
  /// [_mobileMainNavigatorKey] 取 context（根 Navigator 在手机端从不挂载）。
  /// 主壳还没挂载（登录门禁）时直接返回，登录后 session.init 补推会再触发。
  Future<void> _showAndroidUpdateDialog({
    required ClientManifest manifest,
    required String localVersion,
    required bool forced,
  }) async {
    final BuildContext? ctx = _mobileMainNavigatorKey.currentContext;
    if (ctx == null || !ctx.mounted) return;
    if (!_androidUpdatePromptedVersions.add(manifest.latest)) return;
    await showClientUpdateDialog(
      context: ctx,
      manifest: manifest,
      localVersion: localVersion,
      forced: forced,
    );
  }

  Future<void> _handleUpdateAvailablePush(
      Map<String, dynamic> manifestJson) async {
    if (kIsWeb || !(Platform.isWindows || Platform.isAndroid) || kDebugMode)
      return;
    if (manifestJson.isEmpty) return;
    final manifest = ClientManifest.fromJson(manifestJson);
    unawaited(InstallIdentity.instance.saveChannel(manifest.channel));
    String local;
    try {
      local = (await PackageInfo.fromPlatform()).version;
    } catch (_) {
      return; // 读不到本地版本无法比对，静默放弃（启动检查兜底）
    }
    final ClientUpdateStatus status = classifyUpdate(local, manifest);
    if (status == ClientUpdateStatus.upToDate) {
      if (Platform.isWindows) {
        DynamicIslandController.instance.dismiss('update.available');
        UpdateCornerToast.dismiss();
      }
      return;
    }
    // 手机端：主界面弹窗（与启动检查同一出口）
    if (Platform.isAndroid) {
      await _showAndroidUpdateDialog(
        manifest: manifest,
        localVersion: local,
        forced: status == ClientUpdateStatus.forcedUpdate,
      );
      return;
    }
    if (status == ClientUpdateStatus.optionalUpdate) {
      if (!_islandNotifiedVersions.add(manifest.latest)) return;
      DynamicIslandController.instance.present(IslandEntry(
        id: 'update.available',
        title: '新版本 ${manifest.latest} 可升级',
        kind: IslandKind.update,
        trailing: '左下角可更新',
        priority: 2,
      ));
      UpdateCornerToast.showUpdate(
        latestVersion: manifest.latest,
        downloadUrl: manifest.url,
        manifest: manifest,
      );
      return;
    }
    final BuildContext? ctx = _rootNavigatorKey.currentContext;
    if (ctx == null || !ctx.mounted) return;
    await showClientUpdateDialog(
      context: ctx,
      manifest: manifest,
      localVersion: local,
      forced: true,
    );
  }

  /// 侧栏「检查更新」按钮：见 UpdateResultCard.runManualUpdateCheck
  /// 的结果分流说明（已是最新→右上角玻璃卡；其余→按钮上方浮卡；强锁→居中弹窗）。
  Future<void> _checkForUpdateManually() async {
    final BuildContext? ctx = _rootNavigatorKey.currentContext;
    if (ctx == null || !ctx.mounted) return;
    await UpdateResultCard.runManualUpdateCheck(ctx);
  }

  /// 回前台自愈：定位权限可能刚被升级为「始终允许」（弹窗/系统设置）。
  /// 服务端 continuous 时补拉起后台上报流；用户自己开过常驻开关时也补一次。
  /// 两者都幂等，权限不够时静默跳过。
  Future<void> _resumeLocationTracking() async {
    if (_continuousLocationTimer != null) {
      await _syncServerContinuousTracking(true);
    }
    if (await ClientLocationService.getResidentLocationEnabled()) {
      await _startResidentLocationReporting();
    }
  }

  /// 已有定位同意记录时的跟随逻辑（手机端冷启动用）：只恢复预热/常驻流，
  /// 绝不为「尚无记录」的新用户弹窗——那种情况留给进主壳后的正式询问。
  Future<void> _followExistingLocationConsent() async {
    final bool? existing = await ClientLocationService.getLocationConsent();
    if (existing == true) {
      unawaited(ClientLocationService.warmUpGpsIfConsented());
      // 常驻开关开着 → 恢复常驻流（权限不够时 start 内部静默跳过，不重复打扰）
      unawaited(_startResidentLocationReporting());
    }
  }

  /// 弹窗询问 GPS 定位权限（桌面端专用）：仅询问一次，未显式拒绝则默认同意并
  /// 立即拉一次 GPS。手机端应用内定位卡片已删（2026-11-19），改为进主壳直接
  /// 请求系统权限（见 _promptMobileLocationConsent），不再走这里。
  ///
  /// context 必须取当前已挂载主壳的 Navigator：
  /// - 手机端主壳在独立 MaterialApp（[_mobileMainNavigatorKey]）里，根 Navigator
  ///   在手机端从不挂载——用 [_rootNavigatorKey] 会恒为 null、弹窗静默丢失。
  /// - 桌面端仍用 [_rootNavigatorKey]。
  Future<void> _promptLocationConsentIfNeeded() async {
    final bool? existing = await ClientLocationService.getLocationConsent();
    if (existing != null) {
      if (existing) {
        unawaited(ClientLocationService.warmUpGpsIfConsented());
        // 常驻开关开着 → 恢复常驻流（权限不够时 start 内部静默跳过，不重复打扰）
        unawaited(_startResidentLocationReporting());
      }
      return;
    }

    final BuildContext? ctx = _isMobile
        ? _mobileMainNavigatorKey.currentContext
        : _rootNavigatorKey.currentContext;
    if (ctx == null || !ctx.mounted) {
      return;
    }

    final LocationConsentChoice? choice =
        await showLocationPermissionDialog(context: ctx);
    // 默认同意：用户没显式点「暂不允许」就视为允许，让 Agent 默认能拿到实时位置。
    final bool decided = choice != LocationConsentChoice.deny;
    await ClientLocationService.setLocationConsent(decided);
    if (decided) {
      await ClientLocationService.requestGpsAfterConsent();
    }
  }

  /// 注册/登录成功、主壳已切入后申请手机端权限：通知 + 定位直接拉系统弹窗。
  /// 冷启动自动登录（_loadAccountSession 恢复会话）也会走这里。
  /// 已到位的权限自动跳过：通知已授权 / 定位已有同意记录时，对应项不再打扰。
  Future<void> _promptPermissionsAfterEnteringMainShell() async {
    if (!_isMobile) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      unawaited(_runMobilePermissionBootstrap());
    });
  }

  /// 手机端权限申请主流程：只申请真正缺的，并且**一次 requestPermissions
  /// 同时带上通知 + 定位**（2026-11-21 根修）。
  ///
  /// 旧实现是「通知框 → 等 600ms → geolocator 再弹定位框」两次独立请求：
  /// Android 一次只受理一个权限框，前一个还在销毁时后一个会被系统静默判
  /// denied 且不显示 UI——表现就是首启只看到通知框，定位要等下次冷启动
  /// （通知已授权、不再抢框）才弹。批量请求交给系统串行排队弹框，彻底避开。
  ///
  /// 自然收敛：
  /// - 通知：permanentlyDenied 后 status 不再是 isDenied，系统不再受理，不询问。
  /// - 定位：consent 只记系统给过的真实答复（允许/拒绝），拒绝后绝不打扰；
  ///   没问成的那次不落记录，下次冷启动继续问。
  Future<void> _runMobilePermissionBootstrap() async {
    if (_mobilePermissionBootstrapDone) return;
    _mobilePermissionBootstrapDone = true;

    bool notifNeeded = false;
    try {
      final PermissionStatus status = await Permission.notification.status;
      notifNeeded = status.isDenied; // permanentlyDenied 不算（系统不再受理弹窗）
    } catch (_) {
      notifNeeded = false;
    }
    final bool locationNeeded =
        await ClientLocationService.getLocationConsent() == null;
    if (!notifNeeded && !locationNeeded) return;

    // 一次请求带上所有缺失权限：系统在同一流程里依次弹出各权限组的框，
    // 全部答完一次性回调，不会出现「第二个框还没轮到就被吞」。
    final List<Permission> needed = <Permission>[
      if (notifNeeded) Permission.notification,
      if (locationNeeded) Permission.location,
    ];
    final Map<Permission, PermissionStatus> results;
    try {
      results = await needed.request();
    } catch (_) {
      return; // 没问成就不落 consent，下次冷启动继续问
    }

    if (locationNeeded) {
      final PermissionStatus? status = results[Permission.location];
      if (status == null) return; // 请求没受理，不落记录，下次冷启动继续问
      if (status.isGranted) {
        await ClientLocationService.setLocationConsent(true);
        unawaited(ClientLocationService.warmUpGpsIfConsented());
      } else if (status.isDenied || status.isPermanentlyDenied) {
        // 用户明确拒绝（含「不再询问」）→ 落 false，此后绝不打扰。
        await ClientLocationService.setLocationConsent(false);
      }
      // restricted / 未受理：不落记录，下次冷启动继续问。
    }
  }

  /// 常驻定位上报：位移 ≥150m 产一次 fix → client.location_report 推给服务端
  /// （服务端管线：位置历史 + 围栏 enter/leave 判定 + 到达触发器）。
  /// 权限不足/开关未开时 startResidentTracking 内部静默返回 false，不弹窗骚扰。
  Future<void> _startResidentLocationReporting() async {
    await ClientLocationService.startResidentTracking(
      onFix: (ClientLocationPayload payload) {
        _ws.sendEvent("client.location_report", payload.toJson());
      },
    );
  }

  /// 启动时静默拉一次定位并上报（无 jobId 纯上报，填充服务端位置缓存供 Agent
  /// 按需复用）。原由右侧面板天气 Header 触发，组件移除后改由应用启动兜底；
  /// WS 未连接时 [WsChatService.sendEvent] 自动排队，连接后补发。
  Future<void> _reportStartupLocation() async {
    try {
      final ClientLocationPayload? loc =
          await ClientLocationService.getCurrentLocation();
      if (loc == null) return;
      _ws.sendEvent("client.location_report", loc.toJson());
    } catch (_) {
      // 定位失败静默：Agent 运行中需要位置时会走 agent.location_request 按需再拉
    }
  }

  /// 持续定位定时器（agent.location_tracking_config 驱动）。
  Timer? _continuousLocationTimer;

  /// 服务端持续定位配置：continuous 时启动定时上报，其余情况确保停止。
  void _configureContinuousLocationTracking(Map<String, dynamic> payload) {
    final String mode = payload["mode"]?.toString() ?? "";
    if (mode != "continuous") {
      _stopContinuousLocationTracking();
      unawaited(_syncServerContinuousTracking(false));
      return;
    }
    int intervalSec = (payload["intervalSec"] as num?)?.toInt() ?? 300;
    if (intervalSec < 30) intervalSec = 30;
    if (intervalSec > 3600) intervalSec = 3600;
    _startContinuousLocationTracking(intervalSec);
    unawaited(_syncServerContinuousTracking(true));
  }

  void _startContinuousLocationTracking(int intervalSec) {
    _continuousLocationTimer?.cancel();
    _continuousLocationTimer = Timer.periodic(
      Duration(seconds: intervalSec),
      (Timer t) => unawaited(_reportContinuousLocation()),
    );
    // 配置到达先补报一次：否则最长要等一个间隔（缺省 5 分钟）服务端才有新坐标。
    // 重连风暴会重复下发配置，1 分钟内已报过就不再触发一次新 GPS。
    final DateTime? last = _lastContinuousReportAt;
    if (last == null ||
        DateTime.now().difference(last) > const Duration(minutes: 1)) {
      unawaited(_reportContinuousLocation());
    }
  }

  void _stopContinuousLocationTracking() {
    _continuousLocationTimer?.cancel();
    _continuousLocationTimer = null;
  }

  /// 上一次向服务端上报持续定位的时刻（重连补报限流用）。
  DateTime? _lastContinuousReportAt;

  /// 统一出口：记录上报时刻并发送（source 固定 continuous）。
  void _sendContinuousReport(ClientLocationPayload payload) {
    _lastContinuousReportAt = DateTime.now();
    _ws.sendEvent("client.location_report", <String, dynamic>{
      "source": "continuous",
      ...payload.toJson(),
    });
  }

  /// 后台心跳可直接复用的 fix 上限：超过就当「可能已经移动」，走一次主动定位。
  static const Duration _continuousBackgroundFixMaxAge = Duration(minutes: 10);

  /// 后台主动定位的最小间隔：常驻流不产生 fix（长时间没动）时才补一次，
  /// 避免每 5 分钟唤醒 GPS（耗电）。
  static const Duration _continuousBackgroundFixMinGap = Duration(minutes: 15);

  /// 上一次后台主动定位的时刻（限流用）。
  DateTime? _lastBackgroundFixAttemptAt;

  /// 服务端 continuous 是否已拉起后台上报流（避免重复启动/误停用户自己的常驻开关）。
  bool _serverContinuousActive = false;

  /// 服务端 continuous 模式下的后台上报流：常驻前台服务 + 位移触发。
  ///
  /// 与前台定时器的分工：前台定时器主动取新 GPS（间隔 intervalSec）；这里负责
  /// App 退后台/锁屏后的位置变化——常驻定位流带自己的前台服务（location 类型），
  /// 后台照样能收到位移回调。仅在已拿到「始终允许」时启动，避免从连接事件里
  /// 反复弹权限框；权限只到「使用期间」时前台定时器照常工作。
  Future<void> _syncServerContinuousTracking(bool enabled) async {
    if (!enabled) {
      if (!_serverContinuousActive) return;
      _serverContinuousActive = false;
      // 用户自己也开了常驻开关时保留那条流，只撤服务端驱动的那份意图。
      if (!await ClientLocationService.getResidentLocationEnabled()) {
        await ClientLocationService.stopResidentTracking();
      }
      return;
    }
    if (_serverContinuousActive) return;
    if (!await ClientLocationService.hasAlwaysPermission()) {
      debugPrint(
        "[ContinuousLocation] 未授予「始终允许」，后台上报流未启动（前台定时器继续工作）",
      );
      return;
    }
    _serverContinuousActive =
        await ClientLocationService.startServerContinuousTracking(
      onFix: _sendContinuousReport,
    );
  }

  /// 持续模式单次上报：前台主动取新 GPS；后台回传常驻流最近一次 fix。
  ///
  /// 后台不做高频主动定位（Android 8+ 把后台定位限成每小时几次，硬轮询只是白耗电），
  /// 位置变化由常驻前台服务的位移回调（[_syncServerContinuousTracking]）即时上报；
  /// 这里的后台心跳负责「人没动也让 Agent 知道位置没变」：优先复用最近一次 fix，
  /// 只有它已过期（超过 [_continuousBackgroundFixMaxAge]）才低频补一次主动定位
  /// （至少间隔 [_continuousBackgroundFixMinGap]），绝不用过期坐标冒充当前位置。
  Future<void> _reportContinuousLocation() async {
    try {
      final bool? consent = await ClientLocationService.getLocationConsent();
      if (consent != true) {
        // 用户撤回定位同意：立刻停表，直到重新授权前不再产生任何位置上报
        _stopContinuousLocationTracking();
        return;
      }
      final AppLifecycleState? lifecycle =
          WidgetsBinding.instance.lifecycleState;
      final bool foreground =
          lifecycle == null || lifecycle == AppLifecycleState.resumed;
      if (!foreground) {
        final DateTime now = DateTime.now();
        final ClientLocationPayload? last =
            ClientLocationService.lastKnownPayload;
        final DateTime? lastAt = last == null
            ? null
            : DateTime.tryParse(last.capturedAt ?? "") ??
                ClientLocationService.lastKnownRecordedAt;
        if (last != null &&
            lastAt != null &&
            now.difference(lastAt).abs() <= _continuousBackgroundFixMaxAge) {
          // 常驻流最近刚给过 fix：直接复用，不唤醒 GPS。
          _sendContinuousReport(last);
          return;
        }
        // 位置过期（人长时间没动 → 常驻流没有新事件）：低频补一次主动定位。
        final DateTime? lastAttempt = _lastBackgroundFixAttemptAt;
        if (lastAttempt != null &&
            now.difference(lastAttempt) < _continuousBackgroundFixMinGap) {
          return;
        }
        _lastBackgroundFixAttemptAt = now;
        final ClientLocationPayload? fresh =
            await ClientLocationService.getCurrentLocationForAgentReply();
        if (fresh == null) return;
        final DateTime? freshAt = DateTime.tryParse(fresh.capturedAt ?? "");
        if (freshAt != null &&
            now.difference(freshAt).abs() > _continuousBackgroundFixMaxAge) {
          return; // 拿到的仍是旧 fix（磁盘兜底）：宁可不上报，别冒充当前位置
        }
        _sendContinuousReport(fresh);
        return;
      }
      final ClientLocationPayload? loc =
          await ClientLocationService.getCurrentLocationForChat();
      if (loc == null) return;
      _sendContinuousReport(loc);
    } catch (_) {
      // 单次失败静默
    }
  }

  void _showToast(String message) {
    if (!mounted) return;
    final ScaffoldMessengerState? messenger =
        ScaffoldMessenger.maybeOf(context);
    if (messenger == null) return;
    messenger
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(
          content: Text(
            message,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
          ),
          duration: const Duration(seconds: 3),
        ),
      );
  }

  /// 今日安排悬浮卡自动淡出计时器（surface.show 召唤时启动）
  Timer? _surfaceAutoHideTimer;

  /// 灵动岛日程倒计时刷新（「25 分钟后」随时间推进）。
  Timer? _islandScheduleTicker;

  /// 处理服务端 surface.show：按 surface 名召唤对应悬浮卡（Surface-on-Demand）。
  /// today_schedule 现召唤「桌面顶部灵动岛」：显示下一事项倒计时条目 +
  /// 自动展开日程卡，ttl 秒后收回。未知 surface 静默忽略。
  /// 数据由客户端自取（_loadTodayScheduleFuture），服务端只下发指令不搬日程数据。
  Future<void> _handleSurfaceShow(Map<String, dynamic> payload) async {
    if (kIsWeb || !Platform.isWindows) return;
    final String surface = payload["surface"]?.toString().trim() ?? "";
    if (surface != "today_schedule") return;
    final int ttlSeconds =
        int.tryParse(payload["ttlSeconds"]?.toString() ?? "") ?? 30;
    try {
      final List<ScheduleEvent> events = await _loadTodayScheduleFuture();
      final DateTime now = DateTime.now();
      final List<ScheduleEvent> sorted = List<ScheduleEvent>.from(events)
        ..sort((a, b) => a.startAt.compareTo(b.startAt));
      final List<Map<String, Object?>> agenda = <Map<String, Object?>>[];
      ScheduleEvent? next;
      for (final ScheduleEvent e in sorted) {
        final bool done = !e.startAt.isAfter(now);
        if (next == null && !done) next = e;
        agenda.add(<String, Object?>{
          "time":
              "${e.startAt.hour.toString().padLeft(2, '0')}:${e.startAt.minute.toString().padLeft(2, '0')}",
          "title": e.shortTitle ?? simplifyScheduleTitle(e.title),
          "hint": done ? "已完成" : "",
          "completed": done,
        });
      }
      final DynamicIslandLauncher launcher = DynamicIslandLauncher.instance;
      await launcher.setAgenda(agenda);
      final DynamicIslandController controller =
          DynamicIslandController.instance;
      final ScheduleEvent? focus = next;
      if (focus != null) {
        final int minutesAhead =
            focus.startAt.difference(now).inMinutes.clamp(0, 24 * 60);
        final String trailing = minutesAhead >= 60
            ? "${minutesAhead ~/ 60} 小时后"
            : (minutesAhead > 0 ? "$minutesAhead 分钟后" : "即将开始");
        controller.present(IslandEntry(
          id: "schedule.next",
          title: focus.shortTitle ?? simplifyScheduleTitle(focus.title),
          kind: IslandKind.schedule,
          trailing: trailing,
          priority: 2,
        ));
      }
      if (!controller.expanded) controller.toggleExpanded();
      _surfaceAutoHideTimer?.cancel();
      _surfaceAutoHideTimer = Timer(Duration(seconds: ttlSeconds), () {
        DynamicIslandController.instance.collapse();
      });
    } catch (e, st) {
      debugPrint("[surface.show] $surface failed: $e | $st");
    }
  }

  @override
  Widget build(BuildContext context) {
    final Widget app = _buildApp();
    // 启动黑层只在武装后覆盖：过渡结束且 init 完成才收层；未武装（未登录）整段不出现，
    // 注册页从第一帧起直接可见。
    // 黑层放行条件：过渡最短停留/淡出走完（onAnimationComplete →
    // _bootAnimDone）由 [BootAnimation.ready] 把关；ready 需初始化与预加载
    // 都落地（或超时兜底），否则黑层保持不透明遮罩。
    final bool bootReady =
        _bootPreloadTimedOut || (_isInitialized && _bootPreloadDone);
    final bool hideBoot = !_playBootAnimation || _bootAnimDone;
    final int bootEpoch = _bootEpoch;
    // 根部 Stack（boot 动画覆盖层）位于 MaterialApp 之上，须自带 Directionality，
    // 否则启动即抛 "No Directionality widget found"（alignment 依赖文本方向）。
    return Directionality(
      textDirection: TextDirection.ltr,
      child: Stack(
        children: <Widget>[
          Positioned.fill(child: app),
          if (!hideBoot)
            Positioned.fill(
              child: IgnorePointer(
                child: BootAnimation(
                  key: ValueKey<int>(bootEpoch),
                  ready: bootReady,
                  onAnimationComplete: () {
                    if (mounted && bootEpoch == _bootEpoch) {
                      setState(() => _bootAnimDone = true);
                    }
                  },
                ),
              ),
            ),
        ],
      ),
    );
  }

  /// 手机端登录门禁：黑白极简落地页 + 弹出小卡片两步邮箱验证
  /// （新邮箱即注册、已注册即登录，与 /accounts/web 同协议）。
  /// 登录成功复用 [_completeWebAuth]：落盘会话 → 运行时身份覆盖 →
  /// 按需进首启向导 → 主界面。门禁用独立 navigatorKey（理由同注册门禁）。
  Widget _buildMobileLoginGate() {
    return MaterialApp(
      navigatorKey: _gateNavigatorKey,
      title: "",
      theme: AppTheme.of(AppThemeVariant.dark).copyWith(
        // 与登录页/启动画面同色（#161616）：纯黑会在首帧产生灰→黑硬切闪跳
        scaffoldBackgroundColor: const Color(0xFF161616),
      ),
      // 黑底门禁页：edge-to-edge 下系统栏全透明 + 亮色图标（装配单源）
      home: MobileSystemBars(
        themeMode: ThemeMode.dark,
        child: MobileLoginPage(
          onLoggedIn: (String email) => unawaited(_completeWebAuth(email)),
        ),
      ),
    );
  }

  /// 手机端主壳：对话/日程/我的（用 MobileTheme，主题档与桌面端
  /// AppThemeVariant 互不串扰）。
  /// 登录后直接切入，不等桌面端的向导与 启动纯黑过渡；退出登录复用
  /// [_performLogout]（清会话 + 清身份覆盖 → 回手机登录门禁）。
  Widget _buildMobileMainGate() {
    return ValueListenableBuilder<ThemeMode>(
      valueListenable: _mobileThemeMode,
      builder: (BuildContext context, ThemeMode mode, _) {
        // 控制器只建一次（主题切换会让本 builder 重跑）：MobileHomePage 拿到
        // 注入的控制器后不再自建，两者指向同一条会话，分享进来的内容才会
        // 落在用户眼前的这屏上。接线只在新建时做一次，重跑不重复取件。
        // 手机端复用根状态这一份 _store（同一份 nextbot_store.json 只能有一个
        // 内存实例）：此前 MobileChatController 自建第二个 IsarLocalHistoryStore，
        // 两份 _preferences/_messages 快照互相覆盖——主壳每 60s 写存活心跳
        // （_writeAliveBeaconNow → savePreference → 整包 checkpoint）就会用启动时
        // 的旧偏好把语音已读集合（voicePlaybackReadIds）冲掉，表现为听完语音
        // 消掉红点，重启/重新登录又全部变回未读红点。
        final MobileChatController? existing = _mobileChatController;
        final MobileChatController chat = existing ??
            MobileChatController(
              historyStore: _store,
              // 新注册账号无历史可等：空缓存直接放行显示空态；
              // 老账号重新登录（重装场景）本地为空要等首次服务端回填。
              awaitServerHistoryOnEmpty: !_freshAccountLogin,
            );
        if (existing == null) {
          _mobileChatController = chat;
          _attachMobileBootGate(chat);
          ShareIntakeService.instance
            ..attachChat(chat)
            ..onEntryRequest = _openQuickNoteSheet
            ..onRouteRequest = _applyWidgetRoute
            ..onPushOpen = _handlePushOpen;
          // 透传写穿：原生队列里 App 被杀期间收到的消息，主壳就绪即落对话
          unawaited(_drainPushedInbox());
          // 补扫一次（2026-12-07）：点通知拉起进程时，系统常常先把 UI 拉起来
          // 才回调 onMessageReceived——首次取件时队列还空，内容就永远进不了
          // 对话（表现：通知弹了、点进去看不到）。取件幂等（取走即清空），
          // 延后补扫不会产生重复。
          unawaited(Future<void>.delayed(
            const Duration(seconds: 3),
            _drainPushedInbox,
          ));
        }
        return MaterialApp(
          debugShowCheckedModeBanner: false,
          navigatorKey: _mobileMainNavigatorKey,
          title: "NEXTBOT",
          theme: MobileTheme.light,
          darkTheme: MobileTheme.dark,
          themeMode: mode,
          // 系统栏装配单源见 app/mobile_bootstrap.dart（与调试入口共用）
          home: MobileSystemBars(
            themeMode: mode,
            child: MobileHomePage(
              key: _mobileHomeKey,
              chatController: chat,
              themeMode: mode,
              onThemeModeChanged: (ThemeMode m) => _mobileThemeMode.value = m,
              onLogout: _performLogout,
              agentName: _agentName,
            ),
          ),
        );
      },
    );
  }

  /// 原生入口（长按快捷方式 / 磁贴 / 常驻通知「记一下」）→ 半屏速记卡。
  ///
  /// 必须用 [_mobileMainNavigatorKey] 的 context：速记卡要挂在手机主壳那个
  /// 独立 MaterialApp 里，根导航器的 context 在 MobileTheme 之外，弹出来的卡
  /// 会是桌面端主题（与行程页/图片预览当初踩过的同一个坑）。
  void _openQuickNoteSheet(String entry) {
    final BuildContext? ctx = _mobileMainNavigatorKey.currentContext;
    if (ctx == null) {
      debugPrint("[share-intake] 主壳未就绪，入口 $entry 留到下次取件");
      return;
    }
    // 取件可能正落在一次 build 里（attachChat 触发的第一次 drain），
    // 弹模态要等这一帧画完，否则 Navigator 会在构建期改子树。
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) unawaited(QuickNoteSheet.show(ctx, entry));
    });
  }

  /// 桌面小组件各区域（2026-11-23 PRD §5.3）→ 主壳切 tab。
  ///
  /// 与 [_openQuickNoteSheet] 同一个来路（原生队列 → ShareIntakeService.drain），
  /// 所以同样要等这一帧画完再动导航器：取件常落在 attachChat 触发的那次 build 里。
  /// 落点表与去重判定都在 [WidgetNavGate]（纯函数，可单测），这里只碰导航。
  /// 切的是 IndexedStack 的 index 而不是 push 路由，故重复点按天然不叠栈；
  /// 已经在目标页时闸会返回 null，连那一屏的 refresh 都不补第二次。
  void _applyWidgetRoute(String route) {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      final MobileHomePageState? home = _mobileHomeKey.currentState;
      if (home == null) {
        debugPrint("[widget-route] 主壳未就绪，$route 留到下次取件");
        return;
      }
      final int? tab = _widgetNavGate.accept(route, currentTab: home.tabIndex);
      if (tab == null) return;
      home.goToTab(tab);
    });
  }

  /// 透传写穿取件（2026-11-25）：HMS 透传在 App 被杀/后台时由原生落队列，
  /// 这里取走并写进本地对话。服务端 WAL 留底是另一条路（连网时历史回填），
  /// 两条路在控制器里按稳定 id / 正文包含去重，不会出现两份。
  Future<void> _drainPushedInbox() async {
    if (kIsWeb || !Platform.isAndroid) return;
    final MobileChatController? chat = _mobileChatController;
    if (chat == null) return;
    try {
      final List<Map<String, dynamic>> items =
          await MobilePushRegistrar.takePushedInbox();
      if (items.isEmpty) return;
      chat.ingestPushedMessages(items);
    } catch (e) {
      debugPrint("[push-inbox] 取件失败: $e");
    }
  }

  /// 厂商推送点开（2026-11-25「点通知直达」）：深链把 intentId/deliveryId 带进来。
  ///
  /// 2026-12-03 用户定调：主动内容一律先落对话流，点通知只把用户带回对话界面
  /// 看那条消息，不再拉取意图弹底部半屏页；进程被杀时原生透传队列会在进主壳时
  /// 写回对话，动作按钮就挂在气泡上。
  /// 2026-12-17：与本地通知点开统一进同一条待处理队列（见
  /// [_consumePendingNotificationOpen]），冷启动时纳入启动闸门。
  void _handlePushOpen(String intentId, String deliveryId) {
    _queueNotificationOpen(intentId: intentId, deliveryId: deliveryId);
  }

  /// 点通知进入的唯一排队入口：本地通知载荷 / 厂商推送深链都先记下来。
  /// 主壳与控制器已就绪（热启动）立即消费；尚未就绪（冷启动停在门禁或主壳
  /// 还在建）则挂起，由 [_attachMobileBootGate] 在放行首屏前统一消费完。
  void _queueNotificationOpen({
    Map<String, dynamic>? payload,
    String intentId = "",
    String deliveryId = "",
  }) {
    if (payload != null) _pendingNotificationPayload = payload;
    if (intentId.isNotEmpty || deliveryId.isNotEmpty) {
      _pendingPushIntentId = intentId;
      _pendingPushDeliveryId = deliveryId;
    }
    if (!_hasPendingNotificationOpen) return;
    _kickNotificationOpen();
  }

  /// 驱动待处理通知请求的消费（幂等：已有消费在跑时不重复起）。
  void _kickNotificationOpen() {
    if (_notificationOpenWork != null) return;
    if (!_hasPendingNotificationOpen) return;
    final MobileChatController? chat = _mobileChatController;
    if (chat == null) return; // 主壳未建：请求挂起，attach 后统一消费
    final Future<void> work = _consumePendingNotificationOpen(chat);
    _notificationOpenWork = work;
    final Future<void> settled = work.then<void>(
      (_) {},
      onError: (Object e, StackTrace st) {
        debugPrint("[notification-open] 消费失败: $e");
      },
    );
    unawaited(settled.whenComplete(() {
      if (identical(_notificationOpenWork, work)) _notificationOpenWork = null;
      // 消费期间又有新的点按进来：接着消费
      if (_hasPendingNotificationOpen) _kickNotificationOpen();
    }));
  }

  /// 消费一轮全部待处理的通知打开请求（主会话归位 → 消息落流 → 切对话页 →
  /// 权威内容对账 → 绘制帧落地）。返回时首屏内容已经具备上屏条件。
  Future<void> _consumePendingNotificationOpen(
      MobileChatController chat) async {
    while (_hasPendingNotificationOpen) {
      if (!mounted || _mobileChatController != chat) return;
      final Map<String, dynamic>? payload = _pendingNotificationPayload;
      final String intentId = _pendingPushIntentId;
      final String deliveryId = _pendingPushDeliveryId;
      _pendingNotificationPayload = null;
      _pendingPushIntentId = "";
      _pendingPushDeliveryId = "";
      if (payload != null) {
        // 2026-12-09 R3「点开即见」：先用载荷本地幂等落一条临时气泡立即渲染。
        chat.upsertFromPushPayload(payload);
      }
      // 先归位主会话（2026-12-12 根因修复）：点通知此前只切到 chat tab，
      // 若用户上一次停在旁聊线程，主会话里的卡片不在视野中——表现为
      // 「通知点进来没有卡，过一会切回去又出现」。
      await chat.returnToMain();
      if (!mounted || _mobileChatController != chat) return;
      // 原生透传队列写穿（数据型推送的正文/卡片就在里面）。
      await _drainPushedInbox();
      if (!mounted || _mobileChatController != chat) return;
      // 服务端 WAL 对账：通知型推送 / 透传丢帧时这是内容的唯一来源。
      // 冷启动值得为「进来就有内容」等一小段（有上限，超时不挡入场）；
      // 热启动（已入场）不等待，后台补完原地替换。
      if (_playBootAnimation && !_bootAnimDone) {
        try {
          await chat.syncPushedHistory().timeout(
                const Duration(milliseconds: 2500),
              );
        } catch (_) {
          // 网络失败不挡入场：已有本地历史/临时气泡先上屏，回前台会再对账
        }
        // 再次写穿：拉起进程时系统可能晚于首次取件才把透传投进原生队列。
        await _drainPushedInbox();
        if (!mounted || _mobileChatController != chat) return;
      } else {
        unawaited(chat.syncPushedHistory());
      }
      // 切到对话 tab，并等这一帧真正画出来（上面所有 setState 的数据）。
      _applyWidgetRoute("chat");
      await _waitMainShellFirstFrames();
      debugPrint(
          "[notification-open] 已消费 intent=${intentId.isEmpty ? "-" : intentId} "
          "delivery=${deliveryId.isEmpty ? "-" : deliveryId}");
    }
  }

  /// 注册门禁页：与独立预览窗口同款深色整页（页面自带自绘标题栏与
  /// 窗口按钮，深色独占不随应用主题切换）。
  Widget _buildRegisterGate() {
    return MaterialApp(
      // 门禁用独立 navigatorKey：与加载页/主应用互斥切换时，共享 GlobalKey
      // 会触发 Navigator 收养重挂，旧页面子树被搬进新 MaterialApp，
      // home: RegisterPage 永不生效（表现为永远停在旧分支页面）。
      navigatorKey: _gateNavigatorKey,
      title: "",
      theme: AppTheme.of(AppThemeVariant.dark).copyWith(
        scaffoldBackgroundColor: Colors.black,
      ),
      home: RegisterPage(onAuthenticated: _completeWebAuth),
    );
  }

  /// 首启向导门禁：独立 MaterialApp（同注册门禁的隔离理由）。
  Widget _buildOnboardingGate() {
    return MaterialApp(
      navigatorKey: _onboardingNavigatorKey,
      title: "",
      debugShowCheckedModeBanner: false,
      theme: AppTheme.of(AppThemeVariant.dark).copyWith(
        scaffoldBackgroundColor: Colors.black,
      ),
      home: OnboardingFlow(
        onComplete: _completeOnboarding,
      ),
    );
  }

  Widget _buildLoadingApp() {
    return ValueListenableBuilder<AppThemeVariant>(
      valueListenable: AppThemeController.instance,
      builder: (BuildContext _, AppThemeVariant variant, __) {
        final bool isLightTheme = variant == AppThemeVariant.warm;
        final Color loadingColor =
            isLightTheme ? AppPalette.warmOnSurface : Colors.white;
        return MaterialApp(
          title: "",
          theme: AppTheme.of(variant),
          home: Scaffold(
            backgroundColor: AppPalette.resolveMainPanel(variant),
            // 初始化页也铺自绘标题栏，保证窗口可拖拽/可关闭。
            body: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: <Widget>[
                const AppWindowTitleBar(),
                Expanded(
                  child: Center(
                    child: Column(
                      mainAxisAlignment: MainAxisAlignment.center,
                      children: [
                        CircularProgressIndicator(
                          color: loadingColor,
                        ),
                        const SizedBox(height: 16),
                        Text(
                          '正在初始化...',
                          style: TextStyle(
                            color: loadingColor.withValues(alpha: 0.7),
                            fontSize: 14,
                          ),
                        ),
                      ],
                    ),
                  ),
                ),
              ],
            ),
          ),
        );
      },
    );
  }

  /// 账号门禁：读盘结果未出前沿用加载页；未注册/已退出登录时整页注册页
  /// 顶在最前——重量级初始化照常在后台跑，注册成功落盘即切入主界面。
  Widget _buildApp() {
    if (!_sessionLoaded) {
      // 仅异常入口落此分支（正常冷启动 outcome 已在首帧前决议）。
      if (_isMobile) {
        return _buildMobileLoginGate();
      }
      return _buildLoadingApp();
    }
    // 手机端全链走手机 UI：登录门禁 → 手机主壳（对话/日程/我的）。
    // 桌面端的注册门禁/首启向导/启动纯黑过渡/主界面均不参与；根组件的重量级
    // 初始化照常后台跑——主动通知、简报、通话等根能力与主壳解耦。
    //
    // ⚠️ 铁律（用户 2026-10-13 明令）：这个分支只在真手机平台生效。
    // 桌面 exe 必须永远落到下方桌面链路（注册门禁 → 首启向导 → 桌面主壳
    // AppSidebar），任何调试/排查都不许让桌面 exe 路由进手机壳
    // （MobileLoginPage / MobileHomePage）。手机 UI 一律走本生产入口调试。
    if (_isMobile) {
      if (_accountEmail == null) {
        return _buildMobileLoginGate();
      }
      return _buildMobileMainGate();
    }
    if (_accountEmail == null) {
      return _buildRegisterGate();
    }
    // 首启向导：仅本次真正新建账号（网页回连 fresh=1）才进入——进度条动画
    // +称呼/名字同屏+模型两步顶在主界面之前；已注册邮箱换机登录直达主界面。
    // 重量级初始化照常后台跑，向导动画本身就是 init 等待屏（完成即 _isInitialized，无闪屏）。
    if (_needsOnboarding && !_onboardingDone) {
      return _buildOnboardingGate();
    }
    // 如果还未初始化，显示加载界面
    if (!_isInitialized) {
      return _buildLoadingApp();
    }

    // 监听主题控制器，切换配色时重建整个 MaterialApp。
    return ValueListenableBuilder<AppThemeVariant>(
      valueListenable: AppThemeController.instance,
      builder: (BuildContext _, AppThemeVariant variant, __) {
        // 同步 Windows 标题栏颜色跟随主题（启动黑层覆盖期间恒为深色）
        unawaited(WindowsTitleBarTheme.setDarkMode(
          (_playBootAnimation && !_bootAnimDone) ||
              variant == AppThemeVariant.dark,
        ));
        return MaterialApp(
          navigatorKey: _rootNavigatorKey,
          title: "",
          theme: AppTheme.of(variant),
          // 玻璃态通知卡挂在 navigator 之上：任意路由上方均可弹出，
          // 关闭后及时移除 BackdropFilter 层避免常驻模糊开销。
          // 「检查更新」结果浮卡同层锚定在侧栏更新按钮正上方。
          // 左下角更新胶囊（VS Code 式）同层锚定窗口左下角。
          // （灵动岛已移至桌面顶部原生窗口，不再挂在 builder 层。）
          builder: (BuildContext context, Widget? child) => GlassNotifyHost(
            child: UpdateResultCardHost(
              child: UpdateCornerToastHost(child: child),
            ),
          ),
          home: Builder(
            builder: (BuildContext context) {
              return Scaffold(
                body: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: <Widget>[
                    // 自绘标题栏：与左侧边栏同色，最右侧窗口按钮。
                    const AppWindowTitleBar(),
                    Expanded(
                      child: Stack(
                        clipBehavior: Clip.none,
                        children: <Widget>[
                          Row(
                            crossAxisAlignment: CrossAxisAlignment.stretch,
                            children: <Widget>[
                              AppSidebar(
                                tabIndex: _tabIndex,
                                onTabSelected: _selectTab,
                                currentTheme: _themeChoice,
                                onSetLightTheme: _setLightTheme,
                                onSetDarkTheme: _setDarkTheme,
                                onSetSystemTheme: _setSystemTheme,
                                inboxUnread: _inboxUnread,
                                onInboxUnreadChanged: (int unread) {
                                  if (mounted) {
                                    _inboxState.applyUnreadCount(unread);
                                    setState(() =>
                                        _inboxUnread = _inboxState.unreadCount);
                                  }
                                },
                                onOpenSettings: _openSettings,
                                onCheckUpdate: _checkForUpdateManually,
                                onOpenUserMenuFeedback: _openUserMenuFeedback,
                                onOpenDevices: _openDevicesPage,
                                userName:
                                    _accountEmail?.split("@").first ?? "king",
                                userAvatarUrl:
                                    UserAvatarApi.resolveUrl(_userAvatarPath),
                                onSetAvatar: _setUserAvatar,
                                onLogout: _logout,
                              ),
                              VerticalDivider(
                                width: 1,
                                thickness: 1,
                                color:
                                    AppPalette.resolveSidebarSeparator(variant),
                              ),
                              Expanded(
                                child: RepaintBoundary(
                                  child: Column(
                                    crossAxisAlignment:
                                        CrossAxisAlignment.stretch,
                                    children: <Widget>[
                                      // 对话 Tab 顶部原有一条 40px 空 AppBar（kTabTitles
                                      // 全为空串，纯占位）。2026-11-27 起删除：让桌面
                                      // 数字人头像+名字直接顶到对话区最上方。自绘标题栏
                                      // AppWindowTitleBar 保留，窗口拖拽/关闭不受影响。
                                      Expanded(
                                        child: MainPanel(
                                          child: _buildMainContent(),
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                              ),
                            ],
                          ),
                          // 右侧面板：顶到自绘标题栏下沿（Stack 顶端），
                          // 在面板宽度范围内覆盖 AppBar / 主内容。
                          // side 模式 288px，split 模式动态宽度。
                          // 仅在 chat tab + 宽屏时显示。
                          _buildRightPanelOverlay(),
                        ],
                      ),
                    ),
                  ],
                ),
              );
            },
          ),
        );
      },
    );
  }

  /// 「主题」→「亮色」
  void _setLightTheme() {
    setState(() => _themeChoice = ThemeChoice.light);
    AppThemeController.instance.setVariant(AppThemeVariant.warm);
  }

  /// 「主题」→「暗色」
  void _setDarkTheme() {
    setState(() => _themeChoice = ThemeChoice.dark);
    AppThemeController.instance.setVariant(AppThemeVariant.dark);
  }

  /// 「主题」→「跟随系统」
  /// 读取当前平台亮度,立即套用;平台亮度后续变化不会自动重算
  /// (用户需要重新点一次才会重新同步)。
  void _setSystemTheme() {
    final Brightness platformBrightness = MediaQuery.platformBrightnessOf(
      context,
    );
    setState(() => _themeChoice = ThemeChoice.system);
    AppThemeController.instance.setVariant(
      platformBrightness == Brightness.dark
          ? AppThemeVariant.dark
          : AppThemeVariant.warm,
    );
  }

  /// 侧栏底部「设置」按钮:全屏打开设置页（左侧分区侧栏 + 右侧内容区）
  void _openSettings() {
    final BuildContext? navCtx = _rootNavigatorKey.currentContext;
    if (navCtx == null || !navCtx.mounted) return;
    Navigator.of(navCtx).push<void>(
      MaterialPageRoute<void>(
        builder: (BuildContext ctx) => const SettingsPage(),
      ),
    );
  }

  /// 用户菜单「反馈」:弹出反馈弹窗(吐槽/报障/建议 + 我的反馈记录)
  ///
  /// 本 State 的 context 在 MaterialApp(即 Navigator)之上,直接传给 showDialog
  /// 会抛 "does not include a Navigator" 且 release 下静默——表现为点了反馈
  /// 什么都不弹。必须经 [_rootNavigatorKey] 取 Navigator 内部的 context。
  void _openUserMenuFeedback() {
    final BuildContext? navCtx = _rootNavigatorKey.currentContext;
    if (navCtx == null || !navCtx.mounted) return;
    FeedbackDialog.show(navCtx);
  }

  /// 灵动岛登录门禁：已登录且过完首启向导（进入主壳）才建窗上屏；
  /// 注册/登录/向导阶段默认隐藏，退出登录立即收回。
  void _syncIslandGate() {
    final bool show =
        _accountEmail != null && !(_needsOnboarding && !_onboardingDone);
    unawaited(DynamicIslandLauncher.instance.setVisible(show));
    if (show) unawaited(initDynamicIsland());
  }

  /// 读本机账号会话：已注册（冷启动）武装 N 开场动画后进主界面；
  /// 未注册直接亮注册页，不播开场动画。手机端已在 main() 首帧前读完，
  /// 这里只补后台动作（灵动岛门禁/头像），不重复读盘、不重挂动画。
  /// 冷启动一律直达主界面——首启向导只在「本次回连真正新建账号」那一刻
  /// 由 [_completeWebAuth] 触发，已注册邮箱换机重登不再重跑向导（2026-10-16）。
  /// 登录邮箱同步写进 [ApiConfig.runtimeUserId]——WS/HTTP/本地存储的
  /// 身份全链以邮箱为准，不同账号数据互不串台。
  /// 本机身份解析（主流顺序：凭据优先）。
  ///
  /// ① account token 的归属——登录时服务端签发，身份权威来自服务端而不是
  ///    本地某个文件是否存在；
  /// ② 账号会话文件里的邮箱（老版本落盘 / 服务端未签发 token 的场景）。
  ///
  /// 两者都没有才是真正未登录，此时 [ApiConfig.effectiveActorId] 回落到设备
  /// 匿名身份（installId），不再用编译期 `sessionId` 冒充账号——否则所有
  /// 未登录设备会挤在同一个 actor 上，记忆/世界/配额互相串台。
  String? _resolveLocalIdentity(String? sessionEmail) {
    final String mail = ApiConfig.normalizeIdentity(sessionEmail);
    if (mail.isNotEmpty) return mail;
    if (AccessCredentialStore.instance.hasCredentials) {
      final String fromToken =
          ApiConfig.normalizeIdentity(AccessCredentialStore.instance.userId);
      if (fromToken.isNotEmpty) return fromToken;
    }
    return null;
  }

  /// 换账号/重新登录时把对话视图切到 [actorId] 的历史。
  ///
  /// 桌面端根 State 在「退出登录 → 重新登录」之间不重建（`_messages` 是实例
  /// 字段），若只切 `ApiConfig.runtimeUserId` 而不动内存，上一个账号的气泡会
  /// 原样留在新账号界面——这正是「换号后历史一模一样」的根因。
  /// 本地 store 本身按 sessionId(=effectiveActorId) 分桶、服务端 history 按
  /// userId 过滤，两端隔离都在；断的只有内存这一层，这里补上。
  Future<void> _reloadHistoryForActor(String actorId) async {
    final String actor = ApiConfig.normalizeIdentity(actorId);
    if (actor.isEmpty) return;

    // 1) 先清内存：旧账号气泡立即从当前视图移除。
    _messages.clear();
    _assistantMessageIndexById.clear();
    _sentGalleryImageBytes.clear();
    if (mounted) {
      setState(() {
        _agentName = "";
      });
    }

    // 2) 按新 actor 重读本地桶（store 按 sessionId 分桶，天然隔离）。
    try {
      await _store.init();
      final List<ChatMessage> cached = (await _store.listMessages(actor))
          .map(_sanitizeLoadedChatMessage)
          .toList();
      if (!mounted) return;
      setState(() {
        _messages.addAll(cached);
        _rebuildAssistantIndex();
      });
    } catch (e) {
      debugPrint("[AccountSwitch] reload local history failed: $e");
    }

    // 3) 拉新账号的服务端历史回填（首次登录/换机本地为空时，历史全靠这一步
    //    渲染出来）。_pullServerHistoryIntoStream 内部取
    //    ApiConfig.effectiveActorId，此时已指向本账号，不会串回旧账号。
    //    桌面端这里 await 到合并上屏（启动黑层等本函数返回才淡出）；手机端该
    //    函数直接返回，真实回填由 MobileChatController 的预加载闸门把关。
    await _pullServerHistoryIntoStream();
  }

  Future<void> _loadAccountSession() async {
    if (widget.initialSessionLoaded) {
      // 桌面端：会话已在 main() 首帧前读完。留一个事件循环边界，灵动岛/
      // 头像等平台侧动作不挤在 initState 内同步执行；此时 启动黑层已在首帧
      // 开播，绝不 setState 重挂（重挂会重置动画进度，等于又插一段空白）。
      await Future<void>.delayed(Duration.zero);
    } else if (_isMobile) {
      // 兜底路径（异常入口未传 startupOutcome）：等 main() 读盘 Future 完成
      // 再决议，撞不上 load() 的 _loaded 幂等位。
      await _mobileBootWarmup;
      await AccountSessionStore.instance.load(); // 幂等
    } else {
      await AccountSessionStore.instance.load();
    }
    // 身份来源（主流顺序：凭据优先，与 main() 原首帧决议同语义）：
    //  ① 本机 access token 的归属——登录时服务端签发，权威且不受读盘时序影响；
    //  ② 账号会话文件里的邮箱（老版本落盘 / 服务端未签发 token 的场景）。
    // 两者都没有 = 真正未登录，回落设备匿名身份（ApiConfig.effectiveActorId）。
    final String? localIdentity = _resolveLocalIdentity(
      AccountSessionStore.instance.email,
    );
    ApiConfig.runtimeUserId = localIdentity;
    // 账号读写都在鉴权链路里：身份一确定就重绑连接（登录/切换/回连共用此路）。
    WsChatService.shared.ensureIdentityAnnounced();
    if (!mounted) return;
    if (!widget.initialSessionLoaded) {
      // 仅兜底路径会走到：首帧未决议，后台读完才切主壳并武装。
      // 正常手机端冷启动 outcome 已在首帧成型，绝不走这里（无二次重挂）。
      setState(() {
        _accountEmail = localIdentity;
        _sessionLoaded = true;
        _startColdBootTransition(hasAccount: _accountEmail != null);
      });
    }
    _syncIslandGate();
    // 调试直登（仅 debug 构建 + 手机端）：模拟器里每次都要输邮箱验证码太碍事，
    // 这里在**完全没有登录态**时自动用固定调试账号进主壳。已有账号/凭据一律
    // 不动，退出登录后本次进程也不再自动登（能正常测登录/注册流程）。
    if (kDebugMode && _isMobile && _accountEmail == null) {
      unawaited(_debugAutoLogin());
    }
    if (_accountEmail != null) {
      unawaited(_loadUserAvatar());
      // 冷启动自动登录（会话恢复）也补权限询问（2026-11-20）：此前只有显式
      // 登录（_completeWebAuth）触发，「通知/定位」被拆到下一次登录才弹。
      // _runMobilePermissionBootstrap 对已到位的权限自动跳过，老用户零打扰。
      if (_isMobile) {
        unawaited(_promptPermissionsAfterEnteringMainShell());
      }
    }
  }

  /// 调试直登账号：本机 dev 后端未配 SMTP（OTP 闸关闭），登录/注册都免验证码。
  /// 仅 debug 构建使用；改这个值请先确认服务端已有对应账号（没有会自动补建）。
  static const String _debugAutoLoginEmail = "debug@nextbot.local";

  /// 本次进程是否已尝试过调试直登（退出登录后不再自动登回去）。
  bool _debugAutoLoginTried = false;

  /// 调试直登：手机端模拟器里免去每次输邮箱 + 验证码。
  ///
  /// 只在 `kDebugMode` 且**完全没有登录态**时由 [_loadAccountSession] 触发，
  /// 走的是与登录页同样的两条接口（login → 账号不存在才 register），成功后
  /// 复用 [_completeWebAuth]，落盘凭据 / 身份收敛 / 权限询问一条不落。
  /// release 构建里 `kDebugMode` 是编译期常量 false，这段会被整段裁掉。
  Future<void> _debugAutoLogin() async {
    if (!kDebugMode || _debugAutoLoginTried) return;
    _debugAutoLoginTried = true;
    final EmailLoginApi api = EmailLoginApi();
    EmailLoginResult r = await api.login(_debugAutoLoginEmail);
    if (!r.ok && r.accountNotFound) {
      // 服务端还没有这个调试账号：OTP 闸关闭时注册同样免验证码
      r = await api.register(_debugAutoLoginEmail, name: "调试");
    }
    if (!r.ok) {
      // 静默放弃：留在登录页让用户手动登，不弹错也不打断
      debugPrint("[debugAutoLogin] 放弃：${r.error}");
      return;
    }
    final String? token = r.accessToken?.trim();
    if (token != null && token.isNotEmpty) {
      await AccessCredentialStore.instance.save(
        AccessDeviceBinding(
          token: token,
          userId: _debugAutoLoginEmail,
          tokenId: r.accessTokenId,
          expiresAt: r.accessTokenExpiresAt,
        ),
        deviceId: r.deviceId,
      );
    }
    if (!mounted) return;
    await _completeWebAuth(_debugAutoLoginEmail);
  }

  /// 武装启动纯黑过渡（所有冷启动 + 登录/注册成功进主壳 + 首次登录向导完成）。
  ///
  /// 黑层先保证最短停留（见 [BootAnimation]），再等 [waitFor] 里本轮要遮的
  /// 预加载（对话历史/头像等）全部落地；超过 [_kBootPreloadMaxWait] 强制放行。
  void _armBootTransition(
      {List<Future<void>> waitFor = const <Future<void>>[]}) {
    final int epoch = ++_bootEpoch;
    _playBootAnimation = true;
    _bootAnimDone = false;
    _bootPreloadDone = false;
    _bootPreloadTimedOut = false;
    _bootPreloadCapTimer?.cancel();
    _bootPreloadCapTimer = Timer(_kBootPreloadMaxWait, () {
      if (!mounted || epoch != _bootEpoch) return;
      setState(() {
        _bootPreloadTimedOut = true;
        _bootPreloadDone = true;
      });
    });
    // 统一追加「主壳首帧落地」闸门（2026-12-16）：首次登录/向导完成切换主壳时，
    // 即便数据闸门瞬间完成，也要等新界面真正完成首帧绘制再开始计时淡出。
    final List<Future<void>> pending = <Future<void>>[
      ...waitFor,
      _waitMainShellFirstFrames(),
    ];
    if (pending.isEmpty) {
      _bootPreloadCapTimer?.cancel();
      _bootPreloadDone = true;
      return;
    }
    Future.wait<void>(
      pending.map((Future<void> f) => f.then<void>(
            (_) {},
            onError: (Object _) {},
          )),
    ).whenComplete(() {
      if (!mounted || epoch != _bootEpoch || _bootPreloadDone) return;
      _bootPreloadCapTimer?.cancel();
      setState(() => _bootPreloadDone = true);
    });
  }

  /// 等主壳首帧绘制落地（连续两帧，确保列表/头像布局完成）。
  Future<void> _waitMainShellFirstFrames() async {
    await WidgetsBinding.instance.endOfFrame;
    await WidgetsBinding.instance.endOfFrame;
  }

  /// 手机主壳控制器首次创建：把它接入本轮启动闸门（2026-12-17 对齐主流：
  /// 「本地数据 + 点通知打开请求 + 真实绘制帧」三者齐了才放行黑层）。
  ///
  /// 顺序：
  ///   1. 本地历史恢复落地（[MobileChatController.bootPreloadReady]）；
  ///   2. 原生中转队列首批取件（厂商推送点开/路由都在这条队列里）+ 通知插件
  ///      初始化（本地通知冷启动的启动载荷在 init 里读出）——先知道是不是
  ///      点通知进来的；
  ///   3. 若为通知进入，把打开请求消费完（主会话归位 → 消息落流 → 切对话页
  ///      → WAL 对账有上限地等一段）；
  ///   4. 等上述数据写入后的真实绘制帧完成（连续两帧），黑层才允许淡出。
  /// 任一步异常都放行（兜底由上层的 [_kBootPreloadMaxWait] 再把一道关）。
  void _attachMobileBootGate(MobileChatController chat) {
    final Completer<void> gate = _bootMobileHistoryGate ?? Completer<void>();
    _bootMobileHistoryGate = gate;
    unawaited(_runMobileBootGate(chat, gate));
  }

  Future<void> _runMobileBootGate(
      MobileChatController chat, Completer<void> gate) async {
    try {
      // 1. 本地历史恢复（含失败降级）。
      await chat.bootPreloadReady;
      // 2. 等原生入口就绪：中转队列首批取件 + 通知插件初始化。
      //    加短超时，避免某个平台通道异常把首屏拖到总兜底上限。
      try {
        await ShareIntakeService.instance.initialDrain
            .timeout(const Duration(seconds: 2));
      } catch (_) {}
      try {
        await LocalNotificationService.initReady
            .timeout(const Duration(seconds: 2));
      } catch (_) {}
      // 3. 消费通知进入请求（冷启动时打开请求可能刚在步骤 2 入队；
      //    消费期间又到的会由循环接着消费）。
      _kickNotificationOpen();
      while (_notificationOpenWork != null) {
        final Future<void> work = _notificationOpenWork!;
        try {
          await work;
        } catch (_) {}
        _kickNotificationOpen();
      }
      // 4. 数据写入后的真实绘制帧：本地历史、通知气泡、目标 tab 都已布局。
      await _waitMainShellFirstFrames();
    } catch (e) {
      debugPrint("[BootGate] mobile gate error: $e");
    } finally {
      if (!gate.isCompleted) gate.complete();
    }
  }

  /// 拉取当前账号头像（非关键链路：失败静默，各展示位回退缺省球）。
  Future<void> _loadUserAvatar() async {
    try {
      final String? path = await UserAvatarApi().fetchAvatarPath();
      if (!mounted || path == _userAvatarPath) return;
      setState(() => _userAvatarPath = path);
    } finally {
      // 头像预加载落地（含失败）：放行启动黑层等待。
      final Completer<void>? gate = _bootAvatarGate;
      if (gate != null && !gate.isCompleted) gate.complete();
    }
  }

  /// 用户菜单「设置头像」：选图 → 上传 → 三处展示位即时刷新。
  Future<void> _setUserAvatar() async {
    final PickedImage? file = await pickGalleryImage();
    if (file == null) return;
    if (file.bytes.isEmpty) {
      _showUserMenuToast("读取图片失败，请换一张试试");
      return;
    }
    final String? path = await UserAvatarApi()
        .uploadAvatar(Uint8List.fromList(file.bytes), file.name);
    if (!mounted) return;
    if (path == null) {
      _showUserMenuToast("头像上传失败，请稍后再试");
      return;
    }
    setState(() => _userAvatarPath = path);
    _showUserMenuToast("头像已更新");
  }

  /// 用户菜单动作的全局提示（State 的 context 在 Navigator 之上，
  /// 与 [_openUserMenuFeedback] 同理走 [_rootNavigatorKey]）。
  void _showUserMenuToast(String message) {
    final BuildContext? navCtx = _rootNavigatorKey.currentContext;
    if (navCtx == null || !navCtx.mounted) return;
    ScaffoldMessenger.maybeOf(navCtx)?.showSnackBar(
      SnackBar(content: Text(message)),
    );
  }

  /// 网页登录回连：落盘会话 → 切入主界面。
  /// 注册/登录本身已在 /accounts/web 网页端对控制面完成（幂等），
  /// 这里只负责本机登录态；落盘成功前门禁不放行，抛错由注册页捕获展示。
  /// 登录身份先写进 [ApiConfig.runtimeUserId] 再切界面，保证切入主界面
  /// 后所有请求立刻带上本账号身份。另外向控制面补一次账号自注册（幂等）：
  /// 防网页注册落在别处/失败时后台用户列表缺行。首次切入主界面武装一次
  /// N 开场动画（重登录时重置播完标记）。
  ///
  /// 首启向导仅在 [freshCreated]（本次回连真正新建了账号）时触发：
  /// 已注册邮箱在任意机器登录都直达主界面（2026-10-16），称呼/名字等
  /// 账号级配置随账号走，模型接入可事后在设置页补配。
  Future<void> _completeWebAuth(String email,
      {bool freshCreated = false}) async {
    final String mail = email.trim();
    // 手机端登录成功即刻进入黑层过渡（2026-12-18 用户要求：黑层必须在点击
    // 登录之后马上出现，不能先闪回登录页）：save 内部先同步写入内存登录态
    // 再异步落盘（_write 自身吞异常、不抛），文件 IO 不挡切主壳这一帧。
    // 桌面端维持原语义：落盘完成后才放行门禁。
    final Future<void> sessionSave = AccountSessionStore.instance.save(mail);
    if (_isMobile) {
      unawaited(sessionSave);
    } else {
      await sessionSave;
    }
    ApiConfig.runtimeUserId = _resolveLocalIdentity(mail);
    // 账号读写都在鉴权链路里：身份一确定就重绑连接（登录/切换/回连共用此路）。
    WsChatService.shared.ensureIdentityAnnounced();
    unawaited(ControlPlaneAccount.ensureRegistered());
    if (!mounted) return;
    // 手机端登录/注册成功同样压纯黑过渡（2026-12-18 与已登录冷启动统一）：
    // 此前手机端登录不压黑层，点击登录后主壳直接露出，当时本地历史还没来得及
    // 恢复、重装场景还要等首次服务端回填，表现为「主界面内容没渲染出来/过一会
    // 才跳出来」。现在登录成功与冷启动走同一道闸门（[ _attachMobileBootGate ]：
    // 本地历史 / 空缓存首次回填 + 通知进入请求 + 真实绘制帧），黑层撤掉时
    // 首屏内容已经就绪。桌面端维持原闸门+过渡（新建账号由首启向导把关）。
    final bool playBlack = _isMobile || !freshCreated;
    _freshAccountLogin = freshCreated;
    final Completer<void> avatarGate = Completer<void>();
    final Completer<void> historyGate = Completer<void>();
    final Completer<void> avatarSyncGate = Completer<void>();
    final Completer<void> mobileHistoryGate = Completer<void>();
    _bootAvatarGate = avatarGate;
    _bootHistoryGate = historyGate;
    _bootAvatarSyncGate = avatarSyncGate;
    _bootMobileHistoryGate = mobileHistoryGate;
    if (_isMobile) {
      // 手机端首屏等主壳本地历史恢复（mobileHistoryGate，由 _attachMobileBootGate
      // 在历史 + 通知进入请求 + 真实绘制帧都完成后放行）；服务端回填、
      // 头像拉取、头像素材对账全是网络预加载，进主壳后后台跑，黑层不等。
      avatarGate.complete();
      historyGate.complete();
      avatarSyncGate.complete();
    } else {
      mobileHistoryGate.complete();
    }
    final Future<void> historyReload = _reloadHistoryForActor(mail)
        .whenComplete(() => _completeBootGate(historyGate));
    setState(() {
      _accountEmail = mail;
      _needsOnboarding = freshCreated;
      if (playBlack) {
        _armBootTransition(waitFor: _bootGateFutures());
      } else {
        _bootPreloadCapTimer?.cancel();
        _playBootAnimation = false;
        _bootAnimDone = true;
        _bootPreloadDone = true;
      }
    });
    _syncIslandGate();
    unawaited(_loadUserAvatar());
    // 数字人头像账号对账（2026-12-08）：重装后首启的启动对账跑的是登录前
    // 的 guest 身份（被跳过），登录完成这里身份才可用，必须当场补一次——
    // 否则本次会话头像要等下次冷启动才回来。黑层等它完成再放行。
    unawaited(_syncAccountAvatar()
        .whenComplete(() => _completeBootGate(_bootAvatarSyncGate)));
    // 登录成功即刻拉一次 agent 档案（2026-11-12 修复）：_loadAgentProfile
    // 此前只在 _bootstrap 跑一次，首次登录时那一次用的是登录前的 guest 身份
    // （inst_… 名下没有 agentProfile）——服务端账号名下的名字（改名管道写
    // prefs）在本次会话里永远到不了顶栏，要等下次冷启动才补上。这里身份
    // 已就位，立即补拉，顶栏胶囊当场出现。
    unawaited(_loadAgentProfile());
    // 换账号/重新登录：按新身份重读对话历史（桌面端根 State 复用，不清内存
    // 就会把上一个账号的历史带进新账号界面）。手机端 controller 随主壳重建后
    // 已自行 bootstrap，这里对手机端是幂等的二次加载（锚定去重不会重复气泡）。
    // 重载已在上方启动并纳入黑层预加载闸门（historyReload），不再重复调用。
    unawaited(historyReload);
    // 注册即通道（2026-12-12 用户定调）：所有用户都必须注册，注册/登录成功
    // 当场重报推送 token，别让新用户等 60s 定时器才有推送通道。归属由服务端
    // 按「最近一次注册的账号」唯一持有，切换账号自动转移。
    MobilePushRegistrar.reset();
    unawaited(MobilePushRegistrar.registerIfNeeded());
    // 手机端：注册/登录成功即进主壳（无首启向导），弹定位/通知权限的时机就在这里。
    // 已注册老用户 likewise 走这里——getLocationConsent 有记录时会跟随、不重弹。
    unawaited(_promptPermissionsAfterEnteringMainShell());
  }

  /// 向导完成：切入主界面。首次登录（新建账号走完向导）进主壳前同样压纯黑
  /// 过渡，等对话历史/头像/头像素材预加载全部落地，否则历史还没渲染出来就进
  /// 主界面。
  Future<void> _completeOnboarding() async {
    if (!mounted) return;
    setState(() {
      _onboardingDone = true;
      _needsOnboarding = false;
      _armBootTransition(waitFor: _bootGateFutures());
    });
    _syncIslandGate();
  }

  /// 用户菜单「我的设备」:与对话框构成双面板分栏
  void _openDevicesPage() {
    setState(() {
      _tabIndex = 0;
      _rightPanel = RightPanelKind.devices;
      // 保存当前 splitRatio，关闭时恢复
      _previousSplitRatio = _splitRatio;
      // 保存 side 模式下的原右面板宽度，关闭时恢复
      _previousRightPanelWidth = _rightPanelWidth;
      _splitRatio = RightPanelKind.devices.defaultSplitRatio;
    });
  }

  /// 用户菜单「退出登录」:先弹确认,确认后清本地会话回到注册页
  ///
  /// 同 [_openUserMenuFeedback]:确认框必须用 Navigator 内部的 context。
  /// 控制面账号行保留（同邮箱重新注册幂等），本机登录态即刻失效。
  Future<void> _logout() async {
    final BuildContext? navCtx = _rootNavigatorKey.currentContext;
    if (navCtx == null || !navCtx.mounted) return;
    final bool? confirmed = await showDialog<bool>(
      context: navCtx,
      builder: (BuildContext ctx) {
        return AlertDialog(
          title: const Text("退出登录"),
          content: const Text("确定要退出当前账号吗?"),
          actions: <Widget>[
            TextButton(
              onPressed: () => Navigator.of(ctx).pop(false),
              child: const Text("取消"),
            ),
            FilledButton(
              onPressed: () => Navigator.of(ctx).pop(true),
              child: const Text("退出"),
            ),
          ],
        );
      },
    );
    if (confirmed != true || !mounted) return;
    await _performLogout();
  }

  /// 退出登录本体：清本地会话回到注册页（确认框之后/调试直调共用）。
  /// 登录身份覆盖同步撤销：后续请求回落默认身份，不残留上一账号。
  /// 控制面账号行保留（同邮箱重新注册幂等），本机登录态即刻失效。
  Future<void> _performLogout() async {
    await AccountSessionStore.instance.clear();
    // 凭据必须同步清：token 是身份权威，留着等于没登出——重连仍会以旧
    // 账号进线（服务端按 token 归属绑定 actor，不看客户端自报）。
    await AccessCredentialStore.instance.clear();
    ApiConfig.runtimeUserId = null;
    // 数字人头像本地素材按 User ID 隔离：登出立即切回游客目录，上一个账号
    // 的形象既不再显示，也不会被当成本地素材补推到别的账号。
    await DigitalHumanAvatarStore.instance.switchActor();
    // 本机 BYOK 三元组必须一起清：它不按 actor 分桶（单文件单例），登出后
    // 紧接着的 ensureIdentityAnnounced() 会把它当新身份的 modelProvider 上送，
    // 等于把上一个账号的密钥绑到 guest / 下一个账号（2026-11-11 审计）。
    // 用户重新登录后如需自有模型，在服务接入页重填一次即可。
    await CloudModelBindingStore.instance.clear();
    // 登出必须清掉原生后台在场心跳配置（reset 内部会调 clearPresenceHeartbeat）：
    // 否则常驻前台服务还会拿旧 actorId/token 每 3 分钟上报，服务端会把这个
    // 已退出的账号一直判为在线。
    MobilePushRegistrar.reset();
    // 登出同样要重绑（回落默认身份），否则连接上还钉着上一个账号。
    WsChatService.shared.ensureIdentityAnnounced();
    // 常驻通知换回当前身份的看板（§5.2）：这条躲不掉的通知不归切换账号管，
    // 上一个账号的「15:00 牙医」不能继续挂在状态栏里。
    unawaited(OngoingStatusService.instance.refresh());
    // 账号级名字清空，避免换账号后顶栏还挂着上一个 agent 的名牌。
    AgentNameStore.instance.clear();
    // 频率档同样按账号隔离：换账号后不能沿用上一个账号的档位。
    ProactivityTierStore.instance.clear();
    // 桌面端根 State 不随登出销毁（_messages 是 State 字段）：必须主动清空
    // 对话内存与索引，否则退出后内存里还留着上一个账号的全部气泡，重新登录
    // 任意账号都会先看到这份残留历史（换账号串台根因之一）。手机端的控制器
    // 会随主壳 dispose 重建，不受影响，但这里一起清无副作用。
    _messages.clear();
    _assistantMessageIndexById.clear();
    _sentGalleryImageBytes.clear();
    // 语音已读红点/连播队列按账号隔离：登出即清，避免换号串红点。
    VoicePlaybackQueue.instance.reset();
    // 手机主壳的对话控制器随主壳一起 dispose（MobileHomePageState.dispose），
    // 这里只断引用：分享队列留在原生，重新登录、新控制器接上后再取。
    _mobileChatController = null;
    // 上个账号的点通知请求作废，绝不落到下一个登录账号的会话里。
    _pendingNotificationPayload = null;
    _pendingPushIntentId = "";
    _pendingPushDeliveryId = "";
    _notificationOpenWork = null;
    _freshAccountLogin = false;
    // 主壳随账号重建，去重闸记的那个 tab 也要作废：否则新壳停在对话 tab、
    // 而闸还以为「已经在目标页」，第一条小组件点按会被吞掉。
    _widgetNavGate.reset();
    ShareIntakeService.instance.attachChat(null);
    if (!mounted) return;
    setState(() {
      _accountEmail = null;
      _userAvatarPath = null;
      _agentName = null;
    });
    // 先关岛上屏门禁，再清残留条目（清空会触发一次同步，门禁已挡）。
    _syncIslandGate();
    DynamicIslandController.instance.dismissAll();
  }

  Future<void> _loadAgentProfile() async {
    try {
      final Map<String, dynamic> prefs =
          await _preferencesApi.getPreferences(ApiConfig.effectiveActorId);
      final AgentProfileData profile = AgentProfileData.fromPreferences(prefs);
      // 同一次回包里就有主动消息频率档：顺手灌成活水源，进设置页时滑块
      // 首帧即落在已保存档位，不再先画「标准」再回填。
      ProactivityTierStore.instance.applyPreferences(prefs);
      if (!mounted) return;
      // 手机端顶栏名牌读同一活水源：档案里的名字灌进来，对话中改名再被
      // identity_renamed 覆盖。
      AgentNameStore.instance.set(profile.displayName);
      setState(() {
        _agentProfile = profile;
        _agentName = profile.displayName;
      });
    } catch (_) {
      // keep defaults when profile loading fails
    }
  }

  /// 在外层 Stack 顶层用 [Positioned] 渲染右侧面板（side 或 split 模式），
  /// 使面板从 Stack 顶端（自绘标题栏下沿）贯通到底部，覆盖宽度范围内的 AppBar。
  ///
  /// - side 模式：宽度 = [_rightPanelWidth]（由 NextbotChatLayout 拖动条控制），
  ///   渲染 [RightSidePanel]（今日安排 / 常用工具 / 桌宠）。
  /// - split 模式：宽度 = [NextbotChatLayout] 同步过来的动态宽度，
  ///   渲染 [_buildSplitPanel]（顶栏 + 自定义内容）。
  Widget _buildRightPanelOverlay() {
    if (_tabIndex != 0) {
      return const SizedBox.shrink();
    }
    final double screenWidth = MediaQuery.sizeOf(context).width;
    if (screenWidth < kWideLayoutBreakpoint) {
      return const SizedBox.shrink();
    }
    if (_rightPanel != null) {
      // split 模式：动态宽度 + 顶栏面板。
      // 从右往左"推出"：面板先整体位于屏幕右侧外(右移自己宽度)，再沿 X 轴
      // 滑向 0，配合 easeOutCubic 看到明显的"从右往左展出"过程(约 420ms)。
      return TweenAnimationBuilder<double>(
        key: ValueKey<RightPanelKind>(_rightPanel!),
        tween: Tween<double>(begin: _rightPanelWidth, end: 0),
        duration: const Duration(milliseconds: 420),
        curve: Curves.easeOutCubic,
        builder: (BuildContext context, double offset, Widget? child) {
          return Positioned(
            // Stack 顶端即自绘标题栏下沿，top:0 让面板上顶到标题栏。
            top: 0,
            right: 0,
            bottom: 0,
            width: _rightPanelWidth,
            child: Transform.translate(
              offset: Offset(offset, 0),
              child: child,
            ),
          );
        },
        child: _buildSplitPanel(),
      );
    }
    // side 模式：动态宽度(可拖拽) + RightSidePanel
    //
    // [NextbotChatLayout] 内部的 Row = Expanded(chat) | VerticalDragDivider(8)
    // | SizedBox(占位), 报告的总右占位 = [kDividerWidth] + 占位 = 220 等。
    // 这里 Positioned 只覆盖占位(不含 divider 8px), 拖拽条才能在 chat 与
    // 面板之间露出来, 用户才能拖动。
    return Positioned(
      // Stack 顶端即自绘标题栏下沿，top:0 让面板上顶到标题栏。
      top: 0,
      right: 0,
      bottom: 0,
      width: _rightPanelWidth - _kSidePanelDividerWidth,
      child: RightSidePanel(
        scheduleFuture: _cachedScheduleFuture,
        onInbox: _openInboxPanel,
        onSchedule: _openSchedulePanel,
        onGallery: _openGalleryPanel,
        onBrowser: _openBrowserPanel,
        onTravel: _openTravelArchive,
      ),
    );
  }

  /// Dock 功能面板：顶栏（标题 + 关闭按钮）+ 自定义内容。
  /// 背景使用 cs.surface 跟随主题（黑/白）。
  Widget _buildSplitPanel() {
    // State.context 位于 MaterialApp 之上，Theme.of 只能拿到 fallback 浅色主题；
    // 必须用子树内的 context 解析，颜色才跟随亮/暗主题。
    return Builder(
      builder: (BuildContext context) {
        final ColorScheme cs = Theme.of(context).colorScheme;
        return Material(
          color: cs.surface,
          surfaceTintColor: Colors.transparent,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: <Widget>[
              _buildSplitPanelHeader(cs),
              Expanded(
                child: Container(
                  decoration: BoxDecoration(
                    color: cs.surface,
                    border: Border(
                      top:
                          BorderSide(color: cs.outline.withValues(alpha: 0.25)),
                    ),
                  ),
                  child: _buildRightPanelContent(),
                ),
              ),
            ],
          ),
        );
      },
    );
  }

  /// Dock 功能面板顶栏：拖拽指示 + 标题 + 关闭按钮。
  Widget _buildSplitPanelHeader(ColorScheme cs) {
    // 同 _buildSplitPanel：用子树内 context 判别亮暗，State.context 拿不到应用主题。
    return Builder(
      builder: (BuildContext context) {
        // 背景与自绘标题栏同色(resolveSidebar)，
        // 文字/图标在暗色下用纯白保证可读性，暖色下用主题前景色。
        final bool isDark = Theme.of(context).brightness == Brightness.dark;
        final Color fg = isDark ? Colors.white : cs.onSurface;
        final Color fgMuted = isDark ? Colors.white : cs.onSurfaceVariant;
        return Container(
          height: 40,
          padding: const EdgeInsets.symmetric(horizontal: 12),
          decoration: BoxDecoration(
            // 与自绘标题栏/左侧 AppBar 同色(resolveSidebar #131313)，
            // 保证顶部整条横带无缝衔接；面板主体用 cs.surface 区分层次。
            color: AppPalette.resolveSidebar(AppThemeController.instance.value),
            border: Border(
              left: BorderSide(color: cs.outline.withValues(alpha: 0.35)),
              bottom: BorderSide(color: cs.outline.withValues(alpha: 0.25)),
            ),
          ),
          child: Row(
            children: <Widget>[
              // 图片预览面板：隐藏左侧拖拽图标与标题，仅保留关闭按钮
              // （面板组件内部自带完整顶栏：图片大图区）
              if (_rightPanel != RightPanelKind.imagePreview) ...<Widget>[
                Icon(Icons.drag_indicator, size: 16, color: fgMuted),
                // 内容详情面板的标题由正文文档头承担，chrome 不再重复；
                // 数字人面板（2026-11-27 用户要求）同样不显示「数字人」标题文案。
                if (_rightPanel != RightPanelKind.contentSummary &&
                    _rightPanel != RightPanelKind.digitalHuman) ...<Widget>[
                  const SizedBox(width: 8),
                  Text(
                    _rightPanel == null ? "" : rightPanelTitle(_rightPanel!),
                    style: TextStyle(
                      fontSize: 13,
                      fontWeight: FontWeight.w600,
                      color: fg,
                    ),
                  ),
                ],
              ],
              const Spacer(),
              IconButton(
                icon: Icon(Icons.close, size: 18, color: fgMuted),
                tooltip: "关闭面板",
                visualDensity: VisualDensity.compact,
                onPressed: _closeRightPanel,
              ),
            ],
          ),
        );
      },
    );
  }

  /// 右侧面板要渲染的具体内容
  Widget _buildRightPanelContent() {
    switch (_rightPanel) {
      case RightPanelKind.inbox:
        return MailboxPage(api: _worldApi, ws: _ws);
      case RightPanelKind.messages:
        return MessageHubPage(api: _worldApi);
      case RightPanelKind.devices:
        return const DevicesPage();
      case RightPanelKind.schedule:
        return SchedulePage(
          store: _store,
          scheduleApi: _scheduleApi,
          sessionId: ApiConfig.effectiveActorId,
          reloadListenable: _calendarReloadSignal,
          onCreateViaChat: _focusChatInput,
        );
      case RightPanelKind.imagePreview:
        final ImagePreviewSnapshot? item = _imagePreview;
        if (item == null) return const SizedBox.shrink();
        // 同一绿泡内的全部照片做「上/下一张」切换；仅单张时退化为单张预览
        final List<String> urls =
            (item.gallery != null && item.gallery!.isNotEmpty)
                ? item.gallery!
                : <String>[item.url];
        return ImagePreviewPanel(
          urls: urls,
          index: item.index < urls.length ? item.index : 0,
          source: item.source,
        );
      case RightPanelKind.videoPreview:
        // 视频播放面板：WebView2 承载 HTML5 <video>（Windows 无 video_player 原生实现）
        final VideoPreviewSnapshot? video = _videoPreview;
        if (video == null) return const SizedBox.shrink();
        return VideoPreviewPanel(
          key: ValueKey<String>(video.url),
          url: video.url,
          pageUrl: video.pageUrl,
        );
      case RightPanelKind.browser:
        // 用户与 Agent 共用的内嵌浏览器（WebView2 进程级单例，页面常驻）；
        // 主页「试试让 Agent」chips 把技能挂到输入框，参数由用户补
        return BrowserPage(
          embedded: true,
          onUseSkill: _useComposerSkill,
        );
      case RightPanelKind.catalog:
        // 能力面板：CatalogPage 自带 AppBar（页面自治，不依赖面板顶栏标题）
        return CatalogPage(apiClient: _catalogApi);
      case RightPanelKind.approvals:
        return const ApprovalsPanel();
      case RightPanelKind.agentHome:
        // Agent 主页：嵌入模式，面板顶栏已有"主页"标题，
        // 主页页体不再渲染自带 AppBar（与 GalleryPage.embedded 同约定）
        return AgentHomePage(embedded: true);
      case RightPanelKind.digitalHuman:
        // 2026-12-04 用户改口：点对话界面的数字人框不再开「一大个数字人」
        // 面板，改为与手机端同构的 Agent 页（头像+铅笔角标换头像 / 名字 /
        // 思考文案 / 人设·记忆·画像卡）。面板 chrome 不显示标题（同前约定），
        // 关闭钮仍在。
        return MobileAgentHomePage(
          embedded: true,
          agentName: _agentName,
        );
      case RightPanelKind.contentSummary:
        // 内容详情面板：标题由正文文档头承担（chrome 不重复），
        // 正文区与弹窗共用视图；按摘要 id 建 Key，切换详情时重置滚动/书签状态
        final ContentSummaryDataV2? summary = _contentSummary;
        if (summary == null) return const SizedBox.shrink();
        return ContentSummaryDetailView(
          key: ValueKey<String>(summary.id),
          summary: summary,
        );
      case null:
        return const SizedBox.shrink();
    }
  }

  Widget _buildMainContent() {
    final double screenWidth = MediaQuery.sizeOf(context).width;

    if (_tabIndex != 0 || screenWidth < kWideLayoutBreakpoint) {
      return _buildTabStack();
    }
    return NextbotChatLayout(
      useSplit: _rightPanel != null,
      splitRatio: _splitRatio,
      onSplitRatioChanged: _setSplitRatio,
      onRightPanelWidthChanged: _setRightPanelWidth,
      // side 模式下也启用拖拽：把当前宽度(含 8px 拖拽条)传下去,
      // NextbotChatLayout 内部会保留此值作为初始/外部同步值。
      // split 模式下该参数会被忽略,这里统一传当前宽度即可,
      // 避免打开工具面板时传 null 把内部的 _sidePanelWidth 重置成默认值。
      sidePanelWidth: _rightPanelWidth,
      child: _buildChatPage(context),
    );
  }

  /// 构建聊天页（宽屏布局与 Tab 栈共用）
  Widget _buildChatPage(BuildContext context) {
    return ChatPage(
      messages: _messages,
      controller: _inputController,
      inputFocusNode: _inputFocusNode,
      onSend: _sendMessage,
      agentName: _agentName,
      agentAvatarUrl: _agentProfile.avatarUrl,
      userAvatarUrl: UserAvatarApi.resolveUrl(_userAvatarPath),
      agentMoodStyle: _agentProfile.moodStyle,
      agentAvatarPreset: _agentProfile.avatarPreset,
      agentProfile: _agentProfile,
      galleryPendingImages: <Uint8List>[
        for (final VisionWireFrame f in _pendingGalleryFrames)
          _asUint8List(f.bytes),
      ],
      onPickGalleryImage: _pickGalleryImage,
      onRemoveGalleryImage: _removePendingGalleryImage,
      resolveUserGalleryImages: (String messageId) =>
          _sentGalleryImageBytes[messageId],
      failedUserMessageIds: _failedUserMessageIds,
      isAgentProcessing: _isAgentProcessing,
      agentStatusLine: _agentStatusLine,
      agentStatusPercent: _agentStatusPercent,
      currentToolName: _currentToolName,
      interimAckText: _interimAckText,
      // v2：把结构化状态机注入到 ChatPage；v1 链路下传 null 不影响
      turnState: _turnState ?? _pendingLocalTurn,
      // 跨轮常驻任务步骤（plan.* 的可见面；等用户操作的一步会在这里给按钮）
      planSteps: _planSteps,
      // 步骤条右上角「终止」：作废整个计划（本地清空 + 服务端 clear）
      onCancelPlan: _cancelPlan,
      isActive: _tabIndex == 0,
      onOpenPhoneDialer: () {
        _callMyAgentViaPhone(null);
      },
      onDeleteMessage: _deleteTurn,
      onDeleteFromMessage: _deleteMessagesFrom,
      onStopAgent: _cancelCurrentTurn,
      onUserAction: _handleCardAction,
      // 光球头像单击 → 右侧双栏面板打开 Agent 主页（窄窗口退化为全屏路由页）
      onOpenAgentHome: _openAgentHomePanel,
      // 桌面数字人头像单击 → 右侧 Agent 页面板（仅桌面宽屏渲染该入口）
      onOpenDigitalHuman:
          MediaQuery.sizeOf(context).width >= kWideLayoutBreakpoint
              ? _openDigitalHumanPanel
              : null,
      // 任务面回执聚合（状态带「N 个任务后台进行中」）+ 逐任务取消入口
      backgroundTaskCount: _taskPlaneState.activeCount,
      onCancelBackgroundTask: _cancelBackgroundTask,
      // 豆包式列队发送：排队中的用户消息气泡显示「排队中」徽标
      queuedMessageIds: _queuedUserMessageIds,
      // 「为你推荐」：父级聚合空闲态 + 本地存储（出现时机治理持久化）
      agentIdle: !_isAgentProcessing &&
          (_currentToolName?.trim().isEmpty ?? true) &&
          _taskPlaneState.isEmpty,
      localStore: _store,
      // 上滑加载更早（2026-12-21，对齐主流 IM）：按服务端键值游标逐页翻。
      onLoadOlderHistory: _loadOlderHistoryIntoStream,
      hasMoreOlderHistory: _historyHasMoreOlder,
      isLoadingOlderHistory: _historyLoadingOlder,
      composerSkill: _composerSkill,
      onClearComposerSkill: () => setState(() => _composerSkill = null),
    );
  }

  /// 根级 Tab 栈：0=对话，1=钱包 dialog 占位（栈里不挂载）。
  ///
  /// 注：图库已于 2026-09-29 退出一级 tab，改为常用工具入口的全屏路由
  /// （见 GalleryWorkbenchPage.show），不再挂在本栈里。
  Widget _buildTabStack() {
    return Builder(
      builder: (BuildContext context) {
        return IndexedStack(
          index: _tabIndex,
          children: <Widget>[
            _buildChatPage(context),
            const SizedBox.shrink(),
          ],
        );
      },
    );
  }
}
