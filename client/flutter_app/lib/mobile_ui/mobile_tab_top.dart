import "package:flutter/material.dart";

import "mobile_top_agent_header.dart";
import "mobile_top_entry_button.dart";

/// 手机端悬浮顶栏高度（与对话页 `_kMobileTopBarHeight` 同值，128）。
const double kMobileTopBarHeight = 128;

/// 悬浮顶栏下方内容默认起点留白：头像 + 名字胶囊底边往下再留一点。
const double kMobileTopContentGap = 12;

/// 顶部渐隐遮罩（透明度溶解，与对话页 `_topFadeMaskShader` 完全一致）：
/// 顶边 alpha 0 → 状态栏 + 顶栏高度 - 12（名字胶囊底边）恢复实色。
///
/// 用法：`ShaderMask(blendMode: BlendMode.dstIn, shaderCallback: ...)` 包住
/// 可滚动内容；背景色不参与遮罩（由页面外层 ColoredBox 铺满）。
Shader mobileTopFadeShader(BuildContext context, Rect bounds) {
  final double h = bounds.height;
  final double fadePx =
      MediaQuery.paddingOf(context).top + kMobileTopBarHeight - 12;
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

/// 非对话 tab 的滚动内容统一渐隐外壳：滚到悬浮顶栏下方时随主界面同款
/// 透明度溶解淡出，而不是被实色横条硬切。
class MobileTabFade extends StatelessWidget {
  const MobileTabFade({super.key, required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context) {
    return ShaderMask(
      blendMode: BlendMode.dstIn,
      shaderCallback: (Rect bounds) => mobileTopFadeShader(context, bounds),
      child: child,
    );
  }
}

/// 非对话 tab 的统一悬浮顶栏（2026-12-20 与主界面直接对齐）：
/// 与对话页 `_buildTopBar` 像素级同款——透明无底、左侧菜单圆框 +
/// 居中数字人头像 / 名字胶囊，悬浮在整页内容之上（不再有「动态」「资料库」
/// 标题条，也不再单独占一行把内容压下去）。
///
/// 背景全透明 + forceMaterialTransparency，避免 AppBar 自带材质底在顶部
/// 形成一条横框；状态栏区域由页面/主壳底色铺满。
class MobileTabTopBar extends StatelessWidget {
  const MobileTabTopBar({
    super.key,
    this.agentName,
    required this.avatarKey,
    this.onOpenSidebar,
    this.onOpenAgent,
  });

  /// 名字兜底（AgentNameStore 未就绪时用）。
  final String? agentName;

  /// 数字人头像组件 key（各 tab 各自一个，避免同一时刻重复）。
  final Key avatarKey;

  /// 左上角菜单圆框：打开左侧抽屉（与对话页同语义）。
  final VoidCallback? onOpenSidebar;

  /// 点头像 / 名字：进入 Agent 专属页（与对话页同语义）。
  final VoidCallback? onOpenAgent;

  @override
  Widget build(BuildContext context) {
    return AppBar(
      backgroundColor: Colors.transparent,
      // Material 3 下即使 backgroundColor 透明，AppBar 仍会垫 surfaceTint
      // 材质底——forceMaterialTransparency 强制整条顶栏零材质底，只剩两个
      // 独立悬浮组件（对话页同款）。
      forceMaterialTransparency: true,
      surfaceTintColor: Colors.transparent,
      elevation: 0,
      scrolledUnderElevation: 0,
      toolbarHeight: kMobileTopBarHeight,
      centerTitle: true,
      titleSpacing: 0,
      leadingWidth: 60,
      leading: Padding(
        padding: const EdgeInsets.only(left: 14, top: 7),
        child: MobileTopEntryButton(
          icon: Icons.menu_rounded,
          tooltip: "打开侧边栏",
          onTap: onOpenSidebar,
        ),
      ),
      title: MobileTopAgentHeader(
        agentName: agentName,
        avatarKey: avatarKey,
        onTap: onOpenAgent,
      ),
    );
  }
}