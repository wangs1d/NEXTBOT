import "dart:ui" show ImageFilter;

import "package:flutter/material.dart";

import "digital_human_avatar_visual.dart";

/// 桌面端对话区的 Agent 入口浮层：数字人头像在上、名字胶囊在下，
/// 思考/干活文案挂在名字下方（2026-12-04 对齐手机端口径）。
///
/// 2026-11-27 用户最终确认：
/// - **不装在头部条/AppBar 容器里**，而是独立浮层直接叠在对话区最上方；
///   聊天历史从它背后正常滚动投射，头像虚化底座自然融进背景。
/// - 只要**真实数字人模型人物本体**，不是 DG2 球，
///   也不是把浏览器/WebView 直接截过来（那个页面本来就是测试用的）。
/// - 人物头部故意越过圆形容器上沿，形成从框里探出来的效果；
///   无硬边框/横线。手机端不渲染本组件（走 [MobileTopAgentName] 胶囊）。
/// - 2026-11-28 用户要求：删除头像下方专门显示名字的组件，只留头像。
/// - 2026-12-04 用户改口（Muse 口径对齐）：名字回来了——头像在上、
///   名字胶囊在下；思考文案**不顶掉名字**，挂在名字下方同一组件里。
///   [name]/[statusText] 为空时逐层退化：无名字回到 11-28 的纯头像，
///   无思考文案就只有头像+名字（原样）。
class DesktopDigitalHumanHeader extends StatelessWidget {
  const DesktopDigitalHumanHeader({
    super.key,
    this.onTap,
    this.name,
    this.statusText,
  });

  final VoidCallback? onTap;

  /// agent 名字（已 trim；空 = 不渲染胶囊，退化为纯头像）。
  final String? name;

  /// 名字下方的小字：思考/干活文案（null = 没在干活，不渲染）。
  final String? statusText;

  @override
  Widget build(BuildContext context) {
    final ColorScheme cs = Theme.of(context).colorScheme;
    final String name = (this.name ?? "").trim();
    final String? status =
        (statusText ?? "").trim().isEmpty ? null : statusText!.trim();
    final Widget avatar = Semantics(
      button: true,
      label: "打开数字人面板",
      child: MouseRegion(
        cursor: onTap == null
            ? SystemMouseCursors.basic
            : SystemMouseCursors.click,
        child: GestureDetector(
          behavior: HitTestBehavior.opaque,
          onTap: onTap,
          child: const DigitalHumanAvatarVisual(
            key: ValueKey<String>("desktop-dh-mini"),
            circleSize: 78,
            clipInsideCircle: true,
            blur: 6,
          ),
        ),
      ),
    );
    if (name.isEmpty && status == null) return avatar;
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        avatar,
        if (name.isNotEmpty) ...<Widget>[
          const SizedBox(height: 2),
          _NamePill(name: name, onTap: onTap),
        ],
        if (status != null)
          Padding(
            padding: const EdgeInsets.only(top: 3),
            child: Text(
              status,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              textAlign: TextAlign.center,
              style: TextStyle(
                color: cs.onSurface.withValues(alpha: 0.62),
                fontSize: 11,
                fontWeight: FontWeight.w400,
                height: 1.1,
              ),
            ),
          ),
      ],
    );
  }
}

/// 桌面端名字胶囊（与手机端 MobileTopAgentName 同款形态，配色走桌面
/// ColorScheme）：半透明底 + 999 圆角 + 描边，底下叠磨砂把滚到背后的
/// 对话内容糊开，名字始终清晰可读。点它与点头像同一动线（进 Agent 主页）。
class _NamePill extends StatelessWidget {
  const _NamePill({required this.name, this.onTap});

  final String name;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final ColorScheme cs = Theme.of(context).colorScheme;
    final Widget pill = ClipRRect(
      borderRadius: BorderRadius.circular(999),
      clipBehavior: Clip.antiAliasWithSaveLayer,
      child: BackdropFilter(
        filter: ImageFilter.blur(sigmaX: 12, sigmaY: 12),
        child: Container(
          constraints: const BoxConstraints(maxWidth: 220),
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 6),
          decoration: BoxDecoration(
            color: cs.onSurface.withValues(alpha: 0.07),
            borderRadius: BorderRadius.circular(999),
            border: Border.all(color: cs.outline.withValues(alpha: 0.45)),
          ),
          child: Text(
            name,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            textAlign: TextAlign.center,
            style: TextStyle(
              color: cs.onSurface.withValues(alpha: 0.92),
              fontSize: 14,
              fontWeight: FontWeight.w600,
              letterSpacing: 0.2,
              height: 1.2,
            ),
          ),
        ),
      ),
    );
    if (onTap == null) return pill;
    return MouseRegion(
      cursor: SystemMouseCursors.click,
      child: GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: onTap,
        child: pill,
      ),
    );
  }
}
