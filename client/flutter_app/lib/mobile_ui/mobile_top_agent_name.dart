import "dart:ui" show ImageFilter;

import "package:flutter/material.dart";

import "mobile_theme.dart";

/// 顶栏文字字体：与侧边栏统一使用 HarmonyOS Sans SC。
const String kMobileTopBarFontFamily = "HarmonyOS Sans SC";

/// 手机端顶栏 agent 名字（独立组件，带框胶囊）。
///
/// 2026-12-01 用户定稿：名字坐在自己的胶囊里（半透明底 + 999 圆角 + 描边），
/// 深浅各一套配色；位置由调用方在 AppBar 里居中，恒常驻、不随列表滚动隐藏。
/// 「背景不要容器」指的是页面背后不垫实色挡住对话历史（见 mobile_home 的
/// 半影层），与本组件自己的胶囊底色无关——那个底色要保留。
class MobileTopAgentName extends StatelessWidget {
  const MobileTopAgentName({super.key, required this.title, this.onTap});

  /// 已算好的展示文案（主会话 = agent 名，旁聊 = 旁聊名/活动标签）。
  final String title;

  /// 点击回调（2026-12-01）：主会话里点它进 Agent 专属页；专属页里点它
  /// 回对话（文案不变，只换语义——不变才有「同一个东西」的连续感）。
  /// 为空时组件退化成纯展示，行为与加参数前完全一致。
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final Widget pill = _buildPill(context);
    if (onTap == null) return pill;
    return GestureDetector(
      behavior: HitTestBehavior.opaque,
      onTap: onTap,
      child: pill,
    );
  }

  Widget _buildPill(BuildContext context) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final MobilePalette p = MobileTheme.of(context);
    // 磨砂（2026-12-01 用户定）：胶囊底下叠一层 BackdropFilter，把滚到
    // 名字背后的对话内容糊开——名字始终清晰可读，历史仍隐约透出不被
    // 实色盖死；只糊胶囊这一小块，不影响其余消息。
    return ClipRRect(
      borderRadius: BorderRadius.circular(999),
      // 磨砂严格裁在胶囊圆角内，模糊核不采样框外背景（见菜单按钮同款注释）。
      clipBehavior: Clip.antiAliasWithSaveLayer,
      child: BackdropFilter(
        filter: ImageFilter.blur(sigmaX: 12, sigmaY: 12),
        child: Container(
          constraints: const BoxConstraints(maxWidth: 200),
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 6),
          decoration: BoxDecoration(
            color: dark
                ? Colors.white.withValues(alpha: 0.09)
                : p.surface.withValues(alpha: 0.6),
            borderRadius: BorderRadius.circular(999),
            border: Border.all(
              color: dark
                  ? Colors.white.withValues(alpha: 0.14)
                  : p.divider.withValues(alpha: 0.8),
            ),
          ),
          child: Text(
            title,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            textAlign: TextAlign.center,
            style: TextStyle(
              fontFamily: kMobileTopBarFontFamily,
              color: dark ? const Color(0xFFE9EAEF) : p.textPrimary,
              fontSize: 14,
              fontWeight: FontWeight.w600,
              letterSpacing: 0.2,
              height: 1.2,
            ),
          ),
        ),
      ),
    );
  }
}

/// 顶栏名字下方的小字行（2026-12-04）：只承载 agent 思考/干活文案
/// （activityLabel）。
///
/// 与名字胶囊同属顶栏居中组件的组成部分——名字恒常驻，思考文案挂在
/// 名字**下方**，不再像旧口径那样顶掉名字整条隐藏。样式刻意轻：无底壳、
/// 单行省略、muted 色，不与名字胶囊抢视觉。对话页与 Agent 专属页共用。
class TopStatusLine extends StatelessWidget {
  const TopStatusLine({super.key, required this.text, required this.palette});

  final String text;
  final MobilePalette palette;

  @override
  Widget build(BuildContext context) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    return Text(
      text,
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
      textAlign: TextAlign.center,
      style: TextStyle(
        fontFamily: kMobileTopBarFontFamily,
        color:
            dark ? Colors.white.withValues(alpha: 0.62) : palette.textMuted,
        fontSize: 11,
        fontWeight: FontWeight.w400,
        letterSpacing: 0.2,
        height: 1.1,
      ),
    );
  }
}
