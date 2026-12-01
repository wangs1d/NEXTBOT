import "dart:ui" show ImageFilter;

import "package:flutter/material.dart";

import "mobile_theme.dart";

/// 手机端顶栏入口钮（独立组件，圆形描边框）。
///
/// 2026-12-01 用户定稿：按钮加回圆框——只留描边、内部不填底色（与名字
/// 胶囊一致「框里是空的」）；框内图标 21px（原 18，用户要求放大一点）。
/// 命中区域仍是 [size] 见方不透明，点击手感不变。
/// 旁聊顶栏的返回键本就是裸图标，不走此组件。
class MobileTopEntryButton extends StatelessWidget {
  const MobileTopEntryButton({
    super.key,
    required this.icon,
    required this.tooltip,
    this.onTap,
    this.size = 38,
    this.iconSize = 21,
  });

  final IconData icon;
  final String tooltip;
  final VoidCallback? onTap;

  /// 命中区域 / 圆框边长。
  final double size;

  /// 框内图标尺寸（菜单三条横默认 21）。
  final double iconSize;

  @override
  Widget build(BuildContext context) {
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final MobilePalette p = MobileTheme.of(context);
    final Color color = dark ? const Color(0xFFE9EAEF) : p.textPrimary;
    // 磨砂（2026-12-01 用户定）：圆框里垫一层淡底 + BackdropFilter，把
    // 滚到按钮背后的对话内容糊开——图标清晰、历史隐约透出，和名字胶囊
    // 同一质感。只糊这一小块，不影响其余消息。
    return Tooltip(
      message: tooltip,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: onTap,
        child: ClipRRect(
          borderRadius: BorderRadius.circular(size / 2),
          // 磨砂溢出根治（2026-12-01）：默认 clip 只裁 child 绘制，BackdropFilter
          // 的模糊核会采样圆框外的背景像素、糊出一圈溢出。saveLayer 让整层
          // （含 backdrop 采样）先渲染再按圆裁剪，模糊严格锁在圆框内。
          clipBehavior: Clip.antiAliasWithSaveLayer,
          child: BackdropFilter(
            filter: ImageFilter.blur(sigmaX: 12, sigmaY: 12),
            child: Container(
              width: size,
              height: size,
              decoration: BoxDecoration(
                color: dark
                    ? Colors.white.withValues(alpha: 0.09)
                    : p.surface.withValues(alpha: 0.6),
                shape: BoxShape.circle,
                border: Border.all(
                  color: dark
                      ? Colors.white.withValues(alpha: 0.14)
                      : p.divider.withValues(alpha: 0.8),
                ),
              ),
              child: Center(
                child: Icon(icon, size: iconSize, color: color),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
