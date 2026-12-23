import "package:flutter/material.dart";

import "mobile_theme.dart";

/// 「动态」页的想法入口卡（2026-12-20 定稿稿，尚未接入动态页）。
///
/// 用户定稿口径：
/// - 卡面**不写卡片名字**，**不放任何操作按钮**，**不做堆叠层**；
/// - 卡面只展示**最近一条** Agent 给的建议（它只是建议，不是待办）；
/// - 全部想法点进想法页看（`MobileIdeasPage`）；
/// - 没有堆叠感：单层圆角卡、实底、细描边；多条时底部用进度点 +「还有 N 条」
///   轻轻提示里面还有。
///
/// 数据为空时整卡不渲染（不占位、不出空壳）。
class MobileIdeasCard extends StatelessWidget {
  const MobileIdeasCard({
    super.key,
    required this.items,
    this.onOpen,
  });

  /// 想法列表（只取第一条作卡面主文案；条数 >1 时提示还有几条）。
  final List<Map<String, dynamic>> items;

  /// 点卡片（跳进想法页看全部）。
  final VoidCallback? onOpen;

  @override
  Widget build(BuildContext context) {
    if (items.isEmpty) return const SizedBox.shrink();
    final MobilePalette p = MobileTheme.of(context);
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    final Map<String, dynamic> latest = items.first;
    final String title = latest["title"]?.toString().trim() ?? "";
    if (title.isEmpty) return const SizedBox.shrink();
    final int createdAt = (latest["createdAt"] as num?)?.toInt() ?? 0;
    final int more = items.length - 1;

    final Color stroke = dark
        ? Colors.white.withValues(alpha: 0.08)
        : const Color(0xFF000000).withValues(alpha: 0.05);

    final Widget body = Container(
      padding: const EdgeInsets.fromLTRB(16, 14, 14, 15),
      decoration: BoxDecoration(
        color: p.surface,
        borderRadius: BorderRadius.circular(18),
        border: Border.all(color: stroke),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Row(
            children: <Widget>[
              // 圆形灯泡徽标：不放标题文字，只留一个识别锚点
              Container(
                width: 28,
                height: 28,
                decoration: BoxDecoration(
                  color: p.innerFieldBackground,
                  shape: BoxShape.circle,
                ),
                child: Icon(Icons.lightbulb_outline,
                    size: 15, color: p.textPrimary),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: Text(
                  _relativeTime(createdAt),
                  style: TextStyle(color: p.textMuted, fontSize: 11.5),
                ),
              ),
              if (onOpen != null)
                Icon(Icons.chevron_right, size: 18, color: p.textMuted),
            ],
          ),
          const SizedBox(height: 11),
          Text(
            title,
            maxLines: 3,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              color: p.textPrimary,
              fontSize: 16,
              fontWeight: FontWeight.w600,
              height: 1.5,
              letterSpacing: -0.2,
            ),
          ),
          if (more > 0) ...<Widget>[
            const SizedBox(height: 13),
            Row(
              children: <Widget>[
                for (int i = 0; i < items.length && i < 5; i++)
                  Container(
                    width: i == 0 ? 14 : 4,
                    height: 4,
                    margin: const EdgeInsets.only(right: 4),
                    decoration: BoxDecoration(
                      color: i == 0
                          ? p.textPrimary
                          : p.textPrimary.withValues(alpha: 0.22),
                      borderRadius: BorderRadius.circular(2),
                    ),
                  ),
                const SizedBox(width: 5),
                Text(
                  "还有 $more 条",
                  style: TextStyle(color: p.textMuted, fontSize: 11.5),
                ),
              ],
            ),
          ],
        ],
      ),
    );

    if (onOpen == null) return body;
    return Material(
      color: Colors.transparent,
      child: InkWell(
        onTap: onOpen,
        borderRadius: BorderRadius.circular(18),
        child: body,
      ),
    );
  }
}

String _relativeTime(int at) {
  if (at <= 0) return "";
  final int min = (DateTime.now().millisecondsSinceEpoch - at) ~/ 60000;
  if (min < 1) return "刚刚";
  if (min < 60) return "$min 分钟前";
  final int hours = min ~/ 60;
  if (hours < 24) return "$hours 小时前";
  return "${hours ~/ 24} 天前";
}