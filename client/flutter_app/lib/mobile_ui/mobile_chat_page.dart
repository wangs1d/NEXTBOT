import "dart:async";
import "dart:io";
import "dart:math" as math;
import "dart:ui" as ui;

import "package:flutter/gestures.dart" show EagerGestureRecognizer;
import "package:flutter/material.dart";
import "package:flutter/services.dart";
import "package:permission_handler/permission_handler.dart";
import "../core/widgets/selected_builder.dart";

import "../core/config/api_config.dart";
import "../core/config/media_url.dart";
import "../core/models/chat_models.dart";
import "../core/models/notify_action.dart";
import "../core/services/account_profile_api.dart";
import "../core/services/agent_name_store.dart";
import "../core/services/side_chat_api.dart";
import "../core/services/voice_playback_queue.dart";
import "../core/theme/app_typography.dart";
import "../core/utils/agent_result_parser.dart";
import "../core/utils/server_history_sync.dart";
import "../core/vision/pick_gallery_vision.dart";
import "../core/vision/vision_user_limits.dart";
import "../core/vision/vision_wire_frame.dart";
import "../features/chat/agent_action_choice_card.dart";
import "../features/chat/agent_result_card.dart";
import "../features/chat/evening_digest_card.dart";
import "../features/chat/image_preview_panel.dart";
import "../features/chat/local_media_store.dart";
import "../features/chat/media_disk_cache.dart";
import "../features/chat/message_body_renderer.dart";
import "../features/chat/travel_plan_archive.dart";
import "../features/chat/travel_plan_launcher.dart";
import "../features/chat/followup_bubbles.dart";
import "../features/chat/voice_message_bubble.dart";
import "../features/gallery/device_album_cache.dart";
import "../features/settings/settings_page.dart";
import "mobile_agent_home_page.dart";
import "mobile_agent_status_badge.dart";
import "mobile_attach_panel.dart";
import "mobile_chat_controller.dart";
import "mobile_voice_input.dart";
import "mobile_onboarding_intro_body.dart";
import "mobile_theme.dart";
import "mobile_top_agent_header.dart";
import "mobile_top_entry_button.dart";
import "proactive_why_sheet.dart";

/// 手机对话页顶栏高度（2026-12-03）：名字胶囊上方新增数字人圆框，
/// 原 84 放不下「圆框 + 名字」两层，抬到 128（状态栏在 AppBar 内另加）。
const double _kMobileTopBarHeight = 128;

/// 思考状态条左缘距屏幕左缘的缩进：与消息气泡左缘（列表 padding 16）左对齐。
const double _kAgentStatusInset = 16;

/// 输入胶囊里三个图标（相机 / 键盘 / 加号）的统一视觉尺寸，2026-12-16 用户定稿
/// 「所有组件大小一致」：三者都是 26×26 的绘制盒、同一笔画粗细。
const double kComposerIconSize = 26;

/// 三个图标的统一点击热区（视觉 26，热区 44，保证可点性）。
const double kComposerTapSize = 44;

/// 连接横幅的展示态（纯函数，便于单测锁死「首连不报断开」）。
///
/// - `connected`：当前 WS 已连上 → 不显示横幅（`text` 为空串）；
/// - 未连上且本进程从未连过 → 正常首连，只说「正在连接服务器…」；
/// - 未连上但连过 → 才是真的掉线，用警示文案。
///
/// 回归锁：`test/connection_banner_test.dart`。
@visibleForTesting
({bool dropped, String text}) connectionBannerState({
  required bool connected,
  required bool everConnected,
}) {
  if (connected) return (dropped: false, text: "");
  if (!everConnected) return (dropped: false, text: "正在连接服务器…");
  return (dropped: true, text: "连接断开，正在自动重连…（期间发出的消息会在恢复后送达）");
}

/// 输入框此刻的提示语（纯函数，回归锁：`test/notification_reply_roundtrip_test.dart`）。
@visibleForTesting
String mobileComposerHint({
  required bool planFlowActive,
}) {
  if (planFlowActive) return "继续说，可补充或调整规划…";
  // 用户定稿：输入框不再出现语音相关文案，语音入口只由「按住 说话」按钮承载。
  return "发消息…";
}

/// 手机端对话主界面(白黑极简,跟随主题)。
///
/// - 顶栏：居中 agent 名字（独立组件 [MobileTopAgentName]，无底壳；
///   列表滚动看历史时上移渐隐，回到最新消息缓缓恢复）
/// - 消息区：用户黑底白字右对齐、助手浅灰底黑字左对齐
/// - 底部输入栏：圆角输入框(右侧「+」选照片) + 纯黑发送按钮
///
/// [controller] 可选：由外部(根组件)注入以共享连接；不传时自建。
class MobileChatPage extends StatefulWidget {
  const MobileChatPage({
    super.key,
    this.controller,
    this.agentName,
    this.onOpenSidebar,
  });

  final MobileChatController? controller;

  /// 用户给 agent 取的名称（服务端 agentProfile.displayName）。
  ///
  /// 只作 [AgentNameStore] 尚未灌值时的兜底：真名以 store 为准，
  /// 这样对话中取名（服务端 `identity_renamed`）顶栏胶囊当场浮现。
  final String? agentName;

  /// 左上角玻璃按钮：打开左侧边栏（旁聊列表）。
  final VoidCallback? onOpenSidebar;

  @override
  State<MobileChatPage> createState() => _MobileChatPageState();
}

class _MobileChatPageState extends State<MobileChatPage> {
  late final MobileChatController _controller;
  final TextEditingController _input = TextEditingController();
  final FocusNode _composerFocus = FocusNode();
  final ScrollController _scroll = ScrollController();
  bool _canSend = false;
  int _lastMessageCount = 0;
  int _lastPlanFlowRevision = 0;

  /// agent 对用户的称呼（画像事实 field=称呼，空串 = 取不到时不带称呼）。
  String _appellation = "";

  /// 待发送的图帧（相机直拍或「+」选入，随下一条消息一起发出）。
  final List<VisionWireFrame> _pendingFrames = <VisionWireFrame>[];

  /// 「+」附件面板是否展开（就地展开在输入框下方，输入框始终可见）。
  bool _attachOpen = false;

  /// 输入模式（2026-12-16 用户定稿，对齐参考图）：false=打字，中间是输入框；
  /// true=按住说话，中间换成「按住 说话」条。左侧按钮在两种模式间切换。
  bool _voiceMode = false;

  /// 手指是否还压在「按住 说话」上：起麦是异步的，松手可能早于开麦完成。
  bool _voiceHolding = false;

  /// 正在收音（松手/出错后归零）。
  bool _voiceListening = false;

  /// 边说边出的识别文本（气泡实时展示，松手后整句发出）。
  /// 用 ValueNotifier 单独驱动字幕气泡：每来一版中间结果只重建气泡，不刷整页
  /// （每次 partial 整页 setState 会边解码边掉帧，也白白和识别线程抢 CPU）。
  final ValueNotifier<String> _voicePartial = ValueNotifier<String>("");

  /// 已松手、正在等最后一段解码收尾（按住条/气泡提示「正在识别…」）。
  bool _voiceFinalizing = false;

  /// 上滑取消是否已触发（负向位移过阈值，松手时据此丢弃本次收音）。
  bool _voiceCancelArmed = false;

  /// 手指落在底部右弧「滑到这里 转文字」上：松手不直接发，只把识别文字灌进输入框供编辑。
  bool _voiceToTextArmed = false;

  /// 本次松手收尾的意图（松手那一刻定死，收尾期间手指再动也不改）。
  bool _voiceCommitAsText = false;

  /// 本次按住的纵向累计位移（负 = 上滑）。
  double _voiceDragDy = 0;

  /// 起麦握手中的异步任务（松手早于握手完成时用它对齐收尾）。
  /// 值为 null 表示开麦成功，否则是开不了的具原因。
  Future<String?>? _voiceStart;

  /// 「按住说话」半影反馈浮层（全屏半影 + 底部左右弧「取消 / 转文字」+ 顶部单层呼吸白光，2026-12-27 定稿）。
  /// 通过根 Overlay 展示并 IgnorePointer，不遮挡原按住条手势、不改识别链路。
  OverlayEntry? _voiceHoldOverlayEntry;
  final ValueNotifier<bool> _voiceOverlayActive = ValueNotifier<bool>(false);
  final ValueNotifier<double> _voiceLevelRaw = ValueNotifier<double>(0);
  final ValueNotifier<bool> _voiceOverlayCancel = ValueNotifier<bool>(false);
  final ValueNotifier<bool> _voiceOverlayToText = ValueNotifier<bool>(false);
  final ValueNotifier<bool> _voiceOverlayFinalize = ValueNotifier<bool>(false);
  Offset _voiceLastPointerGlobal = Offset.zero;

  /// 本次按下时的落点：滑入左右弧选项前要求先上移离开按住条，避免一按就误触。
  Offset _voiceDownGlobal = Offset.zero;

  /// 按住说话的识别器：端侧离线 SenseVoice（sherpa-onnx 分段伪流式），
  /// 独立实例，不与语音唤醒/旁白抢麦克风。
  late final MobileVoiceInput _voiceInput = MobileVoiceInput(
    onPartial: (String text) {
      // 只刷新字幕气泡（监听 _voicePartial 的那一小块），不整页 setState。
      if (mounted) _voicePartial.value = text;
    },
    onFinal: (String text) => unawaited(_commitVoiceText(text)),
    onLevel: (double level) {
      if (mounted) _voiceLevelRaw.value = level;
    },
    onError: (String message) {
      if (!mounted) return;
      _voicePartial.value = "";
      _voiceCommitAsText = false;
      setState(() {
        _voiceListening = false;
        _voiceFinalizing = false;
        _voiceCancelArmed = false;
        _voiceToTextArmed = false;
      });
      _syncVoiceOverlayNotifiers();
      // 用户定稿：语音识别不展示任何错误文案，静默重置状态即可。
    },
  );

  /// 已发消息的气泡缩略图字节（messageId → 原图字节，仅内存态供展示）。
  final Map<String, List<Uint8List>> _sentImageBytes =
      <String, List<Uint8List>>{};

  @override
  void initState() {
    super.initState();
    _controller = widget.controller ?? MobileChatController();
    // 兜底灌值：外部已拿到名字（登录时读档案）就直接进唯一活水源，
    // 之后对话中改名由 identity_renamed 覆盖，不必等外部重建。
    _seedAgentName();
    // 附件面板首屏预加载（统一走 DeviceAlbumCache）：进聊天页即静默预热
    // 相册首页缩略图，点「+」时九宫格直接出图、不再转圈。权限未授予时
    // 不弹系统弹窗，由面板/相册页按现状申请。
    unawaited(DeviceAlbumCache.instance.preloadQuiet());
    // 端侧语音识别预热：把模型资源抄到磁盘 + 在后台 isolate 建识别器（约 239MB）。
    // 放在首屏静默做，用户第一次按下「按住 说话」时不必再等。
    if (Platform.isAndroid || Platform.isIOS) {
      unawaited(_voiceInput.prepare().catchError((Object e) {
        debugPrint("[voice-hold] 预热失败: $e");
      }));
    }
    // 空态问候的称呼（agent 对用户的称呼，画像事实 field=称呼）。
    // AccountProfileApi 进程内缓存，失败/无记录退化为不带称呼。
    unawaited(AccountProfileApi.resolveAppellation().then((String name) {
      if (!mounted || name.isEmpty) return;
      setState(() => _appellation = name);
    }));
    _input.addListener(() {
      final bool now = _canSendNow();
      if (now != _canSend) {
        setState(() => _canSend = now);
      }
    });
    // 上滑加载更早的历史（2026-12-21，对齐主流 IM）：反向列表里更早的消息在
    // 滚动正方向尽头（extentAfter 趋近 0），提前一屏预取下一页，滚到底不空等。
    _scroll.addListener(_maybeLoadOlderHistory);
    // 资料库空态示例指令等外部预填（2026-12-20）：
    // 控制器上的两个一次性信号 → 写进输入框 / 待发图片，并立刻清空信号。
    _controller.composerPrefill.addListener(_applyComposerPrefill);
    _controller.composerAttachments.addListener(_applyComposerAttachments);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _ensureVoiceHoldOverlay();
    });
  }

  /// 把语音浮层挂到根 Overlay 最顶层（盖住底部玻璃 tab 栏，形成完整底部拱形组件）。
  /// 浮层自身 IgnorePointer，手指事件继续走原按住条的 Listener，手势不断链。
  void _ensureVoiceHoldOverlay() {
    if (_voiceHoldOverlayEntry != null) return;
    final OverlayState? root = Overlay.maybeOf(context, rootOverlay: true);
    if (root == null) return;
    final OverlayEntry entry = OverlayEntry(
      builder: (_) => _VoiceHoldBreathOverlay(
        activeListenable: _voiceOverlayActive,
        levelListenable: _voiceLevelRaw,
        cancelListenable: _voiceOverlayCancel,
        toTextListenable: _voiceOverlayToText,
        finalizeListenable: _voiceOverlayFinalize,
      ),
    );
    _voiceHoldOverlayEntry = entry;
    root.insert(entry);
  }

  void _syncVoiceOverlayNotifiers() {
    _voiceOverlayActive.value = _voiceListening || _voiceFinalizing;
    _voiceOverlayCancel.value = _voiceCancelArmed;
    _voiceOverlayToText.value = _voiceToTextArmed;
    _voiceOverlayFinalize.value = _voiceFinalizing;
  }

  /// 外部预填文字 → 输入框（不覆盖用户正在输入的内容优先？这里是明确点击
  /// 示例指令触发，直接替换输入框并聚焦，用户可改后再发）。
  void _applyComposerPrefill() {
    if (!mounted) return;
    final MobileChatController c = _controller;
    final String text = c.composerPrefill.value;
    if (text.isEmpty) return;
    c.composerPrefill.value = "";
    _input.value = TextEditingValue(
      text: text,
      selection: TextSelection.collapsed(offset: text.length),
    );
    _composerFocus.requestFocus();
    setState(() => _canSend = _canSendNow());
  }

  /// 外部附带图片 → 待发图片列表，上限与相册选图一致。
  void _applyComposerAttachments() {
    if (!mounted) return;
    final MobileChatController c = _controller;
    final List<VisionWireFrame> incoming = c.composerAttachments.value;
    if (incoming.isEmpty) return;
    c.composerAttachments.value = const <VisionWireFrame>[];
    final int room = kAgentUserVisionMaxFrames - _pendingFrames.length;
    if (room > 0) {
      _pendingFrames.addAll(incoming.take(room));
    }
    setState(() => _canSend = _canSendNow());
  }

  bool _canSendNow() =>
      _input.text.trim().isNotEmpty || _pendingFrames.isNotEmpty;

  @override
  void didUpdateWidget(MobileChatPage oldWidget) {
    super.didUpdateWidget(oldWidget);
    // 根组件重建时若注入新的控制器(一般不会),做切换。
    if (widget.controller != null && widget.controller != _controller) {
      _controller.composerPrefill.removeListener(_applyComposerPrefill);
      _controller.composerAttachments.removeListener(_applyComposerAttachments);
      _controller.dispose();
      _controller = widget.controller!;
      _controller.composerPrefill.addListener(_applyComposerPrefill);
      _controller.composerAttachments.addListener(_applyComposerAttachments);
      _lastMessageCount = 0;
    }
    // 外部档案晚到（登录后才拉到名字）：补灌进 store，顶栏胶囊随之出现。
    if (widget.agentName != oldWidget.agentName) _seedAgentName();
  }

  @override
  void dispose() {
    _controller.composerPrefill.removeListener(_applyComposerPrefill);
    _controller.composerAttachments.removeListener(_applyComposerAttachments);
    _input.dispose();
    _composerFocus.dispose();
    _scroll.removeListener(_maybeLoadOlderHistory);
    _scroll.dispose();
    _voiceOverlayActive.value = false;
    _voiceHoldOverlayEntry?.remove();
    _voiceHoldOverlayEntry = null;
    _voiceOverlayActive.dispose();
    _voiceLevelRaw.dispose();
    _voiceOverlayCancel.dispose();
    _voiceOverlayToText.dispose();
    _voiceOverlayFinalize.dispose();
    _voiceInput.dispose();
    _voicePartial.dispose();
    // 仅当控制器是自建时才负责释放;外部注入的由根组件管理。
    if (widget.controller == null) {
      _controller.dispose();
    }
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    // 背景透明承载：对话历史从物理顶端绘制；只在顶栏那一段用
    // ShaderMask/dstIn 给消息做溶解淡出（与电脑端同款，见
    // _topFadeMaskShader），不盖任何实色/色带、不糊字。
    return Scaffold(
      backgroundColor: Colors.transparent,
      // 对话列表从屏幕物理顶端开始绘制，顶栏（菜单+名字）悬浮在内容之上
      // （2026-12-01 用户定稿）：否则 AppBar 独占顶部 84px、底下无内容，
      // 那块就露出引擎黑底，看起来像「一条黑框把菜单和名字框住」。
      extendBodyBehindAppBar: true,
      appBar: PreferredSize(
        preferredSize: const Size.fromHeight(_kMobileTopBarHeight),
        child: SelectedBuilder(
          listenable: _controller,
          select: () =>
              (_controller.isSideChatActive, _controller.activeSideTitle),
          builder: (context, _) => _buildTopBar(context, p),
        ),
      ),
      body: Column(
        children: <Widget>[
          // 断线横幅（2026-11-10）：WS 掉线/重连期间必须可见——「假在线」
          // 曾让用户以为消息已发出，实际全沉在离线队列。
          SelectedBuilder(
            listenable: _controller,
            select: () =>
                (_controller.isConnected, _controller.hasConnectedOnce),
            builder: (context, _) => _buildConnectionBanner(context, p),
          ),
          Expanded(
            // 触碰主对话界面（消息区任意位置，含气泡、文字选中区）：
            // 指针按下即收起「+」附件面板。用 Listener 的 onPointerDown
            // 而不是 GestureDetector.onTap——后者会被消息区的选中/卡片
            // 手势抢走，点了不会触发（2026-12-14 用户反馈）。
            child: Listener(
              behavior: HitTestBehavior.translucent,
              onPointerDown: (_) => _closeAttachPanel(),
              child: ListenableBuilder(
                listenable: _controller,
                builder: (context, _) {
                  _maybeScrollToBottom();
                  // 顶部半影（2026-12-01 定稿，与电脑端 chat_page.dart 完全
                  // 同款）：ShaderMask/dstIn 的**透明度溶解**——滚到顶部的
                  // 历史消息顶边淡出、往下平滑恢复清晰，字仍是清楚的、只是
                  // 「隐隐约约」，不是把字糊掉。只溶解消息列表本身；AppBar
                  // 的名字胶囊/菜单按钮绘制在更上层，不受影响。
                  return ShaderMask(
                    blendMode: BlendMode.dstIn,
                    shaderCallback: _topFadeMaskShader,
                    child: _buildMessageList(context, p),
                  );
                },
              ),
            ),
          ),
          // 独立组件：思考/干活状态条长在消息区与输入栏之间，不进输入栏容器。
          _buildAgentStatusBadge(),
          SelectedBuilder(
            listenable: _controller,
            select: () => (
              _controller.errorMessage,
              _controller.isPlanFlowActive,
              _controller.isSideChatActive
            ),
            builder: (context, _) => _buildInputBar(context, p),
          ),
          // 附件面板就地展开在输入框下方（2026-12-14 第三次定稿）：
          // 输入框始终可见；面板底部让出玻璃 tab 栏高度，不被其遮挡。
          AnimatedSize(
            duration: const Duration(milliseconds: 180),
            curve: Curves.easeOutCubic,
            alignment: Alignment.topCenter,
            child: _attachOpen
                ? Padding(
                    padding: EdgeInsets.only(
                      bottom: MediaQuery.of(context).padding.bottom,
                    ),
                    child: MobileAttachPanel(
                      onCall: _callAgent,
                      onFrame: _onAttachFrame,
                      onRemoveFrame: _removeAttachFrame,
                      addedSourceIds: <String>[
                        for (final VisionWireFrame f in _pendingFrames)
                          if (f.sourceId != null) f.sourceId!,
                      ],
                    ),
                  )
                : const SizedBox(width: double.infinity),
          ),
        ],
      ),
    );
  }

  /// 顶部半影遮罩渐变（2026-12-03 调整）：顶边 alpha 0 → 名字胶囊底边恢复
  /// 实色。dstIn 只乘 alpha，深/浅色主题行为一致；纯静态、与滚动状态无关。
  /// 物理高度 = 状态栏 + 顶栏内名字底边（新顶栏 118 - 底部留白 ≈ 106）。
  Shader _topFadeMaskShader(Rect bounds) {
    final double h = bounds.height;
    final double fadePx =
        MediaQuery.paddingOf(context).top + _kMobileTopBarHeight - 12;
    return LinearGradient(
      begin: Alignment.topCenter,
      end: Alignment.bottomCenter,
      colors: const <Color>[Colors.transparent, Colors.white, Colors.white],
      stops: <double>[
        0.0,
        h > 0 ? (fadePx / h).clamp(0.0, 1.0) : 0.0,
        1.0,
      ],
    ).createShader(bounds);
  }

  /// 连接横幅：未连接时在消息区上方显示一行状态。
  ///
  /// 两种语义必须分开（2026-11-22「老是连接断开」观感根修）：
  ///  - 本进程还没连上过 = 正常首连，文案「正在连接服务器…」，中性色；
  ///  - 连过之后掉线 = 真的断了，文案「连接断开，正在自动重连…」，警示色。
  /// 旧实现只看 `isConnected`，冷启动首帧必然显示「连接断开」——把正常首发
  /// 握手说成故障，用户每次打开 App 都以为链路在断。判据收敛在
  /// [connectionBannerState]，由单测锁死。
  Widget _buildConnectionBanner(BuildContext context, MobilePalette p) {
    final ({bool dropped, String text}) state = connectionBannerState(
      connected: _controller.isConnected,
      everConnected: _controller.hasConnectedOnce,
    );
    if (state.text.isEmpty) return const SizedBox.shrink();
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final bool dropped = state.dropped;
    final Color bg = dropped
        ? (dark ? const Color(0xFF3A2A12) : const Color(0xFFFDF3E1))
        : (dark ? const Color(0xFF1C2733) : const Color(0xFFEDF3FA));
    final Color fg = dropped
        ? (dark ? const Color(0xFFF5C169) : const Color(0xFF8A5A16))
        : (dark ? const Color(0xFF9EC1E0) : const Color(0xFF3C6288));
    return Material(
      color: bg,
      child: SizedBox(
        width: double.infinity,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 7),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              SizedBox(
                width: 12,
                height: 12,
                child: CircularProgressIndicator(
                  strokeWidth: 2,
                  valueColor: AlwaysStoppedAnimation<Color>(fg),
                ),
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  state.text,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: 12.5, color: fg),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  /// 仅在消息数量变化或新内容到达时滚到底,避免每次键盘输入都触发滚动。
  ///
  /// 列表 reverse:true（2026-10-13 重进定位根治）：offset 0 恒为最新消息
  /// 底部锚点。历史回填（本地恢复/服务端 _mergeServerTurns）把旧消息插在
  /// 列表远端（视觉顶部），只增长 maxScrollExtent、不扰动锚点，重进会话
  /// 天然定位在聊天最低部——不再依赖「postFrame 取 maxScrollExtent 再滚」
  /// 与惰性布局赛跑的竞态逻辑（正向列表下该估计值追不上回填,落点半山腰）。
  void _maybeScrollToBottom() {
    final int count = _controller.messages.length;
    final int revision = _controller.planFlowRevision;
    // 只在「消息条数 / 规划流版本」真正变化时滚一次。此前第三条
    // `isProcessing` 在整段生成期间恒真 → 每 16ms 一次 notify 都重启
    // 220ms 滚动动画，且用户生成中上翻历史会被反复拽回底部。
    // reverse 列表 offset 0 恒锚最新消息，正文变长时无需主动滚动即跟随。
    final bool needScroll =
        count != _lastMessageCount || revision != _lastPlanFlowRevision;
    _lastMessageCount = count;
    _lastPlanFlowRevision = revision;
    if (!needScroll) return;
    // 开场介绍阶段列表是按顶部对齐的正向列表（见 _buildMessageList），
    // offset 0 是顶部而非底部，不能套用「滚到底」语义。
    if (!_hasUserMessage) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!_scroll.hasClients) return;
      // 已锚在底部（offset 0）：reverse 列表下新消息自动入画,免动画。
      if (_scroll.offset <= 0) return;
      _scroll.animateTo(
        0,
        duration: const Duration(milliseconds: 220),
        curve: Curves.easeOut,
      );
    });
  }

  /// 滚动到「更早一端」附近时预取上一页（2026-12-21，对齐主流 IM）。
  ///
  /// 反向列表（reverse: true）里更早的消息在滚动正方向尽头，对应
  /// `extentAfter` 趋近 0；阈值内提前一页预取，用户滑到底时不会空等。
  /// 服务端已经翻到头 / 正在加载 / 开场介绍（正向列表）时都不触发。
  void _maybeLoadOlderHistory() {
    if (!mounted || !_scroll.hasClients) return;
    if (!_hasUserMessage) return;
    if (!shouldLoadOlderHistory(
      hasMoreOlder: _controller.hasMoreOlderHistory,
      loading: _controller.isLoadingOlderHistory,
      extentAfter: _scroll.position.extentAfter,
    )) {
      return;
    }
    unawaited(_controller.loadOlderHistory());
  }

  /// 点输入框右侧「+」：就地展开/收起附件面板（拍照/相册/本地文件/打电话
  /// + 相册网格）。面板在输入框下方展开，输入框保持可见。
  void _toggleAttachPanel() {
    _composerFocus.unfocus();
    setState(() => _attachOpen = !_attachOpen);
  }

  void _closeAttachPanel() {
    if (!_attachOpen) return;
    setState(() => _attachOpen = false);
  }

  /// 面板里点中一张：直接进输入框上方的待发送条（不发送、不两步确认）。
  /// 同 sourceId 的帧是「缩略图占位 → 高清帧」替换关系，原地更新不新增。
  void _onAttachFrame(VisionWireFrame frame) {
    if (!mounted) return;
    setState(() {
      final int idx =
          _pendingFrames.indexWhere((f) => f.sourceId == frame.sourceId);
      if (idx >= 0) {
        _pendingFrames[idx] = frame;
      } else if (_pendingFrames.length < kAgentUserVisionMaxFrames) {
        _pendingFrames.add(frame);
      }
      _canSend = _canSendNow();
    });
  }

  /// 面板里再点一次已加入的图：从待发送条撤回。
  void _removeAttachFrame(String sourceId) {
    if (!mounted) return;
    setState(() {
      _pendingFrames.removeWhere((f) => f.sourceId == sourceId);
      _canSend = _canSendNow();
    });
  }

  /// 输入框左侧相机直拍（2026-12-16 移到右侧「+」左边）：拉起系统相机拍一张，
  /// 与面板选图同一条待发送预览链路——不直接发，配完文字再按发送。
  Future<void> _takePhotoDirect() async {
    _composerFocus.unfocus();
    _closeAttachPanel();
    final VisionWireFrame? frame = await pickCameraVisionWireFrame();
    if (frame == null || !mounted) return;
    setState(() {
      if (_pendingFrames.length < kAgentUserVisionMaxFrames) {
        _pendingFrames.add(frame);
      }
      _canSend = _canSendNow();
    });
    // 按住说话态不弹键盘，拍完仍停在语音条上。
    if (!_voiceMode) FocusScope.of(context).requestFocus(_composerFocus);
  }

  /// 左侧按钮：打字 ⇄ 按住说话（参考图 01/02 的模式切换）。
  void _toggleVoiceMode() {
    if (_voiceMode) {
      setState(() => _voiceMode = false);
      FocusScope.of(context).requestFocus(_composerFocus);
      return;
    }
    _composerFocus.unfocus();
    _closeAttachPanel();
    setState(() => _voiceMode = true);
  }

  /// 按下「按住 说话」：开麦（端侧离线识别），边说边出字。
  Future<void> _beginVoiceHold() async {
    if (_voiceListening) return;
    _voiceHolding = true;
    _voiceDragDy = 0;
    _voiceCommitAsText = false;
    // 视觉反馈先行：按下这一帧就切到「松开 发送」态（含高亮+震动），
    // 不等麦克风权限/开麦握手——否则权限弹窗或 platform channel 往返会
    // 让按钮慢半拍才响应，用户觉得"按了没反应"。失败路径在下面静默回退。
    _voicePartial.value = "";
    if (mounted) {
      setState(() {
        _voiceListening = true;
        _voiceFinalizing = false;
        _voiceCancelArmed = false;
        _voiceToTextArmed = false;
      });
      _syncVoiceOverlayNotifiers();
      unawaited(HapticFeedback.selectionClick());
    }
    final PermissionStatus mic = await Permission.microphone.request();
    if (!mounted) return;
    if (mic != PermissionStatus.granted) {
      _voiceHolding = false;
      setState(() => _voiceListening = false);
      _syncVoiceOverlayNotifiers();
      // 用户定稿：不展示任何语音文案提示，静默退出。
      return;
    }
    final Future<String?> starting = _voiceInput.start();
    _voiceStart = starting;
    final String? failure = await starting;
    _voiceStart = null;
    if (!mounted) return;
    if (failure != null) {
      _voiceHolding = false;
      setState(() => _voiceListening = false);
      _syncVoiceOverlayNotifiers();
      // 用户定稿：不展示任何语音文案提示，静默退出。
      return;
    }
    // 起麦握手比手指慢：手已经松开就直接收尾，别让用户对着条子干等。
    if (!_voiceHolding) unawaited(_voiceInput.stopAndFinalize());
  }

  /// 收音中：上滑过阈值 / 手指落到底部左弧「取消」→ 取消态；
  /// 手指落到底部右弧「滑到这里 转文字」→ 转文字态（松手只转文字不进发送）。
  void _updateVoiceDrag(double dy) {
    if (!_voiceListening) return;
    _voiceDragDy += dy;
    final Size screen = MediaQuery.sizeOf(context);
    final Rect cancelRect = _VoiceWingGeometry.hitRect(
      screen.width,
      screen.height,
      left: true,
    );
    final Rect toTextRect = _VoiceWingGeometry.hitRect(
      screen.width,
      screen.height,
      left: false,
    );
    final bool overCancel = cancelRect.contains(_voiceLastPointerGlobal);
    final bool overToText = toTextRect.contains(_voiceLastPointerGlobal);
    // 必须先离开按住条（相对按下点明显上移）再滑入弧选项，防止按下那一下手指
    // 恰好落在左右区域就立刻误触取消/转文字。
    final bool leftBar =
        (_voiceDownGlobal.dy - _voiceLastPointerGlobal.dy) > 28;
    final bool armed = _voiceDragDy < -64 || (leftBar && overCancel);
    final bool toText = !armed && leftBar && overToText;
    if (armed != _voiceCancelArmed || toText != _voiceToTextArmed) {
      setState(() {
        _voiceCancelArmed = armed;
        _voiceToTextArmed = toText;
      });
      _syncVoiceOverlayNotifiers();
      if (armed || toText) unawaited(HapticFeedback.lightImpact());
    }
  }

  /// 松手：上滑/滑到「取消」丢弃；滑到「转文字」只把识别文字放进输入框供编辑；
  /// 其余直接出最终文本，作为一条消息发进对话。
  Future<void> _endVoiceHold() async {
    _voiceHolding = false;
    if (!_voiceListening) return;
    // 起麦握手还没回来就松手：等它起完再收尾，否则会空转一轮。
    final Future<String?>? starting = _voiceStart;
    if (starting != null) await starting;
    if (!mounted) return;
    if (_voiceCancelArmed) {
      _voicePartial.value = "";
      _voiceCommitAsText = false;
      setState(() {
        _voiceListening = false;
        _voiceFinalizing = false;
        _voiceCancelArmed = false;
        _voiceToTextArmed = false;
      });
      _syncVoiceOverlayNotifiers();
      await _voiceInput.cancel();
      return;
    }
    // 松手那一刻定死意图：转文字 or 直接发。
    _voiceCommitAsText = _voiceToTextArmed;
    // 松手先亮「正在识别…」：尾音收尾/积压排空那几百毫秒不再是无声干等。
    setState(() {
      _voiceFinalizing = true;
      _voiceToTextArmed = false;
    });
    _syncVoiceOverlayNotifiers();
    await _voiceInput.stopAndFinalize();
    if (mounted && _voiceFinalizing) {
      setState(() {
        _voiceFinalizing = false;
        _voiceListening = false;
      });
      _syncVoiceOverlayNotifiers();
    }
  }

  /// 识别完成：
  ///  - 滑到「转文字」松手：把文字灌进输入框、切回打字态聚焦，用户可改后再发；
  ///  - 默认（用户要求：说完就发，不再多点一次）：直接发进对话。
  Future<void> _commitVoiceText(String text) async {
    final String spoken = text.trim();
    final bool asText = _voiceCommitAsText;
    _voiceCommitAsText = false;
    if (!mounted) return;
    _voicePartial.value = "";
    setState(() {
      _voiceListening = false;
      _voiceFinalizing = false;
      _voiceCancelArmed = false;
      _voiceToTextArmed = false;
    });
    _syncVoiceOverlayNotifiers();
    if (spoken.isEmpty) return;
    if (asText) {
      _input.value = TextEditingValue(
        text: spoken,
        selection: TextSelection.collapsed(offset: spoken.length),
      );
      setState(() {
        _voiceMode = false;
        _canSend = _canSendNow();
      });
      FocusScope.of(context).requestFocus(_composerFocus);
      return;
    }
    _input.text = spoken;
    _canSend = _canSendNow();
    final bool sent = await _send();
    if (!mounted || sent) return;
    // 没发出去（上一步还在处理等）：切回打字态，让用户看见并保留这句话。
    setState(() => _voiceMode = false);
    FocusScope.of(context).requestFocus(_composerFocus);
  }

  /// 附件面板「打电话」：功能未开放，收起面板并给出提示。
  void _callAgent() {
    _closeAttachPanel();
    final ScaffoldMessengerState? messenger =
        mounted ? ScaffoldMessenger.maybeOf(context) : null;
    messenger?.showSnackBar(
      const SnackBar(
          content: Text("还未开放，正在测试"), duration: Duration(seconds: 2)),
    );
  }

  void _removePendingFrame(int index) {
    setState(() {
      _pendingFrames.removeAt(index);
      _canSend = _canSendNow();
    });
  }

  /// 发一条消息。返回值 = 是否真的受理发出（按住说话用它决定要不要退回打字态）。
  Future<bool> _send() async {
    final String text = _input.text;
    final List<VisionWireFrame>? frames = _pendingFrames.isEmpty
        ? null
        : List<VisionWireFrame>.of(_pendingFrames);
    if (text.trim().isEmpty && frames == null) return false;
    // 规划会话请求进行中：明确提示而不是静默吞掉（输入框内容保持不动）。
    if (_controller.planFlow?.busy == true) {
      ScaffoldMessenger.maybeOf(context)?.showSnackBar(
        const SnackBar(
            content: Text("上一步还在处理，请稍候再发"), duration: Duration(seconds: 2)),
      );
      return false;
    }
    final String? messageId = await _controller.send(
      text,
      visionFrames: frames,
    );
    if (messageId == null) {
      // 未受理（如上一步仍在处理）：保留输入，绝不静默清空用户刚打的内容。
      if (mounted) {
        ScaffoldMessenger.maybeOf(context)?.showSnackBar(
          const SnackBar(
              content: Text("消息未发出，请稍候重试"), duration: Duration(seconds: 2)),
        );
      }
      return false;
    }
    _input.clear();
    if (frames != null) {
      final List<Uint8List> bytes = <Uint8List>[
        for (final VisionWireFrame f in frames) Uint8List.fromList(f.bytes),
      ];
      if (mounted) {
        setState(() {
          _sentImageBytes[messageId] = bytes;
          _pendingFrames.clear();
          _canSend = _canSendNow();
          // 照片已发出：收起附件面板，避免留下与待发送条不一致的勾选态。
          _attachOpen = false;
        });
      }
      // 隐私方案（2026-11-22）：原图落本机持久图库，重启后不依赖服务端 URL
      // 也能回看用户照片泡。落盘在后台完成，回调 controller 把文件名挂到消息。
      unawaited(
        LocalMediaStore.instance.saveAll(bytes).then((List<String> paths) {
          _controller.attachLocalMedia(messageId, paths);
        }).catchError((Object e) {
          debugPrint("[MobileChatPage] 本地图落盘失败: $e");
        }),
      );
    }
    _maybeScrollToBottom();
    if (_controller.isSideChatActive) {
      unawaited(_autoTitleSideChat());
    }
    return true;
  }

  /// 旁聊标题按内容再定：用户开口后，用首条用户消息生成标题，
  /// 不再固定显示「新旁聊」（用户已手动重命名过的不动）。
  Future<void> _autoTitleSideChat() async {
    final String current = (_controller.activeSideTitle ?? "").trim();
    if (current.isNotEmpty && current != "新旁聊") return;
    final String? fullId = _controller.activeSideSessionId;
    if (fullId == null) return;
    String seed = "";
    for (final ChatMessage m in _controller.messages) {
      if (m.role != "user") continue;
      final String text = m.text.trim();
      // 纯图消息落库文案是「（见图）」，不能当标题；等有文字再说。
      if (text.isNotEmpty && text != "（见图）") {
        seed = text;
        break;
      }
    }
    if (seed.isEmpty) return;
    final String compact = seed.replaceAll(RegExp(r"\s+"), " ").trim();
    final List<int> runes = compact.runes.toList();
    final String title =
        runes.length > 16 ? String.fromCharCodes(runes.take(16)) : compact;
    _controller.setActiveSideTitle(title);
    final String shortId = fullId.contains(":")
        ? fullId.substring(fullId.lastIndexOf(":") + 1)
        : fullId;
    final SideChatSummary? updated =
        await SideChatApi(baseUrl: ApiConfig.httpBase).rename(shortId, title);
    if (updated == null || !mounted) return;
    if (_controller.activeSideSessionId != fullId) return;
    _controller.setActiveSideTitle(updated.title);
  }

  Widget _buildTopBar(BuildContext context, MobilePalette p) {
    final bool side = _controller.isSideChatActive;
    return AppBar(
      backgroundColor: Colors.transparent,
      // Material 3 下即使 backgroundColor 透明，AppBar 仍会垫一层
      // surfaceTint/阴影材质底——截图里「菜单+名字被一条黑容器包住」的真凶。
      // forceMaterialTransparency 强制整条顶栏零材质底，只剩两个独立悬浮组件。
      forceMaterialTransparency: true,
      surfaceTintColor: Colors.transparent,
      elevation: 0,
      scrolledUnderElevation: 0,
      toolbarHeight: _kMobileTopBarHeight,
      centerTitle: true,
      titleSpacing: 0,
      leadingWidth: 60,
      leading: Padding(
        padding: EdgeInsets.only(left: side ? 6 : 14, top: 7),
        child: side
            ? _buildBackToMain(p)
            : MobileTopEntryButton(
                icon: Icons.menu_rounded,
                tooltip: "打开侧边栏",
                onTap: widget.onOpenSidebar,
              ),
      ),
      title: _buildTitle(context),
      actions: side
          ? <Widget>[
              Padding(
                padding: const EdgeInsets.only(right: 14),
                child: MobileTopEntryButton(
                  icon: Icons.more_horiz_rounded,
                  tooltip: "旁聊菜单",
                  onTap: _showSideChatMenu,
                  size: 34,
                ),
              ),
            ]
          : null,
    );
  }

  /// 手机端顶栏（2026-12-19 起抽成共用组件 [MobileTopAgentHeader]）：
  /// **数字人透明圆框在上、名字胶囊在下**，与「目标」tab 共用同一套组件，
  /// 两页顶栏像素级一致。主聊/旁聊都恒显 agent 名字；点头像或名字都进
  /// Agent 专属页（2026-12-04 定）。思考/干活文案在输入框上方状态条，不挂这里。
  Widget _buildTitle(BuildContext context) {
    return MobileTopAgentHeader(
      agentName: widget.agentName,
      avatarKey: const ValueKey<String>("mobile-dh-top"),
      onTap: () => _openAgentHome(
        (AgentNameStore.instance.name.value ?? widget.agentName ?? "").trim(),
      ),
    );
  }

  /// 进入 Agent 专属页（2026-12-01）。
  ///
  /// 用普通 push：新页顶栏与本站同高（84），胶囊落点一致，进页面时看起来
  /// 就是「名字没动、背后的东西换了」。
  void _openAgentHome(String name) {
    if (!mounted) return;
    Navigator.of(context).push(
      MaterialPageRoute<void>(
        // 2026-12-04：注入对话控制器——Agent 专属页顶栏名字下方的
        // 思考/干活文案与本页同源（activityLabel），切换页面不断流。
        builder: (_) => MobileAgentHomePage(
          agentName: name,
          chatController: _controller,
        ),
      ),
    );
  }

  /// 旁聊顶栏返回：只留返回箭头，不再带「主会话」文案。
  /// 生成中也可返回（2026-11-12 P1 多会话并发）：流式事件按 threadId
  /// 落回旁聊线程，切走不丢内容，回主会话继续聊互不干扰。
  Widget _buildBackToMain(MobilePalette p) {
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: () {
        unawaited(_controller.returnToMain());
      },
      child: Padding(
        padding: const EdgeInsets.all(8),
        child: Icon(
          Icons.arrow_back_ios_new_rounded,
          size: 18,
          color: p.textPrimary,
        ),
      ),
    );
  }

  /// 旁聊右上角菜单：长按列表同款的「重命名 / 删除」入口（真实后端接口）。
  Future<void> _showSideChatMenu() async {
    final String? fullId = _controller.activeSideSessionId;
    if (fullId == null) return;
    final String shortId = fullId.contains(":")
        ? fullId.substring(fullId.lastIndexOf(":") + 1)
        : fullId;
    final SideChatApi api = SideChatApi(baseUrl: ApiConfig.httpBase);
    await showModalBottomSheet<void>(
      context: context,
      backgroundColor: MobileTheme.of(context).surface,
      showDragHandle: true,
      builder: (BuildContext sheetContext) {
        return SafeArea(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              ListTile(
                leading: const Icon(Icons.edit_outlined),
                title: const Text("重命名旁聊"),
                onTap: () {
                  Navigator.of(sheetContext).pop();
                  unawaited(_renameActiveSideChat(api, shortId));
                },
              ),
              ListTile(
                leading: const Icon(Icons.delete_outline_rounded),
                title: const Text("删除旁聊"),
                onTap: () {
                  Navigator.of(sheetContext).pop();
                  unawaited(_deleteActiveSideChat(api, shortId));
                },
              ),
            ],
          ),
        );
      },
    );
  }

  Future<void> _renameActiveSideChat(SideChatApi api, String shortId) async {
    final TextEditingController name =
        TextEditingController(text: _controller.activeSideTitle ?? "");
    final String? next = await showDialog<String>(
      context: context,
      builder: (BuildContext dialogContext) => AlertDialog(
        title: const Text("重命名旁聊"),
        content: TextField(
          controller: name,
          autofocus: true,
          maxLength: 40,
          decoration: const InputDecoration(hintText: "给这个旁聊起个名字"),
        ),
        actions: <Widget>[
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(),
            child: const Text("取消"),
          ),
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(name.text.trim()),
            child: const Text("保存"),
          ),
        ],
      ),
    );
    name.dispose();
    if (next == null || next.isEmpty) return;
    final SideChatSummary? updated = await api.rename(shortId, next);
    if (!mounted) return;
    if (updated == null) {
      _toast("重命名失败，请稍后再试");
      return;
    }
    _controller.setActiveSideTitle(updated.title);
  }

  Future<void> _deleteActiveSideChat(SideChatApi api, String shortId) async {
    final bool? confirmed = await showDialog<bool>(
      context: context,
      builder: (BuildContext dialogContext) => AlertDialog(
        title: const Text("删除旁聊"),
        content: const Text("删除后该旁聊的独立历史会被清空，主会话不受影响。"),
        actions: <Widget>[
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text("取消"),
          ),
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(true),
            child: const Text("删除"),
          ),
        ],
      ),
    );
    if (confirmed != true) return;
    final bool ok = await api.delete(shortId);
    if (!mounted) return;
    if (!ok) {
      _toast("删除失败，请稍后再试");
      return;
    }
    await _controller.returnToMain();
  }

  void _toast(String message) {
    ScaffoldMessenger.of(context)
        .showSnackBar(SnackBar(content: Text(message)));
  }

  /// 把外部传入的名字灌进唯一活水源（store 已有值时不覆盖）。
  void _seedAgentName() {
    final String staged = (widget.agentName ?? "").trim();
    if (staged.isEmpty) return;
    // 延后到帧末写入：store 的监听者（含本页顶栏）会 setState，
    // initState / didUpdateWidget 阶段同步通知会撞 build。
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      final String current = (AgentNameStore.instance.name.value ?? "").trim();
      if (current.isNotEmpty) return;
      AgentNameStore.instance.set(staged);
    });
  }

  /// 会话里是否已经有用户开口（false = 只有 agent 的开场介绍）。
  bool get _hasUserMessage =>
      _controller.messages.any((ChatMessage m) => m.role == "user");

  Widget _buildMessageList(BuildContext context, MobilePalette p) {
    final List<ChatMessage> messages = _controller.messages;
    // 微信式未读语音连播：把本会话语音按时间正序喂给协调器（messages 本身即正序）。
    VoicePlaybackQueue.instance
        .setQueue(VoicePlaybackItem.fromMessages(messages));
    // One index per list build, not one linear history scan per retained row.
    final Map<String, int> messageIndexes = <String, int>{};
    for (int i = 0; i < messages.length; i++) {
      messageIndexes.putIfAbsent(messages[i].messageId, () => i);
    }
    final TravelPlanFlowController? planFlow = _controller.planFlow;
    // 规划流按线程绑定（2026-12-11 根修）：跨线程串卡由 controller 的
    // lane 绑定挡住，这里只按当前线程是否在规划流中决定是否出卡。
    final bool showPlanFlow = planFlow != null;
    if (_controller.messages.isEmpty && !showPlanFlow) {
      // 旁聊已知有历史、只是还没落屏：留白等历史，绝不让空态问候先闪一下
      // （2026-12-16：刚进旁聊先显示问候再被历史顶掉）。
      if (_controller.isActiveHistoryPending) return const SizedBox.shrink();
      return _buildEmpty(p);
    }
    // 开场介绍（首启引导的两泡问候）还没有用户回复时，列表按顶部对齐：
    // 底锚会让两泡问候孤零零贴在输入框上方、落在屏幕下半屏（2026-11-08
    // 反馈要求放到界面上方）。用户开口后恢复常规底部锚定。
    final bool openingOnly = !_hasUserMessage && !showPlanFlow;
    // 开场白两泡依次到达（2026-11-09）：后一泡还在排队时，末尾挂一个
    // 「正在输入」气泡，让停顿看起来是对方在打字，而不是界面上凭空多一条。
    final bool typing = openingOnly && _controller.isIntroTyping;
    final int flowOffset = showPlanFlow ? 1 : 0;
    final int messageCount = _controller.messages.length;
    // 上滑加载更早：在「更早一端」（反向列表末尾）挂一个细加载条，
    // 让翻页有可见反馈；不加载时不占位（不改变现有布局）。
    final bool loadingOlder = _controller.isLoadingOlderHistory;
    // 长按/拖拽选中消息文字复制（与桌面端 SelectionArea 行为对齐）
    // reverse:true 底部锚定（2026-10-13）：index 0 = 最新消息（列表底部）,
    // 旧消息向视觉顶部延伸;offset 0 恒锚最新,重进不再需要滚位计算。
    // 顶部溶解淡出由 build 里的 ShaderMask/dstIn 统一承接（与电脑端同款），
    // 本列表自身不再挂任何遮罩——保持列表逻辑单一。
    return SelectionArea(
      child: ListView.builder(
        controller: _scroll,
        reverse: !openingOnly,
        padding: EdgeInsets.fromLTRB(MobileTheme.messageSidePadding,
            openingOnly ? 24 : 6, MobileTheme.messageSidePadding, 8),
        itemCount: messageCount +
            flowOffset +
            (typing ? 1 : 0) +
            (loadingOlder ? 1 : 0),
        // 按消息 id 复用 Element（2026-11-11 闪卡根治）：reverse 列表下每追加
        // 一条消息（用户气泡 / turn_started 空占位），所有已有消息的 index 都
        // 后移一格；无 key 时 Sliver 按位置匹配，相邻消息 widget 结构不同就整
        // 棵子树重建——AgentResultCard 的入场动画重播，表现为「提问时卡片闪
        // 一下」。key + findChildIndexCallback 让漂移后仍按 id 找回旧 Element。
        findChildIndexCallback: (Key key) {
          if (key is ValueKey<String> && key.value == "plan-flow") {
            return showPlanFlow ? 0 : null;
          }
          if (key is! ValueKey<String>) return null;
          final int? msgIndex = messageIndexes[key.value];
          if (msgIndex == null) return null;
          final int viewIndex =
              openingOnly ? msgIndex : messageCount - 1 - msgIndex;
          final int typedIndex = viewIndex + flowOffset;
          if (typing && typedIndex >= messageCount + flowOffset) return null;
          return typedIndex;
        },
        itemBuilder: (context, index) {
          // 内联规划流固定钉在 reverse 列表 index 0（视觉最底部）。
          if (showPlanFlow && index == 0) {
            return KeyedSubtree(
              key: const ValueKey<String>("plan-flow"),
              child: TravelPlanInlineFlowView(
                controller: planFlow,
                agentName: (AgentNameStore.instance.name.value ??
                        widget.agentName ??
                        "")
                    .trim(),
                onOpenPlan: TravelPlanLauncher.openPlanById,
                onClose: _controller.closePlanFlow,
                onFocusComposer: () =>
                    FocusScope.of(context).requestFocus(_composerFocus),
              ),
            );
          }
          final int viewIndex = index - flowOffset;
          if (typing && viewIndex == messageCount) {
            return _buildTypingBubble(p);
          }
          // 更早一端的加载条（2026-12-21）：反向列表里 index 最大 = 视觉最上。
          if (loadingOlder &&
              !openingOnly &&
              viewIndex == messageCount + (typing ? 1 : 0)) {
            return const Padding(
              padding: EdgeInsets.symmetric(vertical: 10),
              child: Center(
                child: SizedBox(
                  width: 16,
                  height: 16,
                  child: CircularProgressIndicator(strokeWidth: 2),
                ),
              ),
            );
          }
          // 正向列表（开场介绍）index 即消息顺序；reverse 列表 index 0 是最新。
          final ChatMessage m = _controller
              .messages[openingOnly ? viewIndex : messageCount - 1 - viewIndex];
          return KeyedSubtree(
            key: ValueKey<String>(m.messageId),
            child: _buildMessageItem(context, m, p),
          );
        },
      ),
    );
  }

  /// 单条消息 → widget 的分发（不含 key 外壳，见 _buildMessageList）。
  Widget _buildMessageItem(
      BuildContext context, ChatMessage m, MobilePalette p) {
    final Widget core = _buildMessageItemCore(context, m, p);
    if (m.role == "user") return core;
    final List<String> followUps = m.followUpPrompts ?? const <String>[];
    if (followUps.isEmpty) return core;
    // 接续建议（2026-12-29 定稿）：归入输入辅助层，不再做成助手侧气泡——
    // 顶部「猜你想做」小字 + 竖直轻描边胶囊，与 Agent 回复一眼区分；
    // 主体点击直接发送，右端 ↓ 只填入输入框（不发送）。
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        core,
        FollowUpBubbles(
          prompts: followUps,
          onTap: (String prompt) => unawaited(_controller.send(prompt)),
          bubbleColor: Colors.transparent,
          textColor: p.textSecondary,
          borderColor: p.divider,
          mutedColor: p.textMuted,
          composerChips: true,
          onInsert: (String prompt) {
            _closeAttachPanel();
            if (_voiceMode) setState(() => _voiceMode = false);
            _input.value = TextEditingValue(
              text: prompt,
              selection: TextSelection.collapsed(offset: prompt.length),
            );
            FocusScope.of(context).requestFocus(_composerFocus);
          },
        ),
      ],
    );
  }

  Widget _buildMessageItemCore(
      BuildContext context, ChatMessage m, MobilePalette p) {
    final bool isUser = m.role == "user";
    if (m.streaming &&
        m.text.isEmpty &&
        (m.pendingStructuredCards?.isEmpty ?? true)) {
      // 处理状态由输入框上方的状态条承载（对齐桌面端：占位不进消息流），
      // 这里只留空位，避免多出一个空气泡。
      // 例外：工具一返回就推来的结构化卡（pendingStructuredCards）已挂上时
      // 必须照常渲染——气泡外独立卡先弹出来，正文随后再到。
      return const SizedBox.shrink();
    }
    // 语音条（agent.voice.message）：微信式可重播气泡，点击播放/暂停。
    // 与桌面 chat_page 同构；无 audio 附件（TTS 降级）时继续走普通文本气泡。
    if (m.contentType == "audio") {
      final MessageAttachment? audio =
          m.attachments.cast<MessageAttachment?>().firstWhere(
                (a) => a?.type == MessageAttachmentType.audio,
                orElse: () => null,
              );
      if (audio != null) {
        return Align(
          alignment: isUser ? Alignment.centerRight : Alignment.centerLeft,
          child: ConstrainedBox(
            constraints: BoxConstraints(
              maxWidth: MobileTheme.chatBubbleMaxWidth(
                  MediaQuery.sizeOf(context).width),
            ),
            child: VoiceMessageBubble(
              mediaUrl: audio.url,
              isMe: isUser,
              messageId: m.messageId,
              durationMs: audio.durationMs ?? m.durationMs ?? 0,
              waveform: audio.waveform ?? m.waveform,
              transcript: (audio.transcript?.isNotEmpty == true
                      ? audio.transcript
                      : null) ??
                  (m.text.isNotEmpty ? m.text : null),
              onDelete: () => _controller.removeMessage(m.messageId),
            ),
          ),
        );
      }
    }
    if (m.contentType == "transfer_reminder") {
      // 接驳确认卡（agent.transfer_reminder）：行程段临近到达时
      // 服务端推送，「帮我叫车/不用了」一键回复。
      return _buildTransferReminderCard(context, m, p);
    }
    if (m.contentType == "evening_digest" && m.eveningDigest != null) {
      // 睡前备忘卡（2026-10-22 与桌面端对齐）：结构化块专属渲染，
      // 不框进气泡外壳（独立消息元素形态，卡自带完整外观）。
      return Align(
        alignment: Alignment.centerLeft,
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 4),
          child: ConstrainedBox(
            constraints: BoxConstraints(
              maxWidth:
                  MobileTheme.messageMaxWidth(MediaQuery.sizeOf(context).width),
            ),
            child: EveningDigestCard(digest: m.eveningDigest!),
          ),
        ),
      );
    }
    if (!isUser) {
      // 取名卡已删除（2026-12-24）：开场白为单条纯文本，不再有候选名卡片。
      // 气泡外独立卡·全量外移（2026-11-10 泛化）：气泡只装文字，
      // 所有结果卡一律全宽渲染在气泡下方。此前只有 travel_itinerary
      // 与 reminder_confirm 外移，其余卡（种草选择卡/需求确认卡等）
      // 挤在 73.8% 宽的气泡壳里，横向内容根本没法用。
      // 卡从信封块/正文标记原位读出，card.update 原地换卡同样实时生效。
      final List<AgentResultData> standaloneCards = _standaloneCardsOf(m);
      if (standaloneCards.isNotEmpty) {
        // 想法卡（2026-12-20）/审批卡（2027-01-01）：服务端 directText 仍是原话
        // （离线推送/老端回退用），但手机上卡片本身就是载体——正文已在卡里，
        // 不再叠一条同文气泡。
        final bool ideaCardCarriesBody = standaloneCards.every(
          (AgentResultData c) =>
              c.cardType == "idea_suggestion" || c.cardType == "approval_card",
        );
        final bool hasBubbleText =
            !ideaCardCarriesBody && _assistantBubbleHasVisibleText(m);
        final List<String> cardTypes = <String>[
          for (final AgentResultData c in standaloneCards) c.cardType,
        ];
        return Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            if (hasBubbleText)
              _buildBubble(context, m, isUser, p, excludeCardTypes: cardTypes),
            for (int i = 0; i < standaloneCards.length; i++)
              Padding(
                padding: EdgeInsets.only(
                    top: (hasBubbleText || i > 0) ? AppTypography.space2 : 0),
                child: Align(
                  alignment: Alignment.centerLeft,
                  child: _buildStandaloneCard(standaloneCards[i], m),
                ),
              ),
          ],
        );
      }
    }
    return _buildBubble(context, m, isUser, p);
  }

  /// 气泡外独立卡的渲染：带 actions 的卡必须走选择型卡壳，否则按钮整排丢失
  /// （手机端此前直接 AgentResultCard，支付授权/确认卡的按钮在真机上从未显示）。
  /// 购物/叫车等自绘卡（金额、倒计时、卡内动作按钮）仍由卡片本身承载。
  Widget _buildStandaloneCard(AgentResultData data, ChatMessage m) {
    void onAction(AgentResultAction action,
            {required AgentResultData cardData}) =>
        _controller.sendCardAction(
          action,
          cardData: cardData,
          messageId: m.messageId,
        );
    if (data.actions.isNotEmpty && !cardOwnsChrome(data)) {
      return AgentActionChoiceCard(
        data: data,
        onAction: (AgentResultAction a) => onAction(a, cardData: data),
      );
    }
    return AgentResultCard(data: data, onUserAction: onAction);
  }

  /// 「正在输入」气泡（首启引导两泡之间的停顿）：与助手气泡同形同色，
  /// 三点依次呼吸；下一泡落屏时它随之消失。
  Widget _buildTypingBubble(MobilePalette p) {
    return Align(
      alignment: Alignment.centerLeft,
      child: Container(
        margin: const EdgeInsets.symmetric(vertical: 5),
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 13),
        decoration: BoxDecoration(
          color: p.assistantBubble,
          borderRadius: const BorderRadius.only(
            topLeft: Radius.circular(6),
            topRight: Radius.circular(MobileTheme.bubbleRadius),
            bottomLeft: Radius.circular(MobileTheme.bubbleRadius),
            bottomRight: Radius.circular(MobileTheme.bubbleRadius),
          ),
        ),
        child: _TypingDots(color: p.assistantBubbleText),
      ),
    );
  }

  /// 接驳确认卡（agent.transfer_reminder，2026-10-18）：行程段临近到达时
  /// 服务端推送。卡面 = 提醒文案 + 出发地→目的地 + 到达时刻 + 车次/航班号，
  /// pending 给「帮我叫车/不用了」两个一键回复；点击经控制器走现有发消息
  /// 链路以用户身份发出固定文本，卡原地收起（隐藏按钮并翻转终态）。
  /// 卡片外壳（surface 底 + 14 圆角 + divider 描边）。
  Widget _buildTransferReminderCard(
      BuildContext context, ChatMessage m, MobilePalette p) {
    final Map<String, dynamic> card =
        m.transferReminder ?? const <String, dynamic>{};
    final Map<String, dynamic> segment = card["segment"] is Map<String, dynamic>
        ? card["segment"] as Map<String, dynamic>
        : const <String, dynamic>{};
    final String message = (card["message"]?.toString() ?? m.text).trim();
    final String from = segment["from"]?.toString() ?? "";
    final String to = segment["to"]?.toString() ?? "";
    final bool isFlight = segment["type"]?.toString() == "flight";
    final String no = segment["no"]?.toString() ?? "";
    final String state = card["state"]?.toString() ?? "pending";
    final bool settled = state != "pending";

    // 到达时刻 HH:mm（arrTime 为 ISO8601 含时区，解析失败则不展示该段）
    String arrivalHm = "";
    final Object? rawArr = segment["arrTime"];
    if (rawArr != null) {
      try {
        final DateTime arr = DateTime.parse(rawArr.toString());
        arrivalHm =
            "${arr.hour.toString().padLeft(2, "0")}:${arr.minute.toString().padLeft(2, "0")}";
      } catch (_) {
        arrivalHm = "";
      }
    }
    final Object? rawMinutes = card["minutesUntilArrival"];
    final int? minutes = rawMinutes is int ? rawMinutes : null;

    // 信息行：15:30 到达 · 车次 G123 · 约 30 分钟后到达
    final List<String> infoParts = <String>[
      if (arrivalHm.isNotEmpty) "$arrivalHm 到达",
      if (no.isNotEmpty) "${isFlight ? "航班" : "车次"} $no",
      if (minutes != null) "约 $minutes 分钟后到达",
    ];

    final String stateLabel = switch (state) {
      "accepted" => "已帮你叫车",
      "declined" => "已取消",
      _ => "需要你确认",
    };

    return Align(
      alignment: Alignment.centerLeft,
      child: Opacity(
        opacity: settled ? 0.6 : 1.0,
        child: Container(
          width: double.infinity,
          margin: const EdgeInsets.symmetric(vertical: 4),
          constraints: BoxConstraints(
            maxWidth:
                MobileTheme.messageMaxWidth(MediaQuery.sizeOf(context).width),
          ),
          decoration: BoxDecoration(
            color: p.surface,
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: p.divider),
          ),
          padding: const EdgeInsets.fromLTRB(14, 12, 14, 12),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Row(
                children: <Widget>[
                  Icon(
                    settled
                        ? Icons.check_circle_outline
                        : Icons.local_taxi_outlined,
                    size: 15,
                    color: state == "accepted" ? p.online : p.textSecondary,
                  ),
                  const SizedBox(width: 6),
                  Expanded(
                    child: Text(
                      "接驳提醒 · $stateLabel",
                      style: TextStyle(
                        color: p.textSecondary,
                        fontSize: 11,
                        fontWeight: FontWeight.w600,
                        letterSpacing: 0.3,
                      ),
                    ),
                  ),
                ],
              ),
              if (message.isNotEmpty) ...<Widget>[
                const SizedBox(height: 8),
                Text(
                  message,
                  style: TextStyle(
                    color: p.textPrimary,
                    fontSize: 15,
                    fontWeight: FontWeight.w600,
                    height: 1.3,
                  ),
                ),
              ],
              if (from.isNotEmpty || to.isNotEmpty) ...<Widget>[
                const SizedBox(height: 8),
                Row(
                  children: <Widget>[
                    Flexible(
                      child: Text(
                        from,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(color: p.textSecondary, fontSize: 13),
                      ),
                    ),
                    Padding(
                      padding: const EdgeInsets.symmetric(horizontal: 6),
                      child: Icon(Icons.arrow_forward_rounded,
                          size: 13, color: p.textMuted),
                    ),
                    Flexible(
                      child: Text(
                        to,
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          color: p.textPrimary,
                          fontSize: 13,
                          fontWeight: FontWeight.w600,
                        ),
                      ),
                    ),
                  ],
                ),
              ],
              if (infoParts.isNotEmpty) ...<Widget>[
                const SizedBox(height: 4),
                Text(
                  infoParts.join(" · "),
                  style: TextStyle(color: p.textSecondary, fontSize: 12),
                ),
              ],
              if (!settled) ...<Widget>[
                const SizedBox(height: 10),
                Row(
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    FilledButton(
                      style: FilledButton.styleFrom(
                        visualDensity: VisualDensity.compact,
                        backgroundColor: p.textPrimary,
                        foregroundColor: p.background,
                        padding: const EdgeInsets.symmetric(horizontal: 16),
                      ),
                      onPressed: () => _controller.respondTransferReminder(
                          m.messageId, true),
                      child: const Text("帮我叫车"),
                    ),
                    const SizedBox(width: 8),
                    // 出发相位（返程去车站）额外给「导航去车站」：不叫车也能
                    // 一键开导航（服务端拼高德 Web 导航 URI，系统浏览器打开）
                    if ((card["phase"]?.toString() ?? "") == "pre_departure")
                      Padding(
                        padding: const EdgeInsets.only(right: 8),
                        child: TextButton(
                          style: TextButton.styleFrom(
                            visualDensity: VisualDensity.compact,
                            foregroundColor: p.textPrimary,
                          ),
                          onPressed: () =>
                              _controller.openTransferNav(m.messageId),
                          child: const Text("导航去车站"),
                        ),
                      ),
                    TextButton(
                      style: TextButton.styleFrom(
                        visualDensity: VisualDensity.compact,
                        foregroundColor: p.textSecondary,
                      ),
                      onPressed: () => _controller.respondTransferReminder(
                          m.messageId, false),
                      child: const Text("不用了"),
                    ),
                  ],
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildEmpty(MobilePalette p) {
    // 空态只留问候语（2026-12-04）：背景图标彻底删除；
    // 文案 = agent 对用户的称呼 + 尾句，称呼取不到则退化不带称呼。
    final String appellation = _appellation.trim();
    // 称呼默认值（2026-12-04）：解析不到时先叫「你好」，不留光杆问候。
    final String greeting =
        "${appellation.isEmpty ? "你好" : appellation}，有什么能够帮你的？";
    return Center(
      child: Text(
        greeting,
        style: TextStyle(
          color: p.textPrimary,
          fontSize: 17,
          fontWeight: FontWeight.w600,
        ),
      ),
    );
  }

  /// 用户消息带照片时：照片与文字各自独立成一个气泡（IM 式隔离布局）。
  /// 照片泡在上、文字泡在下，互不混在同一气泡里；纯图消息只出照片泡，
  /// 不再渲染「（见图）」占位文字。
  /// 本会话用内存字节即时显示；历史加载（重启/换设备）走 userImageUrls。
  Widget _buildUserPhotoBubbles(BuildContext context, ChatMessage m,
      MobilePalette p, List<Uint8List> images) {
    final List<Widget> thumbs = <Widget>[];
    for (int i = 0; i < images.length; i++) {
      thumbs.add(GestureDetector(
        onTap: () => showImagePreviewFullScreenFromBytes(
          context,
          images: images,
          index: i,
          source: "发出的照片",
        ),
        child: ClipRRect(
          borderRadius: BorderRadius.circular(8),
          child: Image.memory(
            images[i],
            width: 76,
            height: 76,
            fit: BoxFit.cover,
            gaplessPlayback: true,
          ),
        ),
      ));
    }
    return _buildUserPhotoBubblesLayout(context, m, p, thumbs);
  }

  /// 本机图库回填（2026-11-22）：重启后从 sent_media/ 读用户发的原图，
  /// 完全不依赖服务端 URL。云端 7 天 GC 删原图后本机仍可回看。
  Widget _buildUserLocalPhotoBubbles(BuildContext context, ChatMessage m,
      MobilePalette p, List<String> paths) {
    final List<Widget> thumbs = <Widget>[];
    for (int i = 0; i < paths.length; i++) {
      final String path = paths[i];
      final File? hit = LocalMediaStore.instance.peek(path);
      thumbs.add(GestureDetector(
        onTap: () async {
          final BuildContext tapContext = context;
          final File? f = await LocalMediaStore.instance.fileFor(path);
          List<Uint8List>? bytes;
          if (f != null) {
            try {
              bytes = <Uint8List>[await f.readAsBytes()];
            } catch (_) {}
          }
          if (bytes == null || !mounted || !tapContext.mounted) return;
          showImagePreviewFullScreenFromBytes(
            tapContext,
            images: bytes,
            index: 0,
            source: "发出的照片",
          );
        },
        child: ClipRRect(
          borderRadius: BorderRadius.circular(8),
          child: hit != null
              ? Image.file(
                  hit,
                  width: 76,
                  height: 76,
                  fit: BoxFit.cover,
                  gaplessPlayback: true,
                )
              : FutureBuilder<File?>(
                  future: LocalMediaStore.instance.fileFor(path),
                  builder: (BuildContext ctx, AsyncSnapshot<File?> snap) {
                    if (snap.hasData && snap.data != null) {
                      return Image.file(
                        snap.data!,
                        width: 76,
                        height: 76,
                        fit: BoxFit.cover,
                        gaplessPlayback: true,
                      );
                    }
                    return Container(
                      width: 76,
                      height: 76,
                      color: p.userBubble.withValues(alpha: 0.4),
                    );
                  },
                ),
        ),
      ));
    }
    return _buildUserPhotoBubblesLayout(context, m, p, thumbs);
  }

  /// 历史回填：按服务端落盘的 userImageUrls 渲染真实缩略图（走磁盘缓存 +
  /// 凭证注入的 CachedMediaImage），替换旧的「配图 ×N」文案回退。
  Widget _buildUserUrlPhotoBubbles(
      BuildContext context, ChatMessage m, MobilePalette p, List<String> urls) {
    final List<Widget> thumbs = <Widget>[];
    for (int i = 0; i < urls.length; i++) {
      final String url = MediaUrl.resolveForHeaders(urls[i]);
      thumbs.add(GestureDetector(
        onTap: () => showImagePreviewFullScreenFromUrls(
          context,
          urls: urls,
          index: i,
          source: "发出的照片",
        ),
        child: ClipRRect(
          borderRadius: BorderRadius.circular(8),
          child: CachedMediaImage(
            url: url,
            width: 76,
            height: 76,
            fit: BoxFit.cover,
            gaplessPlayback: true,
            cacheWidth: 228,
          ),
        ),
      ));
    }
    return _buildUserPhotoBubblesLayout(context, m, p, thumbs);
  }

  /// 照片泡 + 文字泡的共享布局：[thumbs] 已构建好（内存字节或网络 URL）。
  Widget _buildUserPhotoBubblesLayout(BuildContext context, ChatMessage m,
      MobilePalette p, List<Widget> thumbs) {
    final String bodyText = m.text.trim();
    final bool isImagePlaceholder = bodyText.isEmpty ||
        bodyText == "（见图）" ||
        bodyText.contains("用户发送了摄像头/配图画面");
    final bool hasText = !isImagePlaceholder;

    Widget pendingBadge() => Padding(
          padding: const EdgeInsets.only(top: 3),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Icon(Icons.schedule, size: 12, color: p.textMuted),
              const SizedBox(width: 3),
              Text("离线待发送", style: TextStyle(color: p.textMuted, fontSize: 11)),
            ],
          ),
        );

    Widget shell(Widget child, {required bool isTail}) => Align(
          alignment: Alignment.centerRight,
          child: Container(
            constraints: BoxConstraints(
              maxWidth: MobileTheme.chatBubbleMaxWidth(
                  MediaQuery.sizeOf(context).width),
            ),
            margin: const EdgeInsets.symmetric(vertical: 5),
            padding: const EdgeInsets.symmetric(horizontal: 15, vertical: 11),
            decoration: BoxDecoration(
              color: p.userBubble,
              borderRadius: BorderRadius.only(
                topLeft: Radius.circular(MobileTheme.bubbleRadius),
                topRight:
                    Radius.circular(isTail ? 6 : MobileTheme.bubbleRadius),
                bottomLeft: Radius.circular(MobileTheme.bubbleRadius),
                bottomRight: Radius.circular(MobileTheme.bubbleRadius),
              ),
            ),
            child: child,
          ),
        );

    // 照片不套泡壳（2026-11-19 用户定）：裸图右对齐，与 IM 惯例一致；
    // 只有文字仍走气泡。
    final Widget photoBlock = Padding(
      padding: const EdgeInsets.symmetric(vertical: 5),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.end,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Wrap(
            spacing: 6,
            runSpacing: 6,
            alignment: WrapAlignment.end,
            children: thumbs,
          ),
          if (!hasText && m.pendingDelivery) pendingBadge(),
        ],
      ),
    );

    // 纯图：只出裸照片。
    if (!hasText) return photoBlock;

    // 图文同发：裸照片 + 文字泡，两个独立块。
    return Column(
      crossAxisAlignment: CrossAxisAlignment.end,
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        photoBlock,
        shell(
          Column(
            crossAxisAlignment: CrossAxisAlignment.end,
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Text(
                m.text,
                style: const TextStyle(
                  fontSize: AppTypography.bodyLarge,
                  height: AppTypography.bodyLineHeight,
                ).copyWith(color: p.userBubbleText),
              ),
              if (m.pendingDelivery) pendingBadge(),
            ],
          ),
          isTail: true,
        ),
      ],
    );
  }

  Widget _buildBubble(
      BuildContext context, ChatMessage m, bool isUser, MobilePalette p,
      {List<String> excludeCardTypes = const <String>[]}) {
    // 用户随消息发出的照片：与文字隔离，各自独立成泡。
    // 本会话优先用内存字节；重启/换设备后字节不在，走服务端落盘的 URL。
    if (isUser) {
      final List<Uint8List>? sentImages = _sentImageBytes[m.messageId];
      if (sentImages != null && sentImages.isNotEmpty) {
        return _buildUserPhotoBubbles(context, m, p, sentImages);
      }
      // 隐私方案（2026-11-22）：重启后优先读本机持久图库，不依赖服务端 URL
      // （服务端 7 天 GC 删原图 + WAL 关闭后历史不再回填 URL）。
      if (m.localMediaPaths.isNotEmpty) {
        return _buildUserLocalPhotoBubbles(context, m, p, m.localMediaPaths);
      }
      if (m.userImageUrls.isNotEmpty) {
        return _buildUserUrlPhotoBubbles(context, m, p, m.userImageUrls);
      }
    }
    final Color bubble = isUser ? p.userBubble : p.assistantBubble;
    final Color text = isUser ? p.userBubbleText : p.assistantBubbleText;
    // 宽度口径：普通闲聊维持设计稿泡宽；含卡片/表格/摘要的结构化回复
    // 放宽到「屏宽 − 左右各 16px」，与气泡外的独立卡同宽。
    // 判定唯一源在渲染层（assistantBodyNeedsWideWidth）：它按「真正会被画出来
    // 的那份正文」判结构，页面侧自读 m.text 会在「信封 text 块带全文、
    // finalText 只剩一句/为空」的轮次上判反（2026-11-21 根修）。
    // 外移卡（excludeCardTypes）不在泡里，不能撑宽气泡（2026-11-24 根修）。
    final bool isOnboardingIntro =
        !isUser && isMobileOnboardingIntroMessage(m.messageId);
    final bool wideAssistant = isOnboardingIntro ||
        (!isUser &&
            assistantBodyNeedsWideWidth(m, excludeCardTypes: excludeCardTypes));
    final double screenWidth = MediaQuery.sizeOf(context).width;
    // 「为什么是现在」（§3.10，2026-11-23）：只有带 why 的主动消息泡响应长按，
    // 普通助手回复 / 用户泡维持原手势（文本选择归外层 SelectionArea 管）。
    final String? why = isUser ? null : proactiveWhyLine(m);
    final Widget bubbleShell = Align(
      alignment: isUser ? Alignment.centerRight : Alignment.centerLeft,
      child: Container(
        width: wideAssistant ? double.infinity : null,
        constraints: BoxConstraints(
          maxWidth: wideAssistant
              ? MobileTheme.messageMaxWidth(screenWidth)
              : MobileTheme.chatBubbleMaxWidth(screenWidth),
        ),
        margin: const EdgeInsets.symmetric(vertical: 5),
        padding: const EdgeInsets.symmetric(horizontal: 15, vertical: 11),
        decoration: BoxDecoration(
          color: bubble,
          borderRadius: BorderRadius.only(
            topLeft: Radius.circular(isUser ? MobileTheme.bubbleRadius : 6),
            topRight: Radius.circular(isUser ? 6 : MobileTheme.bubbleRadius),
            bottomLeft: Radius.circular(MobileTheme.bubbleRadius),
            bottomRight: Radius.circular(MobileTheme.bubbleRadius),
          ),
        ),
        child: isUser
            ? Column(
                crossAxisAlignment: CrossAxisAlignment.end,
                mainAxisSize: MainAxisSize.min,
                children: [
                  // 随消息发出的照片缩略图（发送时记下的内存字节）
                  Builder(builder: (BuildContext ctx) {
                    final List<Uint8List>? images =
                        _sentImageBytes[m.messageId];
                    if (images == null || images.isEmpty) {
                      return const SizedBox.shrink();
                    }
                    return Padding(
                      padding: const EdgeInsets.only(bottom: 4),
                      child: Wrap(
                        spacing: 6,
                        runSpacing: 6,
                        alignment: WrapAlignment.end,
                        children: <Widget>[
                          // 点击缩略图 → 全屏大图查看（缩放/多图滑动/页码）。
                          // 用户图只有内存字节，走字节版查看页（无 URL）。
                          for (int i = 0; i < images.length; i++)
                            GestureDetector(
                              onTap: () => showImagePreviewFullScreenFromBytes(
                                ctx,
                                images: images,
                                index: i,
                                source: "发出的照片",
                              ),
                              child: ClipRRect(
                                borderRadius: BorderRadius.circular(8),
                                child: Image.memory(
                                  images[i],
                                  width: 76,
                                  height: 76,
                                  fit: BoxFit.cover,
                                  gaplessPlayback: true,
                                ),
                              ),
                            ),
                        ],
                      ),
                    );
                  }),
                  Text(
                    m.text,
                    style: const TextStyle(
                      fontSize: AppTypography.bodyLarge,
                      height: AppTypography.bodyLineHeight,
                    ).copyWith(color: text),
                  ),
                  // 离线待发送角标：断网时发出的消息入队等联网补发
                  if (m.pendingDelivery)
                    Padding(
                      padding: const EdgeInsets.only(top: 3),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Icon(Icons.schedule, size: 12, color: p.textMuted),
                          const SizedBox(width: 3),
                          Text(
                            "离线待发送",
                            style: TextStyle(
                              color: p.textMuted,
                              fontSize: 11,
                            ),
                          ),
                        ],
                      ),
                    ),
                ],
              )
            // 助手消息：复用桌面端同一共享渲染器，保证卡片 / 图文交错 /
            // [RENDER_AS] 标记等结构化内容与桌面端渲染效果完全一致；
            // 正文整泡落屏，不做打字机逐字 reveal（2026-11-10 下线）。
            : Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  if (isOnboardingIntro)
                    MobileOnboardingIntroBody(text: m.text, palette: p)
                  else
                    _AssistantBody(
                      message: m,
                      cs: Theme.of(context).colorScheme,
                      // 卡片动作：带 messageId 交给控制器——有 cardAction 的按钮走
                      // card.action（只换这张卡，不产生消息），其余仍走
                      // chat.user_action（与桌面端 _handleCardAction 同协议）。
                      onUserAction: (AgentResultAction action,
                              {required AgentResultData cardData}) =>
                          _controller.sendCardAction(
                        action,
                        cardData: cardData,
                        messageId: m.messageId,
                      ),
                      excludeCardTypes: excludeCardTypes,
                    ),
                  // 主动消息的动作按钮直接内联在气泡里（2026-12-03）：不再用
                  // 底部半屏页承载，和正常对话一样留在对话流里点。
                  if ((m.notifyActions ?? const <NotifyAction>[]).isNotEmpty)
                    _buildBubbleActions(context, m, p),
                ],
              ),
      ),
    );
    if (why == null) return bubbleShell;
    return GestureDetector(
      behavior: HitTestBehavior.deferToChild,
      onLongPress: () => unawaited(showProactiveWhySheet(
        context,
        why: why,
        onOpenFrequencySettings: _openProactiveFrequencySettings,
      )),
      child: bubbleShell,
    );
  }

  /// 主动消息的内联动作按钮（2026-12-03 用户定调）。
  ///
  /// 与通知栏按钮同一 actionId + 同一枚 token；点完由控制器撤掉按钮并落一条
  /// 回执气泡，和正常对话的操作反馈一致，不再弹出底部半屏页。
  Widget _buildBubbleActions(
      BuildContext context, ChatMessage m, MobilePalette p) {
    final List<NotifyAction> actions =
        (m.notifyActions ?? const <NotifyAction>[]).take(2).toList();
    return Padding(
      padding: const EdgeInsets.only(top: 8),
      child: Wrap(
        spacing: 8,
        runSpacing: 6,
        children: <Widget>[
          for (final NotifyAction action in actions)
            OutlinedButton(
              onPressed: () => unawaited(_handleBubbleAction(action)),
              style: OutlinedButton.styleFrom(
                foregroundColor: p.assistantBubbleText,
                side: BorderSide(
                  color: p.assistantBubbleText.withValues(alpha: 0.28),
                ),
                padding:
                    const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
                minimumSize: Size.zero,
                tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                visualDensity: VisualDensity.compact,
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(18),
                ),
              ),
              child: Text(
                action.label,
                style: const TextStyle(fontSize: 13),
              ),
            ),
        ],
      ),
    );
  }

  /// 点气泡上的动作按钮：需要补一句的动作先弹输入框，再交给控制器执行。
  Future<void> _handleBubbleAction(NotifyAction action) async {
    String input = "";
    if (action.needsInput) {
      final String? typed = await showDialog<String>(
        context: context,
        builder: (BuildContext ctx) {
          final TextEditingController controller = TextEditingController();
          return AlertDialog(
            title: Text(action.inputLabel ?? action.label),
            content: TextField(
              controller: controller,
              autofocus: true,
              maxLines: 3,
              decoration: const InputDecoration(hintText: "写一句再按确认"),
            ),
            actions: <Widget>[
              TextButton(
                onPressed: () => Navigator.of(ctx).pop(),
                child: const Text("取消"),
              ),
              FilledButton(
                onPressed: () => Navigator.of(ctx).pop(controller.text),
                child: const Text("确认"),
              ),
            ],
          );
        },
      );
      if (!mounted || typed == null || typed.trim().isEmpty) return;
      input = typed.trim();
    }
    await _controller.runNotifyAction(action, input: input);
  }

  /// 「以后少一点」的落点：既有设置页的「主动性」分区（三档频率唯一真源，
  /// 不在面板里再造一套开关）。路由走法与桌面壳 `_openSettings` 同款。
  void _openProactiveFrequencySettings() {
    Navigator.of(context).push(
      MaterialPageRoute<void>(builder: (_) => const SettingsPage()),
    );
  }

  /// Agent 状态条（思考链浮标）：**独立组件**，长在消息区与输入栏之间，
  /// 不嵌进输入栏容器、不与输入框连体。
  ///
  /// 文案裁决在控制器（`activityLabel`），这里只管「什么时候出现 / 淡入淡出」：
  /// 空闲时高度收回到 0（不留空白），干活时撑开一条状态带、淡入；文案变化原地
  /// 更新，不重建整块（避免闪）。2026-12-05 用户明确：只保留文案，去掉白色表情球。
  Widget _buildAgentStatusBadge() {
    return ListenableBuilder(
      listenable: _controller,
      builder: (BuildContext context, Widget? _) {
        final String? label = _controller.activityLabel;
        final bool live = label != null;
        return AnimatedSize(
          duration: const Duration(milliseconds: 200),
          curve: Curves.easeOut,
          // 底对齐 + 不裁剪：收起/展开时状态条底部始终贴住输入框上边、整块向上
          // 长出来或沉回去，中途不会被剪掉半截。
          alignment: Alignment.bottomLeft,
          clipBehavior: Clip.none,
          // 底部间距也随状态归零：空闲时这条带子的高度必须是 0，
          // 否则输入框上会常驻一道空隙。
          child: Padding(
            padding: EdgeInsets.only(
              left: _kAgentStatusInset,
              bottom: live ? 10 : 0,
            ),
            // 靠左钉住：Column 交叉轴默认居中，不套 Align 会把文案推到屏幕中间。
            child: Align(
              alignment: Alignment.centerLeft,
              child: AnimatedSwitcher(
                duration: const Duration(milliseconds: 200),
                switchInCurve: Curves.easeOut,
                switchOutCurve: Curves.easeIn,
                transitionBuilder:
                    (Widget child, Animation<double> animation) =>
                        FadeTransition(opacity: animation, child: child),
                child: live
                    ? MobileAgentStatusBadge(
                        key: const ValueKey<String>("agent-status-live"),
                        label: label,
                        percent: _controller.agentStatusPercent,
                      )
                    : const SizedBox.shrink(
                        key: ValueKey<String>("agent-status-idle")),
              ),
            ),
          ),
        );
      },
    );
  }

  /// 输入卡（2026-12-16 用户定稿，对齐参考图 01/02）：
  /// 通栏 52px 玻璃胶囊，左右各 10px 边距，停在玻璃底栏上方。
  ///
  /// 布局：`[拍照] [输入框 或 按住说话] [语音/键盘] [+]`——
  /// 最左是相机直拍，语音/键盘模式切换钮在「+」左边；
  /// 中间在语音模式下换成「按住 说话」条，说完直接发进对话。
  Widget _buildInputBar(BuildContext context, MobilePalette p) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    return Container(
      color: Colors.transparent,
      padding: EdgeInsets.fromLTRB(
        10,
        8,
        10,
        // 面板展开时输入框下方只剩面板，只需要小间距；平时胶囊停在
        // 玻璃 tab 栏上方（home Scaffold extendBody 已把底栏高度并入
        // body 的 padding.bottom）。
        _attachOpen ? 8 : MediaQuery.of(context).padding.bottom + 13,
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          // 动作失败要当场可见（2026-11-06）：卡内按钮的报错（例如「这个平台
          // 需要登录才能下单」）原来只写进 controller，手机端从没渲染过，
          // 用户看到的就是「点了没反应」。这里补一条贴输入框的提示。
          if ((_controller.errorMessage ?? "").isNotEmpty)
            Container(
              width: double.infinity,
              margin: const EdgeInsets.fromLTRB(6, 0, 6, 8),
              padding: const EdgeInsets.fromLTRB(11, 8, 11, 8),
              decoration: BoxDecoration(
                color: p.innerFieldBackground,
                borderRadius: BorderRadius.circular(9),
              ),
              child: Text(
                _controller.errorMessage!,
                maxLines: 3,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  fontSize: 12,
                  height: 1.45,
                  color: p.textSecondary,
                ),
              ),
            ),
          if (_pendingFrames.isNotEmpty)
            Padding(
              padding: const EdgeInsets.fromLTRB(4, 0, 4, 0),
              child: _buildPendingStrip(p),
            ),
          // 用户定稿：不展示识别文字气泡，反馈只走按住条上的动态状态文字。
          Container(
            constraints: const BoxConstraints(minHeight: 52),
            padding: const EdgeInsets.only(left: 6, right: 6),
            decoration: BoxDecoration(
              // 输入胶囊：与主题背景同一灰色系（比页面略亮的中性灰），
              // 不再是贴黑的容器。
              color: dark ? const Color(0xFF232323) : p.surface,
              borderRadius: BorderRadius.circular(26),
              border: Border.all(
                color: dark
                    ? Colors.white.withValues(alpha: 0.07)
                    : p.divider.withValues(alpha: 0.7),
                width: 0.9,
              ),
              boxShadow: dark
                  ? <BoxShadow>[
                      BoxShadow(
                        color: Colors.black.withValues(alpha: 0.24),
                        offset: const Offset(0, 8),
                        blurRadius: 20,
                      ),
                    ]
                  : null,
            ),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.center,
              children: <Widget>[
                _buildCameraButton(p),
                Expanded(
                  child: _voiceMode
                      ? _buildHoldToTalkBar(p, dark: dark)
                      : TextField(
                          controller: _input,
                          focusNode: _composerFocus,
                          textInputAction: TextInputAction.send,
                          minLines: 1,
                          maxLines: 4,
                          onTap: _closeAttachPanel,
                          onSubmitted: (_) => _send(),
                          style: TextStyle(
                            color: p.textPrimary,
                            fontSize: 14,
                            height: AppTypography.uiLineHeight,
                          ),
                          decoration: InputDecoration(
                            border: InputBorder.none,
                            isCollapsed: true,
                            hintText: mobileComposerHint(
                              planFlowActive: _controller.isPlanFlowActive,
                            ),
                            hintStyle: TextStyle(
                              color: Theme.of(context).brightness ==
                                      Brightness.dark
                                  ? const Color(0xFF8C8C8C)
                                  : p.textMuted,
                              fontSize: 13.5,
                            ),
                            // 文案两侧留呼吸距离：左与拍照钮、右与模式钮。
                            contentPadding:
                                const EdgeInsets.fromLTRB(10, 13, 4, 13),
                          ),
                        ),
                ),
                _buildVoiceModeButton(p, dark: dark),
                _buildComposerRightSlot(p),
              ],
            ),
          ),
        ],
      ),
    );
  }

  /// 输入卡「+」左边的模式切换钮（2026-12-16 用户定稿，图标与参考图一致）：
  /// 打字态是「圆圈 + 圆点 + 两道声波」的语音符号；说话态是圆圈键盘。
  /// 三个图标（相机/键盘/加号）视觉尺寸统一为 [kComposerIconSize]。
  Widget _buildVoiceModeButton(MobilePalette p, {required bool dark}) {
    final Color color =
        dark ? const Color(0xFFE8E8E8) : const Color(0xFF111111);
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: _toggleVoiceMode,
      child: SizedBox(
        // 横向热区收窄一点，让模式钮与右侧「+」/发送键的视觉间距更紧凑。
        width: 38,
        height: kComposerTapSize,
        child: Center(
          child: _voiceMode
              ? _ComposerKeyboardIcon(color: color, size: kComposerIconSize)
              : _ComposerVoiceIcon(color: color, size: kComposerIconSize),
        ),
      ),
    );
  }

  /// 「按住 说话」条：按下即开麦，松手出结果直接发；按住后上滑过阈值取消。
  /// 用 [Listener] 而不是 GestureDetector：长按手势要等竞技场裁决，
  /// 会和消息区/滚动的指针手势抢，按下去会慢半拍。
  Widget _buildHoldToTalkBar(MobilePalette p, {required bool dark}) {
    final bool live = _voiceListening;
    final bool cancel = _voiceCancelArmed;
    final Color textColor = live
        ? (cancel
            ? const Color(0xFFFF6B6B)
            : (dark ? Colors.white : p.textPrimary))
        : (dark ? const Color(0xFFCFCFCF) : p.textSecondary);
    // 按下时用 EagerGestureRecognizer 抢占手势竞技场：否则手指轻微左右
    // 晃动会被外层整屏横向拖动（mobile_home 的抽屉手势）抢走，页面跟着
    // 左右平移、稍大一点就划出侧边栏（2026-12-16 用户反馈）。Listener 只收
    // 原始指针事件，不进竞技场，挡不住外层横向识别器。
    return RawGestureDetector(
      behavior: HitTestBehavior.opaque,
      gestures: <Type, GestureRecognizerFactory>{
        EagerGestureRecognizer:
            GestureRecognizerFactoryWithHandlers<EagerGestureRecognizer>(
          EagerGestureRecognizer.new,
          (EagerGestureRecognizer instance) {},
        ),
      },
      child: Listener(
        behavior: HitTestBehavior.opaque,
        onPointerDown: (event) {
          _voiceLastPointerGlobal = event.position;
          _voiceDownGlobal = event.position;
          _updateVoiceDrag(0);
          unawaited(_beginVoiceHold());
        },
        onPointerMove: (event) {
          _voiceLastPointerGlobal = event.position;
          _updateVoiceDrag(event.delta.dy);
        },
        onPointerUp: (_) => unawaited(_endVoiceHold()),
        onPointerCancel: (_) => unawaited(_endVoiceHold()),
        child: AnimatedContainer(
          duration: const Duration(milliseconds: 120),
          height: 40,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            color: live
                ? (dark
                    ? Colors.white.withValues(alpha: 0.10)
                    : p.innerFieldBackground)
                : Colors.transparent,
            borderRadius: BorderRadius.circular(20),
          ),
          // 主流语音输入交互：按住显示「松开 发送」、松手收尾显示「正在识别…」、
          // 上滑进入取消态显示「松开 取消」；静止时「按住 说话」。取消保留红色反馈。
          child: Text(
            live
                ? (cancel ? "松开 取消" : (_voiceFinalizing ? "正在识别…" : "松开 发送"))
                : "按住 说话",
            style: TextStyle(
              fontSize: 17,
              fontWeight: FontWeight.w700,
              letterSpacing: 2,
              color: textColor,
            ),
          ),
        ),
      ),
    );
  }

  /// 输入卡最左的相机直拍按钮（2026-12-16 用户定稿，回到最左）：
  /// 点击直接拉起系统相机，进待发送预览条。
  Widget _buildCameraButton(MobilePalette p) {
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: _takePhotoDirect,
      child: SizedBox(
        width: kComposerTapSize,
        height: kComposerTapSize,
        child: Center(
          child: _ComposerCameraIcon(
            // 参考图里相机是无底色线框图标，与键盘/加号同尺寸、同笔画粗细。
            color: Theme.of(context).brightness == Brightness.dark
                ? const Color(0xFFE8E8E8)
                : const Color(0xFF111111),
            size: kComposerIconSize,
          ),
        ),
      ),
    );
  }

  /// 最右槽位常态「+」按钮：展开/收起输入框下方的附件面板（拍照/相册/
  /// 本地文件/打电话 + 相册网格）。左侧相机直拍 2026-12-10 起独立。
  Widget _buildAttachButton(MobilePalette p, {Key? key, required bool dark}) {
    return GestureDetector(
      key: key,
      behavior: HitTestBehavior.opaque,
      onTap: _toggleAttachPanel,
      child: SizedBox(
        width: kComposerTapSize,
        height: kComposerTapSize,
        child: Center(
          child: _ComposerPlusIcon(
            // 参考图是「粗圆圈 + 加号」，与键盘圆同直径、同笔画。
            color: dark ? const Color(0xFFE8E8E8) : const Color(0xFF111111),
            size: kComposerIconSize,
          ),
        ),
      ),
    );
  }

  /// 待发送照片条：输入框上方横滑缩略图，右上角 × 移除。
  ///
  /// 缩略图直接用帧里已有的字节且按 [VisionWireFrame.sourceId] 固定 key：
  /// 这里再复制一份字节会让 `MemoryImage` 每次 rebuild 都变成新对象，
  /// 命中不了 ImageCache，删一张图要连其余几张一起重新解码，体感卡住。
  Widget _buildPendingStrip(MobilePalette p) {
    return SizedBox(
      height: 68,
      child: ListView.separated(
        scrollDirection: Axis.horizontal,
        padding: const EdgeInsets.only(bottom: 8),
        itemCount: _pendingFrames.length,
        separatorBuilder: (_, __) => const SizedBox(width: 8),
        itemBuilder: (BuildContext context, int index) {
          final VisionWireFrame frame = _pendingFrames[index];
          final Uint8List imageBytes = frame.bytes is Uint8List
              ? frame.bytes as Uint8List
              : Uint8List.fromList(frame.bytes);
          return Stack(
            key: ValueKey<String>("pending-${frame.sourceId}"),
            clipBehavior: Clip.none,
            children: [
              ClipRRect(
                borderRadius: BorderRadius.circular(10),
                child: Image.memory(
                  imageBytes,
                  width: 60,
                  height: 60,
                  cacheWidth: 180,
                  fit: BoxFit.cover,
                  gaplessPlayback: true,
                ),
              ),
              Positioned(
                top: -6,
                right: -6,
                child: GestureDetector(
                  onTap: () => _removePendingFrame(index),
                  child: Container(
                    width: 20,
                    height: 20,
                    decoration: BoxDecoration(
                      color: p.textPrimary,
                      shape: BoxShape.circle,
                      border: Border.all(color: p.surface, width: 2),
                    ),
                    child: Icon(Icons.close, size: 12, color: p.background),
                  ),
                ),
              ),
            ],
          );
        },
      ),
    );
  }

  /// 输入卡最右槽位（2026-12-10 微信式替换）：平时是「+」按钮；输入框有
  /// 文字或有待发图帧（[_canSend]）时，发送键在同一位置淡入顶替，「+」让位。
  /// 清空输入后「+」淡回，附件入口不会在有内容时被遮挡。
  Widget _buildComposerRightSlot(MobilePalette p) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    return AnimatedSwitcher(
      duration: const Duration(milliseconds: 160),
      transitionBuilder: (Widget child, Animation<double> a) => FadeTransition(
        opacity: a,
        child: ScaleTransition(
          scale: Tween<double>(begin: 0.85, end: 1).animate(a),
          child: child,
        ),
      ),
      child: _canSend
          ? _buildSendButton(
              p,
              key: const ValueKey("composer-right-send"),
              dark: dark,
            )
          : _buildAttachButton(
              p,
              key: const ValueKey("composer-right-plus"),
              dark: dark,
            ),
    );
  }

  /// 发送键：只在 [_canSend] 时于最右槽位显现（不再常驻），点击恒可发送。
  Widget _buildSendButton(MobilePalette p, {Key? key, required bool dark}) {
    // 深浅色沿用参考图 02 的恒定底色：深色白底黑箭头 / 浅色主题色白箭头。
    final Color bg = dark ? Colors.white : p.accent;
    final Color fg = dark ? Colors.black : p.onAccent;
    return GestureDetector(
      key: key,
      onTap: _send,
      child: Container(
        width: 40,
        height: 40,
        decoration: BoxDecoration(shape: BoxShape.circle, color: bg),
        child: Icon(
          Icons.arrow_upward_rounded,
          color: fg,
          size: 19,
        ),
      ),
    );
  }
}

/// 提取助手消息携带的全部结果卡（气泡外全量外移渲染用）。
///
/// 三条通道合并去重，顺序即渲染顺序：
/// 1. `envelopeBlocks` —— 分泡活轮的唯一活水：卡片标记只写 finalText，
///    各气泡的 text 只有自己那段正文，卡全挂在末泡信封块上；
/// 2. `replyBlocks` —— 旧帧链兜底（text 通道被剥卡的历史消息仍能取到）；
/// 3. 正文标记解析 —— 塌缩轮/历史消息的卡写在 finalText 里。
///
/// 此前只有 travel_itinerary / reminder_confirm 走外移（各自一个专属
/// 取卡函数），其余卡挤在 73.8% 宽的气泡壳里。现在全量外移：任何结果卡
/// 都在全宽区渲染，`search_result`（已退役卡型）继续吞掉不渲染。
List<AgentResultData> _standaloneCardsOf(ChatMessage m) {
  if (m.role == "user") return const <AgentResultData>[];
  final List<AgentResultData> out = <AgentResultData>[];
  final Set<String> seen = <String>{};
  void add(AgentResultData? d) {
    if (d == null) return;
    if (d.cardType == "search_result") return;
    final String key = "${d.cardType}|${d.cardId}|${d.title}";
    if (!seen.add(key)) return;
    out.add(d);
  }

  for (final List<Map<String, dynamic>>? blocks
      in <List<Map<String, dynamic>>?>[m.envelopeBlocks, m.replyBlocks]) {
    if (blocks == null) continue;
    for (final Map<String, dynamic> b in blocks) {
      if ((b["type"]?.toString() ?? "") != "card") continue;
      final Object? cardJson = b["card"];
      if (cardJson is! Map) continue;
      add(AgentResultData.fromJson(Map<String, dynamic>.from(cardJson)));
    }
  }
  // 流式推来的结构化卡（工具一返回就弹，chat.media_ready 的 type:"card" 项）：
  // 实时按气泡外独立卡渲染，done 定稿后由信封块接管（本字段同时被清空）。
  for (final Map<String, dynamic> c
      in m.pendingStructuredCards ?? const <Map<String, dynamic>>[]) {
    add(AgentResultData.fromJson(c));
  }
  // 正文标记解析（多卡全量，2026-11-12 丢卡根修）：塌缩轮/历史回填消息的
  // 卡写在 finalText 里，parseBlocks 按原位全部展开。此前用 parse() 单卡
  // 通道——一条消息含多个卡块时只保一张（优先 travel_itinerary，其余静默
  // 剥离），重装/换设备/重连回填的旅游轮「只见行程卡」即此根因（桌面端
  // 同数据走 parseBlocks 全保留）。与 envelope/replyBlocks 通道的重叠
  // 由上方 seen 键去重吸收。
  for (final block in AgentResultParser.parseBlocksCached(m.text)) {
    if (block.isCard) add(block.data);
  }
  return out;
}

/// 气泡里还有没有可见正文：卡外置后，若消息只剩卡（正文全被剥掉的历史形态），
/// 不再渲染空气泡壳。判定 = 正文剥卡标记后非空，或信封/回复块序列里有
/// 非 text 空的 text 块。
bool _assistantBubbleHasVisibleText(ChatMessage m) {
  final String stripped = AgentResultParser.stripCardBlocksCached(m.text);
  if (stripped.trim().isNotEmpty) return true;
  for (final List<Map<String, dynamic>>? blocks
      in <List<Map<String, dynamic>>?>[
    m.envelopeBlocks,
    m.replyBlocks,
  ]) {
    if (blocks == null) continue;
    for (final Map<String, dynamic> b in blocks) {
      if ((b["type"]?.toString() ?? "text") != "text") continue;
      if ((b["text"]?.toString() ?? "").trim().isNotEmpty) return true;
    }
  }
  return false;
}

/// 三点「正在输入」：依次呼吸，只在开场白两泡之间短暂出现。
class _TypingDots extends StatefulWidget {
  const _TypingDots({required this.color});

  final Color color;

  @override
  State<_TypingDots> createState() => _TypingDotsState();
}

class _TypingDotsState extends State<_TypingDots>
    with SingleTickerProviderStateMixin {
  late final AnimationController _c = AnimationController(
    vsync: this,
    duration: const Duration(milliseconds: 1080),
  )..repeat();

  @override
  void dispose() {
    _c.dispose();
    super.dispose();
  }

  /// 三角波（不引 dart:math）：相位错开 1/3 圈，透明度 0.3~0.9 呼吸。
  double _opacityOf(int i) {
    final double phase = (_c.value + i / 3) % 1.0;
    final double wave = phase < 0.5 ? phase * 2 : (1.0 - phase) * 2;
    return 0.3 + 0.6 * wave;
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: _c,
      builder: (BuildContext context, _) {
        return Row(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            for (int i = 0; i < 3; i++)
              Padding(
                padding: EdgeInsets.only(right: i == 2 ? 0 : 5),
                child: Opacity(
                  opacity: _opacityOf(i),
                  child: Container(
                    width: 6,
                    height: 6,
                    decoration: BoxDecoration(
                      color: widget.color,
                      shape: BoxShape.circle,
                    ),
                  ),
                ),
              ),
          ],
        );
      },
    );
  }
}

/// 助手消息正文(手机端):与桌面端共用 [buildMessageBody] 渲染器，保证
/// 卡片 / 图文交错 / [RENDER_AS] 标记等结构化内容渲染一致。
/// 2026-11-10：打字机逐字 reveal 在手机端下线——分泡轮正文整泡落屏
/// （由控制器按固定间隔逐泡揭示，观感是真人一条条发消息），
/// 不再逐字放大、不再渲染打字光标。
class _AssistantBody extends StatelessWidget {
  const _AssistantBody({
    required this.message,
    required this.cs,
    this.onUserAction,
    this.excludeCardTypes = const <String>[],
  });

  final ChatMessage message;
  final ColorScheme cs;

  /// 由消息行注入的外移卡型列表：这些卡在气泡外的全宽区渲染（见
  /// [_ChatMessagesState 的外移机制]），body 内跳过避免双份。
  final List<String> excludeCardTypes;

  /// 卡片动作回调（与桌面端 chat_page 同链路）：选择型卡按钮 / chips
  /// 效果卡点击经它回传控制器，走 `chat.user_action` 协议。
  final void Function(AgentResultAction action,
      {required AgentResultData cardData})? onUserAction;

  @override
  Widget build(BuildContext context) {
    final ChatMessage m = message;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        buildMessageBody(
          context,
          cs,
          m,
          isUser: false,
          // 卡片动作（选择型卡/chips）：与桌面端同协议回传 chat.user_action。
          onUserAction: onUserAction,
          // 行程卡等外移卡由消息行在气泡外全宽渲染，body 内不再重复。
          excludeTravelCard: true,
          // 外移卡型动态注入：reminder_confirm + 本轮所有外移卡（全量外移机制）。
          excludeCardTypes: excludeCardTypes,
        ),
        // 边说边出图：流式阶段 `chat.media_ready` 推送的临时照片，
        // 插在正文下方实时展示；`chat.assistant_done` 后
        // 由 renderBlocks 的最终顺序接管（与桌面端一致）。
        if (m.pendingMediaCards != null && m.pendingMediaCards!.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(top: 8),
            child: buildPendingMediaCards(m.pendingMediaCards!, cs),
          ),
      ],
    );
  }
}

/// 输入胶囊三个图标的统一笔画宽度（26px 绘制盒下与参考图一致）。
const double _kComposerStroke = 2.2;

/// 参考图 01 左侧「语音」图标：圆形边框 + 圆点 + 两道右开口声波弧。
class _ComposerVoiceIcon extends StatelessWidget {
  const _ComposerVoiceIcon({required this.color, required this.size});

  final Color color;
  final double size;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: size,
      height: size,
      child: CustomPaint(painter: _ComposerVoicePainter(color)),
    );
  }
}

class _ComposerVoicePainter extends CustomPainter {
  const _ComposerVoicePainter(this.color);

  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final Offset center = size.center(Offset.zero);
    final double radius = size.width / 2 - _kComposerStroke / 2;
    final Paint stroke = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = _kComposerStroke
      ..strokeCap = StrokeCap.round
      ..color = color;
    canvas.drawCircle(center, radius, stroke);

    // 声波整体落在圆心偏左，给两道右开口弧留出空间。
    final Offset dotCenter = Offset(center.dx - radius * 0.34, center.dy);
    canvas.drawCircle(dotCenter, radius * 0.15, Paint()..color = color);
    for (final double scale in <double>[0.40, 0.72]) {
      canvas.drawArc(
        Rect.fromCircle(center: dotCenter, radius: radius * scale),
        -0.78,
        1.56,
        false,
        stroke,
      );
    }
  }

  @override
  bool shouldRepaint(covariant _ComposerVoicePainter oldDelegate) =>
      oldDelegate.color != color;
}

/// 参考图 02 右侧「键盘」图标：圆圈里 3×2 小方键 + 底部空格条。
class _ComposerKeyboardIcon extends StatelessWidget {
  const _ComposerKeyboardIcon({required this.color, required this.size});

  final Color color;
  final double size;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: size,
      height: size,
      child: CustomPaint(painter: _ComposerKeyboardPainter(color)),
    );
  }
}

class _ComposerKeyboardPainter extends CustomPainter {
  const _ComposerKeyboardPainter(this.color);

  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final Offset center = size.center(Offset.zero);
    final double radius = size.width / 2 - _kComposerStroke / 2;
    final Paint stroke = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = _kComposerStroke
      ..color = color;
    final Paint fill = Paint()..color = color;
    canvas.drawCircle(center, radius, stroke);

    final double key = size.width * 0.085;
    for (final double dy in <double>[-0.22, 0.02]) {
      for (final double dx in <double>[-0.24, 0, 0.24]) {
        canvas.drawRRect(
          RRect.fromRectAndRadius(
            Rect.fromCenter(
              center: Offset(
                center.dx + size.width * dx,
                center.dy + size.height * dy,
              ),
              width: key,
              height: key,
            ),
            const Radius.circular(0.6),
          ),
          fill,
        );
      }
    }
    // 底部空格条
    canvas.drawRRect(
      RRect.fromRectAndRadius(
        Rect.fromCenter(
          center: Offset(center.dx, center.dy + size.height * 0.28),
          width: size.width * 0.34,
          height: key * 0.85,
        ),
        const Radius.circular(0.6),
      ),
      fill,
    );
  }

  @override
  bool shouldRepaint(covariant _ComposerKeyboardPainter oldDelegate) =>
      oldDelegate.color != color;
}

/// 参考图左侧「相机」图标：圆角机身 + 镜头圈 + 顶部小凸起，粗线框无底色。
class _ComposerCameraIcon extends StatelessWidget {
  const _ComposerCameraIcon({required this.color, required this.size});

  final Color color;
  final double size;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: size,
      height: size,
      child: CustomPaint(painter: _ComposerCameraPainter(color)),
    );
  }
}

class _ComposerCameraPainter extends CustomPainter {
  const _ComposerCameraPainter(this.color);

  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final Paint stroke = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = _kComposerStroke
      ..strokeJoin = StrokeJoin.round
      ..strokeCap = StrokeCap.round
      ..color = color;

    final double w = size.width;
    final double h = size.height;
    final double cx = w / 2;

    // 2026-12-21 用户两次反馈：①旧画法凸起只占 0.24~0.55w（中点 0.395w，
    // 比机身轴心左偏 0.1w），看着「歪头」；②凸起两侧是斜直线、几乎上下
    // 垂直，显得「直上直下」、没有圆角。现在凸起与机身同轴（纵向
    // 0.16h~0.84h，中心正好 0.5h），两侧改成「外撇 + 上下两个圆角」的肩部：
    // 与机身交接处切向由水平转向外撇，中段是外撇侧壁，到顶边再切回水平，
    // 整条轮廓不再有直上直下的硬边。
    final Rect body = Rect.fromLTRB(w * 0.05, h * 0.30, w * 0.95, h * 0.84);
    final double r = w * 0.15;
    final double humpTop = h * 0.16;
    final double humpBaseHalf = w * 0.205; // 交接外沿半宽
    final double humpTopHalf = w * 0.105; // 顶边直段半宽
    final double humpBaseR = w * 0.10; // 交接圆角
    final double humpTopR = w * 0.10; // 顶角圆角

    // 侧壁单位向量与外撇角：圆角切向长度 = r / tan(45° + φ/2)，
    // φ 为侧壁与竖直的夹角，这样圆角正好和水平边、侧壁相切。
    final double run = humpBaseHalf - humpTopHalf;
    final double rise = body.top - humpTop;
    final double side = math.sqrt(run * run + rise * rise);
    final double ux = run / side;
    final double uy = -rise / side;
    final double tangentK =
        1 / math.tan(math.pi / 4 + math.atan(run / rise) / 2);
    final double baseTangent = humpBaseR * tangentK;
    final double topTangent = humpTopR * tangentK;

    // 机身与凸起画成一条闭合轮廓：凸起下方不会再多出一条横线。
    final Path shell = Path()
      ..moveTo(body.left + r, body.top)
      // 左半：交接圆角 → 外撇侧壁 → 顶角圆角
      ..lineTo(cx - humpBaseHalf - baseTangent, body.top)
      ..quadraticBezierTo(cx - humpBaseHalf, body.top,
          cx - humpBaseHalf + ux * baseTangent, body.top + uy * baseTangent)
      ..lineTo(cx - humpTopHalf - ux * topTangent, humpTop - uy * topTangent)
      ..quadraticBezierTo(
          cx - humpTopHalf, humpTop, cx - humpTopHalf + topTangent, humpTop)
      ..lineTo(cx + humpTopHalf - topTangent, humpTop)
      // 右半：镜像的顶角圆角 → 外撇侧壁 → 交接圆角
      ..quadraticBezierTo(cx + humpTopHalf, humpTop,
          cx + humpTopHalf + ux * topTangent, humpTop - uy * topTangent)
      ..lineTo(
          cx + humpBaseHalf - ux * baseTangent, body.top + uy * baseTangent)
      ..quadraticBezierTo(cx + humpBaseHalf, body.top,
          cx + humpBaseHalf + baseTangent, body.top)
      ..lineTo(body.right - r, body.top)
      ..arcToPoint(Offset(body.right, body.top + r), radius: Radius.circular(r))
      ..lineTo(body.right, body.bottom - r)
      ..arcToPoint(Offset(body.right - r, body.bottom),
          radius: Radius.circular(r))
      ..lineTo(body.left + r, body.bottom)
      ..arcToPoint(Offset(body.left, body.bottom - r),
          radius: Radius.circular(r))
      ..lineTo(body.left, body.top + r)
      ..arcToPoint(Offset(body.left + r, body.top), radius: Radius.circular(r))
      ..close();

    canvas.drawPath(shell, stroke);
    canvas.drawCircle(
      body.center,
      w * 0.16,
      stroke,
    );
  }

  @override
  bool shouldRepaint(covariant _ComposerCameraPainter oldDelegate) =>
      oldDelegate.color != color;
}

/// 参考图右侧「+」图标：粗圆圈 + 十字。
class _ComposerPlusIcon extends StatelessWidget {
  const _ComposerPlusIcon({required this.color, required this.size});

  final Color color;
  final double size;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: size,
      height: size,
      child: CustomPaint(painter: _ComposerPlusPainter(color)),
    );
  }
}

class _ComposerPlusPainter extends CustomPainter {
  const _ComposerPlusPainter(this.color);

  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final Offset center = size.center(Offset.zero);
    final double radius = size.width / 2 - _kComposerStroke / 2;
    final Paint stroke = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = _kComposerStroke
      ..strokeCap = StrokeCap.round
      ..color = color;
    canvas.drawCircle(center, radius, stroke);
    final double arm = radius * 0.52;
    canvas.drawLine(Offset(center.dx - arm, center.dy),
        Offset(center.dx + arm, center.dy), stroke);
    canvas.drawLine(Offset(center.dx, center.dy - arm),
        Offset(center.dx, center.dy + arm), stroke);
  }

  @override
  bool shouldRepaint(covariant _ComposerPlusPainter oldDelegate) =>
      oldDelegate.color != color;
}

/// 按住说话半影浮层（2026-12-24 用户定稿，设计稿 docs/design/voice-hold-arc-white）：
///  - 半影背景：全屏 rgba(10,10,12,0.34) + 2.5px 模糊 + 组件区局部径向暗遮挡，
///    背景对话历史仍可见；无任何顶部文案；
///  - 全屏均匀半影（对话历史整体隐约可见，单层无暗斑）；
///  - 底部拱形深灰底盘 + 底盘上方左右两片弧翼：左「取消」、右「滑到这里 转文字」；
///  - 顶部只有一条无模糊的细白线沿拱线走，跟随音量明暗/粗细；底盘纯色平涂、
///    盘内不再叠渐变高光，底部组件不发虚、不脏；两侧与底部不发光；
///  - 左「取消」与右「转文字」选中态一致：同为亮白、文字转深色；选中/取消选中
///    瞬时切换不留余晖；白线只跟音量走，不被选中态熄灭或重燃。整层 IgnorePointer，不影响原按住手势。
class _VoiceHoldBreathOverlay extends StatefulWidget {
  const _VoiceHoldBreathOverlay({
    required this.activeListenable,
    required this.levelListenable,
    required this.cancelListenable,
    required this.toTextListenable,
    required this.finalizeListenable,
  });

  final ValueNotifier<bool> activeListenable;
  final ValueNotifier<double> levelListenable;
  final ValueNotifier<bool> cancelListenable;
  final ValueNotifier<bool> toTextListenable;
  final ValueNotifier<bool> finalizeListenable;

  @override
  State<_VoiceHoldBreathOverlay> createState() =>
      _VoiceHoldBreathOverlayState();
}

class _VoiceHoldBreathOverlayState extends State<_VoiceHoldBreathOverlay>
    with TickerProviderStateMixin {
  late final AnimationController _ticker = AnimationController(
    vsync: this,
    duration: const Duration(seconds: 1),
  );
  final Stopwatch _clock = Stopwatch();
  Duration _lastTick = Duration.zero;

  double _t = 0;
  double _appearT = 10;
  double _level = 0;
  double _cancelMix = 0;
  double _toTextMix = 0;
  double _alpha = 0;

  @override
  void initState() {
    super.initState();
    _ticker.addListener(_onFrame);
    widget.activeListenable.addListener(_syncTicker);
    _syncTicker();
  }

  @override
  void dispose() {
    widget.activeListenable.removeListener(_syncTicker);
    _ticker.dispose();
    super.dispose();
  }

  void _syncTicker() {
    final bool active = widget.activeListenable.value;
    if (active) {
      if (_alpha <= 0) _appearT = 0;
      if (!_ticker.isAnimating) {
        _clock
          ..reset()
          ..start();
        _lastTick = Duration.zero;
        _ticker.repeat();
      }
      setState(() {});
    }
  }

  void _onFrame() {
    if (!mounted) return;
    final Duration now = _clock.elapsed;
    final double dt = ((now - _lastTick).inMicroseconds / 1e6).clamp(0.0, 0.05);
    _lastTick = now;
    if (dt <= 0) return;
    _t += dt;

    final bool active = widget.activeListenable.value;
    if (active && _appearT < 0.32) _appearT += dt;
    final bool cancel = widget.cancelListenable.value;
    final bool fin = widget.finalizeListenable.value;

    // 顶部呼吸白光只跟音量走，不随「取消 / 转文字」选中熄灭：取消态与转文字态
    // 同为大白，白光保持呼吸、不灭也不重燃（否则移回来会看到白光闪一下）。
    final double targetLevel = active
        ? (fin ? 0.3 : widget.levelListenable.value.clamp(0.0, 1.0))
        : 0.0;
    final double tau = targetLevel > _level ? 0.05 : 0.18;
    _level += (targetLevel - _level) * (1 - math.exp(-dt / tau));

    // 左右翼选中态直接切（不做 0.07s 混合衰减）：移入变白、移回立刻恢复，
    // 离开时不留「白影/余晖」那种光影拖尾。
    _cancelMix = (active && cancel) ? 1.0 : 0.0;
    _toTextMix =
        (active && widget.toTextListenable.value && !cancel) ? 1.0 : 0.0;

    final double targetAlpha = active ? 1.0 : 0.0;
    final double step = dt / 0.18;
    if (_alpha < targetAlpha) {
      _alpha = math.min(targetAlpha, _alpha + step);
    } else if (_alpha > targetAlpha) {
      _alpha = math.max(targetAlpha, _alpha - step);
    }

    if (!active && _alpha <= 0.001) {
      _alpha = 0;
      _ticker.stop();
      _clock.stop();
      setState(() {});
      return;
    }
    setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    if (_alpha <= 0 && !widget.activeListenable.value) {
      return const SizedBox.expand();
    }
    final bool reduceMotion = MediaQuery.disableAnimationsOf(context);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    return IgnorePointer(
      child: CustomPaint(
        painter: _HoldBreathPainter(
          t: _t,
          level: _level,
          cancelMix: _cancelMix,
          toTextMix: _toTextMix,
          alpha: _alpha,
          appearT: _appearT,
          finalize: widget.finalizeListenable.value,
          reduceMotion: reduceMotion,
          dark: dark,
        ),
      ),
    );
  }
}

/// 底部拱形底盘尺寸（全宽铺满到屏幕底边，盖住原输入栏/底部 tab 栏，不露边）。
abstract final class _VoiceHoldBarGeometry {
  /// 拱顶中心距屏幕底边高度（回到参考照片的克制高度，不顶着上面）。
  static const double height = 150;

  /// 两侧肩部距屏幕底边高度。
  static const double shoulder = 92;
}

/// 底盘上方左右两片独立弧形选项（左「取消」/ 右「转文字」）的几何。
/// 沿底盘顶部拱线向上平移 `lift + thickness/2` 作为描边中心线；外端沿切线
/// 伸出屏幕左侧/右侧（圆头落在屏幕外，不会在左下角/右下角露出凸起）。
/// 与底盘之间留 `lift` 间隙：是独立悬浮的组件，不贴合、不连体。
/// Painter 绘制与手势命中共用这套几何，保证所见即所触。
abstract final class _VoiceWingGeometry {
  static const double thickness = 58;

  /// 两翼圆头之间的中缝。
  static const double gap = 14;

  /// 两翼下沿离底盘拱线的垂直间距（独立悬浮的缝）。
  static const double lift = 10;

  static Offset _cubic(Offset p0, Offset p1, Offset p2, Offset p3, double t) {
    final double u = 1 - t;
    return Offset(
      u * u * u * p0.dx +
          3 * u * u * t * p1.dx +
          3 * u * t * t * p2.dx +
          t * t * t * p3.dx,
      u * u * u * p0.dy +
          3 * u * u * t * p1.dy +
          3 * u * t * t * p2.dy +
          t * t * t * p3.dy,
    );
  }

  /// 左翼中心线（全局坐标，已上移）。首点沿切线延伸到屏幕外，圆头不出现在画面里。
  static List<Offset> _leftCenterline(double w, double h) {
    const double x0 = 0;
    final double x1 = w;
    final double topC = h - _VoiceHoldBarGeometry.height;
    final double midY = h - _VoiceHoldBarGeometry.shoulder;
    final double cx = w / 2;
    final double span = (x1 - x0) / 2;
    final Offset p0 = Offset(x0, midY);
    final Offset p1 = Offset(x0, midY - (midY - topC) * 0.55);
    final Offset p2 = Offset(cx - span * 0.56, topC);
    final Offset p3 = Offset(cx, topC);
    final double shift = lift + thickness / 2;
    final double endX = cx - (gap / 2 + thickness / 2);
    // 起点水平延到屏幕外（与肩部同高，保证翼下沿始终在底盘拱线之上固定的 lift 缝、
    // 不会在左下角/右下角垂出一小块）；圆头落在屏幕外。
    final List<Offset> pts = <Offset>[
      Offset(-shield, p0.dy - shift),
    ];
    const int n = 64;
    for (int i = 0; i <= n; i++) {
      final Offset p = _cubic(p0, p1, p2, p3, i / n);
      if (p.dx > endX) break;
      pts.add(Offset(p.dx, p.dy - shift));
    }
    return pts;
  }

  /// 外端伸出屏幕的距离（要大于圆头半径 thickness/2 + 余量）。
  static const double shield = 56;

  static List<Offset> centerline(double w, double h, {required bool left}) {
    final List<Offset> pts = _leftCenterline(w, h);
    if (left) return pts;
    return <Offset>[
      for (final Offset p in pts) Offset(w - p.dx, p.dy),
    ];
  }

  static Path strokePath(double w, double h, {required bool left}) {
    final List<Offset> pts = centerline(w, h, left: left);
    final Path path = Path();
    if (pts.isEmpty) return path;
    path.moveTo(pts.first.dx, pts.first.dy);
    for (int i = 1; i < pts.length; i++) {
      path.lineTo(pts[i].dx, pts[i].dy);
    }
    return path;
  }

  /// 文字中心：水平取该翼可见区中点，垂直落在弧带中心线上。
  static Offset labelCenter(double w, double h, {required bool left}) {
    final double cx = w / 2;
    final double targetX = left ? (cx - gap / 2) / 2 : (cx + gap / 2 + w) / 2;
    final List<Offset> pts = centerline(w, h, left: left);
    Offset best = pts.first;
    double bestD = double.infinity;
    for (final Offset p in pts) {
      if (p.dx < 0 || p.dx > w) continue;
      final double d = (p.dx - targetX).abs();
      if (d < bestD) {
        bestD = d;
        best = p;
      }
    }
    return Offset(targetX, best.dy);
  }

  /// 滑入判定区：左右翼整片底部区域（手指好落）。
  static Rect hitRect(double w, double h, {required bool left}) {
    final double top = h - _VoiceHoldBarGeometry.height - lift - thickness - 8;
    final double bottom = h - _VoiceHoldBarGeometry.shoulder + 4;
    final double cx = w / 2;
    return left
        ? Rect.fromLTRB(0, top, cx - gap / 2, bottom)
        : Rect.fromLTRB(cx + gap / 2, top, w, bottom);
  }
}

class _HoldBreathPainter extends CustomPainter {
  const _HoldBreathPainter({
    required this.t,
    required this.level,
    required this.cancelMix,
    required this.toTextMix,
    required this.alpha,
    required this.appearT,
    required this.finalize,
    required this.reduceMotion,
    required this.dark,
  });

  final double t;
  final double level;
  final double cancelMix;
  final double toTextMix;
  final double alpha;
  final double appearT;
  final bool finalize;
  final bool reduceMotion;
  final bool dark;

  static double _easeOutCubic(double x) {
    final double v = x.clamp(0.0, 1.0);
    return 1 - math.pow(1 - v, 3).toDouble();
  }

  /// 底部大拱形底盘闭合路径：全宽铺满到屏幕底边（含 2px 出血防抗锯齿露缝），
  /// 底部两角不留圆角。e 为向外扩展像素。
  Path _barPath(double w, double h, double e) {
    final double x0 = 0 - e;
    final double x1 = w + e;
    final double bot = h + 2;
    final double topC = (h - _VoiceHoldBarGeometry.height) - e;
    final double midY = (h - _VoiceHoldBarGeometry.shoulder) - e * 0.35;
    final double cx = w / 2;
    final double span = (x1 - x0) / 2;
    return Path()
      ..moveTo(x0, bot)
      ..lineTo(x1, bot)
      ..lineTo(x1, midY)
      ..cubicTo(
          x1, midY - (midY - topC) * 0.55, cx + span * 0.56, topC, cx, topC)
      ..cubicTo(
          cx - span * 0.56, topC, x0, midY - (midY - topC) * 0.55, x0, midY)
      ..close();
  }

  /// 仅顶部拱形轮廓的开放路径（不含左右侧壁和底边）。yOffset 为整体上移量
  /// （给弧翼留缝用：上移 lift 后正好是弧翼下沿必须守住的边界）。
  Path _topArchPath(double w, double h, double e, {double yOffset = 0}) {
    final double x0 = 0 - e * 0.6;
    final double x1 = w + e * 0.6;
    final double topC = (h - _VoiceHoldBarGeometry.height) - e - yOffset;
    final double midY =
        (h - _VoiceHoldBarGeometry.shoulder) - e * 0.3 - yOffset;
    final double cx = w / 2;
    final double span = (x1 - x0) / 2;
    return Path()
      ..moveTo(x0, midY)
      ..cubicTo(
        x0,
        midY - (midY - topC) * 0.55,
        cx - span * 0.56,
        topC,
        cx,
        topC,
      )
      ..cubicTo(
        cx + span * 0.56,
        topC,
        x1,
        midY - (midY - topC) * 0.55,
        x1,
        midY,
      );
  }

  /// 弧翼可绘制区域：顶部拱线以上（arch 上移 lift 的底部边界），
  /// 保证弧翼下沿沿拱线等距留缝，出屏端不会垂出圆角小凸块。
  Path _wingClipPath(double w, double h) {
    final double lift = _VoiceWingGeometry.lift;
    final double topC = h - _VoiceHoldBarGeometry.height - lift;
    final double midY = h - _VoiceHoldBarGeometry.shoulder - lift;
    final double cx = w / 2;
    final double span = w / 2;
    return Path()
      ..moveTo(0, 0)
      ..lineTo(w, 0)
      ..lineTo(w, midY)
      ..cubicTo(
          w, midY - (midY - topC) * 0.55, cx + span * 0.56, topC, cx, topC)
      ..cubicTo(cx - span * 0.56, topC, 0, midY - (midY - topC) * 0.55, 0, midY)
      ..close();
  }

  /// 横向两端渐隐：让白光在拱顶两侧肩部前自然消隐，绝不延伸到侧壁与底部。
  Shader _archShader(double w, double baseAlpha) {
    final double a = (baseAlpha * alpha).clamp(0.0, 1.0);
    final List<double> weights = <double>[0, 0.35, 1, 1, 1, 0.35, 0];
    final List<Color> colors = <Color>[
      for (final double k in weights) Colors.white.withValues(alpha: a * k),
    ];
    return ui.Gradient.linear(
      Offset(0, 0),
      Offset(w, 0),
      colors,
      const <double>[0, 0.12, 0.26, 0.5, 0.74, 0.88, 1],
    );
  }

  @override
  void paint(Canvas canvas, Size size) {
    final double w = size.width;
    final double h = size.height;
    final double cx = w / 2;
    if (w <= 0 || h <= 0 || alpha <= 0) return;

    final double ap = _easeOutCubic(appearT / 0.32);
    final double lift = (1 - ap) * 22;

    canvas.save();
    // 1) 全屏均匀半影（2026-12-27 对齐参考图）：整屏一层半透明深纱，
    //    对话历史整体隐约可见；只画这一层均匀纱，不叠径向暗斑/双层渐变，
    //    杜绝局部黑影、背景发脏。
    final double veilAlpha = (dark ? 0.55 : 0.34) * alpha;
    canvas.drawRect(
      Rect.fromLTWH(0, 0, w, h),
      Paint()..color = const Color(0xFF000000).withValues(alpha: veilAlpha),
    );

    canvas.translate(0, lift);

    // 呼吸包络：音量正向驱动（越大越亮），位置固定不动
    final double e = finalize ? (0.3 + 0.15 * math.sin(t * 6)) : level;
    final double breathSlow =
        reduceMotion ? 0.5 : (0.5 + 0.5 * math.sin(t * 2.2));
    final double breathVol =
        reduceMotion ? 0.5 : (0.5 + 0.5 * math.sin(t * (3.6 + 3.2 * level)));
    final double light = finalize
        ? (reduceMotion ? 0.4 : 0.28 + 0.24 * (0.5 + 0.5 * math.sin(t * 5.2)))
        : ((0.14 + 0.08 * breathSlow) * (1 - level) +
            level * (0.45 + 0.55 * breathVol));

    // 3) 底部承托底板（不透明）：先把「翼—底盘」之间的缝和底盘底边整片垫死，
    //    任何时刻都不透出背后的原输入栏/tab 栏；缝里垫深色凹槽色。
    final Path bar = _barPath(w, h, 0);
    final Paint backingPaint = Paint()..color = const Color(0xFF2E2E2E);
    canvas.drawPath(
      _topArchPath(w, h, 0),
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeCap = StrokeCap.round
        ..strokeWidth = _VoiceWingGeometry.lift * 2 + 6
        ..color = const Color(0xFF17171A),
    );
    canvas.drawPath(bar, backingPaint);
    // 入场下滑时底盘底边会短暂离开屏幕底边，这段也垫满，不留缝。
    canvas.drawRect(
      Rect.fromLTWH(0, h - _VoiceHoldBarGeometry.shoulder, w, 140),
      backingPaint,
    );

    // 2b) 顶部单条细白线：只留一条干净的无模糊亮线沿拱线走，跟音量明暗/粗细。
    //     不再叠模糊光晕（底盘顶部会发虚发脏）；也不随左右翼选中熄灭/重燃。
    final Path topGlow = _topArchPath(w, h, 0.4);
    if (alpha > 0.002) {
      canvas.drawPath(
        topGlow,
        Paint()
          ..style = PaintingStyle.stroke
          ..strokeCap = StrokeCap.round
          ..strokeWidth = 2.0 + 2.2 * light
          ..shader = _archShader(w, 0.22 + 0.70 * light),
      );
    }

    // 3b) 底部拱形深灰底盘（不透明；重画一遍把白线内半截压在盘下）。
    //     盘内只用纯色 #2E2E2E：不再叠顶部白渐变高光，底部组件保持干净平涂。
    canvas.drawPath(bar, backingPaint);

    // 4) 底盘上方左右两片独立弧形选项：左「取消」、右「转文字」。
    //    与底盘留缝、不贴合；外端伸出屏幕外，画面里不出现外端圆头凸起。
    final Path leftWing = _VoiceWingGeometry.strokePath(w, h, left: true);
    final Path rightWing = _VoiceWingGeometry.strokePath(w, h, left: false);
    final Color wingBase =
        dark ? const Color(0xFF353538) : const Color(0xFF2E2E31);
    const Color wingDim = Color(0xFF1F1F22);
    // 选中态统一亮白（左「取消」与右「转文字」一样变白，不再变红）。
    const Color wingHi = Color(0xFFF2F2F4);
    final Paint wingPaint = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = _VoiceWingGeometry.thickness
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;
    // 用「拱线上移 lift」的裁剪区把弧翼下沿修齐：左右下角不再垂出圆角小凸块。
    canvas.save();
    canvas.clipPath(_wingClipPath(w, h));
    // 左翼：取消（选中变亮白；右翼选中时压暗让位）。始终不透明，不露背后的底。
    wingPaint.color = Color.lerp(
      Color.lerp(wingBase, wingDim, toTextMix)!,
      wingHi,
      cancelMix,
    )!;
    canvas.drawPath(leftWing, wingPaint);
    // 右翼：转文字（选中变亮白；左翼选中时压暗让位）。
    wingPaint.color = Color.lerp(
      Color.lerp(wingBase, wingDim, cancelMix)!,
      wingHi,
      toTextMix,
    )!;
    canvas.drawPath(rightWing, wingPaint);
    canvas.restore();

    void paintWingLabel(
      String label,
      Offset center,
      Color color,
    ) {
      final TextPainter tp = TextPainter(
        text: TextSpan(
          text: label,
          style: TextStyle(
            fontSize: 16,
            fontWeight: FontWeight.w500,
            letterSpacing: 0.4,
            color: color,
          ),
        ),
        textDirection: TextDirection.ltr,
      )..layout();
      tp.paint(
          canvas, Offset(center.dx - tp.width / 2, center.dy - tp.height / 2));
    }

    paintWingLabel(
      "取消",
      _VoiceWingGeometry.labelCenter(w, h, left: true),
      Color.lerp(Colors.white, const Color(0xFF111112), cancelMix)!
          .withValues(alpha: alpha * (1 - 0.45 * toTextMix)),
    );
    paintWingLabel(
      "转文字",
      _VoiceWingGeometry.labelCenter(w, h, left: false),
      Color.lerp(Colors.white, const Color(0xFF111112), toTextMix)!
          .withValues(alpha: alpha * (1 - 0.45 * cancelMix)),
    );

    // 5) 底盘内部 5 根小声波柱（识别收尾时显示克制的「发送中」）
    if (!finalize) {
      const List<double> weights = <double>[0.48, 0.78, 1, 0.78, 0.48];
      final double barCenterY = h - 92;
      final Paint barPaint = Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 3.2
        ..strokeCap = StrokeCap.round;
      for (int i = 0; i < 5; i++) {
        final double osc = reduceMotion
            ? 0.6
            : (0.35 +
                0.65 * math.sin(t * 13.5 + i * 1.7 + math.sin(t * 3.1)).abs());
        final double bh =
            (5 + 22 * e * weights[i] * osc) * (1 - cancelMix) + cancelMix * 4;
        barPaint.color = Colors.white.withValues(
          alpha:
              ((0.28 + 0.52 * e) * (1 - cancelMix) + 0.55 * cancelMix) * alpha,
        );
        final double bx = cx + (i - 2) * 7.2;
        canvas.drawLine(
          Offset(bx, barCenterY - bh / 2),
          Offset(bx, barCenterY + bh / 2),
          barPaint,
        );
      }
    } else {
      final TextPainter tp = TextPainter(
        text: TextSpan(
          text: "发送中",
          style: TextStyle(
            fontSize: 13,
            fontWeight: FontWeight.w500,
            color: Colors.white.withValues(alpha: 0.65 * alpha),
          ),
        ),
        textDirection: TextDirection.ltr,
      )..layout();
      tp.paint(canvas, Offset(cx - tp.width / 2, h - 92 - tp.height / 2));
    }

    canvas.restore();
  }

  @override
  bool shouldRepaint(covariant _HoldBreathPainter oldDelegate) => true;
}

/// 测试专用：直接构建生产环境的按住呼吸光 Painter 用于 golden 回归。
@visibleForTesting
CustomPainter debugVoiceBreathPainterForTest({
  required double t,
  required double level,
  required double cancelMix,
  double toTextMix = 0,
  double alpha = 1,
  bool finalize = false,
  bool dark = true,
}) {
  return _HoldBreathPainter(
    t: t,
    level: level,
    cancelMix: cancelMix,
    toTextMix: toTextMix,
    alpha: alpha,
    appearT: 10,
    finalize: finalize,
    reduceMotion: false,
    dark: dark,
  );
}
