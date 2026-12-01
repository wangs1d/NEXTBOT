import "dart:ui" show ImageFilter;

import "package:flutter/material.dart";

import "../core/services/agent_archive_api.dart";
import "../core/services/agent_name_store.dart";
import "mobile_agent_archive_page.dart";
import "mobile_glass.dart";
import "mobile_theme.dart";
import "mobile_top_agent_name.dart";
import "mobile_top_entry_button.dart";

/// 手机端 Agent 专属页（点顶栏名字胶囊进入）。
///
/// 2026-12-01 用户定稿（对标参考产品的二级页）：
/// - **不带头像、不带名字大字、不带头像下的状态**——顶部只留名字胶囊，
///   且直接复用 [MobileTopAgentName]，参数一个不改。
/// - 顶栏高度与对话页同源（[kAgentHomeTopBarHeight] = 84，见
///   `mobile_chat_page.dart` 的 toolbarHeight）：胶囊在两页都是「84 里居中」，
///   所以全屏 y 天然一致（状态栏 + 42），不靠手动微调。
/// - 名字胶囊在本页点一下 = 回对话页（文案不变，只换语义）。
/// - 名字下方一条筛选器：**当前只做「人格」这一格（指纹）**，其余四格
///   （清单/权限/设备/时间）用户明确要求先不做，代码结构留好按需追加。
/// - 内容区：人设 / 记忆 两张档案卡（数据取自 `/api/profile/manage`）。

/// 顶栏高度口径：与对话页 `AppBar.toolbarHeight` 完全一致。
///
/// 两页都用同一个数字，胶囊才会落在同一个像素上；任何一页单独调这个值，
/// 进页面时名字就会「往上/往下跳一下」。改这里必须同步改对话页。
const double kAgentHomeTopBarHeight = 84;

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
  });

  /// 名字兜底（AgentNameStore 未就绪时用）。
  final String? agentName;

  /// 预览条数：截图/测试注入，跳过网络请求（生产传 null 走真实接口）。
  final AgentArchiveCounts? previewCounts;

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

  @override
  void initState() {
    super.initState();
    if (widget.previewCounts != null) {
      _counts = widget.previewCounts;
    } else {
      _load();
    }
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

  @override
  Widget build(BuildContext context) {
    final MobilePalette p = MobileTheme.of(context);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    return Scaffold(
      // 2026-12-01 用户定：深色下整页是「磨砂玻璃的黑色」——底色必须跟主壳
      // 的 #171717 同色（MobileHomePage 那层 ColoredBox），否则推进来时
      // 会闪一下色差。浅色仍用主题 background。
      backgroundColor: dark ? MobileTheme.agentHomeDarkBase : MobileTheme.agentHomeLightBase,
      appBar: _buildTopBar(context, p),
      body: Stack(
        children: <Widget>[
          // 磨砂要「有东西可糊」才成立：纯色底上叠 blur 等于没糊。这里垫一层
          // 极淡的顶部白光（白 5% → 透明），玻璃面板压上去才有明暗层次，
          // 又不至于变成一张渐变壁纸。
          Positioned.fill(child: MobileGlassHalo(dark: dark)),
          ListView(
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
        ],
      ),
    );
  }

  /// 顶栏：与对话页同结构（leadingWidth 60 / toolbarHeight 84 / 标题居中），
  /// 只是左边从「菜单」换成「返回」、中间是同一个名字胶囊。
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
      title: ValueListenableBuilder<String?>(
        valueListenable: AgentNameStore.instance.name,
        builder: (BuildContext context, String? storeName, _) {
          final String name = (storeName ?? widget.agentName ?? "").trim();
          if (name.isEmpty) return const SizedBox.shrink();
          return MobileTopAgentName(title: name, onTap: _back);
        },
      ),
    );
  }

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
              clipBehavior: Clip.antiAliasWithSaveLayer,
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
      blur: 26,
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
