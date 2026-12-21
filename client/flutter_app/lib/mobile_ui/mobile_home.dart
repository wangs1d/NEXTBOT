import "dart:async";
import "dart:convert";
import "dart:io" show File, Platform;
import "dart:ui" show ImageFilter;

import "package:flutter/material.dart";
import "package:http/http.dart" as http;

import "../app/ambient_feeds_controller.dart";
import "../core/config/api_config.dart";
import "../core/services/agent_name_store.dart";
import "../core/services/image_preview_launcher.dart";
import "../core/services/nb_http.dart";
import "../core/services/schedule_api_client.dart";
import "../core/services/side_chat_api.dart";
import "../core/utils/agent_result_parser.dart";
import "../core/vision/pick_gallery_vision.dart";
import "../core/vision/vision_wire_frame.dart";
import "../features/chat/image_preview_panel.dart";
import "../features/chat/media_disk_cache.dart";
import "../features/chat/travel_plan_launcher.dart";
import "../features/chat/travel_plan_mobile_page.dart";
import "../features/chat/travel_plan_models.dart";
import "../features/help/feedback_dialog.dart";
import "mobile_agent_home_page.dart";
import "mobile_browser_preview_overlay.dart";
import "mobile_capabilities_page.dart";
import "mobile_chat_controller.dart";
import "mobile_chat_page.dart";
import "mobile_dynamics_page.dart";
// 【目标页暂隐藏 2026-12-12】先不上线，恢复时反注释本行
// import "mobile_goal_mode_page.dart";
import "mobile_library_page.dart";
import "mobile_line_icons.dart";
import "mobile_profile_page.dart";
import "mobile_recharge_page.dart";
import "mobile_schedule_page.dart";
import "mobile_service_access_cache.dart";
import "mobile_sidebar.dart";
import "mobile_tab_top.dart";
import "mobile_theme.dart";
import "startup_media_prefetch.dart";

/// 桌面小组件各区域的落点表（2026-11-23 PRD §5.3「各区域深链到对应页面」）。
///
/// 路由值由原生 `TodayWidgetRenderer` 写在 intent 上，经原生那条既有中转队列
/// （ShareIntakeStore → ShareIntakeService.take）交到 Dart，这里只回答一件事：
/// **这个路由值该落到主壳哪个 tab**。纯映射、无副作用，所以能单测。
///
/// 刻意不新建路由名/页面：账单与待取件本来就是动态页里的两个区块
/// （`MobileDynamicsPage` 同屏上下排布，没有分节锚点），所以 bill 与 parcel
/// 都落动态 tab —— 与 PRD 里「账单/快递区块」是同一屏。
/// note 不在表里：它是「记一下」，弹半屏速记卡，走 entry 那条队，不该切页。
class WidgetNav {
  WidgetNav._();

  /// ⚠️ 与 `MobileHomePage` 的 IndexedStack 顺序严格对齐：
  /// 0 对话 / 1 日程 / 2 动态 / 3 资料库。
  /// 【目标页暂隐藏 2026-12-12】原顺序为 0 对话 / 1 日程 / 2 动态 / 3 目标 / 4 资料库，
  /// 恢复时改回 `tabLibrary = 4` 并反注释 `tabGoal = 3`、各处【目标页暂隐藏】标记。
  /// 改顺序必须同步改这里与 `MobileLineIconKind.values`，否则小组件深链会落到隔壁页。
  static const int tabChat = 0;
  static const int tabSchedule = 1;
  static const int tabDynamics = 2;
  // 【目标页暂隐藏 2026-12-12】static const int tabGoal = 3;
  static const int tabLibrary = 3;

  /// 路由值 → tab 下标；不在表里的（含 note / 空 / 未来新值）一律返回 null，
  /// 意思是「只把 App 带到前台，不乱跳页」。
  static int? tabFor(String? route) {
    switch (route) {
      case "chat":
        // 厂商推送点开（2026-11-25）：通知对应的那条内容已在对话里（服务端留底 +
        // 历史回填），直接落到对话页，用户不用自己找。
        return tabChat;
      case "schedule":
        // 2×2 整卡 / 4×2「下一件事」那一行：下一件事的本体就是行程表今天这页
        return tabSchedule;
      case "bill":
      case "parcel":
        // 4×2 的「今天到期」「待取件」两行：动态页的账单区块 / 快递区块
        return tabDynamics;
      case "goal":
        // 【目标页暂隐藏 2026-12-12】目标里程碑那一行：页面已摘出底栏，
        // 深链只把 App 带到前台（与 note 同口径），不落到隔壁页。
        return null;
      case "note":
      default:
        return null;
    }
  }
}

/// 小组件落点的去重闸（PRD §5.3 幂等要求）。
///
/// 切 tab 走的是主壳 IndexedStack 的 index，不是 `Navigator.push`，所以重复点按
/// 天然不会往栈上叠第二份同一页；这里要挡掉的是**已经在那一页时再切一次**——
/// `_switchTab` 每次都对目标页补一次 `refresh()`，重复点按就是重复打网络。
class WidgetNavGate {
  /// 上一次真正生效的路由（仅为诊断/测试可读，判定不依赖它）。
  String? get lastApplied => _lastApplied;
  String? _lastApplied;

  /// 该不该为这条路由切页。返回 null = 不动。
  /// [currentTab] 是主壳此刻的 tab 下标（取不到时传负数，表示壳还没建好）。
  int? accept(String? route, {required int currentTab}) {
    final int? target = WidgetNav.tabFor(route);
    if (target == null) return null;
    // 已经在目标页：这条点按已经达成目的，不再刷第二遍
    if (target == currentTab) return null;
    _lastApplied = route;
    return target;
  }

  /// 退出登录 / 主壳销毁时清掉：换个账号的起始 tab 不该被上一份会话判定成「已在」。
  void reset() => _lastApplied = null;
}

/// 手机端主壳：底部 4 tab —— 对话 / 日程 / 动态 / 资料库；
/// 设置迁到左侧抽屉左下角（点击进入原「我的」页）。
///
/// - 日程为手机专属「行程表」[MobileSchedulePage]：一天一页 + 顶部日期条跳转，只读展示未来 30 天
/// - 动态为外部世界观察的聚合 [MobileDynamicsPage]（账单/快递/邮件要事，服务端 /api/dynamics 单源）；
///   提醒与待办不在这一页——它们的展示面是日程 tab
/// - 【目标页暂隐藏 2026-12-12】原第 4 格为「目标模式」[MobileGoalModePage]
///   （目标/想法/活动三区，目标可下钻到步骤级操作），先不上线，代码全部保留，
///   恢复时搜「目标页暂隐藏」逐处反注释
/// - 资料库为产出物归档 [MobileLibraryPage]（文件/笔记/行程规划，服务端聚合）
/// - 「设置」不再占 tab；抽屉左下角齿轮 → [MobileProfilePage]（简报/邮箱/设备/审批/模型服务等）
/// - 底栏为 4 tab 玻璃胶囊（60px 高、左右 10px、圆角 30，选中仅图标变亮）
/// - 左上角汉堡键打开抽屉：主界面整体右移、右侧留窄缝
/// - 各 tab 惰性构建 + IndexedStack 保活；启动空闲期后台错峰预构建其余
///   3 个 tab，点击时零构建零请求秒进
class MobileHomePage extends StatefulWidget {
  const MobileHomePage({
    super.key,
    this.chatController,
    this.initialTabIndex = 0,
    this.themeMode,
    this.onThemeModeChanged,
    this.onLogout,
    this.agentName,
  });

  /// 外部注入的对话控制器(测试用);不传时自建。
  final MobileChatController? chatController;

  /// 用户给 agent 取的名称（根组件从服务端拉取后注入；
  /// 空/null 时对话页顶栏回退「智能助手」）。
  final String? agentName;

  /// 初始 tab(截图取证用)。
  final int initialTabIndex;

  /// 当前主题模式(由根组件管理;null 时「我的」页隐藏主题设置行)。
  final ThemeMode? themeMode;

  /// 切换主题模式。
  final ValueChanged<ThemeMode>? onThemeModeChanged;

  /// 退出登录(根组件清会话并回到登录页;null 时「我的」页隐藏退出项)。
  final VoidCallback? onLogout;

  @override
  State<MobileHomePage> createState() => MobileHomePageState();
}

class MobileHomePageState extends State<MobileHomePage>
    with WidgetsBindingObserver, TickerProviderStateMixin {
  late final MobileChatController _chatController;
  late final ScheduleApiClient _scheduleApi;

  int _tabIndex = 0;

  /// 抽屉目标宽度：屏宽 - 32（右侧恒定留 32px 主界面窄缝，设计稿 02 屏）。
  double _drawerWidthFor(BuildContext context) {
    final double screenWidth = MediaQuery.sizeOf(context).width;
    return screenWidth - 32;
  }

  /// 抽屉开合动画（0 = 关，1 = 开）。
  late final AnimationController _drawerAnim;
  bool _drawerOpen = false;

  /// 进入旁聊时新界面的入场动画（0 = 在左侧屏幕外，1 = 归位）。
  /// 2026-11-07 反馈：点「新建旁聊 / 打开旁聊」后，新界面要像从侧边栏里
  /// 滑出来一样整体滑入，而不是主界面原地换内容。
  late final AnimationController _sideEnterAnim;

  /// 底栏外圈灰光的呼吸动画（0 → 1 → 0 循环），只在暗色主题使用。
  late final AnimationController _glowAnim;

  /// 最近进入过的旁聊：退回主会话后，抽屉里仍高亮这一条，
  /// 让「选中旁聊」的卡片态始终可见（与参考图 03 的高亮一致）。
  String? _lastSideChatId;

  /// 本次横向拖动开始时抽屉是否处于关闭态（用于松手后补一次列表重拉）。
  bool _drawerWasClosedOnDragStart = true;

  /// 抽屉句柄：每次打开触发旁聊列表重拉。
  final GlobalKey<MobileSidebarState> _sidebarKey =
      GlobalKey<MobileSidebarState>();

  /// 日程页句柄（2026-10-08）：IndexedStack 保活下日程页 initState 只拉一次，
  /// 对话里刚建的提醒不切不刷新——每次切到日程 tab 时经此触发重拉。
  final GlobalKey<MobileSchedulePageState> _scheduleKey =
      GlobalKey<MobileSchedulePageState>();

  /// 目标页 / 资料库页句柄：同日程页口径，切 tab 时触发重拉。
  final GlobalKey<MobileDynamicsPageState> _dynamicsKey =
      GlobalKey<MobileDynamicsPageState>();
  // 【目标页暂隐藏 2026-12-12】final GlobalKey<MobileGoalModePageState> _goalModeKey =
  //     GlobalKey<MobileGoalModePageState>();
  final GlobalKey<MobileLibraryPageState> _libraryKey =
      GlobalKey<MobileLibraryPageState>();

  /// 底栏 tab 数（2026-12-12 目标页暂隐藏：由 5 回到 4，资料库回到第 4 格）。
  /// **唯一的格子数事实源**：_tabCache / 底栏循环 / 索引钳制都读它，
  /// 再加 tab 只改这一个数字 + [WidgetNav] + `MobileLineIconKind`。
  static const int _tabCount = 4;

  /// 惰性构建缓存:首次切到某 tab 才构建其页面,之后保活。
  final List<Widget?> _tabCache =
      List<Widget?>.filled(_tabCount, null, growable: false);

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    _tabIndex = widget.initialTabIndex.clamp(0, _tabCount - 1);
    _drawerAnim = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 240),
    );
    // 入场动画空闲态 = 1（无位移），只有进入旁聊时从 0 播到 1。
    _sideEnterAnim = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 300),
      value: 1,
    );
    // 呼吸灯：4.2s 一轮缓入缓出，明暗幅度很小，只做边缘微光。
    _glowAnim = AnimationController(
      vsync: this,
      duration: const Duration(milliseconds: 4200),
    )..repeat(reverse: true);
    _chatController = widget.chatController ?? MobileChatController();
    _scheduleApi = ScheduleApiClient(baseUrl: ApiConfig.httpBase);
    _wireAmbientFeeds();
    // 行程规划入口接线（2026-10-12 与桌面端对齐）：行程卡「打开行程规划」
    // 按钮经 TravelPlanLauncher 静态回调打开原生行程页。此前手机端从未注册
    // handler（桌面 main.dart 独有），点击恒为 no-op。
    TravelPlanLauncher.setHandler(_openTravelPlanPanel);
    // 内联规划流最终方案的「查看完整行程」：按 planId 拉取完整行程并打开详情页。
    TravelPlanLauncher.setPlanIdHandler(_openTravelPlanById);
    // 图片预览入口接线（2026-11-04）：搜索/识图照片点击 → 全屏查看页。
    // 此前手机端从未注册 handler（桌面 main.dart 独有），点击恒为 no-op；
    // 且外层壳的 context 不在手机嵌套导航器内，必须在主壳这里注册、
    // 用主壳自己的 context 才能推全屏路由。
    ImagePreviewLauncher.setHandler(_openImagePreview);
    // 启动期照片预取（2026-11-12）：第一帧画完之后再跑，只读上次落盘的资料库
    // 元数据把图预热进磁盘缓存——用户点开资料库时照片已在本地，不再是
    // 「进页面后一张张浮出来」。
    WidgetsBinding.instance.addPostFrameCallback((_) {
      StartupMediaPrefetch.scheduleWarm();
      // 服务接入页（模型目录/TTS 音色）空闲期预拉并落盘缓存，点进设置秒开。
      unawaited(MobileServiceAccessPrefetch.instance.warm());
      // 其余 3 个 tab 空闲期预构建（2026-11-13）：点击时只切 index，不再
      // 「点下去卡一下 + 转圈等网络」。
      unawaited(_prewarmRemainingTabs());
    });
  }

  /// agent 名称变化时失效对话 tab 缓存：IndexedStack 保活的 MobileChatPage
  /// 持有旧 widget.agentName，必须重建才能刷新顶栏标题。
  @override
  void didUpdateWidget(MobileHomePage oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.agentName != oldWidget.agentName) {
      _tabCache[0] = null;
    }
  }

  /// 打开全屏图片查看页（ImagePreviewPanel 复用：缩放/多图切换）。
  void _openImagePreview(ImagePreviewSnapshot item) {
    if (!mounted) return;
    final List<String> urls = (item.gallery != null && item.gallery!.isNotEmpty)
        ? item.gallery!
        : <String>[item.url];
    unawaited(showImagePreviewFullScreenFromUrls(
      context,
      urls: urls,
      index: item.index < urls.length ? item.index : 0,
      source: item.source,
    ));
  }

  /// 打开原生行程规划页（TravelPlanMobilePage 全屏路由）。
  void _openTravelPlanPanel(AgentResultData data) {
    if (ApiConfig.isOssEdition) return;
    if (!mounted) return;
    unawaited(
      TravelPlanMobilePage.show(context, plan: TravelPlanData.from(data)),
    );
  }

  /// 按 planId 拉完整行程并打开原生行程详情页（内联规划最终方案）。
  Future<void> _openTravelPlanById(String planId) async {
    if (planId.isEmpty || ApiConfig.isOssEdition) return;
    try {
      final Uri uri = Uri.parse(
        "${ApiConfig.httpBase}/travel/plans/${Uri.encodeComponent(planId)}"
        "?sessionId=${Uri.encodeQueryComponent(ApiConfig.effectiveActorId)}",
      );
      final http.Response res =
          await NbHttp.get(uri).timeout(const Duration(seconds: 20));
      if (res.statusCode != 200) return;
      final Object? decoded = jsonDecode(res.body);
      final Object? rawPlan = decoded is Map ? decoded["plan"] : null;
      if (rawPlan is! Map<String, dynamic> || !mounted) return;
      await TravelPlanMobilePage.show(
        context,
        plan: TravelPlanData.fromPlanJson(rawPlan),
      );
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text("行程加载失败：$e", style: const TextStyle(fontSize: 12)),
          behavior: SnackBarBehavior.floating,
          duration: const Duration(seconds: 2),
        ),
      );
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    // 单例端口随主壳销毁清空，防悬挂闭包引用已 dispose 的 context
    final AmbientFeedsController c = AmbientFeedsController.instance;
    c.isAppBackgrounded = null;
    c.syncSchedule = null;
    _drawerAnim.dispose();
    _sideEnterAnim.dispose();
    _glowAnim.dispose();
    _chatController.dispose();
    super.dispose();
  }

  // ===== 提醒触达装配（2026-10-12 接通）=====

  /// 是否处于手机后台（类微信常在线分流：后台走系统通知）。
  bool _appBackgrounded = false;

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // resumed 才算前台；hidden/paused/detached 均按后台处理
    _appBackgrounded = state != AppLifecycleState.resumed;
    if (state == AppLifecycleState.resumed) {
      // 回前台确保 WS 在线（2026-10-20）：WsChatService 重连 10 次耗尽后
      // 永久放弃，服务端主动消息只能挂起等这次补连。
      _chatController.service.ensureConnected();
    }
  }

  /// 装配环境信息流编排层端口（与桌面端 main.dart 同构）：
  /// 前后台判定、日程页刷新。系统通知由 LocalNotificationService 承接
  /// （main.dart 启动时 init）。前台一律不弹系统通知（2026-12-09 用户定调），
  /// 所以只需要「是否后台」一个判定，不再区分停在哪个 tab。
  void _wireAmbientFeeds() {
    final AmbientFeedsController c = AmbientFeedsController.instance;
    c.isAppBackgrounded = () => _appBackgrounded;
    c.syncSchedule = () async {
      _scheduleKey.currentState?.refresh();
    };
  }

  /// 切到指定 tab（0=对话 1=日程 2=动态 3=资料库；供行程表空态跳回对话页等跨页联动）。
  void goToTab(int index) {
    if (index < 0 || index >= _tabCount) return;
    _switchTab(index);
  }

  /// 当前 tab 下标：小组件落点去重闸要拿它判「是不是已经在目标页」。
  int get tabIndex => _tabIndex;

  /// 资料库空态示例指令 → 切回对话 tab，并把示例文案预填进输入框（不代发）。
  void _goChatWithPrompt(String prompt) {
    if (prompt.trim().isNotEmpty) {
      _chatController.prefillComposer(prompt.trim());
    }
    goToTab(WidgetNav.tabChat);
  }

  /// 全屏看图「改图」（2026-12-20）→ 当前图经磁盘缓存读成待发图（与相册选图
  /// 同一条 VisionWireFrame 通道，自动压到发送上限）+ 预填改图指令，切回对话。
  Future<void> _editLibraryImage(String url, String fileName) async {
    try {
      final File? file = await MediaDiskCache.instance.fileFor(url);
      if (file == null) return;
      final List<int> bytes = await file.readAsBytes();
      if (bytes.isEmpty) return;
      final VisionWireFrame frame = await frameFromGalleryBytes(
        bytes,
        name: fileName.isEmpty ? "library_image.png" : fileName,
      );
      _chatController.attachToComposer(frame);
      _chatController.prefillComposer("帮我把这张图改一改：");
      goToTab(WidgetNav.tabChat);
    } catch (e) {
      debugPrint("[MobileHome] 改图带图失败(忽略): $e");
    }
  }

  void _switchTab(int index) {
    // 首次进入走页面 initState 的 _load（避免双拉）；已构建过的页面才补一次重拉。
    final bool scheduleAlreadyBuilt = _tabCache[WidgetNav.tabSchedule] != null;
    final bool dynamicsAlreadyBuilt = _tabCache[WidgetNav.tabDynamics] != null;
    // 【目标页暂隐藏 2026-12-12】final bool goalAlreadyBuilt = _tabCache[WidgetNav.tabGoal] != null;
    final bool libraryAlreadyBuilt = _tabCache[WidgetNav.tabLibrary] != null;
    setState(() => _tabIndex = index);
    if (index == WidgetNav.tabSchedule && scheduleAlreadyBuilt) {
      _scheduleKey.currentState?.refresh();
    } else if (index == WidgetNav.tabDynamics && dynamicsAlreadyBuilt) {
      _dynamicsKey.currentState?.refresh();
    } else if (index == WidgetNav.tabLibrary && libraryAlreadyBuilt) {
      _libraryKey.currentState?.refresh();
    }
    // 【目标页暂隐藏 2026-12-12】恢复时在上一分支前补回：
    // } else if (index == WidgetNav.tabGoal && goalAlreadyBuilt) {
    //   _goalModeKey.currentState?.refresh();
  }

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final double drawerWidth = _drawerWidthFor(context);
    final double screenWidth = MediaQuery.sizeOf(context).width;
    // 2026-12-01 定稿：顶部不再有实色/渐变横条，菜单按钮与名字胶囊直接
    // 悬浮在对话内容之上；但整屏底色必须保留——Scaffold 显式 transparent
    // 时不会绘制 ThemeData.scaffoldBackgroundColor，没有这层不透明底衬，
    // 亮色下会透出引擎黑底（用户看到的「背景全黑」）。ColoredBox 只铺底，
    // 不推内容、不加 SafeArea，对话仍从物理顶端绘制。
    final Widget mainShell = ColoredBox(
      color: dark ? const Color(0xFF171717) : p.background,
      child: Stack(
        children: <Widget>[
          Scaffold(
            backgroundColor: Colors.transparent,
            // 玻璃底栏压在页面内容之上（backdrop 才能糊到消息/列表）
            extendBody: true,
            // 对话页从物理屏幕顶端铺满（2026-12-01 用户定稿）：去掉包住
            // IndexedStack 的顶部 SafeArea——聊天页自身 Scaffold 的
            // extendBodyBehindAppBar 让消息列表从 y=0 起绘制，外层再垫
            // SafeArea(top) 会把它整体下推一个状态栏高度，顶部就露出引擎
            // 黑底（用户看到的「黑框框住菜单和名字」）。去掉后内容真正顶到
            // 屏幕顶端、占据整个手机；其余三个 tab 的顶部安全区下移到各自
            // 缓存里单独包（见 _buildTabs / _prewarmRemainingTabs），不误伤。
            // 底部 inset 仍由玻璃底栏内的 SafeArea 吸收。
            body: IndexedStack(index: _tabIndex, children: _buildTabs()),
            bottomNavigationBar: _buildBottomBar(context),
          ),
          // 非对话 tab 的统一悬浮顶栏（2026-12-20 顶部区域与主界面对齐）：
          // 与对话页 _buildTopBar 像素级同款（透明无材质底、左菜单圆框 +
          // 居中数字人头像/名字胶囊），悬浮在整页内容之上；不再由各页各自
          // 画标题条。整壳只保留这一个实例，Offstage 在对话 tab 下保活隐藏，
          // 切换 tab 不重建、不重连数字人；其余 tab 的顶部 SafeArea 已移除，
          // 内容可顶到物理顶端并在顶栏下方渐隐。
          Positioned(
            top: 0,
            left: 0,
            right: 0,
            child: Offstage(
              offstage: _tabIndex == WidgetNav.tabChat,
              child: MobileTabTopBar(
                agentName: widget.agentName,
                avatarKey: const ValueKey<String>("mobile-dh-tab-top"),
                onOpenSidebar: _openSidebar,
                onOpenAgent: _openAgentHomeFromTab,
              ),
            ),
          ),
          // 「Agent 正在控制浏览器」悬浮窗（2026-11-12）：压在所有 tab 之上、
          // 跨 tab 常驻——浏览器任务进行中自动弹出，展示服务端无头浏览器
          // 实时画面（手机端没有可见内置浏览器，这里是唯一画面出口）。
          Positioned.fill(
            child: IgnorePointer(
              ignoring: !_chatController.browserPreviewVisible,
              child: MobileBrowserPreviewOverlay(controller: _chatController),
            ),
          ),
        ],
      ),
    );
    // 整屏横向拖动：右拖打开抽屉、左拖收起（2026-11-07 反馈）。
    // 用 translucent 命中层，纵向滚动/点击仍由下层内容接管；
    // 日程页的 PageView 会抢水平手势，所以另在左边缘叠了 20px 拖动条。
    return GestureDetector(
      behavior: HitTestBehavior.translucent,
      onHorizontalDragStart: _handleDrawerDragStart,
      onHorizontalDragUpdate: _handleDrawerDragUpdate,
      onHorizontalDragEnd: _handleDrawerDragEnd,
      onHorizontalDragCancel: _handleDrawerDragCancel,
      child: Stack(
        children: <Widget>[
          // 转场兜底底色：抽屉/旁聊滑入时主界面整体平移，露出的空档必须
          // 与主壳同色（否则亮色下透出引擎黑底、深下透白）。
          Positioned.fill(
            child: ColoredBox(
              color: dark ? const Color(0xFF171717) : p.background,
            ),
          ),
          // 主界面：抽屉打开时整体右移 288px，右侧只留 32px 窄缝（设计稿 02 屏）。
          AnimatedBuilder(
            animation: Listenable.merge(
              <Listenable>[_drawerAnim, _sideEnterAnim],
            ),
            builder: (BuildContext context, Widget? child) {
              final double t = Curves.easeOutCubic.transform(_drawerAnim.value);
              // 进入旁聊：新界面从屏幕左侧（侧边栏所在方向）滑入到位。
              final double enter =
                  Curves.easeOutCubic.transform(_sideEnterAnim.value);
              return Transform.translate(
                offset: Offset(
                  drawerWidth * t - screenWidth * (1 - enter),
                  0,
                ),
                // 右侧窄缝直接展示真实主界面（只叠一层黑色遮罩），
                // 不再做 ImageFiltered 模糊：Impeller 下离屏模糊容易出色块，
                // 而且模糊后也看不出「主界面视角」。
                child: ClipRRect(
                  borderRadius: BorderRadius.circular(22 * t),
                  child: child,
                ),
              );
            },
            child: mainShell,
          ),
          // 遮罩：压在右移后的主界面上、抽屉之下；点击关闭。
          AnimatedBuilder(
            animation: _drawerAnim,
            builder: (BuildContext context, _) {
              final double t = Curves.easeOutCubic.transform(_drawerAnim.value);
              if (t <= 0.001) return const SizedBox.shrink();
              return GestureDetector(
                behavior: HitTestBehavior.opaque,
                onTap: _closeSidebar,
                child: Container(
                  color: Colors.black.withValues(alpha: 0.30 * t),
                ),
              );
            },
          ),
          // 抽屉本体：从左侧滑入（宽 288）。
          AnimatedBuilder(
            animation: _drawerAnim,
            builder: (BuildContext context, Widget? child) {
              final double t = Curves.easeOutCubic.transform(_drawerAnim.value);
              // 关闭态必须 Offstage：抽屉虽滑到屏幕外，但它的黑色大阴影仍会
              // 从 x≈0 渗进主界面左边缘（左侧发暗的元凶）。Offstage 只停绘制，
              // 不销毁 MobileSidebar 状态。
              return Offstage(
                offstage: t <= 0.001,
                child: Transform.translate(
                  offset: Offset(-drawerWidth * (1 - t), 0),
                  child: IgnorePointer(ignoring: t <= 0.001, child: child),
                ),
              );
            },
            child: SizedBox(
              width: drawerWidth,
              // 抽屉在 Scaffold 之外，必须自带 Material（否则 Text 落到
              // WidgetsApp 的黄色下划线 error 样式）。
              child: Material(
                type: MaterialType.transparency,
                child: MobileSidebar(
                  key: _sidebarKey,
                  activeSessionId:
                      _chatController.activeSideSessionId ?? _lastSideChatId,
                  onOpenChat: (SideChatSummary chat) =>
                      unawaited(_openSideChat(chat)),
                  onOpenSettings: _openSettings,
                  onOpenAppearance: _showAppearanceSheet,
                  onOpenCapabilities: _openCapabilities,
                  onOpenRecharge: () =>
                      _openSidebarPage(const MobileRechargePage(), "额度充值"),
                  onOpenFeedback: _openFeedbackFromSidebar,
                  onDeleted: (String sessionId) {
                    if (sessionId == _lastSideChatId) {
                      _lastSideChatId = null;
                    }
                    unawaited(_chatController.forgetSideChat(sessionId));
                  },
                  // 抽屉列表到手即预取：各旁聊本地历史进内存桶（点进首帧有
                  // 内容）；本地为空的旁聊同时预热服务端历史（不只最近一条，
                  // 换设备首进任意旁聊也不用等网络）。
                  onChatsLoaded: (List<SideChatSummary> chats) => unawaited(
                    _chatController.prefetchSideChatThreads(
                      chats.map((SideChatSummary c) => c.sessionId),
                      warmServer: true,
                      serverHistoryKeys: chats
                          .where((SideChatSummary c) => c.messageCount > 0)
                          .map((SideChatSummary c) => c.sessionId)
                          .toSet(),
                    ),
                  ),
                ),
              ),
            ),
          ),
          // 左边缘 20px 拖动条：日程页 PageView 会抢水平手势，
          // 这里靠 translucent 命中先入场，只截水平拖动，纵向滚动与点击不丢。
          // 常驻不随开合增删——拖动中移除手势识别器会把当前拖动直接取消。
          Positioned(
            left: 0,
            top: 0,
            bottom: 0,
            width: 20,
            child: GestureDetector(
              behavior: HitTestBehavior.translucent,
              onHorizontalDragStart: _handleDrawerDragStart,
              onHorizontalDragUpdate: _handleDrawerDragUpdate,
              onHorizontalDragEnd: _handleDrawerDragEnd,
              onHorizontalDragCancel: _handleDrawerDragCancel,
            ),
          ),
        ],
      ),
    );
  }

  void _openSidebar() {
    if (_drawerOpen) return;
    setState(() => _drawerOpen = true);
    _drawerAnim.forward();
    // 已有列表立即触发一次预取（幂等，不等这次刷新网络回来）。
    _sidebarKey.currentState?.prefetchExisting();
    unawaited(_sidebarKey.currentState?.reload());
  }

  void _closeSidebar() {
    if (!_drawerOpen) return;
    _drawerAnim.reverse().whenComplete(() {
      if (mounted) setState(() => _drawerOpen = false);
    });
  }

  // ===== 左右滑动切换抽屉（2026-11-07 反馈）=====

  void _handleDrawerDragStart(DragStartDetails details) {
    _drawerAnim.stop();
    _drawerWasClosedOnDragStart = !_drawerOpen;
  }

  void _handleDrawerDragUpdate(DragUpdateDetails details) {
    final double width = _drawerWidthFor(context);
    if (width <= 0) return;
    final double next =
        (_drawerAnim.value + (details.primaryDelta ?? 0) / width)
            .clamp(0.0, 1.0);
    final bool open = next > 0.001;
    if (open != _drawerOpen) {
      setState(() => _drawerOpen = open);
    }
    _drawerAnim.value = next;
  }

  void _handleDrawerDragEnd(DragEndDetails details) {
    _settleDrawer(details.primaryVelocity ?? 0);
  }

  void _handleDrawerDragCancel() {
    _settleDrawer(0);
  }

  /// 松手后按速度或位移过半决定开/关。
  void _settleDrawer(double velocity) {
    final bool open =
        velocity.abs() >= 400 ? velocity > 0 : _drawerAnim.value >= 0.5;
    if (open) {
      if (!_drawerOpen) setState(() => _drawerOpen = true);
      if (_drawerWasClosedOnDragStart) {
        _drawerWasClosedOnDragStart = false;
        _sidebarKey.currentState?.prefetchExisting();
        unawaited(_sidebarKey.currentState?.reload());
      }
      _drawerAnim.forward();
      return;
    }
    if (_drawerAnim.value <= 0.001) {
      if (_drawerOpen) setState(() => _drawerOpen = false);
      return;
    }
    _drawerAnim.reverse().whenComplete(() {
      if (mounted) setState(() => _drawerOpen = false);
    });
  }

  /// 点某条旁聊：关抽屉 → 切到独立线程（生成中也可切，2026-11-12 P1
  /// 多会话并发：流式事件按 threadId 落回各自线程，切换不再被锁）。
  Future<void> _openSideChat(SideChatSummary chat) async {
    _lastSideChatId = chat.sessionId;
    // 抽屉直接收起（不播反向滑动）：新界面要从侧边栏所在方向整体滑入，
    // 抽屉同时滑出会与入场动画互相打架（2026-11-07 反馈）。
    _stowDrawerForSideEnter();
    // enterSideChat 的同步段已完成切线程，紧接着播放入场动画。
    final Future<bool> entering = _chatController.enterSideChat(
      sessionId: chat.sessionId,
      hasHistory: chat.messageCount > 0,
    );
    _playSideEnterAnimation();
    // 标题不等历史同步：controller 内部仍 await（多会话 trace 归属契约），
    // 但主壳把「入场动画 + 顶栏标题」提前到网络等待之前（2026-12-14 修复）。
    _chatController.setActiveSideTitle(chat.title);
    final bool ok = await entering;
    if (!mounted || !ok) return;
  }

  /// 收起抽屉但不播动画（进入旁聊专用）。
  void _stowDrawerForSideEnter() {
    _drawerAnim.stop();
    _drawerAnim.value = 0;
    if (_drawerOpen) setState(() => _drawerOpen = false);
  }

  /// 旁聊新界面从屏幕左侧（侧边栏方向）滑入到位。
  void _playSideEnterAnimation() {
    _sideEnterAnim.stop();
    _sideEnterAnim.value = 0;
    _sideEnterAnim.forward();
  }

  /// 左下角齿轮：设置不再占底栏一格，改为全屏「我的」页路由。
  void _openSettings() {
    _closeSidebar();
    unawaited(
      Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => MobileProfilePage(
            chatController: _chatController,
            themeMode: widget.themeMode,
            onThemeModeChanged: widget.onThemeModeChanged,
            onLogout: widget.onLogout,
          ),
        ),
      ),
    );
  }

  /// 账号卡「能力连接」：页面自带 Scaffold + 顶栏，直接全屏 push。
  void _openCapabilities() {
    _closeSidebar();
    unawaited(
      Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => const MobileCapabilitiesPage(),
        ),
      ),
    );
  }

  /// 账号卡「外观」：底部三选一，抽屉保持打开以便直接看到切色效果。
  void _showAppearanceSheet() {
    final ThemeMode? mode = widget.themeMode;
    final ValueChanged<ThemeMode>? onChanged = widget.onThemeModeChanged;
    if (mode == null || onChanged == null) {
      _openSettings();
      return;
    }
    final MobilePalette p = MobileTheme.of(context);
    showModalBottomSheet<void>(
      context: context,
      showDragHandle: true,
      backgroundColor: p.surface,
      builder: (BuildContext sheetContext) => SafeArea(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            Padding(
              padding: const EdgeInsets.fromLTRB(20, 0, 20, 8),
              child: Align(
                alignment: Alignment.centerLeft,
                child: Text(
                  "外观",
                  style: TextStyle(
                    color: p.textPrimary,
                    fontSize: 16,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
            ),
            for (final (ThemeMode value, IconData icon, String label)
                in <(ThemeMode, IconData, String)>[
              (ThemeMode.light, Icons.light_mode_outlined, "亮色"),
              (ThemeMode.dark, Icons.dark_mode_outlined, "暗色"),
              (ThemeMode.system, Icons.brightness_auto_outlined, "跟随系统"),
            ])
              ListTile(
                leading: Icon(icon, size: 22, color: p.textSecondary),
                title: Text(
                  label,
                  style: TextStyle(color: p.textPrimary, fontSize: 15),
                ),
                trailing: mode == value
                    ? Icon(
                        Icons.check,
                        size: 20,
                        color: Theme.of(sheetContext).colorScheme.primary,
                      )
                    : null,
                onTap: () {
                  Navigator.of(sheetContext).pop();
                  onChanged(value);
                },
              ),
          ],
        ),
      ),
    );
  }

  /// 账号卡「充值」等二级页：关抽屉后全屏 push，顶栏带返回键。
  void _openSidebarPage(Widget page, String title) {
    _closeSidebar();
    unawaited(
      Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (BuildContext ctx) => Scaffold(
            backgroundColor: MobileTheme.of(ctx).background,
            appBar: AppBar(
              title: Text(title),
              centerTitle: true,
              leading: IconButton(
                tooltip: "返回",
                icon: const Icon(Icons.arrow_back_ios_new_rounded, size: 20),
                onPressed: () => unawaited(Navigator.of(ctx).maybePop()),
              ),
            ),
            body: page,
          ),
        ),
      ),
    );
  }

  /// 账号卡「反馈」：关抽屉后弹反馈弹窗。
  void _openFeedbackFromSidebar() {
    _closeSidebar();
    showDialog<void>(
      context: context,
      builder: (BuildContext ctx) => const FeedbackDialog(),
    );
  }

  List<Widget> _buildTabs() {
    // 真·惰性（2026-11-12 修正）：此前这个循环对全部下标赋值，首帧就把
    // 日程/动态/资料库一起建起来 → 冷启动同时发 4 个请求抢带宽，首屏
    // 反而更慢（与注释声称的「未访问过的 tab 不发请求」相反）。
    // 现在只保「对话页常驻 + 当前 tab」，其余留空占位，切过去时才建。
    final List<Widget> tabs = <Widget>[];
    for (int i = 0; i < _tabCount; i++) {
      final bool needed = i == WidgetNav.tabChat || i == _tabIndex;
      if (_tabCache[i] == null && needed) {
        _tabCache[i] = i == WidgetNav.tabChat
            ? _buildTab(WidgetNav.tabChat) // 对话页：从物理顶端铺满，不包顶部 SafeArea
            : _wrapNonChatTab(i);
      }
      // TickerMode 门控（2026-12-07 流畅度）：IndexedStack 不会自动静音离屏
      // tab 的 ticker/Timer——隐藏页的轮播、呼吸灯等动画照跑，每帧都在跟
      // 前台页抢 UI 线程。只有当前 tab 保留动画能力。
      final Widget? tab = _tabCache[i];
      tabs.add(tab == null
          ? const SizedBox.shrink()
          : TickerMode(enabled: i == _tabIndex, child: tab));
    }
    return tabs;
  }

  Widget _buildTab(int index) {
    switch (index) {
      case WidgetNav.tabChat:
        return MobileChatPage(
          controller: _chatController,
          agentName: widget.agentName,
          onOpenSidebar: _openSidebar,
        );
      case WidgetNav.tabSchedule:
        return MobileSchedulePage(
          key: _scheduleKey,
          scheduleApi: _scheduleApi,
          sessionId: ApiConfig.effectiveActorId,
          agentName: widget.agentName,
          isActive: () => _tabIndex == WidgetNav.tabSchedule,
          onGoToChat: () => goToTab(WidgetNav.tabChat),
        );
      case WidgetNav.tabDynamics:
        return MobileDynamicsPage(
          key: _dynamicsKey,
          // 前台可见判定：空闲静默刷新只在本 tab 真正显示时执行。
          isActive: () => _tabIndex == WidgetNav.tabDynamics,
          // 订阅页「跟助手说一句」：订阅靠对话登记，跳回对话 tab 交代
          onGoToChat: () => goToTab(WidgetNav.tabChat),
        );
      // 【目标页暂隐藏 2026-12-12】恢复时在此处（tabDynamics 与 tabLibrary 之间）补回：
      // case WidgetNav.tabGoal:
      //   return MobileGoalModePage(
      //     key: _goalModeKey,
      //     agentName: widget.agentName,
      //     // 顶栏居中数字人 + 名字，「创建」跳回对话交代
      //     onCreateGoal: () => goToTab(WidgetNav.tabChat),
      //     isActive: () => _tabIndex == WidgetNav.tabGoal,
      //   );
      case WidgetNav.tabLibrary:
        return MobileLibraryPage(
          key: _libraryKey,
          onGoToChat: _goChatWithPrompt,
          onEditImage: _editLibraryImage,
        );
    }
    return const SizedBox.shrink();
  }

  /// 启动空闲期预构建其余 3 个 tab（2026-11-13 卡顿根治；2026-12-12 目标页隐藏后 4→3）：
  /// 此前「惰性构建」把整页 widget 树构建 + 首次数据拉取全压在用户点击的
  /// 那一帧——先同步建 30 天 PageView/列表（卡一下），再等网络转圈才进得去。
  /// 现在首屏让路 2.5s 后，后台**一次一个**错峰预构建（构建即触发各页自己的
  /// initState 数据拉取：资料库读启动期热好的页面缓存，日程带 SWR 缓存
  /// 拉网络），用户点击时 IndexedStack 只切 index：零构建、零请求、秒进。
  /// 错峰 900ms 是为了不和对话页的 WS/历史消息请求抢带宽（保留惰性构建的
  /// 原始动机），且单次构建的 10~30ms 不与首屏帧重叠。
  ///
  /// widget 测试环境（FLUTTER_TEST，FakeAsync）跳过：延迟 Timer 会在测试
  /// 结束时留下 pending timer 导致 invariant 断言失败。
  Future<void> _prewarmRemainingTabs() async {
    if (Platform.environment.containsKey("FLUTTER_TEST")) return;
    await Future<void>.delayed(const Duration(milliseconds: 1200));
    for (int i = 0; i < _tabCount; i++) {
      if (i == WidgetNav.tabChat) continue; // 对话页首帧已建
      if (!mounted) return;
      if (_tabCache[i] == null) {
        setState(() {
          _tabCache[i] = _wrapNonChatTab(i);
        });
      }
      await Future<void>.delayed(const Duration(milliseconds: 900));
    }
  }

  /// 非对话 tab 的统一外壳（2026-12-20 顶部区域与主界面对齐）：
  /// - 去掉原来的顶部 SafeArea：整页从物理屏幕顶端铺满（底色一直铺到
  ///   状态栏后面），不再有一条空带把内容压在状态栏下方；
  /// - 顶部由主壳统一叠加的悬浮顶栏 [MobileTabTopBar] 承担（菜单圆框 +
  ///   数字人头像 / 名字胶囊，见 build 里的 mainShell Stack），各页不再有
  ///   自己的标题条/头像头；
  /// - 各页自身的滚动内容负责顶部渐隐（[MobileTabFade]，与对话页同款
  ///   ShaderMask/dstIn 溶解），默认内容起点放在头像 / 名字胶囊下方一点
  ///   （各页列表 padding = 状态栏 + [kMobileTopBarHeight] + 12）；
  /// - 底部仍给玻璃底栏留 76（overlay 高 69 + 7 缝隙）。
  /// 惰性构建与预构建共用本方法，避免两处逻辑漂移。
  Widget _wrapNonChatTab(int i) => Padding(
        padding: const EdgeInsets.only(bottom: 76),
        child: _buildTab(i),
      );

  /// 非对话 tab 顶栏头像/名字点击：与对话页同语义，进入 Agent 专属页。
  void _openAgentHomeFromTab() {
    final String name =
        (AgentNameStore.instance.name.value ?? widget.agentName ?? "").trim();
    if (name.isEmpty) return;
    unawaited(
      Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => MobileAgentHomePage(
            agentName: name,
            chatController: _chatController,
          ),
        ),
      ),
    );
  }

  /// 玻璃 tab 栏（2026-11-07 参考图定稿；2026-12-12 目标页暂隐藏：5 格回到 4 格）：
  /// 60px 高、左右 10px、底部 9px、圆角 30；N 个等宽热区，选中仅图标变亮（无圆底）。
  /// 格数由 [_tabCount] 与 `MobileLineIconKind.values` 共同决定，两者必须等长。
  Widget _buildBottomBar(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    return SafeArea(
      top: false,
      minimum: const EdgeInsets.only(bottom: 9),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 10),
        child: ClipRRect(
          borderRadius: BorderRadius.circular(30),
          child: BackdropFilter(
            filter: ImageFilter.blur(sigmaX: 28, sigmaY: 28),
            child: Container(
              height: 60,
              padding: const EdgeInsets.symmetric(horizontal: 2),
              decoration: BoxDecoration(
                borderRadius: BorderRadius.circular(30),
                gradient: LinearGradient(
                  begin: Alignment.topCenter,
                  end: Alignment.bottomCenter,
                  colors: dark
                      ? <Color>[
                          // 与参考图同色：近黑中性灰玻璃（页面底 #171717
                          // 叠加后约 #141414），不是纯黑。
                          const Color(0xFF161616).withValues(alpha: 0.86),
                          const Color(0xFF101010).withValues(alpha: 0.92),
                        ]
                      : <Color>[
                          Colors.white.withValues(alpha: 0.62),
                          Colors.white.withValues(alpha: 0.40),
                        ],
                ),
                border: dark
                    ? null
                    : Border.all(
                        color: p.divider.withValues(alpha: 0.9),
                        width: 1,
                      ),
              ),
              // 暗色不叠整条顶部高光：只留内侧边缘的呼吸灰光，
              // 否则顶部会多出一条偏亮的横向光带（看起来脏、不干净）。
              foregroundDecoration: dark
                  ? null
                  : BoxDecoration(
                      borderRadius: BorderRadius.circular(30),
                      gradient: LinearGradient(
                        begin: Alignment.topCenter,
                        end: Alignment.bottomCenter,
                        colors: <Color>[
                          Colors.white.withValues(alpha: 0.55),
                          Colors.white.withValues(alpha: 0.00),
                          Colors.black.withValues(alpha: 0.04),
                        ],
                        stops: const <double>[0, 0.55, 1],
                      ),
                    ),
              // 呼吸灯只在暗色主题存在（浅色 painter 为 null）。此前浅色下
              // AnimatedBuilder 仍订阅 _glowAnim —— 60fps 空转 widget rebuild，
              // 纯浪费（2026-12-07 流畅度修复）：浅色直接渲染 Row，零订阅。
              child: dark
                  ? AnimatedBuilder(
                      animation: _glowAnim,
                      builder: (BuildContext context, Widget? child) {
                        final double t =
                            Curves.easeInOutSine.transform(_glowAnim.value);
                        // 呼吸灯向内：灰光贴着胶囊内侧边缘，缓慢明暗并向内淡出。
                        return CustomPaint(
                          painter: _InnerRimGlowPainter(
                              alpha: 0.07 + 0.05 * t),
                          child: child,
                        );
                      },
                      child: Row(
                        children: <Widget>[
                          for (int i = 0; i < _tabCount; i++)
                            Expanded(
                              child: _TabItem(
                                kind: MobileLineIconKind.values[i],
                                selected: _tabIndex == i,
                                p: p,
                                onTap: () => _switchTab(i),
                              ),
                            ),
                        ],
                      ),
                    )
                  : Row(
                      children: <Widget>[
                        for (int i = 0; i < _tabCount; i++)
                          Expanded(
                            child: _TabItem(
                              kind: MobileLineIconKind.values[i],
                              selected: _tabIndex == i,
                              p: p,
                              onTap: () => _switchTab(i),
                            ),
                          ),
                      ],
                    ),
            ),
          ),
        ),
      ),
    );
  }
}

/// 胶囊内侧灰色柔光（向内呼吸灯）：从边缘向内多圈描边逐圈减淡。
///
/// 用多层细描边而不是 maskFilter 模糊——Impeller 下离屏模糊容易出色块。
class _InnerRimGlowPainter extends CustomPainter {
  _InnerRimGlowPainter({required this.alpha});

  /// 贴边处的最大不透明度（呼吸动画驱动 0.07 → 0.12）。
  final double alpha;

  @override
  void paint(Canvas canvas, Size size) {
    final RRect outer = RRect.fromRectAndRadius(
      Offset.zero & size,
      const Radius.circular(30),
    );
    const int steps = 12;
    final Paint paint = Paint()..style = PaintingStyle.stroke;
    for (int i = 0; i < steps; i++) {
      // 越靠边越亮、越往里越淡，8px 内衰减到 0。
      final double k = 1.0 - i / steps;
      paint
        ..strokeWidth = 0.9
        ..color = Colors.white.withValues(alpha: alpha * k * k);
      canvas.drawRRect(outer.deflate(0.45 + i * 0.65), paint);
    }
  }

  @override
  bool shouldRepaint(covariant _InnerRimGlowPainter oldDelegate) =>
      oldDelegate.alpha != alpha;
}

/// 单个 tab 热区：42px 定宽命中区 + 22px 自绘图标（与参考图比例对齐）。
///
/// 注意：外层必须是定高 SizedBox——Center 在松约束下会撑满父级可用高度，
/// 会把整个 bottomNavigationBar 撑到全屏、正文区高度归零（0 高 bug 教训）。
class _TabItem extends StatelessWidget {
  const _TabItem({
    required this.kind,
    required this.selected,
    required this.p,
    required this.onTap,
  });

  final MobileLineIconKind kind;
  final bool selected;
  final MobilePalette p;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final Color color = selected
        ? (dark ? const Color(0xFFE8E9EE) : p.textPrimary)
        : (dark
            ? const Color(0xFF737782)
            : p.textMuted.withValues(alpha: 0.78));
    return Material(
      color: Colors.transparent,
      child: InkWell(
        onTap: onTap,
        customBorder: const CircleBorder(),
        // 点击不再出现水波纹/高光：玻璃胶囊上叠白色 ripple 会像一团发光特效。
        splashFactory: NoSplash.splashFactory,
        highlightColor: Colors.transparent,
        hoverColor: Colors.transparent,
        focusColor: Colors.transparent,
        child: SizedBox(
          height: 60,
          child: Center(
            // 选中态只换图标颜色，不再叠圆底/描边/投影：
            // 玻璃胶囊上半透明圆盘 + 黑投影会糊成一团脏色块。
            child: SizedBox(
              width: 42,
              height: 42,
              child: Center(
                child: MobileLineIcon(
                  kind: kind,
                  size: 22,
                  color: color,
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
