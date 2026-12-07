import "dart:async";
import "dart:ui" show ImageFilter;

import "package:flutter/material.dart";

import "../core/config/api_config.dart";
import "../core/services/agent_archive_api.dart";
import "../core/services/agent_name_store.dart";
import "../core/services/digital_human_avatar_api.dart";
import "../core/services/digital_human_avatar_store.dart";
import "../core/services/digital_human_local_matte.dart";
import "../core/vision/pick_gallery_vision.dart";
import "../features/chat/digital_human_avatar_visual.dart";
import "mobile_agent_archive_page.dart";
import "mobile_chat_controller.dart" show MobileChatController;
import "mobile_glass.dart";
import "mobile_theme.dart";
import "mobile_top_agent_name.dart";
import "mobile_top_entry_button.dart";

/// 手机端 Agent 专属页（点顶栏名字胶囊/头像进入）。
///
/// 2026-12-01 用户定稿（对标参考产品的二级页）：
/// - 顶栏直接复用 [MobileTopAgentName]，名字胶囊在本页点一下 = 回对话页
///   （文案不变，只换语义）。
/// - 顶栏高度与对话页同源（[kAgentHomeTopBarHeight]，见
///   `mobile_chat_page.dart` 的 toolbarHeight）：胶囊在两页落同一个像素，
///   不靠手动微调。
/// - 名字下方一条筛选器：**当前只做「人格」这一格（指纹）**，其余四格
///   （清单/权限/设备/时间）用户明确要求先不做，代码结构留好按需追加。
/// - 内容区：人设 / 记忆 两张档案卡（数据取自 `/api/profile/manage`）。
///
/// 2026-12-04 用户改口（Muse 口径对齐）：顶栏从「只有名字胶囊」升级为
/// 与对话页完全同构——**头像在上、名字胶囊在下、思考/干活文案挂名字
/// 下方**（同一组件，不顶掉名字）。没有思考文案时不渲染小字，名字/头像
/// 原样；文案来自注入的 [MobileChatController.activityLabel]。

/// 顶栏高度口径：与对话页 `AppBar.toolbarHeight` 完全一致。
///
/// 两页都用同一个数字，胶囊才会落在同一个像素上；任何一页单独调这个值，
/// 进页面时名字就会「往上/往下跳一下」。改这里必须同步改对话页
/// （2026-12-04 随对话页 128 对齐）。
const double kAgentHomeTopBarHeight = 128;

/// 筛选器单格宽度（当前只有一格时，轨道宽 = 44 + 左右各 4）。
const double _kFilterCell = 44;

/// 筛选器轨道高。
const double _kFilterHeight = 44;

/// 筛选器内边距：选中块四周各留 4。
const double _kFilterPad = 4;

/// 一格的描述（图标 + 无障碍语义）。
@immutable
class AgentFilterItem {
  const AgentFilterItem({required this.icon, required this.label});

  final IconData icon;
  final String label;
}

/// 当前启用的筛选项。
///
/// 只放「人格」一格：用户 2026-12-01 明确「其他四个筛选器不要」。
/// 将来要补时在这里追加（清单 / 权限 / 设备 / 时间），页面布局不用动——
/// 轨道宽度按 [AgentFilterItem] 数量自动算。
const List<AgentFilterItem> kAgentFilters = <AgentFilterItem>[
  AgentFilterItem(icon: Icons.fingerprint, label: "人格"),
];

class MobileAgentHomePage extends StatefulWidget {
  const MobileAgentHomePage({
    super.key,
    this.agentName,
    this.previewCounts,
    this.chatController,
    this.embedded = false,
  });

  /// 名字兜底（AgentNameStore 未就绪时用）。
  final String? agentName;

  /// 预览条数：截图/测试注入，跳过网络请求（生产传 null 走真实接口）。
  final AgentArchiveCounts? previewCounts;

  /// 对话控制器（2026-12-04）：顶栏名字下方的思考/干活文案取它的
  /// [MobileChatController.activityLabel]——agent 在后台思考时，进到
  /// 本页名字下方同样能看到它在干什么。null（测试/截图）= 不渲染小字。
  final MobileChatController? chatController;

  /// 嵌入模式（2026-12-04）：渲染在桌面端右侧 Dock 面板内容区，不自带
  /// Scaffold/AppBar——Agent 头部（头像+铅笔角标/名字/状态）改排在滚动区
  /// 顶部，面板 chrome 提供关闭钮（与 AgentHomePage.embedded 同约定）。
  /// 嵌入模式下「点头像/名字回对话」退化为无操作（面板不是路由，不能 pop）。
  final bool embedded;

  @override
  State<MobileAgentHomePage> createState() => _MobileAgentHomePageState();
}

/// 三张卡各自的真实条数（null = 还没取到 / 取失败）。
@immutable
class AgentArchiveCounts {
  const AgentArchiveCounts({this.soul, this.memory, this.profile});

  final int? soul;
  final int? memory;
  final int? profile;
}

class _MobileAgentHomePageState extends State<MobileAgentHomePage> {
  final AgentArchiveApi _api = AgentArchiveApi();
  AgentArchiveCounts? _counts;
  bool _loading = false;
  int _filterIndex = 0;

  /// 换头像重建中（仅桌面嵌入面板使用）：缓冲提示收在本面板内。
  bool _changingAvatar = false;

  /// 换头像序号：连续换图时旧的「服务端推送」自行放弃，最新的选择最终生效。
  int _avatarChangeSeq = 0;

  /// 角标兜底计时器：底层任何一步卡住，到点也强制复原，绝不无限转圈。
  Timer? _avatarBusyWatchdog;

  @override
  void initState() {
    super.initState();
    if (widget.previewCounts != null) {
      _counts = widget.previewCounts;
    } else {
      _load();
    }
  }

  @override
  void dispose() {
    _avatarBusyWatchdog?.cancel();
    super.dispose();
  }

  /// 三份档案的条数各自独立拉，一份失败不影响另外两张卡。
  Future<void> _load() async {
    setState(() => _loading = true);
    final String name =
        (AgentNameStore.instance.name.value ?? widget.agentName ?? "").trim();
    final List<List<AgentArchiveGroup>> all =
        await Future.wait(<Future<List<AgentArchiveGroup>>>[
      _api.soulGroups(agentName: name),
      _api.memoryGroups(),
      _api.profileGroups(),
    ]);
    if (!mounted) return;
    int count(List<AgentArchiveGroup> groups) => groups.fold<int>(
          0,
          (int sum, AgentArchiveGroup g) => sum + g.entries.length,
        );
    setState(() {
      _counts = AgentArchiveCounts(
        soul: count(all[0]),
        memory: count(all[1]),
        profile: count(all[2]),
      );
      _loading = false;
    });
  }

  /// 进某一份档案的编辑页；回来刷新条数（改了/删了都要即时反映）。
  Future<void> _openArchive(
    BuildContext context,
    AgentArchiveKind kind,
    String name,
  ) async {
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => MobileAgentArchivePage(kind: kind, agentName: name),
      ),
    );
    if (!mounted) return;
    if (widget.previewCounts == null) await _load();
  }

  void _back() => Navigator.of(context).maybePop();

  /// 换头像（2026-12-04，铅笔角标入口）：相册选图 → 本地静态层即时换装 →
  /// 端上抠图 → 服务端后台重建，实时推流自动跟进。
  ///
  /// 2026-12-05 用户定调：电脑端面板与手机端页面都不再弹模态遮罩/文案，
  /// 缓冲只在本页内展示——头像右下角角标原位转圈，全程零文案。
  ///
  /// 2026-12-07 修复「抠图已完成、铅笔角标仍无限转圈」：角标只跟随**本机
  /// 换装 + 端上抠图**（用户看到的头像就是这一步的结果），完成即复原；
  /// 服务端重建（15-25s，服务不在/很慢时可能长时间不回）改到后台静默进行，
  /// 不再决定角标状态。另加 30s 兜底计时器，任何一步异常都不会卡住角标。
  Future<void> _changeAvatar() async {
    if (_changingAvatar) return;
    final PickedImage? image = await pickGalleryImage();
    if (image == null || !mounted) return;

    final int seq = ++_avatarChangeSeq;
    _avatarBusyWatchdog?.cancel();
    _avatarBusyWatchdog = Timer(const Duration(seconds: 30), () {
      if (mounted && _changingAvatar) {
        setState(() => _changingAvatar = false);
      }
    });
    setState(() => _changingAvatar = true);
    try {
      // 本地静态层即时换装；服务重建完成后实时推流自动跟进（推流覆盖静态层）
      await DigitalHumanAvatarStore.instance.setBytes(image.bytes);
      // 服务端重建尽早发车（实时层越早拿到新形象越好），但不等它——
      // 角标只跟随下面的端上抠图，服务慢/不在时不会再一直转圈。
      unawaited(_pushAvatarToService(image, seq));
      // 端上抠图兜底（2026-12-04 更换历史定调）：新图还没有抠图素材，先
      // 用打包进 APK 的 Selfie Segmenter 现抠一份落历史——服务重建成功后
      // 服务端抠图（与实时层同构图）会按 rev 自动覆盖它；失败也不影响上传。
      //
      // 角标等到这里就结束：抠图落盘（静态层换成抠好那张）即视为换装完成。
      // timeout 是兜底：模型异常时也要把角标复原，不能无限转。
      try {
        await DigitalHumanLocalMatte.ensure()
            .timeout(const Duration(seconds: 25));
      } catch (_) {
        // 端上抠图失败/超时：静态层按既有兜底链显示原图，不阻塞换装。
      }
    } catch (_) {
      // 本地落盘失败（磁盘/权限异常）：保持旧头像，别让角标卡住。
      _showAvatarNotice("头像保存失败，请重试");
    } finally {
      _avatarBusyWatchdog?.cancel();
      _avatarBusyWatchdog = null;
      if (mounted) setState(() => _changingAvatar = false);
    }
  }

  /// 把新头像推给数字人服务并等后台重建结束（静默，不驱动 UI 状态）。
  ///
  /// 服务不可达时直接放弃（本地头像才是事实源，下次启动
  /// [DigitalHumanAvatarSync] 会自动补同步），避免 60s 上传超时白等。
  /// 只有服务端明确拒绝（无人脸/多张脸等校验失败）才提示用户。
  Future<void> _pushAvatarToService(PickedImage image, int seq) async {
    if (!ApiConfig.digitalHumanEnabled) return;
    final DigitalHumanAvatarApi api = DigitalHumanAvatarApi();
    try {
      final DigitalHumanEngineState state = await api.engineState();
      if (state == DigitalHumanEngineState.unreachable) return;
      // 服务端同一时刻只允许一个头像重建：上一张还没重建完时上传会返回
      // 409（正在切换头像）。等它收尾后重传，保证用户最后选的那张最终
      // 生效——否则上一张重建完成后的广播会把本地新头像又盖回去。
      String? job;
      for (int attempt = 0; attempt < 30; attempt++) {
        if (seq != _avatarChangeSeq) return; // 已有更新的选择，交给新流程
        try {
          job = await api.upload(image.bytes, image.name);
          break;
        } on StateError catch (error) {
          if (!error.message.toString().contains("正在切换")) rethrow;
          await Future<void>.delayed(const Duration(seconds: 2));
        }
      }
      if (job == null) return;
      for (int attempt = 0; attempt < 300; attempt++) {
        if (seq != _avatarChangeSeq) return;
        await Future<void>.delayed(const Duration(milliseconds: 800));
        final DigitalHumanAvatarJob status = await api.status(job);
        // 成功不播报（头像画面直接变）。
        if (status.isReady) return;
        // 服务端重建失败（不是网络问题）：实时层换不过去，给用户一句原因。
        if (status.isError) {
          _showAvatarNotice(status.message);
          return;
        }
      }
    } on StateError catch (error) {
      // 服务端明确拒绝（上传校验失败）：这是用户能纠正的问题，给一句提示。
      _showAvatarNotice(error.message.toString());
    } catch (_) {
      // 网络超时/服务抖动：静默，后台同步机制会重试。
    } finally {
      api.close();
    }
  }

  void _showAvatarNotice(String message) {
    if (!mounted || message.trim().isEmpty) return;
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(
      SnackBar(content: Text(message)),
    );
  }

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    // 桌面嵌入模式：无 Scaffold/AppBar，Agent 头部排在滚动区顶部
    //（面板 chrome 提供关闭钮，底色/磨砂与手机端同款）。
    if (widget.embedded) return _embeddedBody(context, p, dark);
    // 2026-12-01 用户定：底色从**屏幕最顶端**一路铺到底，名字胶囊就落在同一块
    // 底色里，不再"浮"在另一层上。
    //
    // 做法是把底铺在 Scaffold 外面、让 Scaffold 自己透明。反过来（底铺在 body
    // 里）body 从 AppBar 底下才开始，状态栏和顶栏那一条就是另一个色块，一进页
    // 就能看见一道横向分界。
    //
    // 同时**不**做对话页那种「内容滚到名字下面 + 顶部半影遮罩」：这页内容永远
    // 从顶栏下方开始，所以不需要遮罩，也就不该有。
    return MobileGlassBackdrop(
      dark: dark,
      child: Scaffold(
        backgroundColor: Colors.transparent,
        appBar: _buildTopBar(context, p),
        body: ListView(
          padding: const EdgeInsets.only(bottom: 28),
          children: <Widget>[
            // 2026-12-01 用户定：除了名字胶囊和返回键，下面整块（筛选器 /
            // 编辑 / 卡片）再往下让一点——顶栏 84 之下原有 16 太贴，眼睛会
            // 把筛选器读成顶栏的一部分。这里只动这一个数，内部间距不变。
            const SizedBox(height: 36),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              // Align 给宽约束松绑：ListView 的子项拿到的是「撑满」的紧约束，
              // 不加这层 SizedBox(width) 会被无视、轨道横贯整屏。
              child: Align(
                alignment: Alignment.centerLeft,
                child: _AgentFilterRail(
                  items: kAgentFilters,
                  index: _filterIndex,
                  onChanged: (int i) => setState(() => _filterIndex = i),
                ),
              ),
            ),
            const SizedBox(height: 24),
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16),
              child: _buildCards(context, p),
            ),
          ],
        ),
      ),
    );
  }

  /// Agent 头部：头像（含铅笔角标）/ 名字胶囊 / 思考/干活文案。
  /// 手机端 AppBar 的 title 与桌面嵌入模式的滚动区顶部共用同一套。
  Widget _buildAgentHeader(BuildContext context, MobilePalette p) {
    // 嵌入模式（桌面面板）没有「回对话」的路由语义：点头像/名字不 pop，
    // 关面板走 chrome 的关闭钮。
    final VoidCallback? backTap = widget.embedded ? null : _back;
    return ValueListenableBuilder<String?>(
      valueListenable: AgentNameStore.instance.name,
      builder: (BuildContext context, String? storeName, _) {
        final String name = (storeName ?? widget.agentName ?? "").trim();
        // 思考/干活文案：跟随对话控制器实时刷新（agent 思考中进本页
        // 也能看到它在干什么）；没有就整块不渲染，头像+名字原样。
        return ListenableBuilder(
          listenable: widget.chatController ?? _noopListenable,
          builder: (BuildContext context, _) {
            final String? statusText = widget.chatController?.activityLabel;
            final Widget avatar = GestureDetector(
              behavior: HitTestBehavior.opaque,
              onTap: backTap,
              child: Stack(
                clipBehavior: Clip.none,
                children: <Widget>[
                  const DigitalHumanAvatarVisual(
                    key: ValueKey<String>("mobile-dh-agent-home"),
                    circleSize: 78,
                    clipInsideCircle: true,
                    blur: 5,
                  ),
                  // 换头像入口（2026-12-04）：右下角铅笔角标，主流
                  // 「头像可编辑」语义——此前手机端没有任何换头像入口。
                  // 角标手势命中优先于外层「点头像回对话」，两者互不打扰。
                  // 2026-12-05：换头像重建期间角标原位转圈（缓冲不出页面、零文案）。
                  Positioned(
                    right: 0,
                    bottom: 0,
                    child: _AvatarEditBadge(
                      onTap: _changeAvatar,
                      busy: _changingAvatar,
                    ),
                  ),
                ],
              ),
            );
            return Column(
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                avatar,
                const SizedBox(height: 2),
                if (name.isNotEmpty)
                  MobileTopAgentName(title: name, onTap: backTap),
                if (statusText != null)
                  Padding(
                    padding: const EdgeInsets.only(top: 3),
                    child: TopStatusLine(text: statusText, palette: p),
                  ),
              ],
            );
          },
        );
      },
    );
  }

  /// 顶栏（2026-12-04 对齐对话页同构）：头像在上、名字胶囊在下、
  /// 思考/干活文案挂名字下方。leadingWidth / toolbarHeight / centerTitle
  /// 与对话页一致；左边从「菜单」换成「返回」，头像与胶囊点一下都 = 回对话。
  PreferredSizeWidget _buildTopBar(BuildContext context, MobilePalette p) {
    return AppBar(
      backgroundColor: Colors.transparent,
      // 与对话页同款：M3 会给 AppBar 垫 surfaceTint 材质底，必须强制关掉，
      // 否则名字胶囊背后会多出一条色带（对话页踩过同样的坑）。
      forceMaterialTransparency: true,
      surfaceTintColor: Colors.transparent,
      elevation: 0,
      scrolledUnderElevation: 0,
      toolbarHeight: kAgentHomeTopBarHeight,
      centerTitle: true,
      titleSpacing: 0,
      leadingWidth: 60,
      leading: Padding(
        // top: 7 与对话页 leading 的偏移一致：两个圆形钮等高，眼睛不打架。
        padding: const EdgeInsets.only(left: 14, top: 7),
        child: MobileTopEntryButton(
          icon: Icons.arrow_back_rounded,
          tooltip: "返回对话",
          onTap: _back,
        ),
      ),
      title: _buildAgentHeader(context, p),
    );
  }

  /// 桌面嵌入模式（2026-12-04）：面板内容区直接铺 Agent 页体——头部
  /// （头像+角标/名字/状态）排滚动区顶部，往下是指纹筛选器与三张档案卡，
  /// 与手机端同一套组件与间距语言。
  Widget _embeddedBody(BuildContext context, MobilePalette p, bool dark) {
    return MobileGlassBackdrop(
      dark: dark,
      child: ListView(
        padding: const EdgeInsets.only(top: 10, bottom: 28),
        children: <Widget>[
          Center(child: _buildAgentHeader(context, p)),
          const SizedBox(height: 24),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16),
            // Align 给宽约束松绑：ListView 的子项拿到的是「撑满」的紧约束，
            // 不加这层 SizedBox(width) 会被无视、轨道横贯整屏。
            child: Align(
              alignment: Alignment.centerLeft,
              child: _AgentFilterRail(
                items: kAgentFilters,
                index: _filterIndex,
                onChanged: (int i) => setState(() => _filterIndex = i),
              ),
            ),
          ),
          const SizedBox(height: 24),
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 16),
            child: _buildCards(context, p),
          ),
        ],
      ),
    );
  }

  /// [widget.chatController] 为 null（测试/截图注入）时的占位 listenable：
  /// 永不通知，ListenableBuilder 只 build 一次。
  static final ChangeNotifier _noopListenable = ChangeNotifier();

  /// 三张档案卡（人设 / 记忆 / 画像），都是**正方形**、都可点进编辑页。
  ///
  /// 三张卡把原来那个「编辑人设」全宽按钮替掉了：入口就在卡上，多一条
  /// 全宽按钮只会让人以为「只有人设能改」。
  Widget _buildCards(BuildContext context, MobilePalette p) {
    final String name =
        (AgentNameStore.instance.name.value ?? widget.agentName ?? "").trim();
    final AgentArchiveCounts? c = _counts;
    final String idle = _loading ? "…" : "—";

    Widget card(
      AgentArchiveKind kind,
      String unit,
      IconData icon,
      int? n,
    ) {
      return Expanded(
        child: AspectRatio(
          aspectRatio: 1,
          child: GestureDetector(
            behavior: HitTestBehavior.opaque,
            onTap: () => _openArchive(context, kind, name),
            child: _ArchiveCard(
              title: kind.title,
              count: n == null ? idle : "$n",
              unit: n == null ? "" : unit,
              icon: icon,
              palette: p,
            ),
          ),
        ),
      );
    }

    // 宽度由屏宽三等分，高度用 AspectRatio 锁 1:1，不写死数值——
    // 换机型、换字号都不会压成扁的。
    return Row(
      children: <Widget>[
        card(AgentArchiveKind.soul, "项", Icons.favorite, c?.soul),
        const SizedBox(width: 10),
        card(AgentArchiveKind.memory, "条", Icons.mode_comment, c?.memory),
        const SizedBox(width: 10),
        card(AgentArchiveKind.profile, "行", Icons.person_outline_rounded,
            c?.profile),
      ],
    );
  }
}

/// 一条筛选器轨道：**一个滑块 + N 格**。
///
/// 选中块是一块会平移的底（不是每格各画一个背景）——切换时读起来像
/// 「同一块底被挪过去」，而不是「旧的高亮消失、新的高亮凭空出现」。
class _AgentFilterRail extends StatelessWidget {
  const _AgentFilterRail({
    required this.items,
    required this.index,
    required this.onChanged,
  });

  final List<AgentFilterItem> items;
  final int index;
  final ValueChanged<int> onChanged;

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final double width = items.length * _kFilterCell + _kFilterPad * 2;
    final Widget rail = Stack(
      children: <Widget>[
        Positioned.fill(
          child: DecoratedBox(
            decoration: BoxDecoration(
              color: dark
                  ? Colors.white.withValues(alpha: 0.07)
                  // 浅色轨道要比页面底明显深一档，否则在浅灰底上整条看不见。
                  : const Color(0xFF000000).withValues(alpha: 0.06),
              borderRadius: BorderRadius.circular(_kFilterHeight / 2),
            ),
          ),
        ),
        AnimatedPositioned(
          duration: const Duration(milliseconds: 280),
          curve: const Cubic(0.32, 0.72, 0, 1),
          left: _kFilterPad + index * _kFilterCell,
          top: _kFilterPad,
          width: _kFilterCell,
          height: _kFilterHeight - _kFilterPad * 2,
          child: DecoratedBox(
            decoration: BoxDecoration(
              color: dark
                  ? Colors.white.withValues(alpha: 0.13)
                  : Colors.white.withValues(alpha: 0.92),
              borderRadius:
                  BorderRadius.circular((_kFilterHeight - _kFilterPad * 2) / 2),
              border: Border.all(
                color: dark
                    ? Colors.white.withValues(alpha: 0.16)
                    : const Color(0xFF000000).withValues(alpha: 0.06),
                width: 0.5,
              ),
            ),
          ),
        ),
        Row(
          children: <Widget>[
            for (int i = 0; i < items.length; i++)
              _RailCell(
                item: items[i],
                selected: i == index,
                palette: p,
                onTap: () => onChanged(i),
              ),
          ],
        ),
      ],
    );
    return SizedBox(
      height: _kFilterHeight,
      width: width,
      // 深色：轨道也是一块玻璃——垫一层模糊，压住背后的微光才有厚度。
      child: dark
          ? ClipRRect(
              borderRadius: BorderRadius.circular(_kFilterHeight / 2),
              clipBehavior: Clip.antiAlias,
              child: BackdropFilter(
                filter: ImageFilter.blur(sigmaX: 18, sigmaY: 18),
                child: rail,
              ),
            )
          : rail,
    );
  }
}

/// 单格：按下缩到 0.96（无涟漪），松手回弹。
class _RailCell extends StatefulWidget {
  const _RailCell({
    required this.item,
    required this.selected,
    required this.palette,
    required this.onTap,
  });

  final AgentFilterItem item;
  final bool selected;
  final MobilePalette palette;
  final VoidCallback onTap;

  @override
  State<_RailCell> createState() => _RailCellState();
}

class _RailCellState extends State<_RailCell> {
  bool _down = false;

  @override
  Widget build(BuildContext context) {
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTapDown: (_) => setState(() => _down = true),
      onTapCancel: () => setState(() => _down = false),
      onTapUp: (_) => setState(() => _down = false),
      onTap: widget.onTap,
      child: AnimatedScale(
        duration: const Duration(milliseconds: 120),
        curve: Curves.easeOut,
        scale: _down ? 0.94 : 1,
        child: SizedBox(
          width: _kFilterCell,
          height: _kFilterHeight,
          child: Center(
            child: Icon(
              widget.item.icon,
              size: 22,
              color: widget.selected
                  ? widget.palette.textPrimary
                  : widget.palette.textMuted,
              semanticLabel: widget.item.label,
            ),
          ),
        ),
      ),
    );
  }
}

/// 档案卡（人设 / 记忆 / 画像）：标题在左上、条数在左下、功能图标在右下。
/// 外形恒为正方形（尺寸由外层的 AspectRatio(1) 决定）。
class _ArchiveCard extends StatelessWidget {
  const _ArchiveCard({
    required this.title,
    required this.count,
    required this.unit,
    required this.icon,
    required this.palette,
  });

  final String title;

  /// 真实条数（接口取不到时是「—」）。
  final String count;

  /// 单位（项 / 条 / 行）。
  final String unit;

  final IconData icon;

  final MobilePalette palette;

  @override
  Widget build(BuildContext context) {
    // 尺寸完全交给外面的 AspectRatio(1)：这里不许写死高宽，否则换屏就扁。
    return MobileGlassPanel(
      radius: BorderRadius.circular(18),
      padding: const EdgeInsets.fromLTRB(13, 13, 13, 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(
            title,
            style: TextStyle(
              fontSize: 14,
              fontWeight: FontWeight.w500,
              color: palette.textPrimary,
            ),
          ),
          const Spacer(),
          Row(
            crossAxisAlignment: CrossAxisAlignment.baseline,
            textBaseline: TextBaseline.alphabetic,
            children: <Widget>[
              Text(
                count,
                style: TextStyle(
                  fontSize: 20,
                  fontWeight: FontWeight.w500,
                  height: 1,
                  color: palette.textPrimary,
                ),
              ),
              if (unit.isNotEmpty) ...<Widget>[
                const SizedBox(width: 3),
                Text(
                  unit,
                  style: TextStyle(
                    fontSize: 11,
                    color: palette.textMuted,
                  ),
                ),
              ],
              const Spacer(),
              Icon(
                icon,
                size: 16,
                color: palette.textSecondary.withValues(alpha: 0.55),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

/// 头像右下角的铅笔角标（2026-12-04）：「头像可编辑」的主流语义。
///
/// 质感对齐 [MobileTopEntryButton]（磨砂圆 + 细描边），尺寸缩到 24、图标
/// 13px——挂在 78 的头像圆弧角落，小而不抢主体。命中区域即 24 见方。
/// [busy] 时原位换成小转圈并屏蔽点击（换头像缓冲的唯一提示，零文案）。
class _AvatarEditBadge extends StatelessWidget {
  const _AvatarEditBadge({required this.onTap, this.busy = false});

  final VoidCallback onTap;
  final bool busy;

  @override
  Widget build(BuildContext context) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final MobilePalette p = MobileTheme.of(context);
    final Color color = dark ? const Color(0xFFE9EAEF) : p.textPrimary;
    final Widget badge = GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: busy ? null : onTap,
      child: ClipOval(
        clipBehavior: Clip.antiAliasWithSaveLayer,
        child: BackdropFilter(
          filter: ImageFilter.blur(sigmaX: 10, sigmaY: 10),
          child: Container(
            width: 24,
            height: 24,
            decoration: BoxDecoration(
              color: dark
                  ? Colors.black.withValues(alpha: 0.55)
                  : p.surface.withValues(alpha: 0.72),
              shape: BoxShape.circle,
              border: Border.all(
                color: dark
                    ? Colors.white.withValues(alpha: 0.2)
                    : p.divider.withValues(alpha: 0.9),
              ),
            ),
            child: Center(
              child: busy
                  ? SizedBox(
                      width: 12,
                      height: 12,
                      child: CircularProgressIndicator(
                        strokeWidth: 1.6,
                        color: color,
                      ),
                    )
                  : Icon(Icons.edit_rounded, size: 13, color: color),
            ),
          ),
        ),
      ),
    );
    // 缓冲中不挂任何提示文案（含 tooltip）；空闲时才给「修改数字人形象」。
    return busy ? badge : Tooltip(message: "修改数字人形象", child: badge);
  }
}
