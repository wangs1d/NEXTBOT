import "package:flutter/material.dart";

import "../core/services/agent_name_store.dart";
import "../features/chat/digital_human_avatar_visual.dart";
import "mobile_top_agent_name.dart";

/// 顶栏数字人圆框直径：与桌面端浮层同尺寸（78），两端同一个形象观感。
const double kMobileTopAvatarSize = 78;

/// 手机端顶栏居中组件（2026-12-19 抽出共用）：**数字人透明圆框在上、
/// 名字胶囊在下**，与对话页「小豆」式常驻形象同款。
///
/// 对话页与「目标」tab 共用这同一个组件——两边顶栏像素级一致（头像同尺寸、
/// 同间距、名字胶囊同款、点击语义同一声明），任何一边改样式两边同步生效。
/// 名字来自 [AgentNameStore]（实时改名当场生效），store 尚未灌值时用
/// [agentName] 兜底；都没有时只渲染头像、不渲染空胶囊。
class MobileTopAgentHeader extends StatelessWidget {
  const MobileTopAgentHeader({
    super.key,
    this.agentName,
    this.onTap,
    this.avatarKey = const ValueKey<String>("mobile-dh-top"),
    this.semanticsLabel = "打开 Agent 主页",
  });

  /// 名字兜底（store 未就绪时用）。
  final String? agentName;

  /// 点头像或名字的回调（对话页 → Agent 专属页；目标页同语义）。
  final VoidCallback? onTap;

  /// 数字人组件 key（同一时刻只该有一个实例用同一个值；不同页各自给 key）。
  final Key avatarKey;

  final String semanticsLabel;

  @override
  Widget build(BuildContext context) {
    return ValueListenableBuilder<String?>(
      valueListenable: AgentNameStore.instance.name,
      builder: (BuildContext context, String? storeName, _) {
        final String name = (storeName ?? agentName ?? "").trim();
        final Widget avatar = Semantics(
          button: true,
          label: semanticsLabel,
          child: GestureDetector(
            behavior: HitTestBehavior.opaque,
            onTap: onTap,
            child: DigitalHumanAvatarVisual(
              key: avatarKey,
              circleSize: kMobileTopAvatarSize,
              clipInsideCircle: true,
              blur: 5,
            ),
          ),
        );
        if (name.isEmpty) return avatar;
        return Column(
          mainAxisSize: MainAxisSize.min,
          children: <Widget>[
            avatar,
            const SizedBox(height: 2),
            MobileTopAgentName(title: name, onTap: onTap),
          ],
        );
      },
    );
  }
}