import "package:flutter/material.dart";

import "digital_human_avatar_visual.dart";

/// 桌面端对话区的 Agent 入口浮层：只展示数字人头像。
///
/// 2026-11-27 用户最终确认：
/// - **不装在头部条/AppBar 容器里**，而是独立浮层直接叠在对话区最上方；
///   聊天历史从它背后正常滚动投射，头像虚化底座自然融进背景。
/// - 只要**真实数字人模型人物本体**，不是 DG2 球，
///   也不是把浏览器/WebView 直接截过来（那个页面本来就是测试用的）。
/// - 人物头部故意越过圆形容器上沿，形成从框里探出来的效果；
///   无硬边框/横线/胶囊。手机端不渲染本组件（回退为纯名字胶囊）。
/// - 2026-11-28 用户要求：删除头像下方专门显示名字的组件，只留头像。
class DesktopDigitalHumanHeader extends StatelessWidget {
  const DesktopDigitalHumanHeader({
    super.key,
    this.onTap,
  });

  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      height: 84,
      child: Center(
        child: Semantics(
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
        ),
      ),
    );
  }
}
